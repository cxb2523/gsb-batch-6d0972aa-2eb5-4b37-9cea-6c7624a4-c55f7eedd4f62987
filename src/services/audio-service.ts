/**
 * The MIT License (MIT)
 *
 * Igor Zinken 2016-2023 - https://www.igorski.nl
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
 * FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
 * COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
 * IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
 * CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
import type { Store } from "vuex";
import Config from "@/config";
import { type ModuleParamDef } from "@/definitions/automatable-parameters";
import OscillatorTypes from "@/definitions/oscillator-types";
import ModuleFactory from "@/model/factories/module-factory";
import { ACTION_NOTE_ON } from "@/model/types/audio-event";
import { applyRouting } from "./audio/module-router";
import { applyModuleParamChange, getCurrentValueForParam } from "./audio/module-automation";
import type { ExternalEventCallback } from "./audio/module-automation";
import type OutputRecorder from "./audio/output-recorder";
import type WaveTables from "./audio/wave-tables";
import { getFrequency } from "./audio/pitch";
import { processVoiceLists } from "./audio/audio-util";
import ADSR from "./audio/adsr-module";
import type { EffluxAudioEvent } from "@/model/types/audio-event";
import type { EventVoice, EventVoiceList } from "@/model/types/event-voice";
import type { Instrument, InstrumentOscillator, OscillatorProp } from "@/model/types/instrument";
import type { InstrumentModules, InstrumentVoice, InstrumentVoiceList } from "@/model/types/instrument-modules";
import { PlaybackType } from "@/model/types/sample";
import type { EffluxSong } from "@/model/types/song";
import type { EffluxState } from "@/store";
import type { SampleCacheEntry } from "@/store/modules/sample-module";
import {
    tuneToOscillator, tuneSamplePitch, tuneBufferPlaybackRate, adjustEventWaveForms,
    adjustEventVolume, adjustEventTunings
} from "@/utils/instrument-util";
import { saveAsFile } from "@/utils/file-util";
import {
    init as initAudioContext, startOscillation, stopOscillation, setValue,
    createGainNode, createStereoPanner, createPWM, createWaveTableFromGraph
} from "./audio/webaudio-helper";
import { blobToResource, disposeResource } from "@/utils/resource-manager";
import { getSliceIndexForNote } from "@/utils/sample-util";

/* private properties */

type CustomWaveTableList = PeriodicWave[];

let store: Store<EffluxState>;
let state: EffluxState;
let audioContext: BaseAudioContext;
let eventCallback: ExternalEventCallback | undefined;
let masterBus: AudioNode;
let eq: BiquadFilterNode;
let compressor: DynamicsCompressorNode;
let playing = false;
let recordOutput = false; // single source of truth for the WAV output recording switch
let outputRecorderRef: typeof OutputRecorder;

/**
 * A single WAV recording session. A session owns its OutputRecorder instance
 * and tracks whether its export was already requested / completed so that
 * duplicated stop calls can never produce a second file and teardown happens
 * exactly once after the export callback.
 */
interface RecordingSession {
    recorder: OutputRecorder;
    exportRequested: boolean;
    completed: boolean;
}
let recordingSession: RecordingSession | null = null;
let instrumentModulesList: InstrumentModules[]; // holds all modules for each instantiated instrument
let playingEventVoices: Record<number, EventVoiceList>[]; // [instrumentIndex][eventId][eventVoiceIndex]
let pool: {
    NOISE: AudioBuffer,
    CUSTOM: CustomWaveTableList[],
    [ OscillatorTypes.SINE ]: PeriodicWave,
    [ OscillatorTypes.SAW ]: PeriodicWave,
    [ OscillatorTypes.TRIANGLE ]: PeriodicWave,
    [ OscillatorTypes.SQUARE ]: PeriodicWave
};
let UNIQUE_EVENT_ID = 0;

const POOL_GAIN_NODES = false; // engine stability test

/**
 * Prepares the environment to create pools for oscillators, wave tables and instruments.
 * optExternalEventCallback is an optional callback to invoke for EXTERNAL_EVENT automations
 */
export const prepareEnvironment = ( audioContextInstance: BaseAudioContext,
    waveTables: typeof WaveTables, optExternalEventCallback?: ExternalEventCallback ): void => {

    audioContext  = audioContextInstance;
    eventCallback = optExternalEventCallback;
    setupRouting();

    // initialize the WaveTable / AudioBuffer pool

    // @ts-expect-error pool initializes with one key at a time
    pool = {};
    pool.NOISE = audioContext.createBuffer( 1, audioContext.sampleRate / 10, audioContext.sampleRate ),
    pool.CUSTOM = []; // content created and maintained by "cacheCustomTables()"

    const noiseChannel = pool.NOISE.getChannelData( 0 );
    for ( let i = 0, l = noiseChannel.length; i < l; ++i ) {
        noiseChannel[ i ] = Math.random() * 2 - 1;
    }

    // create periodic waves from the entries in the WaveTables definitions file

    Object.keys( waveTables ).forEach(( waveIdentifier: OscillatorTypes ) => {
        if ( waveIdentifier === OscillatorTypes.SAMPLE ) {
            return;
        }
        // @ts-expect-error not all OscillatorTypes have tables available
        const table = waveTables[ waveIdentifier ];
        // @ts-expect-error 'import.meta' property not allowed, not an issue Vite takes care of it
        if ( import.meta.env.MODE !== "production" ) {
            if ( !table ) {
                throw new Error( `cannot create periodic wave for non-existing table of "${waveIdentifier}"` );
            }
        }
        // @ts-expect-error not all OscillatorTypes have pooled wave tables
        pool[ waveIdentifier ] = audioContext.createPeriodicWave(
            new Float32Array( table.real ),
            new Float32Array( table.imag )
        );
    });
    playingEventVoices = new Array( Config.INSTRUMENT_AMOUNT );
    for ( let i = 0; i < Config.INSTRUMENT_AMOUNT; ++i ) {
        playingEventVoices[ i ] = {} as Record<number, EventVoiceList>;
    }
    createModules();
    AudioService.initialized = true;
};

/**
 * halts all playing audio, flushes events and
 * resets unique event id counter when requested (e.g. when loading new song)
 */
export const reset = ( resetEventCounter = false ): void => {
    playingEventVoices.forEach(( eventList, instrumentIndex ) => {
        processVoiceLists( Object.values( eventList ) as EventVoiceList[], ( voice: EventVoice, oscillatorIndex: number ) => {
            returnVoiceNodesToPoolOnPlaybackEnd( instrumentModulesList[ instrumentIndex ], oscillatorIndex, voice, instrumentIndex );
            stopOscillation( voice.generator, audioContext.currentTime );
        });
        playingEventVoices[ instrumentIndex ] = {};
    });
    if ( resetEventCounter ) {
        UNIQUE_EVENT_ID = 0;
    }
};

/**
 * Start or stop playback of the sequencer engine.
 *
 * This only maintains the playback flag and halts scheduled voices on stop.
 * The WAV recording switch (`recordOutput`) is owned exclusively by
 * {@link toggleRecordingState}: playback start/stop never flips it (the old
 * implementation flipped it here AND inside toggleRecordingState, toggling
 * the state twice). When playback stops while a recording session is active,
 * the session is finalized through the single export entry point, which is
 * idempotent per session — so repeated stop calls neither produce a second
 * file nor export an empty recording when nothing was being recorded.
 */
export const togglePlayback = ( setPlaying: boolean ): void => {
    playing = setPlaying;
    if ( !playing ) {
        reset();
        finalizeRecordingSession();
    }
};

/**
 * The single entry point that maintains the WAV output recording switch.
 * Enabling always starts a clean recording session (a fresh recorder whose
 * worker receives `init` + `clear`, so no previous buffer can linger);
 * disabling finalizes the active session with exactly one WAV export.
 * This is the only place that flips `recordOutput` for a user toggle.
 */
export const toggleRecordingState = (): void => {
    if ( recordOutput ) {
        finalizeRecordingSession();
    } else {
        startRecordingSession();
    }
};

/**
 * Begin a new WAV recording session. Every session creates its own
 * OutputRecorder, which initializes and clears its worker and connects a
 * fresh ScriptProcessor tap onto the master compressor.
 */
function startRecordingSession(): void {
    if ( !outputRecorderRef || !compressor ) {
        // output recording is not supported / audio routing has not been
        // initialized; keep the switch honest instead of claiming a recording
        recordOutput = false;
        return;
    }
    const session: RecordingSession = {
        recorder: null as unknown as OutputRecorder,
        exportRequested: false,
        completed: false
    };
    session.recorder = new outputRecorderRef( compressor, {
        callback: ( blob: Blob ): void => handleRecordingComplete( blob, session )
    });
    recordingSession = session;
    recordOutput = true;
    session.recorder.record();
}

/**
 * Request the single WAV export of the active recording session.
 * Safe to invoke repeatedly (duplicate stop events, stopping playback and
 * toggling the record switch off in either order): only the first call per
 * session posts `exportWAV`. When no session exists or its export has already
 * been requested this is a no-op, so stopping playback while not recording
 * never creates or downloads an empty file.
 */
function finalizeRecordingSession(): void {
    const session = recordingSession;
    if ( !session || session.exportRequested ) {
        return;
    }
    session.exportRequested = true;
    // the switch reflects "stopped" immediately; the WAV Blob arrives
    // asynchronously from the worker and the session is released in
    // handleRecordingComplete.
    recordOutput = false;
    session.recorder.stop();
    session.recorder.export();
}

/**
 * cache the custom WaveTables that are available to the instruments
 */
export const cacheCustomTables = ( instruments: Instrument[]): void => {
    instruments.forEach(( instrument, instrumentIndex ) => {
        pool.CUSTOM[ instrumentIndex ] = new Array( instrument.oscillators.length );
        instrument.oscillators.forEach(( oscillator, oscillatorIndex ) => {
            if ( oscillator.table ) {
                pool.CUSTOM[ instrumentIndex ][ oscillatorIndex ] = createTableFromCustomGraph(
                    instrumentIndex, oscillatorIndex, oscillator.table as number[]
                );
            }
        });
    });
};

/**
 * apply the module settings described in the currently active songs model onto the audio processing chain.
 * note: connectAnalysers specifies whether to connect the analyser nodes to each instrument channels'
 * output, this allows for monitoring audio levels (at the expense of some computational overhead).
 */
export const applyModules = ( song: EffluxSong, connectAnalysers = false ): void => {
    useAnalysers = connectAnalysers;
    // first check if one of the channels is configured to operate solo
    const hasSoloChannel = song.instruments.find( instrument => !!instrument.solo );
    song.instruments.forEach(( instrument, instrumentIndex ) => {
        const instrumentModules = instrumentModulesList[ instrumentIndex ];
        const { muted, solo } = instrument;

        instrumentModules.output.gain.value = muted || ( hasSoloChannel && !solo ) ? 0 : instrument.volume;

        if ( instrumentModules.panner ) {
            const panning = instrument.panning ? parseFloat( instrument.panning.toString() ) : 0;
            instrumentModules.panner.pan.value = panning;
        }
        ModuleFactory.applyConfiguration( "filter",    instrumentModules, instrument.filter,    masterBus );
        ModuleFactory.applyConfiguration( "delay",     instrumentModules, instrument.delay,     masterBus );
        ModuleFactory.applyConfiguration( "eq",        instrumentModules, instrument.eq,        masterBus );
        ModuleFactory.applyConfiguration( "overdrive", instrumentModules, instrument.overdrive, masterBus );
    });
};

/**
 * synthesize the audio for given event at given startTime
 */
export const noteOn = ( event: EffluxAudioEvent, instrument: Instrument,
    sampleCache: Map<string, SampleCacheEntry>, startTimeInSeconds = audioContext.currentTime ): void => {

    if ( event.action === ACTION_NOTE_ON ) {

        // here we create a unique event identifier which is used to store a reference to the
        // event during its playback time.

        // however, first check if the event already has an id and is currently playing back
        // (the scenario here is a pattern jump / sequencer action retriggering an already
        // playing event, for instance: looping a single measure where a new "retrigger" of
        // the event should be played while the first one is still playing back its release tail).

        if ( event.id ) {

            // force noteOff on currently playing nodes (will go to release phase and
            // afterwards dispose of playing nodes).

            noteOff( event, startTimeInSeconds ); // will clear previously playing notes for event
            event.id = null;  // generates a new id below
        }
        if ( !event.id ) {
            event.id = ++UNIQUE_EVENT_ID;
        }

        // console.info(`NOTE ON for ${event.id} (${event.note}${event.octave}) @ ${startTimeInSeconds}s`);

        const frequency = getFrequency( event.note, event.octave );
        const modules   = instrumentModulesList[ instrument.index ];
        const voices    = [] as EventVoiceList;

        let oscillator: InstrumentOscillator;

        instrument.oscillators.forEach(( oscillatorVO, oscillatorIndex ) => {
            if ( !oscillatorVO.enabled ) {
                return;
            }
            oscillator = instrument.oscillators[ oscillatorIndex ];

            // retrieve from pool the envelope gain structure for the oscillator voice
            const oscillatorNodes = retrieveAvailableVoiceNodesFromPool( modules, oscillatorIndex );
            if ( oscillatorNodes === null ) {
                console.info(`no more nodes in the pool for oscillator ${oscillatorIndex} of instrument ${instrument.index}`);
                return;
            }
            const { oscillatorNode, adsrNode } = oscillatorNodes;
            let generatorNode;

            switch ( oscillatorVO.waveform ) {
                default:
                    if ( oscillatorVO.waveform === OscillatorTypes.PWM ) {
                        // PWM uses a custom Oscillator type which connects its structure directly to the oscillatorNode
                        generatorNode = createPWM(
                            audioContext, startTimeInSeconds, startTimeInSeconds + 2, oscillatorNode
                        );
                    } else {
                        // all other waveforms have WaveTables which are defined in the pools
                        generatorNode = audioContext.createOscillator();
                        let table;

                        if ( oscillatorVO.waveform !== OscillatorTypes.CUSTOM ) {
                            table = pool[ oscillatorVO.waveform ];
                        } else {
                            table = pool.CUSTOM[ instrument.index ][ oscillatorIndex ];
                        }
                        if ( !table ) {
                            return; // no table ? that's a bit of a problem. what did you break!?
                        }
                        generatorNode.setPeriodicWave( table );
                    }
                    // tune event frequency to oscillator tuning and apply pitch envelopes
                    generatorNode.frequency.value = tuneToOscillator( frequency, oscillator );
                    break;

                case OscillatorTypes.SAMPLE:
                    const cacheEntry: SampleCacheEntry = sampleCache.get( oscillator.sample );
                    if ( !cacheEntry ) {
                        return returnUnusedVoiceNodesToPool( modules, oscillatorIndex, oscillatorNodes );
                    }
                    const { sample } = cacheEntry;
                    generatorNode = audioContext.createBufferSource();
                    generatorNode.loop = sample.loop;

                    if ( sample.type === PlaybackType.SLICED ) {
                        const sliceIndex = getSliceIndexForNote( event, sample );
                        if ( cacheEntry.slices[ sliceIndex ] === undefined ) {
                            return returnUnusedVoiceNodesToPool( modules, oscillatorIndex, oscillatorNodes );
                        }
                        generatorNode.buffer = cacheEntry.slices[ sliceIndex ];
                    } else {
                        generatorNode.buffer = sample.buffer;
                    }
                    
                    if ( sample.type === PlaybackType.REPITCHED ) {
                        tuneSamplePitch( generatorNode, frequency, sample, oscillator );
                    } else {
                        tuneBufferPlaybackRate( generatorNode, oscillator );
                    }
                    break;

                case OscillatorTypes.NOISE:
                    generatorNode = audioContext.createBufferSource();
                    generatorNode.buffer = pool.NOISE;
                    generatorNode.loop = true;
                    tuneBufferPlaybackRate( generatorNode, oscillator );
                    break;
            }

            // apply envelopes

            setValue( oscillatorNode.gain, oscillatorVO.volume, audioContext );
            setValue( adsrNode.gain, 1, audioContext );

            ADSR.applyAmpEnvelope  ( oscillatorVO, adsrNode,      startTimeInSeconds );
            ADSR.applyPitchEnvelope( oscillatorVO, generatorNode, startTimeInSeconds );

            // route oscillator to track gain > envelope gain > instrument gain

            if ( oscillatorVO.waveform !== OscillatorTypes.PWM ) {
                generatorNode.connect( oscillatorNode );
            }

            voices[ oscillatorIndex ] = /** @type {EventVoice} */ ({
                frequency,
                generator: generatorNode,
                vo: oscillatorVO,
                gain: oscillatorNode,
                outputNode: adsrNode,
                gliding: false
            });

            // start playback and attach listener to track playback end
            // (we attach the listener directly instead of inside the noteOff-handler as very short, non-looped
            // AudioBufferSources can finish their playback before the sequencer can request the noteOff)

            startOscillation( generatorNode, startTimeInSeconds );
            returnVoiceNodesToPoolOnPlaybackEnd( modules, oscillatorIndex, voices[ oscillatorIndex ], instrument.index, event.id );
        });
        playingEventVoices[ instrument.index ][ event.id ] = voices;
    }
    // module parameter change specified ? process it.

    if ( event.mp ) {
        applyModuleParamChange(
            audioContext,
            event,
            instrumentModulesList[ instrument.index ],
            instrument,
            Object.values( playingEventVoices[ instrument.index ]) as EventVoiceList[],
            startTimeInSeconds,
            masterBus,
            eventCallback
        );
    }
};

/**
 * immediately stop playing audio for the given event (or after a small
 * delay in case a positive release envelope is set)
 * note: startTimeInSeconds describes the optional time to start the noteOff,  which will default
 * to the current time. This time should equal the end of the note's sustain period as the release
 * envelope will be applied automatically
 */
export const noteOff = ( event: EffluxAudioEvent, startTimeInSeconds = audioContext.currentTime ): void => {
    const eventId   = event.id, instrumentIndex = event.instrument;
    const voiceList = playingEventVoices[ instrumentIndex ][ eventId ];

    if ( !voiceList ) {
        return; // event has no reference to playing nodes
    }
    // console.info(`NOTE OFF for ${event.id} ( ${event.note}${event.octave} @ ${startTimeInSeconds}s`);

    voiceList.forEach(( voice /*, oscillatorIndex */ ) => {
        if ( !voice ) {
            return;
        }
        // apply release envelopes
        ADSR.applyAmpRelease  ( voice.vo, voice.outputNode, startTimeInSeconds );
        ADSR.applyPitchRelease( voice.vo, voice.generator,  startTimeInSeconds );

        stopOscillation( voice.generator, startTimeInSeconds + voice.vo.adsr.release );
    });
};

/**
 * retrieve a reference to the applications AudioContext
 */
export const getAudioContext = (): BaseAudioContext => audioContext;

export const isRecording = (): boolean => recordOutput;

let useAnalysers = false;
export const connectAnalysers = (): boolean => useAnalysers;

export const getCurrentModuleParamValue = ( instrument: Instrument, param: ModuleParamDef ): number => getCurrentValueForParam( instrumentModulesList[ instrument.index ], instrument, param );

const AudioService =
{
    initialized: false,
    reset,
    togglePlayback,
    toggleRecordingState,
    cacheCustomTables,
    applyModules,
    getAudioContext,
    isRecording,
    noteOn,
    noteOff,

    /**
     * query whether we can actually use the WebAudio API in
     * the current application environment
     */
    isSupported(): boolean {
        // @ts-expect-error vendor prefix not recognized as valid type
        return ( typeof AudioContext !== "undefined" || typeof webkitAudioContext !== "undefined" );
    },
    /**
     * initializes the audioContext so we can synthesize audio using the WebAudio API
     * note: outputRecorderReference is a reference to the output recorder class
     * (should only be passed in case output recording is supported)
     */
    async init( storeReference: Store<EffluxState>, waveTables: typeof WaveTables, outputRecorderReference: typeof OutputRecorder ): Promise<void> {
        store = storeReference;
        state = store.state;

        outputRecorderRef = outputRecorderReference;

        // NOTE: the audioContext is generated asynchronously after a user interaction
        // (e.g. click/touch/keydown anywhere in the document) as browsers otherwise prevent audio playback

        audioContext = await initAudioContext();
        prepareEnvironment( audioContext, waveTables );

        AudioService.cacheCustomTables( state.song.activeSong.instruments );
    },
    cacheAllOscillators( instrumentIndex: number, instrument: Instrument ): void {
        instrument.oscillators.forEach(( oscillator, oscillatorIndex ) => {
            AudioService.updateOscillator( "waveform", instrumentIndex, oscillatorIndex, oscillator );
        });
    },
    updateOscillator( property: OscillatorProp | "tuning", instrumentIndex: number, oscillatorIndex: number, oscillator: InstrumentOscillator ): void {
        // @ts-expect-error 'import.meta' property not allowed, not an issue Vite takes care of it
        if ( import.meta.env.MODE !== "production" ) {
            if ( !/waveform|tuning|volume/.test( property.toString() )) {
                throw new Error(`cannot update unsupported oscillator property ${property.toString()}`);
            }
        }
        const events = Object.values( playingEventVoices[ instrumentIndex ]) as EventVoiceList[];
        switch ( property ) {
            case "waveform":
                if ( oscillator.enabled && oscillator.waveform === OscillatorTypes.CUSTOM ) {
                    adjustEventWaveForms( events, oscillatorIndex,
                        createTableFromCustomGraph( instrumentIndex, oscillatorIndex, oscillator.table as number[] )
                    );
                } else {
                    // @ts-expect-error cannot use string to index pool type
                    adjustEventWaveForms( events, oscillatorIndex, pool[ oscillator.waveform ] );
                }
                break;
            case "volume":
                adjustEventVolume( events, oscillatorIndex, oscillator );
                break;
            case "tuning":
                adjustEventTunings( events, oscillatorIndex, oscillator );
                break;
        }
    },
    adjustInstrumentVolume( instrumentIndex: number, volume: number ): void {
        instrumentModulesList[ instrumentIndex ].output.gain.value = volume;
    },
    adjustInstrumentPanning( instrumentIndex: number, pan: number ): void {
        instrumentModulesList[ instrumentIndex ].panner.pan.value = pan;
    }
};
export default AudioService;

export const getAnalysers = (): AnalyserNode[] => {
    return ( Array.isArray( instrumentModulesList ) ? instrumentModulesList : [] )
                .map( modules => modules.analyser );
};

export const applyModule = ( type: string, instrumentIndex: number, props: any ): void => {
    ModuleFactory.applyConfiguration( type, instrumentModulesList[ instrumentIndex ], props, masterBus );
};

/* internal methods */

function setupRouting(): void {
    masterBus  = createGainNode( audioContext );
    eq         = audioContext.createBiquadFilter();
    eq.type    = "highpass";
    eq.frequency.value = 30; // remove sub-30 Hz rumbling
    compressor = audioContext.createDynamicsCompressor();
    masterBus.connect( eq );
    eq.connect( compressor );
    compressor.connect( audioContext.destination );
}

function createModules(): void {
    // create new modules for each possible instrument
    instrumentModulesList = new Array( Config.INSTRUMENT_AMOUNT );

    for ( let i = 0; i < instrumentModulesList.length; ++i ) {
        const instrumentModules = instrumentModulesList[ i ] = {
            panner    : createStereoPanner( audioContext ),
            overdrive : ModuleFactory.createOverdrive( audioContext ),
            eq        : ModuleFactory.createEQ( audioContext ),
            filter    : ModuleFactory.createFilter( audioContext ),
            delay     : ModuleFactory.createDelay( audioContext ),
            analyser  : audioContext.createAnalyser(),
            voices    : new Array( Config.OSCILLATOR_AMOUNT ),
            output    : createGainNode( audioContext )
        };
        // max polyphony is 3 oscillators per channel
        for ( let j = 0; j < Config.OSCILLATOR_AMOUNT; ++j ) {
            instrumentModules.voices[ j ] = [];
            // the channel amount can equal the total amount of instruments as in Efflux, each instrument gets a
            // channel strip in the tracker and each channel can override its target instrument (thus 24 simultaneous
            // voices per instrument can be used) we then multiply this as creative usages (black midi??) can
            // allow multiple channels to target the same voice at fast repeating (yet sustaining) intervals
            const mult = 2;
            for ( let k = 0; k < Config.INSTRUMENT_AMOUNT * mult; ++k ) {
                instrumentModules.voices[ j ].push( createVoiceGainStructure( instrumentModules.output ));
            }
        }
        applyRouting( instrumentModules, masterBus );
    }
}

function retrieveAvailableVoiceNodesFromPool( instrumentModules: InstrumentModules, oscillatorIndex: number ): InstrumentVoice {
    const availableVoices: InstrumentVoiceList = instrumentModules.voices[ oscillatorIndex ];
    if ( availableVoices.length ) {
        return availableVoices.shift();
    }
    return null;
}

function returnUnusedVoiceNodesToPool( instrumentModules: InstrumentModules, oscillatorIndex: number, voice: InstrumentVoice ): void {
    instrumentModules.voices[ oscillatorIndex ].push( voice );
}

function returnVoiceNodesToPoolOnPlaybackEnd( instrumentModules: InstrumentModules, oscillatorIndex: number,
    eventVoice: EventVoice, instrumentIndex: number, eventId: number = -1 ): void {
    eventVoice.generator.onended = (): void => {
        // OscillatorNodes will automatically disconnect() after stopping
        // except for PWM which has a custom implementation
        eventVoice.generator.disconnect();

        // delete the associated event from the playback list
        // we delay this until the voices have actually halted playback
        // as otherwise the voices aren't always returned to the pool on Safari/iOS

        if ( eventId !== -1 ) {
            const voiceList = playingEventVoices[ instrumentIndex ][ eventId ];
            if ( voiceList ) {
                voiceList[ oscillatorIndex ] = undefined;
                if ( voiceList.filter( Boolean ).length === 0 ) {
                    delete playingEventVoices[ instrumentIndex ][ eventId ];
                }
            }
        }

        eventVoice.gain.gain.cancelScheduledValues( 0 );
        eventVoice.outputNode.gain.cancelScheduledValues( 0 );

        if ( POOL_GAIN_NODES ) {
            // return the gain nodes for the instrument voice back to the pool
            instrumentModules.voices[ oscillatorIndex ].push({
                oscillatorNode: eventVoice.gain,
                adsrNode: eventVoice.outputNode
            });
            return;
        }

        // pooling of gain nodes disabled. Technically this increases work for the garbage collector, but this
        // brings the benefit of a more stable engine as it ensures all scheduled parameters are discarded, providing
        // a clean reset for the next use (otherwise over time / under CPU stress ADSR changes would not restore properly)
        // this can be tested by looping a 16th note hi-hat noise (w/ slight release) pattern for a while
        
        eventVoice.gain.disconnect();
        eventVoice.outputNode.disconnect();

        instrumentModules.voices[ oscillatorIndex ].push( createVoiceGainStructure( instrumentModules.output ));
    };
}

/**
 * create a periodicWaveTable (which can be used with a OscillatorNode for playback) from a table of draw points.
 */
function createTableFromCustomGraph( instrumentIndex: number, oscillatorIndex: number, table: number[] ): PeriodicWave {
    return pool.CUSTOM[ instrumentIndex ][ oscillatorIndex ] = createWaveTableFromGraph( audioContext, table );
}

function createVoiceGainStructure( output: AudioNode ): InstrumentVoice {
    const oscillatorNode = createGainNode( audioContext );
    const adsrNode = createGainNode( audioContext );
    
    oscillatorNode.connect( adsrNode );
    adsrNode.connect( output );

    return { oscillatorNode, adsrNode };
}

/**
 * Handles the WAV Blob exported by a recording session's worker.
 * The file is saved exactly once, after which the session's ScriptProcessor
 * node, source connection and worker are released. The session identity keeps
 * this safe when a previous session's export result arrives after a new
 * session has already started.
 */
function handleRecordingComplete( blob: Blob, session: RecordingSession ): void {
    if ( session.completed ) {
        return;
    }
    session.completed = true;

    try {
        const blobUrl = blobToResource( blob );
        saveAsFile( blobUrl, "efflux-output.wav" );
        disposeResource( blobUrl );

        store.commit( "showNotification", { message: store.getters.t( "messages.recordingSaved" ) });
    } finally {
        // always release the session's ScriptProcessor node, source connection
        // and worker, even if saving the file fails
        session.recorder.dispose();

        // only the current session owns the shared switch state / handle;
        // a late completion of an earlier session must not touch the new one
        if ( recordingSession === session ) {
            recordingSession = null;
            recordOutput = false;
        }
    }
}

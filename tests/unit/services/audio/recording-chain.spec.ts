/**
 * Regression coverage for the WAV output recording chain:
 *
 *   record switch (toggleRecordingState) <-> playback switch (togglePlayback)
 *   <-> worker export callback (handleRecordingComplete -> OutputRecorder.dispose)
 *
 * All WebAudio nodes and the recording Worker are mocked; the spec records the
 * worker postMessage command sequence and every connect/disconnect call.
 */
import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import OutputRecorder from "@/services/audio/output-recorder";
import AudioService, { togglePlayback, toggleRecordingState, isRecording } from "@/services/audio-service";
import { saveAsFile } from "@/utils/file-util";

/* ------------------------------------------------------------------ */
/* mock harness (hoisted so the vi.mock factories can reference it)    */
/* ------------------------------------------------------------------ */

interface MockWorkerMessage {
    command: string;
    config?: { sampleRate: number };
    buffer?: Float32Array[];
    type?: string;
}

class MockWorker {
    messages: MockWorkerMessage[] = [];
    onmessage: (( event: MessageEvent ) => void ) | null = null;
    terminated = false;
    terminate: ReturnType<typeof vi.fn>;

    constructor( public readonly workerId: number ) {
        this.terminate = vi.fn((): void => {
            this.terminated = true;
        });
    }
    postMessage( message: MockWorkerMessage ): void {
        this.messages.push( message );
    }
    /** simulate the worker posting a result (e.g. the WAV Blob) back */
    emit( data: unknown ): void {
        this.onmessage?.({ data } as MessageEvent );
    }
    get commands(): string[] {
        return this.messages.map( message => message.command );
    }
    exportMessages(): MockWorkerMessage[] {
        return this.messages.filter( message => message.command === "exportWAV" );
    }
}

const harness = vi.hoisted(() => {
    const workerInstances: MockWorker[] = [];
    let workerSequence = 0;
    const connections: Array<{ from: MockAudioNode; to: unknown }> = [];
    const disconnections: Array<{ node: MockAudioNode; target?: MockAudioNode }> = [];

    interface MockAudioNode {
        label: string;
        context: MockAudioContext;
        connect: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
        onaudioprocess: (( event: AudioProcessingEvent ) => void ) | null;
        gain: { value: number };
        pan: { value: number };
        frequency: { value: number };
        Q: { value: number };
        type: string;
        [ key: string ]: unknown;
    }

    interface MockAudioContext {
        sampleRate: number;
        currentTime: number;
        destination: MockAudioNode;
        createScriptProcessor: ReturnType<typeof vi.fn>;
        createDynamicsCompressor: ReturnType<typeof vi.fn>;
        createBiquadFilter: ReturnType<typeof vi.fn>;
        createAnalyser: ReturnType<typeof vi.fn>;
        createGain: ReturnType<typeof vi.fn>;
        createBuffer: ReturnType<typeof vi.fn>;
        createPeriodicWave: ReturnType<typeof vi.fn>;
    }

    function makeNode( label: string, context: MockAudioContext ): MockAudioNode {
        const node: MockAudioNode = {
            label,
            context,
            connect: vi.fn(( target: unknown ): unknown => {
                connections.push({ from: node, to: target });
                return target;
            }),
            disconnect: vi.fn(( target?: MockAudioNode ): MockAudioNode => {
                disconnections.push({ node, target });
                return node;
            }),
            onaudioprocess: null,
            gain: { value: 1 },
            pan: { value: 0 },
            frequency: { value: 0 },
            Q: { value: 0 },
            type: "sine",
        };
        return node;
    }

    function makeContext(): {
        context: MockAudioContext;
        compressor: MockAudioNode;
        destination: MockAudioNode;
        scriptNodes: MockAudioNode[];
    } {
        const context = {
            sampleRate: 44100,
            currentTime: 0,
        } as MockAudioContext;
        context.destination = makeNode( "destination", context );
        const compressor = makeNode( "dynamics-compressor", context );
        const scriptNodes: MockAudioNode[] = [];

        context.createScriptProcessor = vi.fn((): MockAudioNode => {
            const node = makeNode( "script-processor", context );
            scriptNodes.push( node );
            return node;
        });
        context.createDynamicsCompressor = vi.fn((): MockAudioNode => compressor );
        context.createBiquadFilter = vi.fn((): MockAudioNode => makeNode( "biquad-filter", context ) );
        context.createAnalyser = vi.fn((): MockAudioNode => makeNode( "analyser", context ) );
        context.createGain = vi.fn((): MockAudioNode => makeNode( "gain-node", context ) );
        context.createBuffer = vi.fn(( _channels: number, length: number ) => ({
            length,
            numberOfChannels: 2,
            sampleRate: 44100,
            getChannelData: (): Float32Array => new Float32Array( length ),
        }));
        context.createPeriodicWave = vi.fn((): Record<string, never> => ({}) );

        return { context, compressor, destination: context.destination, scriptNodes };
    }

    function createWorker(): MockWorker {
        workerSequence += 1;
        const worker = new MockWorker( workerSequence );
        workerInstances.push( worker );
        return worker;
    }

    return {
        workerInstances,
        connections,
        disconnections,
        makeNode,
        makeContext,
        createWorker,
        activeContext: null as MockAudioContext | null,
    };
});

/* worker constructor used by OutputRecorder (the ?worker import) */
vi.mock( "@/workers/recorder.worker?worker", () => ({
    default: function MockRecorderWorker(): MockWorker {
        return harness.createWorker();
    },
}));

/* keep the AudioService initialization lightweight and deterministic */
vi.mock( "@/services/audio/webaudio-helper", () => ({
    init: vi.fn(async (): Promise<unknown> => harness.activeContext),
    startOscillation: vi.fn(),
    stopOscillation: vi.fn(),
    setValue: vi.fn(),
    createGainNode: vi.fn(( context: never ): unknown => harness.makeNode( "gain-node", context )),
    createStereoPanner: vi.fn(( context: never ): unknown => {
        const node = harness.makeNode( "panner", context );
        node.pan = { value: 0 };
        return node;
    }),
    createPWM: vi.fn(),
    createWaveTableFromGraph: vi.fn(),
}));

vi.mock( "@/services/audio/module-router", () => ({
    applyRouting: vi.fn(),
}));

vi.mock( "@/model/factories/module-factory", () => ({
    default: {
        applyConfiguration: vi.fn(),
        createOverdrive: vi.fn(( context: never ): unknown => ({
            overdrive: harness.makeNode( "overdrive", context ),
            overdriveEnabled: false,
        })),
        createEQ: vi.fn(( context: never ): unknown => ({
            output: harness.makeNode( "eq-output", context ),
            lowBand: harness.makeNode( "eq-low", context ),
            midBand: harness.makeNode( "eq-mid", context ),
            highBand: harness.makeNode( "eq-high", context ),
            eqEnabled: false,
        })),
        createFilter: vi.fn(( context: never ): unknown => ({
            filter: harness.makeNode( "filter", context ),
            filterEnabled: false,
        })),
        createDelay: vi.fn(( context: never ): unknown => ({
            delay: { output: harness.makeNode( "delay-output", context ) },
            delayEnabled: false,
        })),
    },
}));

vi.mock( "@/utils/file-util", () => ({
    saveAsFile: vi.fn(),
}));

vi.mock( "@/utils/resource-manager", () => ({
    blobToResource: vi.fn((): string => "blob:mock-recording-url"),
    disposeResource: vi.fn(),
}));

const mockedSaveAsFile = vi.mocked( saveAsFile );

/** deliver one fake audio frame to a ScriptProcessor node */
function emitAudioFrame( node: { onaudioprocess: unknown } ): void {
    const frame = new Float32Array( 4096 );
    ( node.onaudioprocess as ( event: AudioProcessingEvent ) => void )({
        inputBuffer: {
            getChannelData: (): Float32Array => frame,
        },
    } as unknown as AudioProcessingEvent );
}

function latestWorker(): MockWorker {
    const worker = harness.workerInstances[ harness.workerInstances.length - 1 ];
    if ( !worker ) {
        throw new Error( "expected a recording worker to have been created" );
    }
    return worker;
}

/* ------------------------------------------------------------------ */
/* OutputRecorder in isolation                                         */
/* ------------------------------------------------------------------ */

describe( "OutputRecorder session lifecycle", () => {
    let env: ReturnType<typeof harness.makeContext>;
    let callback: ( recordedAudio: Blob ) => void;

    beforeEach(() => {
        harness.workerInstances.length = 0;
        harness.connections.length = 0;
        harness.disconnections.length = 0;
        env = harness.makeContext();
        callback = vi.fn();
    });

    it( "sends init then clear at session start and connects source -> processor -> destination", () => {
        const recorder = new OutputRecorder( env.compressor as unknown as AudioNode, { callback } );
        const worker = latestWorker();
        const script = env.scriptNodes[ 0 ];

        expect( worker.commands ).toEqual([ "init", "clear" ]);
        expect( worker.messages[ 0 ].config?.sampleRate ).toBe( 44100 );

        expect( env.compressor.connect ).toHaveBeenCalledWith( script );
        expect( script.connect ).toHaveBeenCalledWith( env.destination );

        recorder.dispose();
    });

    it( "forwards frames as record messages only while recording is enabled", () => {
        const recorder = new OutputRecorder( env.compressor as unknown as AudioNode, { callback } );
        const worker = latestWorker();
        const script = env.scriptNodes[ 0 ];

        emitAudioFrame( script ); // before record() : no capture
        expect( worker.commands ).not.toContain( "record" );

        recorder.record();
        emitAudioFrame( script );
        const recordMessage = worker.messages.find( message => message.command === "record" );
        expect( recordMessage ).toBeDefined();
        expect( recordMessage?.buffer ).toHaveLength( 2 );

        recorder.stop();
        emitAudioFrame( script );
        expect( worker.messages.filter( message => message.command === "record" )).toHaveLength( 1 );

        recorder.dispose();
    });

    it( "exports the WAV exactly once and delivers the Blob to the callback", () => {
        const recorder = new OutputRecorder( env.compressor as unknown as AudioNode, { callback } );
        const worker = latestWorker();

        recorder.record();
        recorder.export();
        recorder.export(); // duplicated call must not post a second export
        expect( worker.exportMessages() ).toHaveLength( 1 );

        const blob = new Blob([ new Uint8Array( 44 )], { type: "audio/wav" });
        worker.emit( blob );

        expect( callback ).toHaveBeenCalledTimes( 1 );
        expect( callback ).toHaveBeenCalledWith( blob );

        recorder.dispose();
    });

    it( "dispose detaches the processor handler, disconnects both node links and terminates the worker once", () => {
        const recorder = new OutputRecorder( env.compressor as unknown as AudioNode, { callback } );
        const worker = latestWorker();
        const script = env.scriptNodes[ 0 ];

        recorder.dispose();
        recorder.dispose(); // idempotent

        expect( script.onaudioprocess ).toBeNull();
        expect( script.disconnect ).toHaveBeenCalledTimes( 1 );
        expect( env.compressor.disconnect ).toHaveBeenCalledWith( script );
        expect( worker.terminate ).toHaveBeenCalledTimes( 1 );
        expect( worker.terminated ).toBe( true );

        // a late worker result after teardown must not reach the callback
        worker.emit( new Blob());
        expect( callback ).not.toHaveBeenCalled();
    });
});

/* ------------------------------------------------------------------ */
/* AudioService orchestration (the togglePlayback/toggleRecordingState
   chain driven through the real service with mocked audio + worker)    */
/* ------------------------------------------------------------------ */

describe( "AudioService recording chain", () => {
    let env: ReturnType<typeof harness.makeContext>;
    let store: {
        state: { song: { activeSong: { instruments: unknown[] } } };
        getters: { t: ReturnType<typeof vi.fn> };
        commit: ReturnType<typeof vi.fn>;
    };

    beforeAll(async () => {
        env = harness.makeContext();
        harness.activeContext = env.context;

        store = {
            state: { song: { activeSong: { instruments: [] } } },
            getters: { t: vi.fn((): string => "recording saved" ) },
            commit: vi.fn(),
        };

        await AudioService.init(
            store as unknown as Parameters<typeof AudioService.init>[ 0 ],
            { sine: { real: [ 1 ], imag: [ 0 ] } } as never,
            OutputRecorder
        );
    });

    beforeEach(() => {
        harness.workerInstances.length = 0;
        harness.connections.length = 0;
        harness.disconnections.length = 0;
        mockedSaveAsFile.mockClear();
        store.commit.mockClear();
    });

    it( "path A: start playback -> start recording -> stop playback -> stop again: one export, one file, full release", () => {
        const scriptIndex = env.scriptNodes.length;

        togglePlayback( true );
        expect( isRecording() ).toBe( false );

        // start the recording session through the single record entry
        toggleRecordingState();
        expect( isRecording() ).toBe( true );

        const worker = latestWorker();
        const script = env.scriptNodes[ scriptIndex ];

        // requirement 1: every session starts with init + clear
        expect( worker.commands.slice( 0, 2 )).toEqual([ "init", "clear" ]);
        expect( env.compressor.connect ).toHaveBeenCalledWith( script );
        expect( script.connect ).toHaveBeenCalledWith( env.destination );

        emitAudioFrame( script );
        expect( worker.commands ).toContain( "record" );

        // first stop of playback finalizes the session and requests the export
        togglePlayback( false );
        expect( isRecording() ).toBe( false );
        expect( worker.exportMessages() ).toHaveLength( 1 );

        // repeated stop calls must not produce a second export or file
        togglePlayback( false );
        togglePlayback( false );
        expect( worker.exportMessages() ).toHaveLength( 1 );
        expect( mockedSaveAsFile ).not.toHaveBeenCalled();

        // worker delivers the WAV blob -> export callback saves once and releases
        const blob = new Blob([ new Uint8Array( 44 )], { type: "audio/wav" });
        worker.emit( blob );

        expect( mockedSaveAsFile ).toHaveBeenCalledTimes( 1 );
        expect( mockedSaveAsFile ).toHaveBeenCalledWith( "blob:mock-recording-url", "efflux-output.wav" );
        expect( store.commit ).toHaveBeenCalledWith(
            "showNotification",
            expect.objectContaining({ message: "recording saved" })
        );

        // requirement 3: ScriptProcessor + worker released, source disconnected
        expect( worker.terminate ).toHaveBeenCalledTimes( 1 );
        expect( worker.terminated ).toBe( true );
        expect( script.onaudioprocess ).toBeNull();
        expect( script.disconnect ).toHaveBeenCalled();
        expect( env.compressor.disconnect ).toHaveBeenCalledWith( script );
        expect( isRecording() ).toBe( false );

        // post-completion stop remains a no-op
        togglePlayback( false );
        expect( worker.exportMessages() ).toHaveLength( 1 );
        expect( mockedSaveAsFile ).toHaveBeenCalledTimes( 1 );
    });

    it( "path B: stopping playback without an active recording exports nothing and creates no worker", () => {
        togglePlayback( false );
        expect( harness.workerInstances ).toHaveLength( 0 );
        expect( mockedSaveAsFile ).not.toHaveBeenCalled();
        expect( isRecording() ).toBe( false );

        togglePlayback( false );
        expect( harness.workerInstances ).toHaveLength( 0 );
        expect( mockedSaveAsFile ).not.toHaveBeenCalled();
    });

    it( "ordering: record switched on while stopped (menu flow), then playback starts and stops -> one export", () => {
        const scriptIndex = env.scriptNodes.length;

        // application-menu confirm flow: toggle record first, then setPlaying(true)
        toggleRecordingState();
        expect( isRecording() ).toBe( true );

        const worker = latestWorker();
        const script = env.scriptNodes[ scriptIndex ];
        expect( worker.commands ).toEqual([ "init", "clear" ]);

        togglePlayback( true );
        emitAudioFrame( script );

        togglePlayback( false );
        expect( worker.exportMessages() ).toHaveLength( 1 );

        worker.emit( new Blob([ new Uint8Array( 32 )]));

        expect( mockedSaveAsFile ).toHaveBeenCalledTimes( 1 );
        expect( worker.terminate ).toHaveBeenCalledTimes( 1 );
        expect( env.compressor.disconnect ).toHaveBeenCalledWith( script );
        expect( isRecording() ).toBe( false );
    });

    it( "ordering: record switch stopped before playback stop -> single export across both stop entries", () => {
        const scriptIndex = env.scriptNodes.length;

        togglePlayback( true );
        toggleRecordingState();
        const worker = latestWorker();
        const script = env.scriptNodes[ scriptIndex ];
        emitAudioFrame( script );

        // user stops recording via the menu while playback is still running
        toggleRecordingState();
        expect( isRecording() ).toBe( false );
        expect( worker.exportMessages() ).toHaveLength( 1 );

        // playback is stopped afterwards: must not export the same session again
        togglePlayback( false );
        expect( worker.exportMessages() ).toHaveLength( 1 );

        worker.emit( new Blob([ new Uint8Array( 32 )]));

        expect( mockedSaveAsFile ).toHaveBeenCalledTimes( 1 );
        expect( worker.terminate ).toHaveBeenCalledTimes( 1 );
        expect( env.compressor.disconnect ).toHaveBeenCalledWith( script );
    });

    it( "rapid restart: a new session with pending old export stays isolated and both sessions are released", () => {
        const script1Index = env.scriptNodes.length;

        togglePlayback( true );
        toggleRecordingState();
        const worker1 = latestWorker();
        const script1 = env.scriptNodes[ script1Index ];
        emitAudioFrame( script1 );

        // stop playback finalizes session 1; its export result is still in flight
        togglePlayback( false );
        expect( worker1.exportMessages() ).toHaveLength( 1 );

        // start a fresh session before the old blob arrives
        toggleRecordingState();
        expect( isRecording() ).toBe( true );

        const worker2 = latestWorker();
        const script2 = env.scriptNodes[ env.scriptNodes.length - 1 ];
        expect( worker2 ).not.toBe( worker1 );
        // requirement 1: the new worker is initialized and cleared before capture
        expect( worker2.commands.slice( 0, 2 )).toEqual([ "init", "clear" ]);

        // old session completes: saves old take and releases only old resources
        worker1.emit( new Blob([ new Uint8Array( 7 )]));
        expect( mockedSaveAsFile ).toHaveBeenCalledTimes( 1 );
        expect( worker1.terminate ).toHaveBeenCalledTimes( 1 );
        expect( script1.onaudioprocess ).toBeNull();
        expect( env.compressor.disconnect ).toHaveBeenCalledWith( script1 );

        // new session must remain live and untouched by the late callback
        expect( worker2.terminated ).toBe( false );
        expect( script2.onaudioprocess ).not.toBeNull();
        expect( isRecording() ).toBe( true );

        // finish the new session normally
        emitAudioFrame( script2 );
        togglePlayback( false );
        expect( worker2.exportMessages() ).toHaveLength( 1 );

        worker2.emit( new Blob([ new Uint8Array( 9 )]));
        expect( mockedSaveAsFile ).toHaveBeenCalledTimes( 2 );
        expect( worker2.terminate ).toHaveBeenCalledTimes( 1 );
        expect( env.compressor.disconnect ).toHaveBeenCalledWith( script2 );
        expect( isRecording() ).toBe( false );
    });
});

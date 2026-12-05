import RecorderWorker from "@/workers/recorder.worker?worker";

type RecordCallback = ( recordedAudio: Blob ) => void;

interface OutputRecorderOptions {
    type?: string;
    bufferSize?: number;
    callback: RecordCallback;
}

/**
 * Adapted from Matt Diamonds abandoned recorderjs.
 * Separated from node_modules to allow inlining of worker through Webpack
 * as well as freeing allocated memory to recording.
 *
 * Every instance represents exactly ONE recording session: the constructor
 * initializes the worker and clears any buffers it may still hold, export()
 * can only be requested once and dispose() releases the ScriptProcessor node,
 * its source connection and the worker.
 */
export default class OutputRecorder
{
    private recording: boolean;
    private exported: boolean;
    private disposed: boolean;
    private type: string;
    private callback: RecordCallback;
    private source: AudioNode;
    private node: ScriptProcessorNode;
    private worker: Worker | null;

    constructor( source: AudioNode, { type = "audio/wav", bufferSize = 4096, callback }:
        OutputRecorderOptions ) {

        const context: BaseAudioContext = source.context;

        this.recording = false;
        this.exported  = false;
        this.disposed  = false;
        this.type      = type;
        this.callback  = callback;
        this.source    = source;

        // @ts-expect-error Property 'createJavaScriptNode' does not exist on type 'AudioContext'
        this.node = ( context.createScriptProcessor || context.createJavaScriptNode ).call( context, bufferSize, 2, 2 );

        this.worker = new RecorderWorker();
        this.worker.onmessage = ( e: MessageEvent ): void => {
            // ignore late messages (e.g. a queued export result) after teardown
            if ( this.disposed ) {
                return;
            }
            this.callback?.( e.data as Blob );
        };

        // a new session starts from a known-clean worker state:
        // "init" configures the sample rate and "clear" discards the buffers
        // of any previous session so a new WAV can never contain its tail.

        this.worker.postMessage({
            command: "init",
            config: {
                sampleRate: context.sampleRate
            }
        });
        this.worker.postMessage({ command: "clear" });

        this.node.onaudioprocess = ( e: AudioProcessingEvent ): void => {
            if ( !this.recording || this.disposed || !this.worker ) {
                return;
            }
            this.worker.postMessage({
                command: "record",
                buffer: [
                    e.inputBuffer.getChannelData( 0 ),
                    e.inputBuffer.getChannelData( 1 )
                ]
            });
        };
        source.connect( this.node );
        this.node.connect( context.destination ); // this should not be necessary
    }

    /**
     * start capturing audio into the worker buffers
     */
    record(): void {
        if ( this.disposed ) {
            return;
        }
        this.recording = true;
    }

    /**
     * stop capturing audio (already captured buffers remain exportable)
     */
    stop(): void {
        this.recording = false;
    }

    /**
     * encode the captured buffers as a WAV Blob and deliver it via the
     * constructor callback. A session exports at most once: repeated calls
     * (e.g. duplicated stop events) are ignored.
     */
    export( type?: string ): void {
        if ( this.disposed || this.exported || !this.worker ) {
            return;
        }
        this.exported = true;
        this.worker.postMessage({
            command: "exportWAV",
            type: type || this.type
        });
    }

    /**
     * release all resources owned by this session: detach the audio process
     * handler, disconnect the ScriptProcessor node and the source->node
     * connection, then clear and terminate the worker. Idempotent.
     */
    dispose(): void {
        if ( this.disposed ) {
            return;
        }
        this.disposed  = true;
        this.recording = false;

        if ( this.node ) {
            this.node.onaudioprocess = null;
            try {
                this.node.disconnect();
            } catch {
                // node may already be disconnected by the audio graph
            }
        }
        try {
            // disconnect only the recorder's tap from the shared source
            // (the source keeps its other routing, e.g. compressor -> destination)
            this.source.disconnect( this.node );
        } catch {
            // connection may already be gone
        }

        if ( this.worker ) {
            try {
                this.worker.postMessage({ command: "clear" });
            } catch {
                // worker may already be terminated
            }
            this.worker.terminate();
            this.worker = null;
        }
    }
}

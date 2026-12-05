/*
  Node.js lifecycle tests for WebVoiceProcessor stop/restart.

  These tests run the real WebVoiceProcessor (compiled to CommonJS) against
  mocked browser APIs (AudioContext, AudioWorkletNode, MediaStream) and a fake
  resampler worker (see register.cjs / fake_resampler_worker.cjs).

  Run with: npm run test:node
*/

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { WebVoiceProcessor } from '../../src/web_voice_processor';
import { WvpState } from '../../src/types';

const FakeResamplerWorker: any = (globalThis as any).__FakeResamplerWorker;

// ---------------------------------------------------------------------------
// Browser API mocks
// ---------------------------------------------------------------------------

class MockAudioContext {
  static instances: MockAudioContext[] = [];

  public state = 'suspended';
  public readonly sampleRate = 48000;
  public readonly destination = {};
  public readonly audioWorklet = {
    addModule: async (_url: string): Promise<void> => undefined,
  };

  constructor() {
    MockAudioContext.instances.push(this);
  }

  async resume(): Promise<void> {
    this.state = 'running';
  }

  createMediaStreamSource(_stream: unknown): { context: MockAudioContext; connect: (node: unknown) => void } {
    return { context: this, connect: (_node: unknown): void => undefined };
  }
}

class MockAudioWorkletNode {
  static instances: MockAudioWorkletNode[] = [];

  public readonly port: {
    onmessage: ((e: { data: { buffer: Int16Array[] } }) => void) | null;
    closed: boolean;
    close: () => void;
  };

  constructor(_context: unknown, _name: string, _options: unknown) {
    const port = {
      onmessage: null as ((e: { data: { buffer: Int16Array[] } }) => void) | null,
      closed: false,
      close: (): void => undefined,
    };
    port.close = (): void => {
      port.closed = true;
    };
    this.port = port;
    MockAudioWorkletNode.instances.push(this);
  }

  connect(): void {
    return undefined;
  }

  disconnect(): void {
    return undefined;
  }
}

type MockMediaStream = {
  tracks: { stopped: boolean; stop: () => void }[];
  getAudioTracks: () => { stopped: boolean; stop: () => void }[];
};

const createdStreams: MockMediaStream[] = [];

function createMockMediaStream(): MockMediaStream {
  const track = { stopped: false, stop: (): void => { track.stopped = true; } };
  const tracks = [track];
  return { tracks, getAudioTracks: () => tracks };
}

function installBrowserMocks(): void {
  const g = globalThis as any;
  g.window = g;
  g.AudioContext = MockAudioContext;
  g.AudioWorkletNode = MockAudioWorkletNode;
  Object.defineProperty(g, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async (): Promise<MockMediaStream> => {
          const stream = createMockMediaStream();
          createdStreams.push(stream);
          return stream;
        },
      },
    },
    configurable: true,
    writable: true,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const wvpInstance = (): any => (WebVoiceProcessor as any).instance();
const wvpState = (): WvpState => wvpInstance()._state;

function createEngine(received: Int16Array[]): { onmessage: (e: MessageEvent) => void } {
  return {
    onmessage: (e: MessageEvent): void => {
      received.push((e.data as any).inputFrame);
    },
  };
}

/** Simulates the audio worklet delivering a captured chunk to WVP. */
function pushAudioChunk(nodeIndex: number = MockAudioWorkletNode.instances.length - 1): void {
  const node = MockAudioWorkletNode.instances[nodeIndex];
  node.port.onmessage?.({ data: { buffer: [new Int16Array(512)] } });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 25; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function waitFor(condition: () => boolean, timeoutMs: number = 2000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise(resolve => setImmediate(resolve));
  }
}

beforeEach(async () => {
  // Make sure the singleton is idle, then reset all mock registries.
  await WebVoiceProcessor.reset();
  FakeResamplerWorker.reset();
  MockAudioContext.instances.length = 0;
  MockAudioWorkletNode.instances.length = 0;
  createdStreams.length = 0;
  installBrowserMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('reset/unsubscribe before any recording does not throw', async () => {
  await WebVoiceProcessor.reset();
  await WebVoiceProcessor.unsubscribe(createEngine([]));
  await WebVoiceProcessor.reset();
  assert.equal(wvpState(), WvpState.STOPPED);
});

test('stop releases the resampler before terminating and no frames arrive after stop', async () => {
  const received: Int16Array[] = [];
  const engine = createEngine(received);

  await WebVoiceProcessor.subscribe(engine);
  assert.equal(wvpState(), WvpState.STARTED);

  pushAudioChunk();
  await waitFor(() => received.length === 1);

  const worker = FakeResamplerWorker.instances[0];
  const node = MockAudioWorkletNode.instances[0];
  const stream = createdStreams[0];

  await WebVoiceProcessor.unsubscribe(engine);

  assert.equal(wvpState(), WvpState.STOPPED);
  // The resampler completed release (WASM instance + accumulated buffers)
  // before the worker was terminated.
  assert.deepEqual(worker.events, ['release', 'terminate']);
  assert.ok(worker.released);
  assert.ok(worker.terminated);
  // The worklet port was detached and closed, the mic tracks stopped.
  assert.equal(node.port.onmessage, null);
  assert.ok(node.port.closed);
  assert.ok(stream.tracks.every(track => track.stopped));
  // Internal references were cleared.
  assert.equal(wvpInstance()._resamplerWorker, null);
  assert.equal(wvpInstance()._recorderNode, null);
  assert.equal(wvpInstance()._microphoneStream, null);

  // A stale frame still emitted by the old worker must not reach the engine.
  worker.onmessage?.({ data: { command: 'ok', result: new Int16Array([0, 999]) } });
  // A stale chunk from the old worklet port must go nowhere.
  pushAudioChunk(0);
  // A stale direct callback must be dropped as well.
  wvpInstance().recorderCallback(new Int16Array([0, 1000]));
  await flush();
  assert.equal(received.length, 1);

  // Repeating stop/unsubscribe/reset on the stopped instance must not throw.
  await WebVoiceProcessor.unsubscribe(engine);
  await WebVoiceProcessor.reset();
  await WebVoiceProcessor.reset();
});

test('restart builds a fresh chain and frames resume from the new worker only', async () => {
  const received: Int16Array[] = [];
  const engine = createEngine(received);

  await WebVoiceProcessor.subscribe(engine);
  pushAudioChunk();
  pushAudioChunk();
  await waitFor(() => received.length === 2);
  // Frames are tagged with the id of the worker that produced them.
  assert.equal(received[0][0], 0);
  assert.equal(received[1][0], 0);

  await WebVoiceProcessor.unsubscribe(engine);
  await WebVoiceProcessor.subscribe(engine);

  // A brand-new recording chain was created.
  assert.equal(FakeResamplerWorker.instances.length, 2);
  assert.equal(MockAudioWorkletNode.instances.length, 2);
  const oldWorker = FakeResamplerWorker.instances[0];
  assert.ok(oldWorker.released);
  assert.ok(oldWorker.terminated);

  // A stale frame from the old chain must be dropped.
  oldWorker.onmessage?.({ data: { command: 'ok', result: new Int16Array([0, 123]) } });
  await flush();
  assert.equal(received.length, 2);

  // New frames come from the new worker (id 1); the sequence restarts cleanly.
  pushAudioChunk(1);
  await waitFor(() => received.length === 3);
  assert.equal(received[2][0], 1);

  await WebVoiceProcessor.unsubscribe(engine);
});

test('concurrent unsubscribe/reset while stop is in progress does not throw', async () => {
  // Slow down the worker release so the stop is genuinely in flight.
  FakeResamplerWorker.releaseDelayMs = 25;

  const received: Int16Array[] = [];
  const engine = createEngine(received);
  await WebVoiceProcessor.subscribe(engine);
  pushAudioChunk();
  await waitFor(() => received.length === 1);

  const pending = [
    WebVoiceProcessor.unsubscribe(engine),
    WebVoiceProcessor.unsubscribe(engine),
    WebVoiceProcessor.reset(),
    WebVoiceProcessor.reset(),
  ];
  // Frames racing with the in-progress stop must be dropped, not leak.
  pushAudioChunk(0);
  wvpInstance().recorderCallback(new Int16Array([0, 1]));

  const results = await Promise.allSettled(pending);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);

  await flush();
  assert.equal(received.length, 1);
  assert.equal(wvpState(), WvpState.STOPPED);

  const worker = FakeResamplerWorker.instances[0];
  assert.deepEqual(worker.events, ['release', 'terminate']);
});

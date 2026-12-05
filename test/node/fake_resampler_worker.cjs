/*
  Fake resampler worker used by the Node.js lifecycle tests.

  It mimics the message protocol of src/resampler_worker_handler.ts:
    - 'init'    -> { command: 'ok', version }
    - 'process' -> { command: 'ok', result: Int16Array } (one frame per call)
    - 'release' -> { command: 'ok' } (optionally delayed, records ordering)
    - 'reset'   -> { command: 'ok' }

  Each emitted frame is tagged with the worker instance id in its first
  sample so tests can tell which recording chain a frame came from.
*/

class FakeResamplerWorker {
  static instances = [];
  static releaseDelayMs = 0;
  static frameCounter = 0;

  static reset() {
    FakeResamplerWorker.instances = [];
    FakeResamplerWorker.releaseDelayMs = 0;
    FakeResamplerWorker.frameCounter = 0;
  }

  constructor() {
    this.onmessage = null;
    this.id = FakeResamplerWorker.instances.length;
    this.released = false;
    this.terminated = false;
    // Records the order of lifecycle events, e.g. ['release', 'terminate'].
    this.events = [];
    // Serializes message handling like a real worker's message queue.
    this._chain = Promise.resolve();
    FakeResamplerWorker.instances.push(this);
  }

  postMessage(message) {
    this._chain = this._chain.then(() => this._handle(message));
  }

  async _handle(message) {
    if (this.terminated) {
      return;
    }
    switch (message.command) {
      case 'init':
        this._post({ command: 'ok', version: 'fake-resampler-1.0' });
        break;
      case 'process': {
        const frame = new Int16Array([this.id, FakeResamplerWorker.frameCounter++]);
        this._post({ command: 'ok', result: frame });
        break;
      }
      case 'release': {
        const delay = FakeResamplerWorker.releaseDelayMs;
        if (delay > 0) {
          await new Promise(resolve => setTimeout(resolve, delay));
        }
        this.released = true;
        this.events.push('release');
        this._post({ command: 'ok' });
        break;
      }
      case 'reset':
        this._post({ command: 'ok' });
        break;
      default:
        break;
    }
  }

  _post(data) {
    if (this.terminated) {
      return;
    }
    const handler = this.onmessage;
    if (handler) {
      queueMicrotask(() => handler({ data }));
    }
  }

  terminate() {
    this.events.push('terminate');
    this.terminated = true;
  }
}

module.exports = FakeResamplerWorker;

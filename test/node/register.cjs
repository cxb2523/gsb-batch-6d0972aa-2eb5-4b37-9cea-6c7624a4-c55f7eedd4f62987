/*
  Test bootstrap for the Node.js lifecycle tests.

  The source imports modules that only exist in the browser/rollup build:
    - 'web-worker:./resampler_worker_handler.ts' (rollup-plugin-web-worker-loader)
    - './audio_worklet/recorder_processor.js'    (imported as a base64 string)
    - '@picovoice/web-utils'                     (ESM-only package)

  This hook redirects those imports to local stubs so the compiled
  (CommonJS) sources can run under plain Node.js. It also exposes the fake
  resampler worker class on globalThis so tests can drive/inspect it.
*/

const Module = require('module');
const path = require('path');

const fakeWorkerPath = path.join(__dirname, 'fake_resampler_worker.cjs');
const recorderProcessorStubPath = path.join(__dirname, 'recorder_processor_stub.cjs');
const webUtilsStubPath = path.join(__dirname, 'web_utils_stub.cjs');

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request.startsWith('web-worker:')) {
    return fakeWorkerPath;
  }
  if (request.endsWith('recorder_processor.js')) {
    return recorderProcessorStubPath;
  }
  if (request === '@picovoice/web-utils') {
    return webUtilsStubPath;
  }
  return originalResolveFilename.call(this, request, ...args);
};

globalThis.__FakeResamplerWorker = require(fakeWorkerPath);

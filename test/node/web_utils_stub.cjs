// Stub for '@picovoice/web-utils' (ESM-only package). The code under test only
// uses base64ToUint8Array to build the worklet Blob, which is mocked anyway.
exports.base64ToUint8Array = function () {
  return new Uint8Array(0);
};

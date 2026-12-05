# WAV interchange

## Supported formats

The reader supports integer PCM at 8, 16, 24 and 32 bits, IEEE floating-point samples at 32 and 64 bits, and supported extensible PCM/float subformats. Eight-bit PCM is unsigned; wider PCM is signed little-endian. Non-finite float samples are rejected.

The RIFF scanner validates container and chunk sizes, odd-byte padding, duplicate required chunks and bounded chunk counts. PCM format fields must agree on channel count, block alignment and byte rate. Inputs are limited to 128 MB before sample-allocation checks.

`encodeWav` accepts `pcm8`, `pcm16`, `pcm24`, `pcm32`, `float32` or `float64`. Floating output includes the fact chunk and sample count. The encoder does not compress audio.

## Encoding provenance through the pipeline

`parseWav` returns an `encoding` field alongside `format` and `bitsPerSample` — the canonical identifier (`pcm8` … `float64`) of the file's sample encoding. `decodeWav` records the same value on the returned `AudioBuffer` as `audio.encoding`.

Derived buffers carry the provenance forward: `resample` (all three modes — `nearest`, `linear` and `sinc`), `sliceAudio`, channel split/join, downmix, reverse/gain/fade and the silent-buffer helpers all copy the source encoding onto their result. A same-rate `resample` returns the original buffer unchanged. Concatenation/join preserve the encoding only when every part shares the same known encoding; mixed or unknown origins yield `undefined`.

When `encodeWav(audio)` is called without an explicit encoding, it writes `audio.encoding` when known and falls back to `pcm16` for buffers created by generators or other synthetic sources (whose `encoding` is `undefined`). Passing an encoding as the second argument always wins:

```ts
const decoded = decodeWav(wavBytes); // decoded.encoding === 'pcm24'
encodeWav(decoded); // keeps 24-bit PCM instead of silently downgrading to pcm16
resample(decoded, 44100, 'sinc'); // result.encoding === 'pcm24'
encodeWav(resampled); // still 24-bit PCM at 44100 Hz
encodeWav(decoded, 'float32'); // explicit override: writes float32
generateSine(8000, 0.1, 440); // encoding is undefined
encodeWav(generateSine(...)); // defaults to pcm16
```

Sample storage inside every `AudioBuffer` remains `Float32Array`; the encoding is metadata describing the source/export format, so float64 material passes through the library's float32 sample representation.

## Validation and atomic failure

`encodeWav` resolves and validates the target encoding, sample rate, channel/sample budgets and every sample **before** allocating the output buffer. Unsupported encoding strings, non-finite samples, and float32 values that would round to Infinity throw a `RangeError`; no byte array is returned and no partial WAV is produced. Integer PCM follows the library's long-standing clip-and-quantize mapping for the normalized `[-1, 1]` domain (so resampling overshoot is clipped rather than fatal); the low-level `pcm.writePcm*` codecs implement the same clipping directly.

For compressed browser files, the demo uses native browser decoding after duration and byte checks. The core WAV reader remains deterministic across browser and Node runtimes.

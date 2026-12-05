# Changelog

## Unreleased

- Carry the original WAV encoding (`pcm8`/`pcm16`/`pcm24`/`pcm32`/`float32`/`float64`) through `parseWav`/`WavInfo` and onto `AudioBuffer.encoding`; `resample` (all three modes), `sliceAudio`, channel routing, downmix and editing derivatives preserve it.
- `encodeWav` now defaults to the buffer's recorded encoding instead of always `pcm16` (unknown provenance, e.g. generator output, still falls back to `pcm16`); an explicit encoding argument remains authoritative.
- Validate encoding support, budgets and sample finiteness (plus float32 range) before allocating the output buffer, so unsupported encodings or non-finite samples throw `RangeError` without producing a partial WAV; PCM overflow keeps the established clip-and-quantize behavior.
- Add `src/io/wav-encoding-chain.test.ts` with hand-built WAV fixtures covering provenance propagation, all resample modes, default/explicit encoding resolution, six-encoding round-trips, float32/float64 finiteness, the full-scale PCM resample chain and pre-write failure atomicity.

## 0.1.1

- Complete browser workbench with waveform, spectrum, logarithmic spectrogram, frame inspection, playback, microphone capture and local exports.
- Add integer and floating-point WAV interchange, exact waveform peak queries and bounded incremental analysis.
- Correct mel conversion, triangular-window geometry, inverse STFT normalization, downsampling filtering and symmetric input validation.
- Verify numerical properties, every public runtime export, strict test types and executable examples.

## 0.1.0

- Establish the TypeScript DSP core, planar audio buffers, signal generators and initial transforms.

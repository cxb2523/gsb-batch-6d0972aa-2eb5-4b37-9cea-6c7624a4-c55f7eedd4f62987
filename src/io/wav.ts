import { AudioBuffer, isAudioEncoding, type AudioEncoding } from '../core/buffer.js';
import { assertSampleRate, MAX_SAMPLES_PER_BUFFER } from '../core/sample-rate.js';
import { asDataView, writeFourCC, type ByteSource } from './bytes.js';
import { scanRiff } from './riff.js';
import * as pcm from './pcm.js';

export type WavEncoding = AudioEncoding;
export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  format: 'pcm' | 'float';
  /** Canonical encoding identifier derived from the format tag and bit depth. */
  encoding: WavEncoding;
  frames: number;
  blockAlign: number;
  dataOffset: number;
  dataBytes: number;
}

function encodingFromFormat(tag: number, bitsPerSample: number): WavEncoding {
  if (tag === 1) {
    if (bitsPerSample === 8) return 'pcm8';
    if (bitsPerSample === 16) return 'pcm16';
    if (bitsPerSample === 24) return 'pcm24';
    return 'pcm32';
  }
  return bitsPerSample === 32 ? 'float32' : 'float64';
}

export function parseWav(input: ByteSource): WavInfo {
  const view = asDataView(input);
  const chunks = scanRiff(input);
  const formats = chunks.filter((chunk) => chunk.id === 'fmt ');
  const payloads = chunks.filter((chunk) => chunk.id === 'data');
  if (formats.length !== 1 || payloads.length !== 1)
    throw new RangeError('Expected one fmt chunk and one data chunk');
  const format = formats[0]!;
  const data = payloads[0]!;
  if (format.length < 16) throw new RangeError('Truncated WAVE format');
  const offset = format.offset;
  let tag = view.getUint16(offset, true);
  const channels = view.getUint16(offset + 2, true);
  const sampleRate = view.getUint32(offset + 4, true);
  const byteRate = view.getUint32(offset + 8, true);
  const blockAlign = view.getUint16(offset + 12, true);
  const bitsPerSample = view.getUint16(offset + 14, true);
  if (tag === 65534) {
    if (
      format.length < 40 ||
      view.getUint16(offset + 16, true) < 22 ||
      18 + view.getUint16(offset + 16, true) > format.length
    )
      throw new RangeError('Truncated extensible WAVE format');
    const validBits = view.getUint16(offset + 18, true);
    if (validBits !== 0 && validBits !== bitsPerSample)
      throw new RangeError('Packed extensible bit depths are unsupported');
    const suffix = [0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113];
    if (suffix.some((value, index) => view.getUint8(offset + 26 + index) !== value))
      throw new RangeError('Unknown extensible WAVE subformat');
    tag = view.getUint16(offset + 24, true);
  }
  assertSampleRate(sampleRate);
  if (channels < 1 || channels > 32) throw new RangeError('WAVE channel count must be in [1,32]');
  if (tag !== 1 && tag !== 3) throw new RangeError('Unsupported WAVE encoding');
  if (!(tag === 1 ? [8, 16, 24, 32] : [32, 64]).includes(bitsPerSample))
    throw new RangeError('Unsupported WAVE bit depth');
  if (blockAlign !== (channels * bitsPerSample) / 8 || byteRate !== sampleRate * blockAlign)
    throw new RangeError('Inconsistent WAVE alignment or byte rate');
  if (data.length % blockAlign !== 0) throw new RangeError('Truncated interleaved audio frame');
  const frames = data.length / blockAlign;
  const facts = chunks.filter((chunk) => chunk.id === 'fact');
  if (facts.length > 1) throw new RangeError('Duplicate WAVE fact chunks');
  if (facts[0] && (facts[0].length < 4 || view.getUint32(facts[0].offset, true) !== frames))
    throw new RangeError('WAVE fact sample count mismatch');
  if (frames * channels > MAX_SAMPLES_PER_BUFFER)
    throw new RangeError('WAVE sample count exceeds the memory limit');
  return {
    sampleRate,
    channels,
    bitsPerSample,
    format: tag === 1 ? 'pcm' : 'float',
    encoding: encodingFromFormat(tag, bitsPerSample),
    frames,
    blockAlign,
    dataOffset: data.offset,
    dataBytes: data.length,
  };
}

export function decodeWav(input: ByteSource): AudioBuffer {
  const info = parseWav(input);
  const view = asDataView(input);
  const output = new AudioBuffer(
    info.sampleRate,
    info.channels,
    info.frames,
    undefined,
    info.encoding,
  );
  const read =
    info.format === 'float'
      ? info.bitsPerSample === 32
        ? pcm.readFloat32
        : pcm.readFloat64
      : (
          { 8: pcm.readPcm8, 16: pcm.readPcm16, 24: pcm.readPcm24, 32: pcm.readPcm32 } as Record<
            number,
            (view: DataView, offset: number) => number
          >
        )[info.bitsPerSample]!;
  for (let frame = 0; frame < info.frames; frame++) {
    for (let channel = 0; channel < info.channels; channel++) {
      output.getChannel(channel)[frame] = read(
        view,
        info.dataOffset + frame * info.blockAlign + (channel * info.bitsPerSample) / 8,
      );
    }
  }
  return output;
}

/**
 * Encode an AudioBuffer as a WAV byte array.
 *
 * The encoding is resolved in this order:
 * 1. the explicit `encoding` argument (always wins, and is validated even
 *    when the buffer carries its own provenance);
 * 2. the encoding recorded on `audio.encoding` (e.g. the format a decoded WAV
 *    used, carried through resample/slice derived buffers);
 * 3. `'pcm16'` when the buffer has no known origin (generators and friends).
 *
 * Every validation — encoding support, container limits and sample
 * representability — runs before the output ArrayBuffer is allocated, so a
 * failure never leaves a partial byte buffer behind.
 */
export function encodeWav(audio: AudioBuffer, encoding?: WavEncoding): Uint8Array {
  let resolved: WavEncoding;
  if (encoding !== undefined) {
    if (!isAudioEncoding(encoding))
      throw new RangeError(`Unsupported WAVE encoding: ${String(encoding)}`);
    resolved = encoding;
  } else if (audio.encoding !== undefined) {
    if (!isAudioEncoding(audio.encoding))
      throw new RangeError(
        `AudioBuffer records an unsupported WAVE encoding: ${String(audio.encoding)}`,
      );
    resolved = audio.encoding;
  } else {
    resolved = 'pcm16';
  }
  assertSampleRate(audio.sampleRate);
  if (!Number.isInteger(audio.sampleRate))
    throw new RangeError('WAVE sampleRate must be an integer');
  if (audio.numChannels > 32 || audio.numSamples * audio.numChannels > MAX_SAMPLES_PER_BUFFER)
    throw new RangeError('Audio exceeds WAVE memory or channel limits');
  assertSamplesEncodable(audio, resolved);

  const floating = resolved.startsWith('float');
  const bits = Number(resolved.replace(/[^0-9]/g, ''));
  const align = (audio.numChannels * bits) / 8;
  const bytes = audio.numSamples * align;
  const header = floating ? 58 : 44;
  const view = new DataView(new ArrayBuffer(header + bytes + (bytes % 2)));
  writeFourCC(view, 0, 'RIFF');
  view.setUint32(4, view.byteLength - 8, true);
  writeFourCC(view, 8, 'WAVE');
  writeFourCC(view, 12, 'fmt ');
  view.setUint32(16, floating ? 18 : 16, true);
  view.setUint16(20, floating ? 3 : 1, true);
  view.setUint16(22, audio.numChannels, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * align, true);
  view.setUint16(32, align, true);
  view.setUint16(34, bits, true);
  if (floating) {
    view.setUint16(36, 0, true);
    writeFourCC(view, 38, 'fact');
    view.setUint32(42, 4, true);
    view.setUint32(46, audio.numSamples, true);
  }
  writeFourCC(view, header - 8, 'data');
  view.setUint32(header - 4, bytes, true);
  const writers = {
    pcm8: pcm.writePcm8,
    pcm16: pcm.writePcm16,
    pcm24: pcm.writePcm24,
    pcm32: pcm.writePcm32,
    float32: pcm.writeFloat32,
    float64: pcm.writeFloat64,
  } as const satisfies Record<WavEncoding, (view: DataView, offset: number, value: number) => void>;
  const write = writers[resolved];
  for (let frame = 0; frame < audio.numSamples; frame++) {
    for (let channel = 0; channel < audio.numChannels; channel++) {
      write(view, header + frame * align + (channel * bits) / 8, audio.getChannel(channel)[frame]!);
    }
  }
  return new Uint8Array(view.buffer);
}

/**
 * Validate every sample against the target encoding before any output bytes
 * are written. Non-finite samples are rejected for every encoding, and a
 * float32 target additionally requires the value to survive float32 rounding
 * (values beyond the finite float32 range would otherwise become Infinity).
 *
 * Integer PCM uses the normalized [-1, 1] domain with a defined
 * clip-and-quantize mapping in the `pcm.writePcm*` codecs (the same contract
 * the library has always documented), so interpolation overshoot from
 * resampling is clipped instead of aborting the export.
 */
function assertSamplesEncodable(audio: AudioBuffer, encoding: WavEncoding): void {
  const isFloat32 = encoding === 'float32';
  for (let channel = 0; channel < audio.numChannels; channel++) {
    const samples = audio.getChannel(channel);
    for (let i = 0; i < audio.numSamples; i++) {
      const value = samples[i]!;
      if (!Number.isFinite(value))
        throw new RangeError(
          `WAVE encoding ${encoding}: sample at channel ${channel}, frame ${i} is not finite`,
        );
      if (isFloat32 && !Number.isFinite(Math.fround(value)))
        throw new RangeError(
          `WAVE encoding float32: sample ${value} at channel ${channel}, frame ${i} exceeds the float32 finite range`,
        );
    }
  }
}

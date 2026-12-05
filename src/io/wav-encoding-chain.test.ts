// End-to-end coverage for the WAV encoding-provenance chain:
//   hand-built WAV bytes -> parseWav/decodeWav -> AudioBuffer.encoding
//   -> resample (all modes) / slice / edit derivatives -> encodeWav default
//   -> parseWav header / decodeWav round-trip.
//
// Every WAV sample payload is assembled with explicit DataView writes, so
// the fixtures need no external audio files.

import { describe, it, expect } from 'vitest';
import { AudioBuffer } from '../core/buffer.js';
import { resample } from '../core/resample.js';
import { sliceAudio, gainAudio, reverseAudio } from '../core/editing.js';
import { splitChannels, joinChannels } from '../core/channels.js';
import { downmixToMono } from '../core/downmix.js';
import { generateSine } from '../core/generators.js';
import { MAX_SAMPLES_PER_BUFFER } from '../core/sample-rate.js';
import { writeFourCC } from './bytes.js';
import { decodeWav, encodeWav, parseWav } from './wav.js';
import type { WavEncoding } from './wav.js';

const ALL_ENCODINGS: readonly WavEncoding[] = [
  'pcm8',
  'pcm16',
  'pcm24',
  'pcm32',
  'float32',
  'float64',
];

const BITS_PER_ENCODING: Record<WavEncoding, number> = {
  pcm8: 8,
  pcm16: 16,
  pcm24: 24,
  pcm32: 32,
  float32: 32,
  float64: 64,
};

/** Quantization step (normalized sample unit) of each integer encoding. */
const PCM_LSB: Record<'pcm8' | 'pcm16' | 'pcm24' | 'pcm32', number> = {
  pcm8: 1 / 128,
  pcm16: 1 / 32768,
  pcm24: 1 / 8388608,
  pcm32: 1 / 2147483648,
};

function writeSample(view: DataView, encoding: WavEncoding, offset: number, value: number): void {
  switch (encoding) {
    case 'pcm8': {
      const q = Math.max(-128, Math.min(127, Math.round(value * 128)));
      view.setUint8(offset, q + 128);
      return;
    }
    case 'pcm16': {
      const q = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
      view.setInt16(offset, q, true);
      return;
    }
    case 'pcm24': {
      const q = Math.max(-8388608, Math.min(8388607, Math.round(value * 8388608)));
      view.setUint8(offset, q & 0xff);
      view.setUint8(offset + 1, (q >> 8) & 0xff);
      view.setUint8(offset + 2, (q >> 16) & 0xff);
      return;
    }
    case 'pcm32': {
      const q = Math.max(-2147483648, Math.min(2147483647, Math.round(value * 2147483648)));
      view.setInt32(offset, q, true);
      return;
    }
    case 'float32':
      view.setFloat32(offset, value, true);
      return;
    case 'float64':
      view.setFloat64(offset, value, true);
      return;
  }
}

interface BuildWavOptions {
  encoding: WavEncoding;
  /** One sample array per channel; all arrays must share the frame count. */
  samples: readonly (readonly number[])[];
  sampleRate?: number;
}

/** Assemble a minimal, valid WAV container with interleaved sample bytes. */
function buildWav({ encoding, samples, sampleRate = 8000 }: BuildWavOptions): Uint8Array {
  const channels = samples.length;
  const frames = samples[0]?.length ?? 0;
  const bits = BITS_PER_ENCODING[encoding];
  const floating = encoding === 'float32' || encoding === 'float64';
  const blockAlign = (channels * bits) / 8;
  const dataBytes = frames * blockAlign;
  const header = floating ? 58 : 44;
  const total = header + dataBytes + (dataBytes % 2);
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  writeFourCC(view, 0, 'RIFF');
  view.setUint32(4, total - 8, true);
  writeFourCC(view, 8, 'WAVE');
  writeFourCC(view, 12, 'fmt ');
  view.setUint32(16, floating ? 18 : 16, true);
  view.setUint16(20, floating ? 3 : 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  if (floating) {
    view.setUint16(36, 0, true);
    writeFourCC(view, 38, 'fact');
    view.setUint32(42, 4, true);
    view.setUint32(46, frames, true);
  }
  writeFourCC(view, header - 8, 'data');
  view.setUint32(header - 4, dataBytes, true);
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      writeSample(
        view,
        encoding,
        header + frame * blockAlign + (channel * bits) / 8,
        samples[channel]![frame]!,
      );
    }
  }
  return bytes;
}

/** Minimal WAVE_FORMAT_EXTENSIBLE container carrying 24-bit PCM. */
function buildExtensiblePcm24(): Uint8Array {
  const legacy = buildWav({ encoding: 'pcm24', samples: [[0.5, -0.5, 0.25]] });
  const bytes = new Uint8Array(legacy.length + 24);
  bytes.set(legacy.subarray(0, 36)); // RIFF header through wBitsPerSample
  bytes.set(legacy.subarray(36), 60); // 'data' chunk moves after the 40-byte fmt
  const view = new DataView(bytes.buffer);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 40, true); // fmt chunk payload length
  view.setUint16(20, 65534, true); // WAVE_FORMAT_EXTENSIBLE
  view.setUint16(36, 22, true); // cbSize
  view.setUint16(38, 24, true); // wValidBitsPerSample
  // KSDATAFORMAT_SUBTYPE_PCM GUID; its first uint16 is the embedded PCM tag 1.
  bytes.set([1, 0, 0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113], 44);
  return bytes;
}

function maxAbsDifference(a: Float32Array, b: Float32Array): number {
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]! - b[i]!));
  return max;
}

function assertAllFinite(buffer: AudioBuffer): void {
  for (const channel of buffer.data)
    for (const value of channel) expect(Number.isFinite(value)).toBe(true);
}

describe('WAV parse results carry the original encoding', () => {
  it('reports the canonical encoding for every supported format', () => {
    const samples = [[0.25, -0.5, 0.125, -0.0625]];
    for (const encoding of ALL_ENCODINGS) {
      const bytes = buildWav({ encoding, samples });
      const info = parseWav(bytes);
      expect(info.encoding).toBe(encoding);
      expect(info.bitsPerSample).toBe(BITS_PER_ENCODING[encoding]);
      expect(info.format).toBe(encoding.startsWith('float') ? 'float' : 'pcm');
      expect(decodeWav(bytes).encoding).toBe(encoding);
    }
  });

  it('maps WAVE_FORMAT_EXTENSIBLE PCM 24 to pcm24 after subformat unwrapping', () => {
    const bytes = buildExtensiblePcm24();
    const info = parseWav(bytes);
    expect(info.format).toBe('pcm');
    expect(info.bitsPerSample).toBe(24);
    expect(info.encoding).toBe('pcm24');
    expect(decodeWav(bytes).encoding).toBe('pcm24');
  });

  it('keeps sample rate, channel and frame metadata alongside the encoding', () => {
    const bytes = buildWav({
      encoding: 'pcm24',
      sampleRate: 44100,
      samples: [
        [0.1, 0.2, 0.3],
        [-0.1, -0.2, -0.3],
      ],
    });
    const info = parseWav(bytes);
    expect(info).toMatchObject({
      sampleRate: 44100,
      channels: 2,
      frames: 3,
      encoding: 'pcm24',
      dataOffset: 44,
    });
    const audio = decodeWav(bytes);
    expect(audio.sampleRate).toBe(44100);
    expect(audio.numChannels).toBe(2);
    expect(audio.numSamples).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(audio.getChannel(0)[i]).toBeCloseTo([0.1, 0.2, 0.3][i]!, 6);
      expect(audio.getChannel(1)[i]).toBeCloseTo([-0.1, -0.2, -0.3][i]!, 6);
    }
  });
});

describe('encodeWav defaults to the audio object recorded encoding', () => {
  it('A1: pcm24 decode -> encode() keeps 24-bit PCM and stays within one LSB', () => {
    const intended = [0.9, 0.25, -0.75, 0.123456789, -0.987654321, 0.0001, -0.0001, 0.5];
    const bytes = buildWav({ encoding: 'pcm24', samples: [intended] });
    const audio = decodeWav(bytes);
    expect(audio.encoding).toBe('pcm24');

    const exported = encodeWav(audio); // no explicit encoding: must follow provenance
    const info = parseWav(exported);
    expect(info.encoding).toBe('pcm24');
    expect(info.format).toBe('pcm');
    expect(info.bitsPerSample).toBe(24);

    const restored = decodeWav(exported);
    expect(restored.sampleRate).toBe(audio.sampleRate);
    expect(restored.numChannels).toBe(audio.numChannels);
    expect(restored.numSamples).toBe(audio.numSamples);
    const lsb = PCM_LSB.pcm24;
    for (let i = 0; i < intended.length; i++) {
      expect(Math.abs(restored.getChannel(0)[i]! - intended[i]!)).toBeLessThanOrEqual(lsb);
      expect(Math.abs(restored.getChannel(0)[i]! - audio.getChannel(0)[i]!)).toBeLessThanOrEqual(
        lsb,
      );
    }
  });

  it('A2: float32 metadata survives nearest/linear/sinc resampling and default export', () => {
    const frames = 32;
    const source = Array.from(
      { length: frames },
      (_, i) => 0.8 * Math.sin((2 * Math.PI * 4 * i) / frames),
    );
    const decoded = decodeWav(buildWav({ encoding: 'float32', samples: [source] }));

    for (const mode of ['nearest', 'linear', 'sinc'] as const) {
      const resampled = resample(decoded, 16000, mode);
      expect(resampled.encoding).toBe('float32');
      expect(resampled.sampleRate).toBe(16000);

      const exported = encodeWav(resampled);
      const info = parseWav(exported);
      expect(info.encoding).toBe('float32');
      expect(info.format).toBe('float');
      expect(info.bitsPerSample).toBe(32);
      expect(info.sampleRate).toBe(16000);

      const back = decodeWav(exported);
      expect(back.sampleRate).toBe(16000);
      assertAllFinite(back);
    }
  });

  it('keeps pcm24 provenance through every resample mode and the import->resample->export chain', () => {
    const source = Array.from({ length: 24 }, (_, i) => 0.9 * Math.sin((2 * Math.PI * 3 * i) / 24));
    const audio = decodeWav(buildWav({ encoding: 'pcm24', samples: [source] }));

    for (const mode of ['nearest', 'linear', 'sinc'] as const) {
      const resampled = resample(audio, 12000, mode);
      expect(resampled.encoding).toBe('pcm24');

      const exported = encodeWav(resampled);
      const info = parseWav(exported);
      expect(info.encoding).toBe('pcm24');
      expect(info.bitsPerSample).toBe(24);
      expect(info.sampleRate).toBe(12000);

      const back = decodeWav(exported);
      expect(back.numSamples).toBe(resampled.numSamples);
      expect(maxAbsDifference(back.getChannel(0), resampled.getChannel(0))).toBeLessThanOrEqual(
        PCM_LSB.pcm24 + 1e-12,
      );
    }
  });

  it('A3: generator-created buffers with unknown encoding fall back to pcm16', () => {
    const sine = generateSine(8000, 0.02, 440);
    expect(sine.encoding).toBeUndefined();
    const info = parseWav(encodeWav(sine));
    expect(info.encoding).toBe('pcm16');
    expect(info.bitsPerSample).toBe(16);
    expect(info.format).toBe('pcm');

    const silent = new AudioBuffer(44100, 1, 8);
    expect(silent.encoding).toBeUndefined();
    expect(parseWav(encodeWav(silent)).encoding).toBe('pcm16');
  });

  it('A4: an explicit encoding argument takes precedence over recorded provenance', () => {
    const audio = decodeWav(buildWav({ encoding: 'pcm24', samples: [[0.5, -0.5, 0.25]] }));
    expect(audio.encoding).toBe('pcm24');

    expect(parseWav(encodeWav(audio, 'float32')).encoding).toBe('float32');
    expect(parseWav(encodeWav(audio, 'float64')).encoding).toBe('float64');
    expect(parseWav(encodeWav(audio, 'pcm16')).encoding).toBe('pcm16');
    expect(parseWav(encodeWav(audio, 'pcm8')).encoding).toBe('pcm8');
    expect(parseWav(encodeWav(audio, 'pcm32')).encoding).toBe('pcm32');
    // Omitting the argument again returns to the recorded pcm24.
    expect(parseWav(encodeWav(audio)).encoding).toBe('pcm24');
  });

  it('preserves the encoding through slice and other derived operations', () => {
    const audio = decodeWav(
      buildWav({
        encoding: 'pcm24',
        samples: [
          [0.1, 0.2, 0.3, 0.4, 0.5, 0.6],
          [-0.1, -0.2, -0.3, -0.4, -0.5, -0.6],
        ],
      }),
    );

    const sliced = sliceAudio(audio, 2, 6);
    expect(sliced.encoding).toBe('pcm24');
    expect(sliced.numSamples).toBe(4);
    expect(Array.from(sliced.getChannel(0))).toEqual(
      Array.from(audio.getChannel(0).subarray(2, 6)),
    );
    expect(parseWav(encodeWav(sliced)).encoding).toBe('pcm24');

    const tail = sliceAudio(audio, 1);
    expect(tail.numSamples).toBe(5);
    expect(tail.encoding).toBe('pcm24');

    const [left, right] = splitChannels(audio);
    expect(left.encoding).toBe('pcm24');
    expect(right.encoding).toBe('pcm24');
    expect(joinChannels([left, right]).encoding).toBe('pcm24');
    expect(downmixToMono(audio).encoding).toBe('pcm24');
    expect(reverseAudio(audio).encoding).toBe('pcm24');
    expect(gainAudio(audio, 0.5).encoding).toBe('pcm24');

    // Mixed provenance cannot be represented by one encoding: concat gives up.
    const other = new AudioBuffer(8000, 2, 6, undefined, 'float32');
    const mixed = joinChannels(splitChannels(audio).concat(splitChannels(other)));
    expect(mixed.encoding).toBeUndefined();
  });
});

describe('round-trip consistency and non-finite guards', () => {
  it('round-trips every encoding via decode -> default encode -> decode within precision', () => {
    const samples = [
      0.75, -0.625, 0.123456789, -0.987654321, 0.000987654, -0.000123456, 0, 0.333333333,
    ];
    const tolerance: Record<WavEncoding, number> = {
      pcm8: PCM_LSB.pcm8,
      pcm16: PCM_LSB.pcm16,
      pcm24: PCM_LSB.pcm24,
      pcm32: PCM_LSB.pcm32,
      // Canonical storage is Float32, so both float paths are bounded by
      // float32 quantization even when the source container is float64.
      float32: 2 ** -23,
      float64: 2 ** -23,
    };

    for (const encoding of ALL_ENCODINGS) {
      const first = decodeWav(buildWav({ encoding, samples: [samples] }));
      expect(first.encoding).toBe(encoding);
      const second = decodeWav(encodeWav(first)); // default uses recorded encoding
      expect(second.encoding).toBe(encoding);
      expect(second.sampleRate).toBe(first.sampleRate);
      expect(second.numChannels).toBe(first.numChannels);
      expect(second.numSamples).toBe(first.numSamples);
      assertAllFinite(second);
      for (let i = 0; i < samples.length; i++) {
        const before = first.getChannel(0)[i]!;
        const after = second.getChannel(0)[i]!;
        expect(Math.abs(after - before)).toBeLessThanOrEqual(tolerance[encoding] + 1e-12);
      }
    }
  });

  it('A6: float64 <-> float32 conversion never produces non-finite samples', () => {
    const values = [0.1, -0.2, 0.3, -0.4, 0.5, -0.6, Math.PI / 10, 0.9999999];
    const float64Audio = decodeWav(
      buildWav({ encoding: 'float64', samples: [values], sampleRate: 44100 }),
    );
    assertAllFinite(float64Audio);

    const viaFloat64 = decodeWav(encodeWav(float64Audio)); // default: float64 provenance
    const viaFloat32 = decodeWav(encodeWav(float64Audio, 'float32')); // explicit cross format
    assertAllFinite(viaFloat64);
    assertAllFinite(viaFloat32);

    for (let i = 0; i < values.length; i++) {
      const stored = float64Audio.getChannel(0)[i]!;
      // Float32 storage -> float64 container is lossless for the stored value.
      expect(viaFloat64.getChannel(0)[i]).toBe(stored);
      expect(Math.abs(viaFloat32.getChannel(0)[i]! - stored)).toBeLessThanOrEqual(
        2 ** -23 * Math.max(1, Math.abs(stored)) + 1e-12,
      );
    }
    expect(parseWav(encodeWav(float64Audio)).encoding).toBe('float64');
    expect(parseWav(encodeWav(float64Audio, 'float32')).encoding).toBe('float32');
  });

  it('rejects non-finite float payloads while decoding instead of propagating them', () => {
    const float32Bytes = buildWav({ encoding: 'float32', samples: [[1, 2, 3]] });
    new DataView(float32Bytes.buffer).setFloat32(58 + 4, Number.POSITIVE_INFINITY, true);
    expect(() => decodeWav(float32Bytes)).toThrow(/non-finite/);

    const float64Bytes = buildWav({ encoding: 'float64', samples: [[1, 2, 3]] });
    new DataView(float64Bytes.buffer).setFloat64(58 + 8, Number.NaN, true);
    expect(() => decodeWav(float64Bytes)).toThrow(/non-finite/);
  });
});

describe('validation runs before any output byte is produced', () => {
  it('A5: unsupported encoding throws RangeError and returns no bytes', () => {
    const audio = new AudioBuffer(8000, 1, 4, [new Float32Array([0, 0.5, -0.5, 0])]);
    expect(() => encodeWav(audio, 'mp3' as unknown as WavEncoding)).toThrow(RangeError);
    expect(() => encodeWav(audio, 'wav' as unknown as WavEncoding)).toThrow(
      /Unsupported WAVE encoding/,
    );
    // Failed attempts leave no shared state; a default encode still succeeds.
    expect(parseWav(encodeWav(audio)).encoding).toBe('pcm16');
  });

  it('clips out-of-range PCM samples through the encoder instead of failing', () => {
    // The integer codecs define clip-and-quantize for the normalized domain;
    // encodeWav keeps that contract (resampling overshoot can exceed +/-1).
    const hot = new AudioBuffer(8000, 1, 2, [new Float32Array([1.5, -2])]);
    const bytes = encodeWav(hot, 'pcm16');
    expect(parseWav(bytes).encoding).toBe('pcm16');
    const clipped = decodeWav(bytes);
    expect(clipped.getChannel(0)[0]).toBe(1 - 1 / 32768);
    expect(clipped.getChannel(0)[1]).toBe(-1);

    const edge = new AudioBuffer(8000, 1, 2, [new Float32Array([1, -1])]);
    expect(() => encodeWav(edge, 'pcm16')).not.toThrow();
    expect(parseWav(encodeWav(edge, 'pcm16')).encoding).toBe('pcm16');
  });

  it('survives full-scale PCM through sinc resampling overshoot on the default export', () => {
    // Regression: a full-scale sine decoded from pcm24 and upsampled with the
    // windowed-sinc mode can overshoot slightly past +/-1; the default
    // pcm24 export must still complete (clipping the overshoot) and round-trip.
    const rate = 8000;
    const frames = 160;
    const fullScale = [
      Array.from({ length: frames }, (_, i) => Math.sin((2 * Math.PI * 500 * i) / rate)),
    ];
    const decoded = decodeWav(buildWav({ encoding: 'pcm24', samples: fullScale }));
    expect(decoded.encoding).toBe('pcm24');
    const resampled = resample(decoded, 16000, 'sinc');
    expect(resampled.encoding).toBe('pcm24');
    expect(Math.max(...resampled.getChannel(0))).toBeGreaterThan(1); // overshoot exists
    const exported = encodeWav(resampled); // no explicit encoding -> pcm24 provenance
    const info = parseWav(exported);
    expect(info.encoding).toBe('pcm24');
    expect(info.sampleRate).toBe(16000);
    const back = decodeWav(exported);
    assertAllFinite(back);
    expect(back.numSamples).toBe(resampled.numSamples);
  });

  it('throws on non-finite samples corrupted into a buffer after construction', () => {
    const nanAudio = new AudioBuffer(8000, 1, 4, [new Float32Array([0.1, 0.2, 0.3, 0.4])]);
    nanAudio.getChannel(0)[2] = Number.NaN;
    expect(() => encodeWav(nanAudio)).toThrow(RangeError);

    const infAudio = new AudioBuffer(8000, 1, 4, [new Float32Array([0.1, 0.2, 0.3, 0.4])]);
    infAudio.getChannel(0)[1] = Number.POSITIVE_INFINITY;
    expect(() => encodeWav(infAudio, 'float32')).toThrow(RangeError);
    expect(() => encodeWav(infAudio, 'float64')).toThrow(RangeError);
  });

  it('enforces the aggregate sample/channel limits on the encode path', () => {
    const overBudget = {
      sampleRate: 8000,
      numChannels: 1,
      numSamples: MAX_SAMPLES_PER_BUFFER + 1,
      getChannel: () => new Float32Array(0),
    } as unknown as AudioBuffer;
    expect(() => encodeWav(overBudget)).toThrow(RangeError);

    const tooManyChannels = {
      sampleRate: 8000,
      numChannels: 33,
      numSamples: 1,
      getChannel: () => new Float32Array(1),
    } as unknown as AudioBuffer;
    expect(() => encodeWav(tooManyChannels)).toThrow(RangeError);
  });

  it('validates encoding provenance at AudioBuffer construction', () => {
    expect(() => new AudioBuffer(8000, 1, 2, undefined, 'pcm24')).not.toThrow();
    expect(() => new AudioBuffer(8000, 1, 2, undefined, 'flac' as unknown as WavEncoding)).toThrow(
      RangeError,
    );
  });

  it('does not write a partial buffer when validation fails late in the scan', () => {
    // A non-finite sample in the final frame must still abort before the
    // output ArrayBuffer is allocated; the caller receives a throw, never bytes.
    const audio = new AudioBuffer(8000, 1, 16, [
      Float32Array.from({ length: 16 }, (_, i) => 0.1 * i),
    ]);
    audio.getChannel(0)[15] = Number.NaN;
    let produced: Uint8Array | undefined;
    try {
      produced = encodeWav(audio, 'pcm16');
    } catch (error) {
      expect(error).toBeInstanceOf(RangeError);
    }
    expect(produced).toBeUndefined();
  });
});

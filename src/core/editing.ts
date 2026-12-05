import { AudioBuffer, type AudioEncoding } from './buffer.js';
import { assertInteger, assertInRange, assertFinite } from './validation.js';

/**
 * Encoding provenance for a concatenation: preserved only when every part
 * shares the same known encoding; a mix (or unknown origins) yields
 * `undefined` so export falls back to pcm16 rather than guessing.
 */
function commonEncoding(parts: readonly AudioBuffer[]): AudioEncoding | undefined {
  let encoding: AudioEncoding | undefined;
  for (const part of parts) {
    if (part.encoding === undefined) return undefined;
    if (encoding === undefined) encoding = part.encoding;
    else if (encoding !== part.encoding) return undefined;
  }
  return encoding;
}

export function sliceAudio(audio: AudioBuffer, start: number, end = audio.numSamples): AudioBuffer {
  assertInteger(start, 'start');
  assertInteger(end, 'end');
  assertInRange(start, 0, audio.numSamples, 'start');
  assertInRange(end, start, audio.numSamples, 'end');
  return new AudioBuffer(
    audio.sampleRate,
    audio.numChannels,
    end - start,
    audio.data.map((channel) => channel.subarray(start, end)),
    audio.encoding,
  );
}
export function concatAudio(parts: readonly AudioBuffer[]): AudioBuffer {
  if (parts.length === 0) throw new RangeError('At least one audio buffer is required');
  const first = parts[0]!;
  for (const part of parts)
    if (part.sampleRate !== first.sampleRate || part.numChannels !== first.numChannels)
      throw new RangeError('Audio format mismatch');
  const total = parts.reduce((sum, part) => sum + part.numSamples, 0),
    out = new AudioBuffer(
      first.sampleRate,
      first.numChannels,
      total,
      undefined,
      commonEncoding(parts),
    );
  let offset = 0;
  for (const part of parts) {
    for (let c = 0; c < out.numChannels; c++) out.getChannel(c).set(part.getChannel(c), offset);
    offset += part.numSamples;
  }
  return out;
}
export function reverseAudio(audio: AudioBuffer): AudioBuffer {
  return new AudioBuffer(
    audio.sampleRate,
    audio.numChannels,
    audio.numSamples,
    audio.data.map((channel) => new Float32Array(channel).reverse()),
    audio.encoding,
  );
}
export function gainAudio(audio: AudioBuffer, gain: number): AudioBuffer {
  assertFinite(gain, 'gain');
  return new AudioBuffer(
    audio.sampleRate,
    audio.numChannels,
    audio.numSamples,
    audio.data.map((channel) => Float32Array.from(channel, (value) => value * gain)),
    audio.encoding,
  );
}
export function fadeAudio(
  audio: AudioBuffer,
  fadeInSamples: number,
  fadeOutSamples: number,
): AudioBuffer {
  assertInteger(fadeInSamples, 'fadeInSamples');
  assertInteger(fadeOutSamples, 'fadeOutSamples');
  assertInRange(fadeInSamples, 0, audio.numSamples, 'fadeInSamples');
  assertInRange(fadeOutSamples, 0, audio.numSamples, 'fadeOutSamples');
  const channels = audio.data.map((channel) =>
    Float32Array.from(
      channel,
      (sample, i) =>
        sample *
        Math.min(
          1,
          fadeInSamples <= 1 ? 1 : i / (fadeInSamples - 1),
          fadeOutSamples <= 1 ? 1 : (audio.numSamples - 1 - i) / (fadeOutSamples - 1),
        ),
    ),
  );
  return new AudioBuffer(
    audio.sampleRate,
    audio.numChannels,
    audio.numSamples,
    channels,
    audio.encoding,
  );
}

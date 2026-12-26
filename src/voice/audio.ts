/**
 * PCM helpers for the call: 16-bit mono samples. WhatsApp's Opus runs at
 * 48 kHz; Gemini Live hears 16 kHz and speaks 24 kHz. Pure.
 */

/** Samples in one 20 ms Opus frame at 48 kHz. */
export const FRAME_48K = 960;

export function toSamples(bytes: Buffer): Int16Array {
  const copy = Buffer.from(bytes);
  return new Int16Array(copy.buffer, copy.byteOffset, Math.floor(copy.length / 2));
}

export function toBytes(samples: Int16Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** 48 kHz → 16 kHz: the mean of each three samples (a simple low-pass). */
export function down48to16(input: Int16Array): Int16Array {
  const out = new Int16Array(Math.floor(input.length / 3));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Math.round((input[i * 3] + input[i * 3 + 1] + input[i * 3 + 2]) / 3);
  }
  return out;
}

/** 24 kHz → 48 kHz: each sample, then the midpoint to the next. */
export function up24to48(input: Int16Array, next = 0): Int16Array {
  const out = new Int16Array(input.length * 2);
  for (let i = 0; i < input.length; i += 1) {
    const after = i + 1 < input.length ? input[i + 1] : next;
    out[i * 2] = input[i];
    out[i * 2 + 1] = Math.round((input[i] + after) / 2);
  }
  return out;
}

/** Interleaved stereo → mono (the mean of both channels). */
export function toMono(stereo: Int16Array): Int16Array {
  const out = new Int16Array(Math.floor(stereo.length / 2));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Math.round((stereo[i * 2] + stereo[i * 2 + 1]) / 2);
  }
  return out;
}

/** Root-mean-square level, 0 to 1: how loud the samples are. */
export function level(samples: Int16Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length) / 32768;
}

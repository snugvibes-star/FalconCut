/**
 * Voice isolation (DSP, NOT AI stem separation).
 * Spectral-noise suppression with a learned noise floor from the first seconds.
 * Runs entirely on the decoded AudioBuffer, so the derived WAV is consumed by
 * both preview and export through the normal media/audio graph.
 *
 * Each channel is processed independently with its own noise floor. The
 * overlap-add uses true per-sample weight normalization (Σw²), including the
 * zero-padded head/tail frames, so the result has unity gain away from the
 * noise floor and no fade at either end of the clip.
 */
import { fft } from './audioAnalysis';

export interface VoiceIsolationOptions {
  /** 0..1 — how much of the estimated noise floor to remove. */
  reduction?: number;
  /** Seconds of leading audio used to estimate the stationary noise floor. */
  noiseWindow?: number;
}

const N = 1024;
const HOP = N / 2;
const BINS = N / 2 + 1;

/** Suppress one channel in place (returns a new array). */
function isolateChannel(
  input: Float32Array,
  sampleRate: number,
  window: Float32Array,
  reduction: number,
  noiseWindow: number,
): Float32Array {
  const len = input.length;
  const re = new Float32Array(N), im = new Float32Array(N), mag = new Float32Array(BINS);
  const frame = new Float32Array(N);

  // Estimate the noise floor from up to 60 leading frames, keeping one
  // magnitude column per bin and taking the 10th percentile. Storing the
  // profile contiguously avoids a filter/allocation per bin.
  const maxOff = Math.min(Math.max(0, len - N), Math.round(noiseWindow * sampleRate));
  const count = Math.min(60, Math.ceil(maxOff / HOP));
  const profile = count > 0 ? new Float32Array(count * BINS) : null;
  for (let f = 0; f < count; f++) {
    const off = f * HOP;
    for (let i = 0; i < N; i++) { re[i] = input[off + i] * window[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < BINS; k++) profile![f * BINS + k] = Math.hypot(re[k], im[k]);
  }
  const noise = new Float32Array(BINS);
  if (profile) {
    const col = new Float32Array(count);
    for (let k = 0; k < BINS; k++) {
      for (let f = 0; f < count; f++) col[f] = profile[f * BINS + k];
      col.sort();
      noise[k] = (col[Math.floor(count * 0.1)] ?? 0) * 1.15;
    }
  }

  // Zero-pad by one hop at the head and one full window at the tail so the
  // first and last samples receive a complete set of overlapping frames.
  const padded = new Float32Array(len + N + HOP);
  padded.set(input, HOP);
  const acc = new Float32Array(len);
  const weight = new Float32Array(len);
  const floor = 1 - reduction;

  for (let off = 0; off + N <= padded.length; off += HOP) {
    for (let i = 0; i < N; i++) { re[i] = padded[off + i] * window[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < BINS; k++) {
      const power = mag[k] = re[k] * re[k] + im[k] * im[k];
      const n = noise[k] * noise[k];
      const gain = Math.max(floor, power > 1e-12 ? 1 - n / power : floor);
      re[k] *= gain; im[k] *= gain;
    }
    // Inverse FFT: conjugate → forward FFT → conjugate; `re` is now N×time.
    for (let k = 0; k < N; k++) im[k] = -im[k];
    fft(re, im);
    const base = off - HOP;
    for (let k = 0; k < N; k++) {
      const oi = base + k;
      if (oi < 0 || oi >= len) continue;
      const w = window[k];
      acc[oi] += re[k] * w;
      weight[oi] += w * w;
    }
  }

  const out = new Float32Array(len);
  const invN = 1 / N;
  for (let i = 0; i < len; i++) {
    const w = weight[i];
    // Unity reconstruction: analysis and synthesis each apply the window, and
    // the unnormalized FFT pair contributes a factor N.
    out[i] = w > 1e-8 ? (acc[i] * invN) / w : input[i];
  }
  return out;
}

export function isolateVoice(buffer: AudioBuffer, options: VoiceIsolationOptions = {}): AudioBuffer {
  const reduction = Math.max(0, Math.min(0.98, options.reduction ?? 0.85));
  const noiseWindow = Math.max(0.2, Math.min(5, options.noiseWindow ?? 1.5));
  if (buffer.length < N * 2) return buffer;

  const window = new Float32Array(N);
  for (let i = 0; i < N; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

  // Preserve the source layout: stereo stays stereo (and keeps its channel
  // count), with an independent noise estimate per channel.
  const channels = Math.max(1, buffer.numberOfChannels);
  const ctx = new OfflineAudioContext(channels, buffer.length, buffer.sampleRate);
  const result = ctx.createBuffer(channels, buffer.length, buffer.sampleRate);
  for (let ch = 0; ch < channels; ch++) {
    const src = buffer.getChannelData(ch);
    const isolated = isolateChannel(src, buffer.sampleRate, window, reduction, noiseWindow);
    for (let i = 0; i < isolated.length; i++) isolated[i] = Math.max(-1, Math.min(1, isolated[i]));
    if (channels === 1) result.copyToChannel(isolated, 0);
    else result.copyToChannel(isolated, ch);
  }
  return result;
}

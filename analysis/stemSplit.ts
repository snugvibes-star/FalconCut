/**
 * Fast, deterministic vocal / instrumental split for mixed music.
 *
 * This is a DSP karaoke-style separation, not a Demucs-style ML model: it
 * extracts the centre-panned vocal band and subtracts it from the original.
 * It runs instantly, offline, and needs no download or API key. The two
 * results are real WAV assets, so preview and export use exactly the split.
 */

export interface StemOptions {
  sampleRate: number;
  /** Vocal band passed by the band-pass filter. */
  lowHz?: number;
  highHz?: number;
  /** How much of the extracted centre is removed from the instrumental. */
  removal?: number;
}

export interface StemArrays {
  vocalsL: Float32Array;
  vocalsR: Float32Array;
  instrumentalL: Float32Array;
  instrumentalR: Float32Array;
}

const clamp = (v: number) => Math.max(-1, Math.min(1, v));

function lowpassPass(input: Float32Array, sampleRate: number, cutoff: number, reverse: boolean): Float32Array {
  const out = new Float32Array(input.length);
  const dt = 1 / Math.max(1, sampleRate);
  const rc = 1 / (2 * Math.PI * Math.max(20, cutoff));
  const a = dt / (rc + dt);
  let y = input.length ? input[0] : 0;
  if (!reverse) {
    for (let i = 0; i < input.length; i++) { y += a * (input[i] - y); out[i] = y; }
  } else {
    for (let i = input.length - 1; i >= 0; i--) { y += a * (input[i] - y); out[i] = y; }
  }
  return out;
}

/** Forward + reverse filtering cancels phase shift, so the extracted vocal
 *  stays aligned with the source and subtraction actually removes it. */
function lowpass(input: Float32Array, sampleRate: number, cutoff: number): Float32Array {
  const forward = lowpassPass(input, sampleRate, cutoff, false);
  const backward = lowpassPass(forward, sampleRate, cutoff, true);
  return backward;
}

export function vocalBand(input: Float32Array, opts: StemOptions): Float32Array {
  const high = lowpass(input, opts.sampleRate, opts.lowHz ?? 180);
  const highpassed = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) highpassed[i] = input[i] - high[i];
  return lowpass(highpassed, opts.sampleRate, Math.min(opts.highHz ?? 3500, opts.sampleRate / 2 - 100));
}

/** Split a stereo (or mono duplicated to stereo) buffer into two stem pairs. */
export function splitStems(left: Float32Array, right: Float32Array | null, opts: StemOptions): StemArrays {
  const n = left.length;
  const vocalsL = new Float32Array(n), vocalsR = new Float32Array(n);
  const instrumentalL = new Float32Array(n), instrumentalR = new Float32Array(n);
  const removal = Math.max(0, Math.min(1, opts.removal ?? 0.85));
  const r = right ?? left;
  const mid = new Float32Array(n);
  for (let i = 0; i < n; i++) mid[i] = (left[i] + r[i]) * 0.5;
  const vocal = vocalBand(mid, opts);
  for (let i = 0; i < n; i++) {
    const v = clamp(vocal[i]);
    vocalsL[i] = v;
    vocalsR[i] = v;
    instrumentalL[i] = clamp(left[i] - v * removal);
    instrumentalR[i] = clamp(r[i] - v * removal);
  }
  return { vocalsL, vocalsR, instrumentalL, instrumentalR };
}

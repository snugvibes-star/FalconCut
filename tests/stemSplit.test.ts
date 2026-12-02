import { describe, it, expect } from 'vitest';
import { splitStems, vocalBand, type StemOptions } from '../analysis/stemSplit';

const SR = 48000, N = SR;
const opts: StemOptions = { sampleRate: SR, lowHz: 180, highHz: 3500, removal: 0.9 };

function tone(freq: number, amp: number): Float32Array {
  const out = new Float32Array(N);
  for (let i = 0; i < N; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  return out;
}

function energyAt(signal: Float32Array, freq: number): number {
  let re = 0, im = 0;
  for (let i = 0; i < signal.length; i++) {
    const a = (2 * Math.PI * freq * i) / SR;
    re += signal[i] * Math.cos(a);
    im += signal[i] * Math.sin(a);
  }
  return re * re + im * im;
}

describe('vocal / instrumental split', () => {
  it('passes the vocal band', () => {
    const v = vocalBand(tone(440, 0.8), opts);
    expect(energyAt(v, 440)).toBeGreaterThan(energyAt(v, 60) * 100);
  });

  it('keeps centre vocals out of the instrumental and side content in it', () => {
    const vocal = tone(440, 0.8);
    const side = tone(5000, 0.4);
    const left = new Float32Array(N), right = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      left[i] = vocal[i] + side[i];
      right[i] = vocal[i] - side[i];
    }
    const out = splitStems(left, right, opts);
    expect(energyAt(out.vocalsL, 440)).toBeGreaterThan(energyAt(out.instrumentalL, 440) * 10);
    expect(energyAt(out.instrumentalL, 5000)).toBeGreaterThan(energyAt(out.vocalsL, 5000) * 100);
  });

  it('works on mono sources and is deterministic', () => {
    const mono = tone(300, 0.5);
    const a = splitStems(mono, null, opts);
    const b = splitStems(mono, null, opts);
    expect(Array.from(a.vocalsL)).toEqual(Array.from(b.vocalsL));
    expect(Array.from(a.instrumentalL)).toEqual(Array.from(b.instrumentalL));
    expect(a.vocalsL.length).toBe(N);
  });
});

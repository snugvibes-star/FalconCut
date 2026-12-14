import { describe, it, expect, beforeAll } from 'vitest';
import { isolateVoice } from '../analysis/voiceIsolation';

/* Minimal AudioBuffer stand-ins: Node has no Web Audio, but isolateVoice only
 * needs getChannelData/copyToChannel/createBuffer from its output context. */
class FakeBuffer {
  channels: Float32Array[];
  constructor(public numberOfChannels: number, public length: number, public sampleRate: number) {
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(ch: number) { return this.channels[ch]; }
  copyToChannel(data: Float32Array, ch: number) { this.channels[ch].set(data); }
}
class FakeOfflineCtx {
  constructor(_ch: number, _len: number, public sampleRate: number) {}
  createBuffer(ch: number, len: number, sr: number) { return new FakeBuffer(ch, len, sr); }
}
beforeAll(() => { (globalThis as any).OfflineAudioContext = FakeOfflineCtx; });

const rms = (d: Float32Array) => Math.sqrt(d.reduce((s, v) => s + v * v, 0) / Math.max(1, d.length));

function sineInput(sr: number, len: number, sineAt: (i: number) => number, quietUntil = 0): AudioBuffer {
  const data = new Float32Array(len);
  for (let i = 0; i < len; i++) if (i >= quietUntil) data[i] = sineAt(i);
  return { numberOfChannels: 1, length: len, sampleRate: sr, getChannelData: () => data } as unknown as AudioBuffer;
}

describe('DSP voice isolation', () => {
  it('suppresses a stationary noise floor and keeps a louder tone', () => {
    const sr = 48000, len = sr * 2;
    const data = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const noise = Math.sin(i * 12.9898) * 0.0001 + 0.012; // quasi-random small AC + DC offset
      data[i] = (i < sr ? noise : Math.sin((2 * Math.PI * 440 * i) / sr) * 0.4 + noise);
    }
    const input = {
      numberOfChannels: 1, length: len, sampleRate: sr,
      getChannelData: () => data,
    } as unknown as AudioBuffer;
    const out = isolateVoice(input, { reduction: 0.9, noiseWindow: 0.8 });
    const outData = out.getChannelData(0);
    const noiseBefore = rms(data.subarray(0, sr / 2));
    const noiseAfter = rms(outData.subarray(0, sr / 2));
    const toneAfter = rms(outData.subarray(sr, sr + sr / 2));
    expect(noiseAfter).toBeLessThan(noiseBefore * 0.6);
    expect(toneAfter).toBeGreaterThan(0.15);
  });

  it('is deterministic (same input → same output)', () => {
    const len = 48000;
    const data = Float32Array.from({ length: len }, (_, i) => Math.sin(i * 0.7) * 0.02);
    const input = { numberOfChannels: 1, length: len, sampleRate: 48000, getChannelData: () => data } as unknown as AudioBuffer;
    const a = isolateVoice(input).getChannelData(0);
    const b = isolateVoice(input).getChannelData(0);
    expect(Array.from(a.slice(0, 200))).toEqual(Array.from(b.slice(0, 200)));
  });

  it('reconstructs a clean tone at unity gain, including the last partial frame', () => {
    const sr = 48000;
    const len = sr * 2 + 137; // deliberately not a multiple of the hop
    const input = sineInput(sr, len, (i) => Math.sin((2 * Math.PI * 440 * i) / sr) * 0.3, sr * 0.4);
    const out = isolateVoice(input, { reduction: 0.85, noiseWindow: 0.3 });
    expect(out.length).toBe(len);
    const middle = rms(out.getChannelData(0).subarray(sr, 2 * sr));
    expect(middle).toBeGreaterThan(0.2);
    expect(middle).toBeLessThan(0.23);
    // The old fixed WOLA normalization faded the tail to silence.
    const tail = rms(out.getChannelData(0).subarray(len - 2000, len));
    expect(tail).toBeGreaterThan(0.15);
  });

  it('preserves stereo and isolates each channel with its own floor', () => {
    const sr = 48000, len = sr * 2;
    const left = new Float32Array(len);
    const right = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      if (i < sr * 0.4) continue;
      left[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.3;
      right[i] = Math.sin((2 * Math.PI * 880 * i) / sr) * 0.15;
    }
    const input = {
      numberOfChannels: 2, length: len, sampleRate: sr,
      getChannelData: (ch: number) => (ch === 0 ? left : right),
    } as unknown as AudioBuffer;
    const out = isolateVoice(input, { reduction: 0.85, noiseWindow: 0.3 });
    expect(out.numberOfChannels).toBe(2);
    const l = rms(out.getChannelData(0).subarray(sr, 2 * sr));
    const r = rms(out.getChannelData(1).subarray(sr, 2 * sr));
    expect(l).toBeGreaterThan(0.2);
    expect(r).toBeGreaterThan(0.1);
    expect(r).toBeLessThan(0.12);
    // A mono downmix would make both channels identical; they must not be.
    expect(Math.abs(l - r)).toBeGreaterThan(0.05);
  });
});

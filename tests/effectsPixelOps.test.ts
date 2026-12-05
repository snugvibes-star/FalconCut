import { describe, it, expect } from 'vitest';
import { applyPixelOps, type ResolvedEffects } from '../engine/effects';

/** Snapshot tests for the CPU pixel pass. The hash pins the exact output of
 *  the hot loop so an optimization can be proven behaviour-preserving. */
function makeCanvas(w: number, h: number) {
  const out = new Uint8ClampedArray(w * h * 4);
  let seed = 0x9e3779b9;
  for (let i = 0; i < out.length; i += 4) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    out[i] = seed >>> 24;
    out[i + 1] = (seed >>> 16) & 255;
    out[i + 2] = (seed >>> 8) & 255;
    out[i + 3] = 255;
  }
  const ctx = {
    getImageData: () => ({ data: new Uint8ClampedArray(out) }),
    putImageData: (img: { data: Uint8ClampedArray }) => out.set(img.data),
  };
  return { canvas: { width: w, height: h, getContext: () => ctx } as unknown as HTMLCanvasElement, out };
}

function base(): ResolvedEffects {
  return {
    filter: '', brightness: 1, contrast: 1, saturation: 1, temperature: 0,
    grayscale: 0, sepia: 0, hue: 0, blur: 0, sharpen: 0, vignette: 0, negate: 0, normalize: 0,
    pixelate: 0, noise: 0, rgbSplit: 0, glow: 0, needsPixels: true,
  };
}

function hash(data: Uint8ClampedArray): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) { h ^= data[i]; h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function run(fx: ResolvedEffects, filterSupported = true): string {
  const { canvas, out } = makeCanvas(9, 7);
  applyPixelOps(canvas, fx, filterSupported);
  return hash(out);
}

const curve = (() => { const c = new Uint8Array(256); for (let i = 0; i < 256; i++) c[i] = Math.min(255, Math.round(i * 1.1)); return c; })();

describe('applyPixelOps output snapshot', () => {
  it('full grade stack', () => {
    const fx = base();
    Object.assign(fx, {
      brightness: 1.1, contrast: 1.2, saturation: 1.25, temperature: 0.3,
      grayscale: 0.15, sepia: 0.1, hue: 25, negate: 0.2, normalize: 0.5,
      lgg: { lift: [0.01, 0, -0.01], gamma: [1.1, 1, 0.9], gain: [1, 1.05, 1.2] },
      curves: [curve, curve, curve] as [Uint8Array, Uint8Array, Uint8Array],
      hsl: [{ center: 0, h: 10, s: 1.1, l: 0.05 }, { center: 120, h: -5, s: 0.9, l: -0.02 }],
      chroma: { color: [0, 255, 0], tolerance: 0.2, softness: 0.1, spill: 0.5 },
    });
    expect(run(fx)).toBe('d1f3796c');
  });

  it('css-filter fallback (no ctx.filter)', () => {
    const fx = base();
    Object.assign(fx, { brightness: 1.2, contrast: 0.9, saturation: 1.4, grayscale: 0.3, sepia: 0.2, hue: -40 });
    expect(run(fx, false)).toBe('5a56c6c1');
  });

  it('creative ops + sharpen', () => {
    const fx = base();
    Object.assign(fx, { temperature: -0.4, rgbSplit: 3, glow: 0.4, noise: 0.2, noiseSeed: 7, noiseFrame: 3, pixelate: 4, sharpen: 0.5 });
    expect(run(fx)).toBe('451e2389');
  });
});

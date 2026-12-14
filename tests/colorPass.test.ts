import { describe, it, expect, beforeEach } from 'vitest';
import type { ResolvedEffects } from '../engine/effects';
import { applyPixelOpsFast, gpuStatus, resetGpuState, supports } from '../engine/gl/colorPass';

function effects(over: Partial<ResolvedEffects> = {}): ResolvedEffects {
  return {
    filter: '', brightness: 1, contrast: 1, saturation: 1, temperature: 0,
    grayscale: 0, sepia: 0, hue: 0, blur: 0, sharpen: 0, vignette: 0, negate: 0,
    normalize: 0, pixelate: 0, noise: 0, rgbSplit: 0, glow: 0, needsPixels: false,
    ...over,
  };
}

function fakeCanvas(w: number, h: number, fill: number) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = fill; data[i + 1] = fill; data[i + 2] = fill; data[i + 3] = 255;
  }
  const ctx = {
    getImageData: () => ({ data, width: w, height: h }),
    putImageData: (img: { data: Uint8ClampedArray }) => data.set(img.data),
    createImageData: (cw: number, ch: number) => ({ data: new Uint8ClampedArray(cw * ch * 4), width: cw, height: ch }),
    save() {}, restore() {}, setTransform() {}, drawImage() {},
  };
  return {
    canvas: { width: w, height: h, getContext: () => ctx } as unknown as HTMLCanvasElement,
    data,
  };
}

beforeEach(() => resetGpuState());

describe('WebGL color pass gate and fallback', () => {
  it('only claims operations the shader reproduces', () => {
    expect(supports(effects({ temperature: 0.4, glow: 0.3, rgbSplit: 2 }))).toBe(true);
    expect(supports(effects({ normalize: 0.5 }))).toBe(false);
    expect(supports(effects({ sharpen: 0.5 }))).toBe(false);
    expect(supports(effects({ noise: 0.2 }))).toBe(false);
    expect(supports(effects({ pixelate: 8 }))).toBe(false);
  });

  it('falls back to the CPU without throwing when no WebGL2 canvas exists', () => {
    expect(gpuStatus().available).toBe(false);
    const { canvas, data } = fakeCanvas(4, 4, 100);
    // filterSupported=false forces the JS paths, including brightness.
    applyPixelOpsFast(canvas, effects({ brightness: 2 }), false);
    expect(data[0]).toBe(200);
    // A supported grade with filters enabled still must not escape an error.
    const second = fakeCanvas(4, 4, 100);
    applyPixelOpsFast(second.canvas, effects({ negate: 1, needsPixels: true }), true);
    expect(second.data[0]).toBe(155);
  });
});

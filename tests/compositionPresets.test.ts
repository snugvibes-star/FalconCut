import { describe, it, expect } from 'vitest';
import { pipTransform, splitTransform, PIP_SCALE } from '../src/features/compositionPresets';

describe('composition presets', () => {
  it('places a PIP fully inside the frame in each corner', () => {
    const W = 1920, H = 1080;
    const tl = pipTransform(W, H, 'tl');
    const br = pipTransform(W, H, 'br');
    expect(tl.scale).toBeCloseTo(PIP_SCALE);
    expect(tl.x).toBeLessThan(0);
    expect(tl.y).toBeLessThan(0);
    expect(br.x).toBeGreaterThan(0);
    expect(br.y).toBeGreaterThan(0);
    expect(Math.abs(tl.x)).toBeCloseTo(Math.abs(br.x));
    const halfW = (W * PIP_SCALE) / 2, halfH = (H * PIP_SCALE) / 2;
    expect(PIP_SCALE).toBeGreaterThan(0);
    expect(W / 2 + tl.x - halfW).toBeGreaterThanOrEqual(0);
    expect(H / 2 + tl.y - halfH).toBeGreaterThanOrEqual(0);
    expect(W / 2 + br.x + halfW).toBeCloseTo(W - Math.min(W, H) * 0.04, 4);
  });

  it('splits a source into two complementary, symmetric halves', () => {
    const W = 1080, H = 1920;
    const left = splitTransform(W, H, 'lr', 0);
    const right = splitTransform(W, H, 'lr', 1);
    expect(left.fit).toBe('contain');
    expect(left.transform.cropR).toBeCloseTo(0.5);
    expect(right.transform.cropL).toBeCloseTo(0.5);
    expect(left.transform.x).toBeCloseTo(-right.transform.x);
    const top = splitTransform(W, H, 'tb', 0);
    const bottom = splitTransform(W, H, 'tb', 1);
    expect(top.transform.cropB).toBeCloseTo(0.5);
    expect(bottom.transform.cropT).toBeCloseTo(0.5);
    expect(top.transform.y).toBeCloseTo(-bottom.transform.y);
  });
});

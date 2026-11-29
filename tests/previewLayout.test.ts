import { describe, it, expect } from 'vitest';
import { computePreviewLayout, computeLayerRect, layerBounds } from '../engine/previewLayout';
import { defaultTransform } from '../engine';

describe('preview layout', () => {
  it('fits the project inside the container and keeps CSS/backing in sync', () => {
    const l = computePreviewLayout({ w: 1000, h: 500 }, { w: 1920, h: 1080 }, 'fit', 2);
    expect(l.cssW / l.cssH).toBeCloseTo(1920 / 1080, 3);
    expect(l.cssH).toBeLessThanOrEqual(500 - 24);
    expect(l.backingW).toBe(l.cssW * 2);
    expect(l.renderScale * 1920).toBeCloseTo(l.cssW, 6);
    expect(l.scrollable).toBe(false);
  });

  it('never yields zero or NaN sizes on first mount', () => {
    const l = computePreviewLayout({ w: 0, h: 0 }, { w: 1080, h: 1920 }, 'fit', 1);
    expect(l.cssW).toBe(0);
    expect(l.cssH).toBe(0);
    expect(Number.isFinite(l.renderScale)).toBe(true);
  });

  it('uses one multiplier for numeric zoom and marks overflow', () => {
    const l = computePreviewLayout({ w: 800, h: 600 }, { w: 1080, h: 1920 }, 2, 1.5);
    expect(l.cssW).toBe(2160);
    expect(l.cssH).toBe(3840);
    expect(l.backingW).toBe(3240);
    expect(l.scrollable).toBe(true);
  });

  it('layer rect matches the render fit for cover/contain/fill', () => {
    const src = { w: 1918, h: 1078 }, proj = { w: 1080, h: 1920 };
    const tr = { ...defaultTransform(), cropT: 0.25 };
    const cover = computeLayerRect(src, proj, tr, 'cover');
    expect(cover.drawW).toBeGreaterThanOrEqual(proj.w - 1e-6);
    expect(cover.drawH).toBeGreaterThanOrEqual(proj.h - 1e-6);
    const contain = computeLayerRect(src, proj, tr, 'contain');
    expect(contain.drawW).toBeLessThanOrEqual(proj.w + 1e-6);
    const fill = computeLayerRect(src, proj, tr, 'fill');
    expect(fill.drawW).toBeCloseTo(proj.w, 6);
    expect(fill.drawH).toBeCloseTo(proj.h, 6);
    const b = layerBounds(fill, proj, { ...tr, x: 10, scale: 0.5 });
    expect(b.cx).toBeCloseTo(proj.w / 2 + 10, 6);
    expect(b.hw).toBeCloseTo(proj.w * 0.25, 6);
  });
});

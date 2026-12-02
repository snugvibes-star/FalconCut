import { describe, it, expect } from 'vitest';
import { resolvedMask } from '../engine/render';
import { applyActions, createProject, defaultTransform, type Clip, type Keyframe } from '../engine';
import { resolutionForShortEdge } from '../src/features/exportPresets';

const key = (path: string, time: number, value: number): Keyframe => ({
  id: `k-${path}-${time}`, path, time, value, easing: 'linear',
});

const clipWithMask = (): Clip => ({
  id: 'c', trackId: 'v', kind: 'media', start: 0, duration: 4, inPoint: 0,
  transform: defaultTransform(),
  mask: {
    shape: 'rect', x: 0.1, y: 0.1, w: 0.5, h: 0.5, feather: 0.02,
    points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }],
  },
  keyframes: [
    key('mask.x', 0, 0.1), key('mask.x', 4, 0.6),
    key('mask.feather', 0, 0.02), key('mask.feather', 4, 0.2),
    key('mask.p0.x', 0, 0.2), key('mask.p0.x', 4, 0.6),
  ],
  effects: [], fades: { in: 0, out: 0 },
} as unknown as Clip);

describe('animated masks', () => {
  it('evaluates rect geometry and feather at the clip-local time', () => {
    const c = clipWithMask();
    expect(resolvedMask(c, 0)?.x).toBeCloseTo(0.1);
    expect(resolvedMask(c, 2)?.x).toBeCloseTo(0.35);
    expect(resolvedMask(c, 4)?.x).toBeCloseTo(0.6);
    expect(resolvedMask(c, 2)?.feather).toBeCloseTo(0.11);
    expect(resolvedMask(c, 2)?.w).toBeCloseTo(0.5); // unchanged base value
  });

  it('animates individual polygon points', () => {
    const c = clipWithMask();
    expect(resolvedMask(c, 0)?.points?.[0].x).toBeCloseTo(0.2);
    expect(resolvedMask(c, 2)?.points?.[0].x).toBeCloseTo(0.4);
    expect(resolvedMask(c, 2)?.points?.[1].x).toBeCloseTo(0.8);
  });

  it('leaves unkeyframed masks untouched', () => {
    const c = clipWithMask();
    c.keyframes = [];
    expect(resolvedMask(c, 2)).toEqual(c.mask);
  });
});

describe('clip creation', () => {
  it('keeps a mask supplied on add_clip', () => {
    let p = createProject('Mask', '16:9');
    p = applyActions(p, [
      { type: 'add_media', asset: { id: 'm', name: 'a.mp4', type: 'video', duration: 4, width: 1920, height: 1080, hasAudio: false, source: 'file' } },
      {
        type: 'add_clip',
        clip: {
          trackId: p.tracks[0].id, mediaId: 'm', start: 0, duration: 4, inPoint: 0,
          mask: { shape: 'ellipse', x: 0.2, y: 0.2, w: 0.6, h: 0.6, feather: 0.05 },
        },
      },
    ]);
    expect(p.clips[0].mask?.shape).toBe('ellipse');
    expect(p.clips[0].mask?.feather).toBeCloseTo(0.05);
  });
});

describe('export resolution presets', () => {
  it('preserves aspect for landscape, portrait, square and 4:5', () => {
    expect(resolutionForShortEdge(1920, 1080, 720)).toEqual({ width: 1280, height: 720 });
    expect(resolutionForShortEdge(1080, 1920, 1080)).toEqual({ width: 1080, height: 1920 });
    expect(resolutionForShortEdge(1080, 1350, 480)).toEqual({ width: 480, height: 600 });
    const square = resolutionForShortEdge(1080, 1080, 720);
    expect(square.width).toBe(720);
    expect(square.height).toBe(720);
  });

  it('keeps all output dimensions even', () => {
    for (const [w, h] of [[1920, 1080], [1080, 1920], [1080, 1350], [1000, 700]]) {
      for (const edge of [480, 720, 1080, 2160]) {
        const r = resolutionForShortEdge(w, h, edge);
        expect(r.width % 2).toBe(0);
        expect(r.height % 2).toBe(0);
      }
    }
  });
});

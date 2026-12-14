import { describe, it, expect } from 'vitest';
import { planBakeChunks, needsBake, bakePartClip } from '../src/features/cropBake';
import { defaultTransform, type Clip, type MediaAsset } from '../engine';

const clip = (duration: number, inPoint = 0, start = 0, speed = 1): Clip => ({
  id: 'c', trackId: 'v', kind: 'media', start, duration, inPoint, speed,
  transform: { ...defaultTransform(), cropL: 0.25, cropR: 0.25 },
} as Clip);

const asset = (size: number, duration: number): MediaAsset => ({
  id: 'm', name: 'x.mp4', type: 'video', duration, size, width: 1920, height: 1080,
  hasAudio: true, source: 'file',
});

describe('crop bake chunk planning', () => {
  it('keeps a short small clip in one part', () => {
    const parts = planBakeChunks(clip(4), asset(95_000, 4));
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ start: 0, inPoint: 0, duration: 4 });
  });

  it('splits a long large video into bounded sequential parts', () => {
    const parts = planBakeChunks(clip(142.7), asset(158_934_117, 142.7));
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.length).toBeLessThanOrEqual(36); // 4 s minimum
    for (const p of parts) expect(p.duration).toBeLessThanOrEqual(30.001);
    // Parts cover the whole clip without gaps or overlaps.
    expect(parts[0].start).toBe(0);
    expect(parts[parts.length - 1].start + parts[parts.length - 1].duration).toBeCloseTo(142.7, 4);
    for (let i = 1; i < parts.length; i++) {
      expect(parts[i].start).toBeCloseTo(parts[i - 1].start + parts[i - 1].duration, 4);
      expect(parts[i].inPoint).toBeCloseTo(parts[i - 1].inPoint + parts[i - 1].duration, 4);
    }
  });

  it('maps source time through clip speed', () => {
    const parts = planBakeChunks(clip(20, 5, 3, 2), asset(500_000_000, 120));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0].inPoint).toBe(5);
    expect(parts[0].start).toBe(3);
    expect(parts[1].inPoint).toBeCloseTo(5 + parts[0].duration * 2, 4);
  });

  it('only bakes clips with a real crop', () => {
    expect(needsBake(clip(2))).toBe(true);
    const clean = clip(2);
    clean.transform = defaultTransform();
    expect(needsBake(clean)).toBe(false);
  });

  it('never splits a speed ramp or a reversed clip', () => {
    const ramped = { ...clip(40), speedPoints: [{ t: 0, speed: 1 }, { t: 20, speed: 0.5 }] };
    const rampParts = planBakeChunks(ramped, asset(500_000_000, 120));
    expect(rampParts).toHaveLength(1);
    expect(rampParts[0]).toMatchObject({ start: 0, inPoint: 0, duration: 40 });

    const reversed = { ...clip(40, 7), reversed: true };
    const revParts = planBakeChunks(reversed, asset(500_000_000, 120));
    expect(revParts).toHaveLength(1);
    expect(revParts[0]).toMatchObject({ inPoint: 7, duration: 40 });
  });
});

describe('baked part replacement', () => {
  const original = (): Clip => ({
    ...clip(12, 2, 4, 1),
    id: 'c1',
    volume: 0.5,
    muted: false,
    fades: { in: 1, out: 1 },
    effects: [{ id: 'fx1', type: 'glow', enabled: true, params: { amount: 0.3 } }],
    mask: { shape: 'ellipse', x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    blendMode: 'screen',
    groupId: 'g1',
    label: 'red',
    transitionIn: { type: 'crossfade', duration: 0.4 },
    transitionOut: { type: 'crossfade', duration: 0.4 },
    keyframes: [
      { id: 'k1', path: 'transform.opacity', time: 0, value: 0.2, easing: 'linear' },
      { id: 'k2', path: 'transform.opacity', time: 6, value: 0.6, easing: 'linear' },
      { id: 'k3', path: 'transform.opacity', time: 12, value: 1, easing: 'linear' },
    ],
  } as Clip);
  const seg = (i: number, part: number) => ({ inPoint: 2 + i * part, start: 4 + i * part, duration: part });

  it('copies the look and only keeps fades/transitions on the outer edges', () => {
    const c = original();
    const first = bakePartClip(c, seg(0, 6), 0, 2, 'm1', 6, 'part 1');
    expect(first.fit).toBe(c.fit);
    expect(first.transform).toMatchObject({
      cropL: 0, cropR: 0, cropT: 0, cropB: 0,
      x: c.transform.x, y: c.transform.y, scale: c.transform.scale, rotation: c.transform.rotation,
    });
    expect(first.effects).toBe(c.effects);
    expect(first.mask).toBe(c.mask);
    expect(first.blendMode).toBe('screen');
    expect(first.volume).toBe(0.5);
    expect(first.speed).toBe(1);
    expect(first.fades).toEqual({ in: 1, out: 0 });
    expect(first.transitionIn).toEqual(c.transitionIn);
    expect(first.transitionOut).toBeUndefined();
    expect(first.groupId).toBe('g1');

    const second = bakePartClip(c, seg(1, 6), 1, 2, 'm2', 6, 'part 2');
    expect(second.fades).toEqual({ in: 0, out: 1 });
    expect(second.transitionIn).toBeUndefined();
    expect(second.transitionOut).toEqual(c.transitionOut);
  });

  it('shifts keyframes into part-local time with exact boundary values', () => {
    const c = original();
    const first = bakePartClip(c, seg(0, 6), 0, 2, 'm1', 6, 'p1');
    const k1 = first.keyframes!.filter((k) => k.path === 'transform.opacity').sort((a, b) => a.time - b.time);
    expect(k1[0]).toMatchObject({ time: 0, value: 0.2 });
    expect(k1[k1.length - 1].time).toBeCloseTo(6, 5);
    expect(k1[k1.length - 1].value).toBeCloseTo(0.6, 5);

    const second = bakePartClip(c, seg(1, 6), 1, 2, 'm2', 6, 'p2');
    const k2 = second.keyframes!.filter((k) => k.path === 'transform.opacity').sort((a, b) => a.time - b.time);
    expect(k2[0].time).toBe(0);
    expect(k2[0].value).toBeCloseTo(0.6, 5);
    expect(k2[k2.length - 1].time).toBeCloseTo(6, 5);
    expect(k2[k2.length - 1].value).toBeCloseTo(1, 5);
    // No key from another part leaks in.
    expect(k2.every((k) => k.time >= 0 && k.time <= 6)).toBe(true);
  });
});

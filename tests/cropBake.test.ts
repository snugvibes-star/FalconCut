import { describe, it, expect } from 'vitest';
import { planBakeChunks, needsBake } from '../src/features/cropBake';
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
});

import { describe, it, expect } from 'vitest';
import { createProject, applyAction, type Clip } from '../engine';

function projectWithClips(clips: Clip[]) {
  const p = createProject('trim-anchor');
  p.media = [{ id: 'm1', name: 'm1', type: 'video', duration: 30, width: 1920, height: 1080, hasAudio: true, source: 'file' }];
  // Keep a stable `trk` video track so `normalizeClip` does not re-map an
  // unknown `'trk'` track id to a different `createProject` id.
  p.tracks = p.tracks.map((t) => (t.kind === 'video' ? { ...t, id: 'trk' } : t));
  p.clips = clips;
  return p;
}

function clip(id: string, start: number, duration: number, inPoint: number, trackId = 'trk'): Clip {
  return {
    id, trackId, mediaId: 'm1', kind: 'media', start, duration, inPoint, speed: 1,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, skewX: 0, skewY: 0, opacity: 1, cropL: 0, cropR: 0, cropT: 0, cropB: 0 },
    fit: 'cover', volume: 1, fades: { in: 0, out: 0 }, effects: [], keyframes: [], reversed: false, name: 'm1',
  } as Clip;
}

describe('insert / overwrite placement', () => {
  const trackId = 'trk';

  it('mode insert splits a spanning clip and ripples the tail', () => {
    const p = projectWithClips([clip('A', 0, 10, 0, trackId)]);
    const q = applyAction(p, {
      type: 'add_clip', mode: 'insert',
      clip: { id: 'INS', trackId, mediaId: 'm1', start: 3, duration: 2, inPoint: 0 },
    });
    const a = q.clips.find((c) => c.id === 'A')!;
    const ins = q.clips.find((c) => c.id === 'INS')!;
    const tail = q.clips.find((c) => c.id !== 'A' && c.id !== 'INS')!;
    expect(q.clips).toHaveLength(3);
    expect(a.start).toBe(0);
    expect(a.duration).toBe(3);
    expect(ins.start).toBe(3);
    expect(ins.duration).toBe(2);
    expect(tail.start).toBe(5);
    // Tail originally covered `[3,10]`; insert shifts it to `[5,12]`.
    expect(tail.duration).toBe(7);
    // No two clips overlap on the same track.
    const sorted = [...q.clips].filter((c) => c.trackId === trackId).sort((x, y) => x.start - y.start);
    for (let i = 1; i < sorted.length; i++) {
      expect(sorted[i].start).toBeGreaterThanOrEqual(sorted[i - 1].start + sorted[i - 1].duration - 1e-6);
    }
  });

  it('mode overwrite preserves the tail of a clip spanning both edges', () => {
    const p = projectWithClips([clip('A', 0, 10, 0, trackId)]);
    const q = applyAction(p, {
      type: 'add_clip', mode: 'overwrite',
      clip: { id: 'INS', trackId, mediaId: 'm1', start: 3, duration: 2, inPoint: 0 },
    });
    const a = q.clips.find((c) => c.id === 'A')!;
    const ins = q.clips.find((c) => c.id === 'INS')!;
    const tail = q.clips.find((c) => c.id !== 'A' && c.id !== 'INS')!;
    expect(q.clips).toHaveLength(3);
    expect(a.start).toBe(0);
    expect(a.duration).toBe(3);
    expect(ins.start).toBe(3);
    expect(ins.duration).toBe(2);
    expect(tail.start).toBe(5);
    expect(tail.duration).toBe(5);
    // `[5,10]` source still plays; nothing was dropped.
    expect(tail.inPoint).toBe(5);
  });
});

describe('leftward trim re-anchoring', () => {
  it('trim_clip leftward re-anchors inPoint instead of shifting picture', () => {
    const p = projectWithClips([clip('A', 5, 4, 10)]);
    const q = applyAction(p, { type: 'trim_clip', clipId: 'A', start: 3, duration: 6 });
    expect(q.clips[0].start).toBe(3);
    expect(q.clips[0].duration).toBe(6);
    expect(q.clips[0].inPoint).toBe(8);
  });

  it('ripple_trim in with negative delta re-anchors inPoint', () => {
    const p = projectWithClips([clip('A', 5, 4, 10)]);
    const q = applyAction(p, { type: 'ripple_trim', clipId: 'A', edge: 'in', delta: -1 });
    expect(q.clips[0].start).toBe(4);
    expect(q.clips[0].duration).toBe(5);
    expect(q.clips[0].inPoint).toBe(9);
  });

  it('slide_clip leftward re-anchors following clip inPoint', () => {
    const trackId = 'trk';
    const p = projectWithClips([
      clip('A', 0, 4, 0, trackId),
      clip('B', 4, 4, 20, trackId),
      clip('C', 8, 4, 30, trackId),
    ]);
    const q = applyAction(p, { type: 'slide_clip', clipId: 'B', delta: -1 });
    const b = q.clips.find((c) => c.id === 'B')!;
    const c = q.clips.find((c) => c.id === 'C')!;
    expect(b.start).toBe(3);
    expect(c.start).toBe(7);
    expect(c.duration).toBe(5);
    expect(c.inPoint).toBe(29);
  });

  it('roll_edit leftward re-anchors incoming clip inPoint', () => {
    const trackId = 'trk';
    const p = projectWithClips([
      clip('A', 0, 4, 0, trackId),
      clip('B', 4, 4, 20, trackId),
    ]);
    const q = applyAction(p, { type: 'roll_edit', clipId: 'B', edge: 'in', delta: -1 });
    const b = q.clips.find((c) => c.id === 'B')!;
    expect(q.clips.find((c) => c.id === 'A')!.duration).toBe(3);
    expect(b.start).toBe(3);
    expect(b.duration).toBe(5);
    expect(b.inPoint).toBe(19);
  });
});

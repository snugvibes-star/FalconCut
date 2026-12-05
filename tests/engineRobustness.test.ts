import { describe, it, expect } from 'vitest';
import { createProject, applyAction, type Clip } from '../engine';
import { resolvedMask } from '../engine/render';
import { drawVignette } from '../engine/effects';
import { projectSRT, projectVTT } from '../exporter/artifacts';

function baseClip(id: string, trackId: string, extra: Partial<Clip> = {}): Clip {
  return {
    id, trackId, mediaId: 'm1', kind: 'media', start: 0, duration: 4, inPoint: 0, speed: 1,
    transform: { x: 0, y: 0, scale: 1, rotation: 0, skewX: 0, skewY: 0, opacity: 1, cropL: 0, cropR: 0, cropT: 0, cropB: 0 },
    fit: 'cover', volume: 1, fades: { in: 0, out: 0 }, effects: [], keyframes: [], reversed: false, name: 'm1',
    ...extra,
  } as Clip;
}

function projectWith(clips: Clip[]) {
  const p = createProject('robust');
  p.media = [{ id: 'm1', name: 'm1', type: 'video', duration: 30, width: 1920, height: 1080, hasAudio: true, source: 'file' }];
  p.clips = clips;
  return p;
}

describe('keyframe actions', () => {
  it('clear_keyframes removes only the named path on an unlocked track', () => {
    const p = projectWith([]);
    const trackId = p.tracks.find((t) => t.kind === 'video')!.id;
    p.clips = [baseClip('A', trackId, {
      keyframes: [
        { id: 'k1', path: 'volume', time: 0.5, value: 0.5, easing: 'linear' },
        { id: 'k2', path: 'transform.x', time: 0.5, value: 10, easing: 'linear' },
      ],
    })];
    const q = applyAction(p, { type: 'clear_keyframes', clipId: 'A', path: 'volume' });
    expect(q.clips[0].keyframes.map((k) => k.id)).toEqual(['k2']);
  });

  it('clear_keyframes refuses on a layout-locked track (same as add/update/remove)', () => {
    const p0 = projectWith([]);
    const trackId = p0.tracks.find((t) => t.kind === 'video')!.id;
    p0.clips = [baseClip('A', trackId, {
      keyframes: [{ id: 'k1', path: 'volume', time: 0.5, value: 0.5, easing: 'linear' }],
    })];
    p0.tracks = p0.tracks.map((t) => (t.id === trackId ? { ...t, layoutLocked: true } : t));
    const q = applyAction(p0, { type: 'clear_keyframes', clipId: 'A', path: 'volume' });
    expect(q.clips[0].keyframes).toHaveLength(1);
    // ...but a normal clear still removes everything.
    const q2 = applyAction(p0, { type: 'clear_keyframes', clipId: 'A' });
    expect(q2.clips[0].keyframes).toHaveLength(1);
  });

  it('update_keyframe clamps time to the clip duration', () => {
    const p = projectWith([]);
    const trackId = p.tracks.find((t) => t.kind === 'video')!.id;
    p.clips = [baseClip('A', trackId, {
      duration: 2,
      keyframes: [{ id: 'k1', path: 'volume', time: 1, value: 0.5, easing: 'linear' }],
    })];
    const q = applyAction(p, { type: 'update_keyframe', clipId: 'A', keyframeId: 'k1', time: 99 });
    expect(q.clips[0].keyframes[0].time).toBe(2);
  });
});

describe('mask feather keyframes', () => {
  it('evaluates mask.feather keyframes even when the base feather is unset', () => {
    const trackId = createProject('x').tracks.find((t) => t.kind === 'video')!.id;
    const clip = baseClip('A', trackId, {
      mask: { shape: 'rect', x: 0.1, y: 0.1, w: 0.5, h: 0.5, invert: false },
      keyframes: [
        { id: 'k1', path: 'mask.feather', time: 0, value: 0.1, easing: 'linear' },
        { id: 'k2', path: 'mask.feather', time: 4, value: 0.2, easing: 'linear' },
      ],
    });
    expect(resolvedMask(clip, 2)!.feather).toBeCloseTo(0.15, 5);
  });
});

describe('set_transform sanitizing', () => {
  it('drops non-finite values and keeps the crop total below the frame', () => {
    const p = projectWith([]);
    const trackId = p.tracks.find((t) => t.kind === 'video')!.id;
    p.clips = [baseClip('A', trackId)];
    const q = applyAction(p, {
      type: 'set_transform', clipId: 'A',
      patch: { x: Number.NaN, cropL: 0.8, cropR: 0.8 } as never,
    });
    const tr = q.clips[0].transform;
    expect(tr.x).toBe(0);
    expect(tr.cropL + tr.cropR).toBeLessThanOrEqual(0.95 + 1e-9);
    expect(tr.cropL).toBeCloseTo(0.475, 5);
  });
});

describe('vignette geometry', () => {
  it('centers the gradient and fills the whole rect', () => {
    const calls: unknown[] = [];
    const ctx = {
      createRadialGradient: (...args: number[]) => { calls.push(['gradient', ...args]); return { addColorStop: () => {} }; },
      fillRect: (...args: number[]) => calls.push(['fill', ...args]),
      save: () => {}, restore: () => {}, fillStyle: '',
    } as never;
    drawVignette(ctx, 200, 100, 0.5);
    expect(calls[0]).toEqual(['gradient', 100, 50, expect.any(Number), 100, 50, expect.any(Number)]);
    expect(calls[1]).toEqual(['fill', 0, 0, 200, 100]);
  });
});

describe('subtitle export', () => {
  function captionProject(text: string) {
    const p = createProject('subs');
    const trackId = p.tracks.find((t) => t.kind === 'text')!.id;
    p.clips = [{
      ...baseClip('C', trackId, { kind: 'text', start: 1, duration: 2 }),
      text: { text, style: {} as never, role: 'caption' },
      mediaId: undefined,
    } as Clip];
    return p;
  }

  it('SRT keeps one cue when the caption contains a blank line and CR-only endings', () => {
    const srt = projectSRT(captionProject('hello\r\n\r\nworld\r again'));
    const blocks = srt.trim().split(/\n\s*\n/);
    expect(blocks).toHaveLength(1);
    expect(srt).toContain('hello\nworld\nagain');
    expect(srt).not.toContain('\r');
  });

  it('SRT skips empty captions instead of emitting a numbered empty cue', () => {
    expect(projectSRT(captionProject('   \n  '))).toBe('');
  });

  it('VTT escapes markup characters', () => {
    const vtt = projectVTT(captionProject('a < b & c > d'));
    expect(vtt).toContain('a &lt; b &amp; c &gt; d');
  });
});

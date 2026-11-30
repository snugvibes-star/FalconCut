/** Layout-lock regressions: a stacked 9:16 layout must not drift between
 *  split clips, keyframes, transitions, auto-reframe or play/pause. */
import { describe, it, expect } from 'vitest';
import { createProject, applyActions, defaultTransform, type Project } from '../engine';
import { reframe, addTransitions } from '../tools/motionTools';
import { makeContext } from '../tools/helpers';

function stackedProject(): Project {
  let p = createProject('Stacked layout', '9:16');
  p = applyActions(p, [
    { type: 'add_media', asset: { id: 'vid', name: 'screen.mp4', type: 'video', duration: 20, width: 1920, height: 1080, hasAudio: false, source: 'file' } },
    { type: 'add_track', track: { id: 'v2', kind: 'video', name: 'V2' }, index: 0 },
  ]);
  p = applyActions(p, [
    { type: 'add_clip', clip: { id: 'c1', trackId: 'v2', mediaId: 'vid', start: 0, duration: 10, inPoint: 0, fit: 'fill', transform: { ...defaultTransform(), y: -480, scale: 1.2 } } },
    { type: 'add_clip', clip: { id: 'c2', trackId: 'v2', mediaId: 'vid', start: 10, duration: 10, inPoint: 10, fit: 'contain', transform: { ...defaultTransform(), y: 480, scale: 0.6 } } },
    { type: 'add_clip', clip: { id: 'c3', trackId: p.tracks.find((t) => t.kind === 'video' && t.id !== 'v2')!.id, mediaId: 'vid', start: 0, duration: 20, inPoint: 0 } },
  ]);
  // Simulate what reframe/auto-edit leaves behind: animated pan keyframes and
  // a geometric transition at the split.
  p = applyActions(p, [
    { type: 'add_keyframe', clipId: 'c1', path: 'transform.x', time: 0, value: -40 },
    { type: 'add_keyframe', clipId: 'c2', path: 'transform.x', time: 0, value: 90 },
    { type: 'set_transition', clipId: 'c2', edge: 'in', transition: { type: 'zoom-in', duration: 0.6 } },
  ]);
  return p;
}

const mediaOn = (p: Project, trackId: string) => p.clips.filter((c) => c.trackId === trackId && c.kind === 'media');

describe('layout lock', () => {
  it('captures one transform/crop/fit and removes drift from every split', () => {
    const p0 = stackedProject();
    const p = applyActions(p0, [{ type: 'lock_layout', trackId: 'v2', locked: true, clipId: 'c1' }]);
    expect(p.tracks.find((t) => t.id === 'v2')?.layoutLocked).toBe(true);
    const clips = mediaOn(p, 'v2');
    expect(clips).toHaveLength(2);
    expect(clips[1].transform).toEqual(clips[0].transform);
    expect(clips[1].fit).toBe(clips[0].fit);
    expect(clips[0].transform.y).toBe(-480);
    expect(clips[0].fit).toBe('fill');
    for (const c of clips) {
      expect(c.keyframes.some((k) => k.path.startsWith('transform.'))).toBe(false);
      expect(c.transitionIn).toBeUndefined();
      expect(c.transitionOut).toBeUndefined();
    }
    // The other track is untouched.
    expect(mediaOn(p, p.tracks.find((t) => t.kind === 'video' && t.id !== 'v2')!.id)[0].fit).toBe('cover');
  });

  it('applies a later transform/fit edit to the whole pinned track', () => {
    const p0 = applyActions(stackedProject(), [{ type: 'lock_layout', trackId: 'v2', locked: true }]);
    const p = applyActions(p0, [
      { type: 'set_transform', clipId: 'c2', patch: { scale: 0.9, cropT: 0.1 } },
      { type: 'set_clip_props', clipId: 'c2', patch: { fit: 'contain' } },
    ]);
    for (const c of mediaOn(p, 'v2')) {
      expect(c.transform.scale).toBeCloseTo(0.9);
      expect(c.transform.cropT).toBeCloseTo(0.1);
      expect(c.fit).toBe('contain');
    }
  });

  it('refuses new keyframes and transitions while pinned', () => {
    const p0 = applyActions(stackedProject(), [{ type: 'lock_layout', trackId: 'v2', locked: true }]);
    const p = applyActions(p0, [
      { type: 'add_keyframe', clipId: 'c1', path: 'transform.x', time: 1, value: 123 },
      { type: 'set_transition', clipId: 'c2', edge: 'in', transition: { type: 'slide-left', duration: 1 } },
    ]);
    for (const c of mediaOn(p, 'v2')) {
      expect(c.keyframes.some((k) => k.path.startsWith('transform.'))).toBe(false);
      expect(c.transitionIn).toBeUndefined();
    }
  });

  it('keeps splits and newly added clips on the same layout', () => {
    const p0 = applyActions(stackedProject(), [{ type: 'lock_layout', trackId: 'v2', locked: true }]);
    const p = applyActions(p0, [
      { type: 'split_clip', clipId: 'c1', time: 4 },
      { type: 'add_clip', clip: { id: 'c4', trackId: 'v2', mediaId: 'vid', start: 20, duration: 2, inPoint: 0 } },
    ]);
    const clips = mediaOn(p, 'v2');
    expect(clips).toHaveLength(4);
    for (const c of clips) {
      expect(c.transform).toEqual(clips[0].transform);
      expect(c.fit).toBe(clips[0].fit);
    }
  });

  it('auto-reframe and auto-transitions skip pinned tracks', () => {
    const p = applyActions(stackedProject(), [{ type: 'lock_layout', trackId: 'v2', locked: true }]);
    const ctx = makeContext(p);
    const r1 = reframe(ctx, { aspect: '9:16' });
    const afterReframe = applyActions(p, r1.actions);
    expect(mediaOn(afterReframe, 'v2').every((c) => c.transform.y === -480)).toBe(true);
    expect(mediaOn(afterReframe, 'v2').every((c) => c.fit === 'fill')).toBe(true);
    const ctx2 = makeContext(afterReframe);
    const r2 = addTransitions(ctx2, { style: 'zoom-in' });
    const afterTransitions = applyActions(afterReframe, r2.actions);
    expect(mediaOn(afterTransitions, 'v2').every((c) => !c.transitionIn && !c.transitionOut)).toBe(true);
  });

  it('reframe leaves hand-tuned crops and keyframes alone', () => {
    const p = stackedProject(); // c1/c2 have custom crop, y and a pan keyframe
    const before = mediaOn(p, 'v2').map((c) => ({ fit: c.fit, tr: c.transform }));
    const r = reframe(makeContext(p), { aspect: '16:9' });
    const after = applyActions(p, r.actions);
    const now = mediaOn(after, 'v2');
    expect(now.map((c) => ({ fit: c.fit, tr: c.transform }))).toEqual(before);
    expect(r.stats?.preserved).toBeGreaterThan(0);
  });

  it('unlocking releases per-clip editing again', () => {
    const p0 = applyActions(stackedProject(), [{ type: 'lock_layout', trackId: 'v2', locked: true }]);
    const p = applyActions(p0, [
      { type: 'lock_layout', trackId: 'v2', locked: false },
      { type: 'set_transform', clipId: 'c2', patch: { scale: 2 } },
      { type: 'add_keyframe', clipId: 'c2', path: 'transform.x', time: 0, value: 55 },
    ]);
    expect(p.tracks.find((t) => t.id === 'v2')?.layoutLocked).toBe(false);
    expect(mediaOn(p, 'v2').find((c) => c.id === 'c2')?.transform.scale).toBe(2);
    expect(mediaOn(p, 'v2').find((c) => c.id === 'c2')?.keyframes.some((k) => k.path === 'transform.x')).toBe(true);
  });
});

import { describe, it, expect } from 'vitest';
import { createProject, applyActions, clipVolumeAt } from '../engine';
import type { MediaAsset, Project } from '../engine/types';
import { runTool } from '../tools/registry';

function clipFixture(): { project: Project; clipId: string } {
  let p = createProject('Alias', '16:9');
  const asset: MediaAsset = {
    id: 'vid', name: 'take.mp4', type: 'video', duration: 20,
    width: 1920, height: 1080, hasAudio: true, source: 'file',
  };
  p = applyActions(p, [
    { type: 'add_media', asset },
    { type: 'add_clip', clip: { id: 'c1', trackId: p.tracks[0].id, mediaId: 'vid', start: 0, duration: 20, inPoint: 0 } },
  ]);
  return { project: p, clipId: 'c1' };
}

function audioFixture(): Project {
  let p = createProject('Music', '16:9');
  const video: MediaAsset = { id: 'vid', name: 'picture.mp4', type: 'video', duration: 12, width: 1920, height: 1080, hasAudio: false, source: 'file' };
  const vo: MediaAsset = { id: 'vo', name: 'narration.wav', type: 'audio', duration: 8, width: 0, height: 0, hasAudio: true, source: 'file' };
  const music: MediaAsset = { id: 'mus', name: 'bed.wav', type: 'audio', duration: 4, width: 0, height: 0, hasAudio: true, source: 'file' };
  return applyActions(p, [
    { type: 'add_media', asset: video },
    { type: 'add_media', asset: vo },
    { type: 'add_media', asset: music },
    { type: 'add_clip', clip: { id: 'picture', trackId: p.tracks[0].id, mediaId: 'vid', start: 0, duration: 12, inPoint: 0 } },
    { type: 'add_clip', clip: { id: 'narration', trackId: p.tracks[2].id, mediaId: 'vo', start: 0, duration: 5, inPoint: 0, volume: 1 } },
  ]);
}

describe('snake_case tool parameters reach camelCase implementations', () => {
  it('adds, configures and removes an effect via clip_id/effect_type', async () => {
    const { project, clipId } = clipFixture();
    const added = await runTool(project, 'add_effect', {
      clip_id: clipId, type: 'glow', params: { amount: 0.7, custom_key: 2 }, enabled: true,
    });
    expect(added.actions[0]).toMatchObject({ type: 'add_effect', clipId });
    const afterAdd = applyActions(project, added.actions);
    const effect = afterAdd.clips[0].effects[0];
    expect(effect.type).toBe('glow');
    expect(effect.params.amount).toBe(0.7);
    // Nested payload keys are data, not parameter names: never rewritten.
    expect(effect.params.custom_key).toBe(2);
    expect((effect.params as Record<string, unknown>).customKey).toBeUndefined();

    const configured = await runTool(afterAdd, 'configure_effect', {
      clip_id: clipId, effect_type: 'glow', params: { amount: 0.2 }, enabled: false,
    });
    expect(configured.actions[0]).toMatchObject({ type: 'set_effect', clipId });
    const afterConfigure = applyActions(afterAdd, configured.actions);
    expect(afterConfigure.clips[0].effects[0].enabled).toBe(false);
    expect(afterConfigure.clips[0].effects[0].params.amount).toBe(0.2);

    const removed = await runTool(afterConfigure, 'remove_effect', { clip_id: clipId, effect_type: 'glow' });
    expect(removed.actions[0]).toMatchObject({ type: 'remove_effect', clipId });
    expect(applyActions(afterConfigure, removed.actions).clips[0].effects).toHaveLength(0);
  });

  it('applies a mask, speed ramp and transition with snake_case ids', async () => {
    const { project, clipId } = clipFixture();
    const mask = await runTool(project, 'apply_mask', {
      clip_id: clipId, shape: 'ellipse', x: 0.1, y: 0.2, width: 0.5, height: 0.4, feather: 0.1,
    });
    expect(mask.actions[0]).toMatchObject({ type: 'set_clip_props', clipId });
    const masked = applyActions(project, mask.actions);
    expect(masked.clips[0].mask).toMatchObject({ shape: 'ellipse', x: 0.1, y: 0.2, w: 0.5, h: 0.4 });

    const ramp = await runTool(masked, 'speed_ramp', {
      clip_id: clipId, points: '[{"time":0,"speed":1},{"time":2,"speed":0.4}]',
    });
    expect(ramp.actions[0]).toMatchObject({ type: 'set_speed_ramp', clipId });
    const ramped = applyActions(masked, ramp.actions);
    expect(ramped.clips[0].speedPoints).toHaveLength(2);

    const transition = await runTool(ramped, 'set_clip_transition', {
      clip_id: clipId, edge: 'in', type: 'crossfade', duration: 0.5,
    });
    expect(transition.actions[0]).toMatchObject({ type: 'set_transition', clipId });
    expect(applyActions(ramped, transition.actions).clips[0].transitionIn).toMatchObject({ type: 'crossfade' });
  });

  it('never lets a snake_case alias override an explicit camelCase value', async () => {
    const { project, clipId } = clipFixture();
    const r = await runTool(project, 'apply_mask', {
      clip_id: 'stale-id', clipId, shape: 'rect',
    });
    expect(r.actions[0]).toMatchObject({ type: 'set_clip_props', clipId });
  });
});

describe('add_music never destroys dialogue', () => {
  it('uses its own Music track and replaces only its previous music bed', async () => {
    const p = audioFixture();
    const first = await runTool(p, 'add_music', {});
    const added = first.actions.filter((a) => a.type === 'remove_clip').map((a) => (a as { clipId: string }).clipId);
    expect(added).not.toContain('narration');
    const afterFirst = applyActions(p, first.actions);
    expect(afterFirst.clips.some((c) => c.id === 'narration')).toBe(true);
    const musicTrack = afterFirst.tracks.find((t) => t.name.toLowerCase() === 'music');
    expect(musicTrack?.kind).toBe('audio');
    const bedClips = afterFirst.clips.filter((c) => c.trackId === musicTrack!.id);
    expect(bedClips.length).toBe(3); // 4 s asset looped across a 12 s timeline
    expect(bedClips.every((c) => c.name === 'Music bed')).toBe(true);

    const second = await runTool(afterFirst, 'add_music', { mediaId: 'mus' });
    expect(second.actions.some((a) => a.type === 'add_track')).toBe(false);
    const removedIds = second.actions.filter((a) => a.type === 'remove_clip').map((a) => (a as { clipId: string }).clipId);
    expect(removedIds).not.toContain('narration');
    expect(removedIds.sort()).toEqual(bedClips.map((c) => c.id).sort());
    const afterSecond = applyActions(afterFirst, second.actions);
    expect(afterSecond.clips.find((c) => c.id === 'narration')?.volume).toBe(1);
    expect(afterSecond.clips.filter((c) => c.trackId === musicTrack!.id)).toHaveLength(3);
    expect(afterSecond.tracks.filter((t) => t.name.toLowerCase() === 'music')).toHaveLength(1);
  });
});

describe('hard clip mute', () => {
  it('stays silent even when volume keyframes raise the gain', () => {
    const { project, clipId } = clipFixture();
    const withKeys = applyActions(project, [
      { type: 'add_keyframe', clipId, path: 'volume', time: 0, value: 0.2 },
      { type: 'add_keyframe', clipId, path: 'volume', time: 5, value: 1.5 },
    ]);
    const muted = applyActions(withKeys, [{ type: 'set_clip_props', clipId, patch: { muted: true } }]);
    const clip = muted.clips[0];
    expect(clipVolumeAt(clip, 0)).toBe(0);
    expect(clipVolumeAt(clip, 5)).toBe(0);
    const unmuted = applyActions(muted, [{ type: 'set_clip_props', clipId, patch: { muted: false } }]);
    expect(clipVolumeAt(unmuted.clips[0], 5)).toBeGreaterThan(1);
  });
});

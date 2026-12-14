import { describe, it, expect } from 'vitest';
import { createProject, applyActions } from '../engine';
import type { MediaAsset, Project } from '../engine/types';
import { runTool } from '../tools/registry';

function fixture(): Project {
  let p = createProject('Look', '16:9');
  const asset: MediaAsset = {
    id: 'vid', name: 'take.mp4', type: 'video', duration: 20,
    width: 1920, height: 1080, hasAudio: true, source: 'file',
  };
  p = applyActions(p, [
    { type: 'add_media', asset },
    { type: 'add_clip', clip: { id: 'c1', trackId: p.tracks[0].id, mediaId: 'vid', start: 0, duration: 20, inPoint: 0 } },
  ]);
  return p;
}

describe('set_clip_look input hygiene', () => {
  it('ignores non-finite opacity instead of emitting a NaN action', async () => {
    const r = await runTool(fixture(), 'set_clip_look', {
      clip_id: 'c1', opacity: Number.NaN, blend_mode: 'screen',
    });
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]).toMatchObject({ type: 'set_clip_props', patch: { blendMode: 'screen' } });
    expect(r.summary).not.toContain('NaN');
    expect(JSON.stringify(r.actions)).not.toContain('NaN');
  });

  it('clamps fades to the clip length and the valid range', async () => {
    const r = await runTool(fixture(), 'set_clip_look', {
      clip_id: 'c1', fade_in: -5, fade_out: 999,
    });
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]).toMatchObject({ type: 'set_fades', fadeIn: 0, fadeOut: 10 });
  });

  it('still applies a real opacity and label', async () => {
    const r = await runTool(fixture(), 'set_clip_look', {
      clip_id: 'c1', opacity: 0.4, label: 'amber',
    });
    expect(r.actions[0]).toMatchObject({ type: 'set_transform', patch: { opacity: 0.4 } });
    expect(r.actions[1]).toMatchObject({ type: 'set_clip_props', patch: { label: 'amber' } });
    expect(r.summary).toContain('opacity 40%');
  });

  it('reports nothing to change for an empty request', async () => {
    const r = await runTool(fixture(), 'set_clip_look', { clip_id: 'c1' });
    expect(r.actions).toHaveLength(0);
    expect(r.summary).toContain('Nothing to change');
  });
});

describe('apply_color_preset', () => {
  it('reports an unknown look instead of silently applying Natural', async () => {
    const r = await runTool(fixture(), 'apply_color_preset', { name: 'not-a-look' });
    expect(r.actions).toHaveLength(0);
    expect(r.summary).toContain('Unknown color look');
    expect(r.summary).toContain('natural');
  });

  it('replaces the grade but keeps a separately chosen vignette', async () => {
    let p = fixture();
    p = applyActions(p, [
      { type: 'add_effect', clipId: 'c1', effect: { type: 'vignette', params: { amount: 0.2 } } },
      { type: 'add_effect', clipId: 'c1', effect: { type: 'color', params: { brightness: 1.3 } } },
    ]);
    const r = await runTool(p, 'apply_color_preset', { name: 'warm' });
    const removes = r.actions.filter((a) => a.type === 'remove_effect');
    expect(removes).toHaveLength(1);
    expect(r.actions.some((a) => a.type === 'add_effect' && a.effect.type === 'vignette')).toBe(false);
    expect(r.actions.some((a) => a.type === 'add_effect' && a.effect.type === 'color')).toBe(true);
  });

  it('adds a vignette for the cinematic look only when none exists', async () => {
    const r = await runTool(fixture(), 'apply_color_preset', { name: 'cinematic' });
    expect(r.actions.filter((a) => a.type === 'add_effect' && a.effect.type === 'vignette')).toHaveLength(1);
    let p = fixture();
    p = applyActions(p, [{ type: 'add_effect', clipId: 'c1', effect: { type: 'vignette', params: { amount: 0.2 } } }]);
    const again = await runTool(p, 'apply_color_preset', { name: 'cinematic' });
    expect(again.actions.some((a) => a.type === 'add_effect' && a.effect.type === 'vignette')).toBe(false);
  });
});

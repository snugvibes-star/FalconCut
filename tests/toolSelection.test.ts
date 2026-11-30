import { describe, it, expect } from 'vitest';
import { createProject, applyActions, defaultTransform } from '../engine';
import { makeContext } from '../tools/helpers';
import { duplicateClipTool, reverseClipTool, cropRegion } from '../tools/regionTools';

function project() {
  let p = createProject('Selection', '16:9');
  p = applyActions(p, [
    { type: 'add_media', asset: { id: 'm', name: 'a.mp4', type: 'video', duration: 10, width: 1920, height: 1080, hasAudio: false, source: 'file' } },
    { type: 'add_clip', clip: { id: 'c1', trackId: p.tracks[0].id, mediaId: 'm', start: 0, duration: 8, inPoint: 0, transform: defaultTransform() } },
  ]);
  return p;
}

describe('clip tools use the human selection', () => {
  it('duplicates, reverses and crops the selected clip without an explicit id', () => {
    const p = project();
    const ctx = makeContext(p, undefined, undefined, ['c1']);
    expect(duplicateClipTool(ctx, { clip_id: '' }).actions).toHaveLength(1);
    expect(reverseClipTool(ctx, { clip_id: '' }).actions).toHaveLength(1);
    const crop = cropRegion(ctx, { clip_id: '', x: 0.25, y: 0, width: 0.5, height: 0.5 });
    expect(crop.actions).toHaveLength(1);
    expect((crop.actions[0] as { patch: Record<string, number> }).patch.cropL).toBeCloseTo(0.25);
  });

  it('still explains what to do when nothing is selected', () => {
    const r = duplicateClipTool(makeContext(project()), { clip_id: '' });
    expect(r.actions).toHaveLength(0);
    expect(r.summary).toMatch(/Select a clip/);
  });
});

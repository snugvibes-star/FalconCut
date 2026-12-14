import { describe, it, expect } from 'vitest';
import { applyActions, createProject } from '../engine';
import type { MediaAsset, Project } from '../engine/types';
import { projectHasPictureAt } from '../exporter/validate';

function fixture(): { project: Project; ids: { video: string; audio: string; text: string; videoTrack: string } } {
  let p = createProject('Validation', '16:9');
  const video: MediaAsset = {
    id: 'vid', name: 'picture.mp4', type: 'video', duration: 20,
    width: 1920, height: 1080, hasAudio: true, source: 'file',
  };
  const audio: MediaAsset = {
    id: 'aud', name: 'music.wav', type: 'audio', duration: 20,
    width: 0, height: 0, hasAudio: true, source: 'file',
  };
  const videoTrack = p.tracks[0].id;
  const textTrack = p.tracks.find((t) => t.kind === 'text')!.id;
  p = applyActions(p, [
    { type: 'add_media', asset: video },
    { type: 'add_media', asset: audio },
    // Video starts at 5 s; audio alone covers 0-5 s.
    { type: 'add_clip', clip: { id: 'v', trackId: videoTrack, mediaId: 'vid', start: 5, duration: 5, inPoint: 0 } },
    { type: 'add_clip', clip: { id: 'a', trackId: videoTrack, mediaId: 'aud', start: 0, duration: 5, inPoint: 0 } },
    { type: 'add_text', trackId: textTrack, start: 12, duration: 2, text: 'Lower third' },
  ]);
  return { project: p, ids: { video: 'v', audio: 'a', text: p.clips.find((c) => c.kind === 'text')!.id, videoTrack } };
}

describe('export validation: which timeline moments have picture', () => {
  it('does not mistake an audio-only clip for picture', () => {
    const { project } = fixture();
    expect(projectHasPictureAt(project, 1)).toBe(false);
  });

  it('finds video and text at their real times', () => {
    const { project } = fixture();
    expect(projectHasPictureAt(project, 6)).toBe(true);
    expect(projectHasPictureAt(project, 12.5)).toBe(true);
    expect(projectHasPictureAt(project, 3)).toBe(false);
  });

  it('ignores hidden video tracks', () => {
    const { project, ids } = fixture();
    const hidden = applyActions(project, [
      { type: 'set_track', trackId: ids.videoTrack, patch: { muted: true, hidden: true } },
    ]);
    expect(projectHasPictureAt(hidden, 6)).toBe(false);
    // Text lives on its own, still-visible track.
    expect(projectHasPictureAt(hidden, 12.5)).toBe(true);
  });
});

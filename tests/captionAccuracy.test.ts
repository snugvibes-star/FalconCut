/** Caption accuracy regressions: chunk-boundary word loss, speed-changed
 * source→timeline word timing, and one-step caption retiming. */
import { describe, it, expect } from 'vitest';
import { produce } from 'immer';
import {
  createProject, applyActions,
  type CaptionWord, type Clip, type MediaAnalysis, type MediaAsset, type Project, type TranscriptWord,
} from '../engine';
import { makeContext } from '../tools/helpers';
import { addCaptions, captionSpeedOf, retimeCaption } from '../tools/captionTools';
import { mergeTranscriptWords, wordsFromAsr } from '../analysis/transcript';

const W = (word: string, start: number, end: number): TranscriptWord => ({ word, start, end });

function captionedProject(): Project {
  let p = createProject('Caption accuracy', '16:9');
  const video: MediaAsset = {
    id: 'vid', name: 'talk.mp4', type: 'video', duration: 30, width: 1920, height: 1080,
    hasAudio: true, source: 'file',
  };
  p = applyActions(p, [
    { type: 'add_media', asset: video },
    { type: 'add_clip', clip: { trackId: p.tracks[0].id, mediaId: 'vid', start: 0, duration: 28, inPoint: 0 } },
  ]);
  const words: TranscriptWord[] = [
    W('hello', 0.2, 0.6), W('world', 0.7, 1.1),
    W('and', 1.2, 1.4), W('welcome', 1.5, 2.2),
  ];
  const analysis: MediaAnalysis = {
    mediaId: 'vid', duration: 30,
    transcript: {
      segments: [{ start: 0.2, end: 2.2, text: 'hello world and welcome', words }],
      words, model: 'test', complete: true,
    },
    silences: [], fillers: [], retakes: [], scenes: [], faces: [], faceMethod: 'none',
    loudness: [], integratedLoudness: -26, truePeak: 0.5, speechRatio: 0.4, isMusic: false,
    beats: [], bpm: 0, emphasis: [], keywords: [], analyzedAt: Date.now(), flags: [],
  };
  return produce(p, (d) => { d.analysis = { byMedia: { vid: analysis }, settings: { silenceThresholdDb: -38, silenceMinMs: 600 }, storyboard: '', updatedAt: Date.now() }; });
}

describe('no words lost at chunk boundaries', () => {
  it('dedupes the overlap by timestamp + text but keeps distinct words that start inside it', () => {
    // Window 1 covers 0–30, window 2 covers 28–58. "recog" is a fragment
    // truncated by window 1; "really" starts at 29.88, before the old
    // acceptedUntil - 0.1 cut-off, so the old merge silently dropped it.
    const merged = mergeTranscriptWords([
      {
        offset: 0, windowSec: 30, last: false,
        words: [W('we', 28.0, 28.3), W('go', 28.4, 28.7), W('recog', 29.4, 30.0)],
      },
      {
        offset: 28, windowSec: 30, last: false,
        words: [W('recognition', 1.2, 1.6), W('really', 1.88, 2.3), W('fast', 2.5, 2.8)],
      },
    ]);
    expect(merged.map((w) => w.word)).toEqual(['we', 'go', 'recognition', 'really', 'fast']);
    // The full word from the later window wins over the truncated fragment.
    expect(merged[2].start).toBeCloseTo(29.2, 3);
    expect(merged[2].end).toBeCloseTo(29.6, 3);
    expect(merged[3].start).toBeCloseTo(29.88, 3);
    expect(merged[4].end).toBeCloseTo(30.8, 3);
  });

  it('works on synthetic worker ASR results (wordsFromAsr output)', () => {
    const first = wordsFromAsr({ chunks: [{ text: 'recog', timestamp: [29.4, 30] }] }, 30, false, 'word');
    const second = wordsFromAsr({ chunks: [
      { text: 'recognition', timestamp: [1.2, 1.6] },
      { text: 'really', timestamp: [1.88, 2.3] },
    ] }, 30, false, 'word');
    const merged = mergeTranscriptWords([
      { words: first, offset: 0, windowSec: 30 },
      { words: second, offset: 28, windowSec: 30 },
    ]);
    expect(merged.map((w) => w.word)).toEqual(['recognition', 'really']);
  });

  it('keeps repeated words that are genuinely separate in time', () => {
    const merged = mergeTranscriptWords([
      { offset: 0, words: [W('no', 1.0, 1.3), W('no', 1.5, 1.8)] },
    ]);
    expect(merged.map((w) => w.word)).toEqual(['no', 'no']);
  });
});

describe('caption timing', () => {
  it('maps word timing exactly for a speed-changed media clip', () => {
    let p = captionedProject();
    // Consumes source 4–14s at 2× → timeline 2–7s.
    p = applyActions(p, [{ type: 'remove_clip', clipId: p.clips[0].id }]);
    p = applyActions(p, [{
      type: 'add_clip',
      clip: { trackId: p.tracks[0].id, mediaId: 'vid', start: 2, duration: 5, inPoint: 4, speed: 2 },
    }]);
    p = produce(p, (d) => {
      const src = d.analysis!.byMedia.vid.transcript!.words;
      src.splice(0, src.length,
        W('hello', 4.5, 5.0), W('world', 5.1, 5.8), W('again', 6.0, 7.0));
      d.analysis!.byMedia.vid.transcript!.segments = [
        { start: 4.5, end: 7, text: 'hello world again', words: d.analysis!.byMedia.vid.transcript!.words },
      ];
    });

    const result = addCaptions(makeContext(p), { style: 'clean', density: 'relaxed' });
    expect(result.actions.length).toBeGreaterThan(0);
    const next = applyActions(p, result.actions);
    const caption = next.clips.find((c) => c.kind === 'text')!;
    expect(caption).toBeTruthy();
    // buildCues pads cue start by 0.04s (readability) before mapping: (4.46-4)/2 + 2.
    expect(caption.start).toBeCloseTo(2.23, 3);
    const words: CaptionWord[] = caption.text!.words ?? [];
    expect(words.length).toBe(3);
    expect(words[0].start).toBeCloseTo(0.02, 3);
    expect(words[0].end).toBeCloseTo(0.27, 3); // 0.5s of source at 2×
    expect(words[1].start).toBeCloseTo(0.32, 3);
    expect(words[2].end).toBeCloseTo(1.27, 3); // (7 - 4.46) / 2
    expect(caption.duration).toBeCloseTo(1.33, 3);
  });

  it('keeps tail keyframes and fades aligned when speeding a caption up', () => {
    let p = captionedProject();
    p = applyActions(p, [
      { type: 'add_track', track: { id: 'txt', kind: 'text', name: 'Captions' } },
      { type: 'add_text', trackId: 'txt', start: 0, duration: 2, text: 'hello', role: 'caption' },
    ]);
    const clip: Clip = p.clips.find((c) => c.kind === 'text')!;
    p = applyActions(p, [
      { type: 'add_keyframe', clipId: clip.id, path: 'transform.opacity', time: 1.8, value: 0 },
      { type: 'set_fades', clipId: clip.id, fadeIn: 0.2, fadeOut: 0.2 },
    ]);
    const kf = p.clips.find((c) => c.id === clip.id)!.keyframes[0];
    const faster = applyActions(p, retimeCaption(p.clips.find((c) => c.id === clip.id)!, 2, 2));
    const fc: Clip = faster.clips.find((c) => c.id === clip.id)!;
    expect(fc.duration).toBeCloseTo(1, 4);
    expect(fc.keyframes.find((k) => k.id === kf.id)?.time).toBeCloseTo(0.9, 4);
    expect(fc.fades.in).toBeCloseTo(0.1, 4);
  });

  it('retimes words + duration in one undo step and round-trips back', () => {
    let p = captionedProject();
    p = applyActions(p, [
      { type: 'add_track', track: { id: 'txt', kind: 'text', name: 'Captions' } },
      {
        type: 'add_text', trackId: 'txt', start: 0, duration: 2, text: 'hello world', role: 'caption',
        words: [{ w: 'hello', start: 0.2, end: 0.8 }, { w: 'world', start: 0.9, end: 1.8 }],
      },
    ]);
    const clip: Clip = p.clips.find((c) => c.kind === 'text')!;
    const actions = retimeCaption(clip, 2, 2);
    expect(actions.map((a) => a.type)).toEqual(['set_text', 'trim_clip', 'set_text_style']);
    const faster = applyActions(p, actions);
    const fc: Clip = faster.clips.find((c) => c.id === clip.id)!;
    expect(fc.duration).toBeCloseTo(1, 4);
    expect(fc.text!.words![0].start).toBeCloseTo(0.1, 4);
    expect(fc.text!.words![1].end).toBeCloseTo(0.9, 4);
    expect(captionSpeedOf(fc)).toBe(2);
    // Preview/export read these same fields — there is no separate speed layer.
    expect(captionSpeedOf(p.clips.find((c) => c.id === clip.id))).toBe(1);

    const restored = applyActions(faster, retimeCaption(fc, 0.5, 1));
    const rc: Clip = restored.clips.find((c) => c.id === clip.id)!;
    expect(rc.duration).toBeCloseTo(2, 4);
    expect(rc.text!.words![0].start).toBeCloseTo(0.2, 4);
    expect(captionSpeedOf(rc)).toBe(1);
  });
});

import { describe, it, expect, beforeAll } from 'vitest';
import {
  createProject, applyActions, renderFrame, consumedSource,
  type Action, type MediaAsset, type Project, type Clip,
} from '../engine';

/* Seeded fuzzer: hammers the action engine with human-plausible edits AND
 * deliberately malformed values (NaN, Infinity, negative, huge, stale ids),
 * then checks structural invariants. A thrown action or a corrupted document
 * is a real bug for AI/tool input, which can be malformed. */

let seed = 0x1234abcd;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000);
const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)];
const chance = (p: number) => rnd() < p;
const edge = (scale = 5) => chance(0.18)
  ? pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100, 0, 1e9])
  : pick([0, 0.04, 0.5, 1, 2, scale, -1, rnd() * scale]);

const MEDIA: MediaAsset = {
  id: 'm1', name: 'm1', type: 'video', duration: 30, width: 1920, height: 1080, hasAudio: true, source: 'file',
};

function base(): Project {
  const p = createProject('fuzz', '16:9');
  p.media = [MEDIA];
  p.clips = [];
  return p;
}

function anyTrack(p: Project) { return pick(p.tracks); }
function anyClip(p: Project): Clip | undefined { return p.clips.length ? pick(p.clips) : undefined; }

function genAction(p: Project): Action {
  const clip = anyClip(p);
  const cid = clip?.id ?? 'missing';
  const trk = anyTrack(p);
  const kind = pick([
    'add_clip', 'remove_clip', 'split_clip', 'trim_clip', 'slip_clip', 'slide_clip', 'roll_edit',
    'rate_stretch', 'ripple_trim', 'move_clip', 'set_speed', 'set_speed_ramp', 'set_transform',
    'set_clip_props', 'set_fades', 'add_effect', 'set_effect', 'add_keyframe', 'update_keyframe',
    'clear_keyframes', 'add_text', 'set_text', 'set_text_style', 'add_motif', 'add_drawing',
    'set_transition', 'ripple_delete_range', 'insert_gap', 'lift_range', 'group_clips',
    'add_track', 'remove_track', 'set_track', 'move_track', 'lock_layout', 'add_marker',
  ] as const);
  switch (kind) {
    case 'add_clip':
      return { type: kind, trackId: undefined as never, clip: {
        trackId: trk.id, mediaId: chance(0.9) ? 'm1' : 'gone', start: Math.max(0, edge(40)),
        duration: edge(10), inPoint: edge(10), speed: edge(2),
      }, mode: pick(['snap', 'overwrite', 'insert']), ripple: chance(0.2) } as Action;
    case 'remove_clip':
      return { type: kind, clipId: cid, ripple: chance(0.5) };
    case 'split_clip':
      return { type: kind, clipId: cid, time: edge(40) };
    case 'trim_clip':
      return { type: kind, clipId: cid, start: chance(0.7) ? edge(40) : undefined, duration: chance(0.7) ? edge(10) : undefined, inPoint: chance(0.3) ? edge(10) : undefined };
    case 'slip_clip':
    case 'slide_clip':
      return { type: kind, clipId: cid, delta: edge(5) };
    case 'roll_edit':
      return { type: kind, clipId: cid, edge: pick(['in', 'out']), delta: edge(3) };
    case 'rate_stretch':
      return { type: kind, clipId: cid, duration: edge(10) };
    case 'ripple_trim':
      return { type: kind, clipId: cid, edge: pick(['in', 'out']), delta: edge(4) };
    case 'move_clip':
      return { type: kind, clipId: cid, start: Math.max(0, edge(40)), trackId: chance(0.4) ? trk.id : undefined, mode: chance(0.5) ? pick(['snap', 'overwrite', 'insert']) : undefined };
    case 'set_speed':
      return { type: kind, clipId: cid, speed: edge(4) };
    case 'set_speed_ramp':
      return { type: kind, clipId: cid, points: chance(0.8) ? [{ t: 0, speed: edge(3) }, { t: edge(4), speed: edge(3) }] : [] };
    case 'set_transform':
      return { type: kind, clipId: cid, patch: {
        x: edge(100), y: edge(100), scale: edge(2), rotation: edge(360),
        opacity: edge(1), cropL: edge(1), cropR: edge(1), cropT: edge(1), cropB: edge(1),
        skewX: edge(45), skewY: edge(45),
      } };
    case 'set_clip_props':
      return { type: kind, clipId: cid, patch: pick([
        { volume: edge(2) }, { fit: pick(['cover', 'contain', 'fill']) }, { reversed: chance(0.5) },
        { mask: chance(0.5) ? { shape: 'rect', x: 0.1, y: 0.1, w: 0.5, h: 0.5, invert: false } : undefined },
        { locked: chance(0.5) }, { groupId: chance(0.5) ? 'g1' : undefined },
        { blendMode: pick(['normal', 'multiply', 'screen'] as const) },
      ]) };
    case 'set_fades':
      return { type: kind, clipId: cid, fadeIn: edge(3), fadeOut: edge(3) };
    case 'add_effect':
      return { type: kind, clipId: cid, effect: { type: pick(['color', 'blur', 'vignette', 'chromaKey', 'noise', 'glow'] as const), enabled: true, params: { brightness: edge(2), amount: edge(2), tolerance: edge(1) } } };
    case 'set_effect': {
      const fx = clip?.effects[0];
      return { type: kind, clipId: cid, effectId: fx?.id ?? 'nofx', params: { brightness: edge(2) }, enabled: chance(0.5) };
    }
    case 'add_keyframe':
      return { type: kind, clipId: cid, path: pick(['transform.x', 'transform.scale', 'volume', 'mask.feather', 'effects.zz.amount']), time: edge(5), value: edge(10) };
    case 'update_keyframe':
      return { type: kind, clipId: cid, keyframeId: clip?.keyframes[0]?.id ?? 'nokf', time: edge(8), value: edge(5) };
    case 'clear_keyframes':
      return { type: kind, clipId: cid, path: chance(0.5) ? 'volume' : undefined };
    case 'add_text':
      return { type: kind, trackId: chance(0.5) ? trk.id : undefined, start: Math.max(0, edge(20)), duration: edge(5), text: pick(['hello world', '', 'a\n\nb']), role: 'caption' };
    case 'set_text':
      return { type: kind, clipId: cid, text: pick(['new text', '', 'x y z']), words: chance(0.3) ? [] : undefined };
    case 'set_text_style':
      return { type: kind, clipId: cid, patch: { fontSize: edge(0.2), uppercase: chance(0.5), x: edge(1), y: edge(1) } };
    case 'add_motif':
      return { type: kind, trackId: trk.id, start: Math.max(0, edge(20)), duration: edge(5), motif: { type: 'shape', params: { shape: 'rect', w: 0.3, h: 0.2 } } };
    case 'add_drawing':
      return { type: kind, trackId: trk.id, start: Math.max(0, edge(20)), duration: edge(5), strokes: [{ tool: 'brush', color: '#fff', size: 4, opacity: 1, points: [[0.1, 0.1], [0.2, 0.2]] }] };
    case 'set_transition':
      return { type: kind, clipId: cid, edge: pick(['in', 'out']), transition: chance(0.8) ? { type: pick(['crossfade', 'dip-black', 'wipe-left', 'blend-screen'] as const), duration: edge(2), intensity: edge(1) } : undefined };
    case 'ripple_delete_range':
      return { type: kind, start: Math.max(0, edge(20)), end: Math.max(0, edge(20)), shiftMarkers: chance(0.5) };
    case 'insert_gap':
      return { type: kind, time: Math.max(0, edge(20)), duration: edge(3) };
    case 'lift_range':
      return { type: kind, start: Math.max(0, edge(20)), end: Math.max(0, edge(20)) };
    case 'group_clips':
      return { type: kind, clipIds: p.clips.slice(0, 3).map((c) => c.id) };
    case 'add_track':
      return { type: kind, track: { kind: pick(['video', 'audio', 'text'] as const) } };
    case 'remove_track':
      return { type: kind, trackId: trk.id };
    case 'set_track':
      return { type: kind, trackId: trk.id, patch: { muted: chance(0.5), locked: chance(0.3), layoutLocked: chance(0.3), volume: edge(2) } };
    case 'move_track':
      return { type: kind, trackId: trk.id, toIndex: Math.floor(edge(5)) };
    case 'lock_layout':
      return { type: kind, trackId: trk.id, locked: chance(0.5), clipId: clip?.id };
    case 'add_marker':
      return { type: kind, marker: { time: Math.max(0, edge(20)), label: 'm' } };
  }
}

function violations(p: Project, step: number, action: Action): string[] {
  const out: string[] = [];
  const bad = (msg: string) => out.push(`step ${step} ${action.type}: ${msg}`);
  const finite = (v: number, name: string, id: string) => { if (!Number.isFinite(v)) bad(`${name}=${v} on ${id}`); };
  if (!Number.isFinite(p.settings.width) || p.settings.width <= 0) bad(`settings.width=${p.settings.width}`);
  const trackIds = new Set(p.tracks.map((t) => t.id));
  for (const c of p.clips) {
    finite(c.start, 'start', c.id); finite(c.duration, 'duration', c.id);
    finite(c.inPoint, 'inPoint', c.id); finite(c.speed, 'speed', c.id);
    if (c.start < 0) bad(`negative start ${c.start} on ${c.id}`);
    if (c.duration < 0) bad(`negative duration ${c.duration} on ${c.id}`);
    if (c.inPoint < -1e-6) bad(`negative inPoint ${c.inPoint} on ${c.id}`);
    if (c.speed < 0.09 || c.speed > 8.01) bad(`speed out of range ${c.speed} on ${c.id}`);
    if (!trackIds.has(c.trackId)) bad(`orphan track ${c.trackId} on ${c.id}`);
    const t = c.transform;
    for (const [k, v] of Object.entries(t)) finite(v as number, `transform.${k}`, c.id);
    if (t.cropL < -1e-6 || t.cropR < -1e-6 || t.cropT < -1e-6 || t.cropB < -1e-6) bad(`negative crop on ${c.id}`);
    if (t.cropL + t.cropR > 1.001) bad(`crop horizontal ${t.cropL + t.cropR} on ${c.id}`);
    if (t.cropT + t.cropB > 1.001) bad(`crop vertical ${t.cropT + t.cropB} on ${c.id}`);
    if (!Number.isFinite(c.fades.in) || c.fades.in < -1e-6) bad(`fade in ${c.fades.in} on ${c.id}`);
    if (!Number.isFinite(c.fades.out) || c.fades.out < -1e-6) bad(`fade out ${c.fades.out} on ${c.id}`);
    if (c.fades.in > c.duration / 2 + 1e-6) bad(`fade in ${c.fades.in} > duration/2 (${c.duration}) on ${c.id}`);
    if (c.fades.out > c.duration / 2 + 1e-6) bad(`fade out ${c.fades.out} > duration/2 (${c.duration}) on ${c.id}`);
    if (c.kind === 'media') {
      const asset = p.media.find((m) => m.id === c.mediaId);
      if (asset && asset.type !== 'image') {
        if (c.inPoint > asset.duration + 0.05) bad(`inPoint past source ${c.inPoint} > ${asset.duration} on ${c.id}`);
        // A speed ramp may deliberately map past the end (the player holds the
        // last frame), so only constant-speed clips must fit inside the source.
        if (!c.speedPoints?.length) {
          const endSource = c.inPoint + Math.max(0, consumedSource(c));
          if (endSource > asset.duration + 0.05) bad(`source overrun ${endSource} > ${asset.duration} on ${c.id} (in=${c.inPoint} dur=${c.duration} speed=${c.speed} reversed=${c.reversed})`);
        }
      }
    }
    for (const pt of c.speedPoints ?? []) {
      if (!Number.isFinite(pt.t) || pt.t < -1e-6 || pt.t > c.duration + 1e-6) bad(`speed point t ${pt.t} outside 0..${c.duration} on ${c.id}`);
      if (!Number.isFinite(pt.speed)) bad(`speed point speed ${pt.speed} on ${c.id}`);
    }
    for (const k of c.keyframes) {
      if (!Number.isFinite(k.time)) bad(`keyframe time ${k.time} on ${c.id}`);
      if (k.time < -1e-6 || k.time > c.duration + 1e-6) bad(`keyframe time ${k.time} outside 0..${c.duration} on ${c.id}`);
      if (!Number.isFinite(k.value)) bad(`keyframe value ${k.value} on ${c.id}`);
    }
  }
  // Media clips may not overlap on one track (they would invisibly stack).
  for (const t of p.tracks) {
    const media = p.clips.filter((c) => c.trackId === t.id && c.kind === 'media').sort((a, b) => a.start - b.start);
    for (let i = 1; i < media.length; i++) {
      if (media[i].start < media[i - 1].start + media[i - 1].duration - 1e-4) {
        bad(`overlap on ${t.id}: ${media[i - 1].id}[${media[i - 1].start},${media[i - 1].start + media[i - 1].duration}] vs ${media[i].id}[${media[i].start},${media[i].start + media[i].duration}]`);
      }
    }
  }
  return out;
}

function fakeCtx() {
  const grad = { addColorStop() {} };
  return {
    canvas: { width: 320, height: 180 },
    globalAlpha: 1, globalCompositeOperation: 'source-over', fillStyle: '', strokeStyle: '', font: '', textAlign: '', textBaseline: '',
    lineWidth: 1, lineJoin: '', lineCap: '', shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
    filter: 'none', letterSpacing: '0em',
    save() {}, restore() {}, setTransform() {}, scale() {}, translate() {}, rotate() {}, transform() {},
    fillRect() {}, clearRect() {}, strokeRect() {}, beginPath() {}, closePath() {}, rect() {}, clip() {},
    arc() {}, arcTo() {}, ellipse() {}, moveTo() {}, lineTo() {}, fill() {}, stroke() {},
    drawImage() {}, createLinearGradient: () => grad, createRadialGradient: () => grad,
    measureText: (s: string) => ({ width: s.length * 12 }), fillText() {}, strokeText() {},
    setLineDash() {},
    getImageData: (_x: number, _y: number, iw: number, ih: number) => ({ data: new Uint8ClampedArray(iw * ih * 4), width: iw, height: ih }),
    putImageData() {},
  } as never;
}

beforeAll(() => {
  class FakeOffscreen {
    width: number; height: number; ctx: unknown;
    constructor(w: number, h: number) { this.width = w; this.height = h; this.ctx = fakeCtx(); }
    getContext() { return this.ctx; }
  }
  (globalThis as Record<string, unknown>).OffscreenCanvas = FakeOffscreen;
});

describe('action engine fuzz', () => {
  it('never throws or corrupts the project on random and malformed edits', () => {
    const findings: string[] = [];
    for (const s of [0x1234abcd, 0xdeadbeef, 0x0badf00d, 0x5eed, 0xc0ffee, 0xfeedface]) {
      seed = s;
      let p = base();
      for (let step = 0; step < 400; step++) {
        // Mostly single edits; sometimes a batch generated against the same
        // pre-state, exactly like a tool/AI commit (later actions may target
        // clips an earlier action already changed).
        const batch = step % 5 === 0
          ? Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => genAction(p))
          : [genAction(p)];
        const label = batch.map((a) => a.type).join('+');
        try {
          p = applyActions(p, batch);
        } catch (e) {
          findings.push(`seed ${s.toString(16)} step ${step} ${label} THREW: ${(e as Error).message} :: ${JSON.stringify(batch).slice(0, 300)}`);
          continue;
        }
        findings.push(...violations(p, step, batch[0]).map((f) => `seed ${s.toString(16)} ${f} [${label}]`));
        if (step % 25 === 0) {
          const times = [0, p.clips[0]?.start ?? 0, p.clips[0] ? p.clips[0].start + p.clips[0].duration : 0, rnd() * 20];
          for (const t of times) {
            try { renderFrame(p, t, fakeCtx(), null); }
            catch (e) { findings.push(`seed ${s.toString(16)} step ${step} RENDER THREW at t=${t} after ${label}: ${(e as Error).message}`); }
          }
        }
        if (findings.length > 25) break;
      }
      if (findings.length > 25) break;
    }
    expect(findings.slice(0, 25)).toEqual([]);
  });
});

/**
 * Every edit in FalconCut is one of these small action objects.
 * Humans (UI) and AI (tools) both go through applyActions().
 * A list of actions applied together becomes ONE undo step.
 * The ACTION_SCHEMA export below is written for AI models to read.
 */
import { produce } from 'immer';
import {
  Clip, Effect, Keyframe, Lut, Marker, MediaAsset, MediaAnalysis, Project, Rule, SpeedPoint, StylePack, Tack, Track,
  Transform, Transition, TextData, MotifData, DrawingStroke, TrackData, defaultTransform, defaultTextStyle,
  consumedSource, detUid, enterDeterministicIds, exitDeterministicIds, forwardSourceTime, getMedia, speedAtLocal, speedPointsOf, sourceTimeOf,
} from './types';

/** Placement semantics for drops: nearest free gap (legacy), replace under
 * the clip (Kdenlive Overwrite), or ripple later clips (Kdenlive Insert). */
export type PlacementMode = 'snap' | 'overwrite' | 'insert';

export type Action =
  | { type: 'add_media'; asset: MediaAsset }
  | { type: 'add_lut'; lut: Lut }
  | { type: 'remove_lut'; lutId: string }
  | { type: 'remove_media'; mediaId: string }
  /** Attach a new source blob/metadata to an asset that is still referenced by
   *  clips (offline media after a JSON restore, or a moved file). */
  | { type: 'relink_media'; mediaId: string; patch: Partial<Pick<MediaAsset, 'blobKey' | 'size' | 'mime' | 'duration' | 'width' | 'height' | 'hasAudio' | 'audioTracks'>> }
  | { type: 'add_track'; track: Partial<Track> & { kind: Track['kind'] }; index?: number }
  | { type: 'remove_track'; trackId: string }
  | { type: 'set_track'; trackId: string; patch: Partial<Pick<Track, 'name' | 'locked' | 'muted' | 'hidden' | 'solo' | 'soloMode' | 'volume' | 'height' | 'layoutLocked'>> }
  | { type: 'move_track'; trackId: string; toIndex: number }
  /** Pin one fixed transform/crop/fit to EVERY media clip on a track and
   *  remove the animated geometry that makes a stacked layout drift. */
  | { type: 'lock_layout'; trackId: string; locked: boolean; clipId?: string }
  | { type: 'add_clip'; clip: Partial<Clip> & { trackId: string; start: number; duration: number }; ripple?: boolean; mode?: PlacementMode; /** unique seed so repeated copies never collide on the same generated id */ nonce?: string }
  | { type: 'remove_clip'; clipId: string; ripple?: boolean }
  | { type: 'split_clip'; clipId: string; time: number }
  | { type: 'trim_clip'; clipId: string; start?: number; duration?: number; inPoint?: number }
  /** Slip: slide the SOURCE window inside a clip without moving the clip. */
  | { type: 'slip_clip'; clipId: string; delta: number }
  /** Slide: move a clip in time while the clips on both sides absorb the change. */
  | { type: 'slide_clip'; clipId: string; delta: number }
  /** Roll: move the single shared cut at one edge of a clip, extending one
   *  neighbour and trimming the other, so the sequence length is unchanged. */
  | { type: 'roll_edit'; clipId: string; edge: 'in' | 'out'; delta: number }
  /** Re-time a clip to a target duration by changing its speed. */
  | { type: 'rate_stretch'; clipId: string; duration: number }
  /** Trim one edge. 'out' ripples every later clip on the track by the same
   *  amount; 'in' keeps the clip's end pinned (a plain in-point trim). */
  | { type: 'ripple_trim'; clipId: string; edge: 'in' | 'out'; delta: number }
  | { type: 'move_clip'; clipId: string; start?: number; trackId?: string; mode?: PlacementMode }
  | { type: 'set_speed'; clipId: string; speed: number }
  | { type: 'set_speed_ramp'; clipId: string; points: SpeedPoint[] }
  | { type: 'set_transform'; clipId: string; patch: Partial<Transform> }
  | { type: 'set_clip_props'; clipId: string; patch: Partial<Pick<Clip, 'volume' | 'muted' | 'fit' | 'label' | 'name' | 'locked' | 'groupId' | 'blendMode' | 'reversed' | 'preservePitch' | 'mask' | 'audioTrackId'>> }
  | { type: 'set_fades'; clipId: string; fadeIn?: number; fadeOut?: number }
  | { type: 'add_effect'; clipId: string; effect: Partial<Effect> & { type: Effect['type'] } }
  | { type: 'remove_effect'; clipId: string; effectId: string }
  | { type: 'set_effect'; clipId: string; effectId: string; params?: Record<string, number | string | boolean>; enabled?: boolean }
  | { type: 'move_effect'; clipId: string; effectId: string; direction: -1 | 1 }
  | { type: 'set_tracking'; clipId: string; tracking?: TrackData }
  | { type: 'add_keyframe'; clipId: string; path: string; time: number; value: number; easing?: Keyframe['easing'] }
  | { type: 'update_keyframe'; clipId: string; keyframeId: string; time?: number; value?: number; easing?: Keyframe['easing'] }
  | { type: 'remove_keyframe'; clipId: string; keyframeId: string }
  | { type: 'clear_keyframes'; clipId: string; path?: string }
  | { type: 'add_text'; trackId?: string; start: number; duration: number; text: string; style?: Partial<TextData['style']>; words?: TextData['words']; role?: TextData['role']; source?: TextData['source']; preset?: TextData['style']['preset'] }
  | { type: 'set_text'; clipId: string; text?: string; words?: TextData['words'] }
  | { type: 'set_text_style'; clipId: string; patch: Partial<TextData['style']> }
  | { type: 'add_motif'; trackId?: string; start: number; duration: number; motif: MotifData }
  | { type: 'set_motif'; clipId: string; params: Record<string, number | string> }
  | { type: 'add_drawing'; trackId?: string; start: number; duration: number; strokes: DrawingStroke[]; id?: string }
  | { type: 'set_drawing'; clipId: string; strokes: DrawingStroke[] }
  | { type: 'set_transition'; clipId: string; edge: 'in' | 'out'; transition?: Transition }
  | { type: 'ripple_delete_range'; start: number; end: number; trackIds?: string[]; shiftMarkers?: boolean }
  | { type: 'lift_range'; start: number; end: number; trackIds?: string[] }
  | { type: 'insert_gap'; time: number; duration: number; trackIds?: string[] }
  | { type: 'group_clips'; clipIds: string[] }
  | { type: 'ungroup'; groupId: string }
  | { type: 'add_marker'; marker: Partial<Marker> & { time: number; label: string } }
  | { type: 'update_marker'; markerId: string; patch: Partial<Pick<Marker, 'time' | 'label' | 'color' | 'kind'>> }
  | { type: 'remove_marker'; markerId: string }
  | { type: 'add_tack'; tack: Partial<Tack> & { time: number; text: string } }
  | { type: 'reply_tack'; tackId: string; author: 'user' | 'ai'; text: string }
  | { type: 'resolve_tack'; tackId: string; resolved: boolean }
  | { type: 'remove_tack'; tackId: string }
  | { type: 'set_transcript'; mediaId: string; transcript: MediaAnalysis['transcript'] }
  | { type: 'set_settings'; patch: Partial<Project['settings']> }
  | { type: 'set_style_pack'; packId: string }
  | { type: 'upsert_pack'; pack: StylePack }
  | { type: 'add_rule'; rule: Partial<Rule> & { text: string; kind: Rule['kind'] } }
  | { type: 'set_rule'; ruleId: string; patch: Partial<Rule> }
  | { type: 'remove_rule'; ruleId: string }
  | { type: 'rename_project'; name: string };

/** Plain-English schema for AI models. Keep descriptions short and concrete. */
export const ACTION_SCHEMA: Record<Action['type'], string> = {
  add_media: 'Register an imported media file (video/audio/image) in the project. Params: asset object.',
  add_lut: 'Register an imported color LUT (.cube). Params: lut object.',
  remove_lut: 'Delete a LUT and every effect that references it. Params: lutId.',
  remove_media: 'Remove a media asset and every clip that uses it. Params: mediaId.',
  relink_media: 'Reconnect an existing media asset to a source file: patch blobKey, size, mime, duration, width, height, hasAudio or audioTracks. Clips are kept.',
  add_track: 'Add a timeline track. kind: video | audio | text. Higher video tracks draw on top.',
  remove_track: 'Delete a track and all clips on it.',
  set_track: 'Change track name/locked/muted/hidden/layoutLocked.',
  move_track: 'Move a track up or down in the track order.',
  lock_layout: 'Pin one fixed position/scale/crop/fit to every media clip on a track. locked=true captures the reference clip (or the clipId you pass) and clears transform keyframes and transitions so playback can never change the layout. locked=false releases the pin.',
  add_clip: 'Place media on a track. start/duration are timeline seconds, inPoint is where to start inside the source file. ripple: true inserts instead of overwriting (following clips shift right).',
  remove_clip: 'Delete a clip. ripple=true also closes the gap on its track.',
  split_clip: 'Cut one clip into two at a timeline time. Both halves keep playing the same source.',
  trim_clip: 'Change a clip start/duration/inPoint. Trimming the left edge moves inPoint to keep the picture stable.',
  slip_clip: 'Slip: shift the footage inside a clip without moving the clip on the timeline. delta in seconds (+ forward in the source, - backward). Stops at the source start/end.',
  slide_clip: 'Slide: move a clip earlier/later while the neighbouring clips absorb the change, so the track stays gapless. delta in seconds.',
  roll_edit: 'Roll: move one shared cut. edge "in" moves the cut between the previous clip and this one; edge "out" moves the cut between this clip and the next. One clip gets longer and the other shorter by the same amount. delta in seconds.',
  rate_stretch: 'Re-time a clip to a target duration in seconds by changing its playback speed (0.1x..8x), so the cut keeps the same in/out frames.',
  ripple_trim: 'Trim one edge and close the gap. edge "out" changes the clip duration and ripples every later clip on the track by the same amount; edge "in" trims the head and keeps the clip end pinned. delta in seconds (+ longer, - shorter).',
  move_clip: 'Move a clip to a new timeline start or another track.',
  set_speed: 'Change playback speed (0.25..4). Duration adjusts automatically; pitch is preserved on export. Clears any speed ramp.',
  set_speed_ramp: 'Time remap: piecewise-linear speed curve. points = [{t, speed}] with t in clip-local seconds, speed 0.1..8. Video is truly remapped; audio under a ramp plays at the ramp average speed. Media clips only.',
  set_transform: 'Set position x/y (px from center), scale (1=fit), rotation (deg), opacity (0..1), crop fractions.',
  set_clip_props: 'Set volume (linear gain), fit mode, color label, name, lock, group, blendMode (normal/multiply/screen/overlay/darken/lighten/color-dodge/color-burn/hard-light/soft-light/difference/exclusion/hue/saturation/color/luminosity), reversed (play the source backward), audioTrackId (select one audio language track from the media; omit to use the file default).',
  set_fades: 'Audio+video fade in/out seconds. Tiny 0.015s fades at cuts prevent audio pops.',
  add_effect: 'Add an effect: color, blur, sharpen, vignette, chromaKey, eq, gate, deess, denoise.',
  remove_effect: 'Remove an effect by id.',
  set_effect: 'Update effect params or enable/disable it.',
  move_effect: 'Move an effect one step up/down in the stacking order. Params: clipId, effectId, direction (-1 or 1).',
  set_tracking: 'Store the single-point patch track (seed + source-time samples) on a media clip. Omit tracking to clear it. This is provenance; the animation lives as transform.x/y keyframes on the target clip.',
  add_keyframe: 'Animate a property. path like transform.scale or volume. time is clip-local seconds.',
  update_keyframe: 'Move or edit an existing keyframe. Params: clipId, keyframeId, time?, value?, easing?.',
  remove_keyframe: 'Delete one keyframe.',
  clear_keyframes: 'Remove all keyframes of a clip (optionally only one path).',
  add_text: 'Add a text/caption clip. preset: clean | karaoke | bold-keywords | word-pop. words[] enables karaoke timing.',
  set_text: 'Change text content or word timings of a text clip.',
  set_text_style: 'Change font size (fraction of height), colors, position x/y (0..1), outline, animation.',
  add_motif: 'Add a parameterized motion graphic: title-reveal, lower-third, bar-chart, ring-progress, count-up, burst.',
  set_motif: 'Update motif parameters (text, colors, values, speed...).',
  add_drawing: 'Add an editable drawing overlay layer (brush/pen/highlighter/eraser/line/arrow/rect/rect-round/ellipse/polygon/sticker). strokes = DrawingStroke[] in project pixels; sticker strokes carry char (emoji) and size.',
  set_drawing: 'Replace the strokes of an existing drawing clip (add, erase or reshape strokes in one undo step).',
  set_transition: 'Set transition at clip edge. Omit transition to remove. Types: crossfade, dip-black, dip-white, wipe-left, slide-left, zoom-in, plus blend transitions blend-multiply, blend-screen, blend-overlay, blend-soft-light, blend-hard-light, blend-difference, blend-exclusion, blend-lighten, blend-darken, blend-color-dodge, blend-color-burn, blend-hue, blend-saturation, blend-color, blend-luminosity.',
  lift_range: 'Lift a timeline zone: remove the clips inside it and leave a gap. Use for Kdenlive Z / CapCut lift.',
  ripple_delete_range: 'Delete a time range and close the gap. Affects given tracks (default all) and shifts markers/tacks.',
  insert_gap: 'Insert empty time at a position, pushing later clips right.',
  group_clips: 'Group clips so they move/select together.',
  ungroup: 'Break a clip group so clips move independently again.',
  add_marker: 'Add a timeline marker (kind: user, scene, broll, beat, chapter, retake).',
  update_marker: 'Edit an existing marker: patch any of time, label, color, kind. Params: markerId, patch.',
  remove_marker: 'Delete a timeline marker by its id.',
  add_tack: 'Leave a note pinned to a moment (and optionally a clip) for the human or AI.',
  reply_tack: 'Reply to a tack as the user or the AI.',
  resolve_tack: 'Mark a tack resolved or reopen it.',
  remove_tack: 'Delete a tack and all of its replies.',
  set_transcript: 'Store a local transcription result for a media asset so caption tools can use it. Params: mediaId, transcript.',
  set_settings: 'Change width/height/fps/aspect/background.',
  set_style_pack: 'Switch the active style pack (editing taste preset).',
  upsert_pack: 'Create or update a custom style pack.',
  add_rule: 'Save a permanent editing rule from plain words (e.g. captions always yellow).',
  set_rule: 'Edit or enable/disable a rule.',
  remove_rule: 'Delete a saved editing rule permanently.',
  rename_project: 'Rename the project.',
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** Keep a finite number, else fall back. `??` does not catch NaN/Infinity. */
const finiteOr = (v: number | undefined, fallback: number) => (Number.isFinite(v) ? (v as number) : fallback);

/** Clamp a transform patch onto a base: drop non-finite fields and keep at
 *  least 5% of the frame. Shared by set_transform and add_clip so a malformed
 *  AI/tool action can never make a clip invisible or NaN. */
function sanitizeTransform(patch: Partial<Transform> | undefined, base: Transform = defaultTransform()): Transform {
  const out: Transform = { ...base };
  if (patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (typeof v === 'number' && Number.isFinite(v)) (out as unknown as Record<string, number>)[k] = v;
    }
  }
  for (const k of ['cropL', 'cropR', 'cropT', 'cropB'] as const) out[k] = clamp(out[k], 0, 1);
  const fitCrop = (a: 'cropL' | 'cropT', b: 'cropR' | 'cropB') => {
    const excess = out[a] + out[b] - 0.95;
    if (excess <= 0) return;
    out[a] = Math.max(0, out[a] - excess / 2);
    out[b] = Math.max(0, out[b] - excess / 2);
  };
  fitCrop('cropL', 'cropR');
  fitCrop('cropT', 'cropB');
  return out;
}

/** Apply overwrite/insert placement after a clip has been added or moved.
 * 'snap' (the legacy default) leaves the gap-clamping in normalizeClip alone. */
function placeClip(p: Project, c: Clip, mode?: PlacementMode): void {
  if (!mode || mode === 'snap') return;
  const end = c.start + c.duration;
  if (mode === 'insert') {
    // Real insert semantics: a clip spanning the insertion point is split
    // there first, then the tail plus every later clip on this track shift
    // right by the inserted duration. Without the split, two clips overlap on
    // one track and the later one swallows clicks in preview.
    const insertStart = c.start;
    const insertDuration = c.duration;
    for (const o of [...p.clips]) {
      if (o.id === c.id || o.trackId !== c.trackId) continue;
      const oe = o.start + o.duration;
      if (o.start < insertStart - 1e-6 && oe > insertStart + 1e-6) {
        const next = applyAction(p as Project, { type: 'split_clip', clipId: o.id, time: insertStart });
        p.clips = next.clips;
      }
    }
    for (const o of p.clips) {
      if (o.id === c.id || o.trackId !== c.trackId) continue;
      if (o.start >= insertStart - 1e-6) o.start += insertDuration;
    }
    return;
  }
  for (const o of [...p.clips]) {
    if (o.id === c.id || o.trackId !== c.trackId) continue;
    const originalEnd = o.start + o.duration;
    if (originalEnd <= c.start + 1e-6 || o.start >= end - 1e-6) continue;
    // A clip spanning BOTH edges must not lose its tail. Split at `end`
    // first, keep the left part trimmed to `c.start`, and preserve the right
    // part `[end, originalEnd]`. The previous `o.start < c.start` branch
    // truncated at `c.start` and discarded `end..originalEnd`.
    if (o.start < c.start - 1e-6 && originalEnd > end + 1e-6) {
      const next = applyAction(p as Project, { type: 'split_clip', clipId: o.id, time: end });
      p.clips = next.clips;
      const left = p.clips.find((x) => x.id === o.id);
      if (left) {
        left.duration = Math.max(0.04, c.start - left.start);
        left.transitionOut = undefined;
        left.fades.out = 0;
        left.keyframes = left.keyframes.filter((k) => k.time <= left.duration + 1e-6);
        if (left.speedPoints) left.speedPoints = splitSpeedPoints(left, left.duration).left;
      }
      continue;
    }
    const oe = o.start + o.duration;
    if (o.start >= c.start - 1e-6 && oe <= end + 1e-6) {
      p.clips = p.clips.filter((x) => x.id !== o.id);
    } else if (o.start < c.start) {
      // Tail trim: clamp everything that is expressed in clip-local time.
      o.duration = Math.max(0.04, c.start - o.start);
      o.keyframes = o.keyframes.filter((k) => k.time <= o.duration + 1e-6);
      o.fades.in = Math.min(o.fades.in, o.duration / 2);
      o.fades.out = Math.min(o.fades.out, o.duration / 2);
      if (o.speedPoints) o.speedPoints = o.speedPoints.filter((pt) => pt.t <= o.duration + 1e-6);
      if (o.text?.words) o.text.words = o.text.words.filter((w) => w.start < o.duration);
    } else {
      // Head trim: re-anchor the source and shift clip-local times by `cut`.
      const cut = end - o.start;
      const ramp = o.speedPoints ? splitSpeedPoints(o, cut).right : undefined;
      if (o.kind === 'media' && !o.reversed) {
        const oMedia = getMedia(p, o.mediaId);
        o.inPoint = Math.max(0, forwardSourceTime(o, cut));
        if (oMedia && oMedia.type !== 'image') o.inPoint = Math.min(o.inPoint, Math.max(0, oMedia.duration - 0.04));
      }
      o.start = end;
      o.duration = Math.max(0.04, o.duration - cut);
      o.keyframes = o.keyframes
        .filter((k) => k.time >= cut - 1e-6)
        .map((k) => ({ ...k, time: k.time - cut }));
      o.fades.in = Math.min(o.fades.in, o.duration / 2);
      o.fades.out = Math.min(o.fades.out, o.duration / 2);
      o.speedPoints = ramp;
      if (o.text?.words) {
        o.text.words = o.text.words
          .filter((w) => w.end > cut)
          .map((w) => ({ ...w, start: Math.max(0, w.start - cut), end: w.end - cut }));
      }
    }
  }
}

/** Clips that must move together because their track layout is pinned. */
function lockedPeers(p: Project, c: Clip): Clip[] {
  const t = p.tracks.find((x) => x.id === c.trackId);
  if (!t?.layoutLocked || c.kind !== 'media') return [];
  return p.clips.filter((x) => x.trackId === t.id && x.kind === 'media');
}

/** Nearest start that does not overlap any occupant for `dur` seconds. Used by
 *  clip creation and by plain moves so two media clips can never invisibly
 *  stack on one track. */
function nearestFreeStart(occupants: { start: number; duration: number }[], start: number, dur: number): number {
  if (!occupants.some((o) => start < o.start + o.duration - 1e-6 && o.start < start + dur - 1e-6)) return start;
  const gaps: { lo: number; hi: number }[] = [];
  let prevEnd = 0;
  for (const o of [...occupants].sort((a, b) => a.start - b.start)) {
    if (o.start - prevEnd >= dur - 1e-6) gaps.push({ lo: prevEnd, hi: Math.max(prevEnd, o.start - dur) });
    prevEnd = Math.max(prevEnd, o.start + o.duration);
  }
  gaps.push({ lo: prevEnd, hi: Infinity });
  let best = start, bestD = Infinity;
  for (const g of gaps) {
    const c = Math.min(Math.max(start, g.lo), g.hi);
    const dist = Math.abs(c - start);
    if (dist < bestD - 1e-9) { bestD = dist; best = c; }
  }
  return Math.max(0, best);
}

function normalizeClip(p: Project, partial: Partial<Clip> & { trackId: string; start: number; duration: number }, mode?: PlacementMode): Clip {
  const media = getMedia(p, partial.mediaId);
  const kind: Clip['kind'] = partial.kind ?? (partial.text ? 'text' : partial.motif ? 'motif' : partial.drawing ? 'drawing' : 'media');
  // A stale/fabricated track id (e.g. from an AI tool after a track was
  // deleted) must never create an orphan clip that counts toward the export
  // but has no timeline row. Fall back to a compatible track or create one.
  const wantKind = kind === 'media'
    ? (partial.mediaRole === 'audio' || media?.type === 'audio' ? 'audio' : 'video')
    : 'text';
  let trackId = partial.trackId;
  if (!p.tracks.some((t) => t.id === trackId && t.kind === wantKind)) {
    const fallback = p.tracks.find((t) => t.kind === wantKind && !t.locked) ?? p.tracks.find((t) => t.kind === wantKind);
    if (fallback) trackId = fallback.id;
    else {
      const created: Track = {
        id: detUid('trk'), kind: wantKind,
        name: wantKind === 'text' ? 'Text' : wantKind === 'audio' ? 'A1' : 'V1',
        locked: false, muted: false, hidden: false,
      };
      p.tracks.push(created);
      trackId = created.id;
    }
  }
  // Same-track overlap makes media clips invisibly stack under each other (the
  // one drawn later swallows clicks), so a new media clip landing on occupied
  // space is clamped into the nearest free gap instead. Text/motif clips are
  // overlay layers and may legitimately share the text track.
  const speed = clamp(finiteOr(partial.speed, 1), 0.1, 8);
  let inPoint = Number.isFinite(partial.inPoint) ? Math.max(0, partial.inPoint ?? 0) : 0;
  let dur = Number.isFinite(partial.duration) ? Math.max(0.04, partial.duration) : 0.04;
  // Never reference past the end of the source: a stale AI action used to
  // create a clip that could never draw a frame.
  if (kind === 'media' && media && media.type !== 'image') {
    inPoint = Math.min(inPoint, Math.max(0, media.duration - 0.04));
    dur = Math.min(dur, Math.max(0.04, (media.duration - inPoint) / speed));
  }
  let start = Number.isFinite(partial.start) ? Math.max(0, partial.start) : 0;
  if (kind === 'media' && (!mode || mode === 'snap')) {
    start = nearestFreeStart(p.clips.filter((c) => c.trackId === trackId), start, dur);
  }
  return {
    id: partial.id ?? detUid('clip'),
    trackId,
    mediaId: partial.mediaId,
    mediaRole: partial.mediaRole,
    kind,
    start,
    duration: dur,
    inPoint,
    speed,
    transform: sanitizeTransform(partial.transform),
    fit: partial.fit ?? 'cover',
    volume: Math.max(0, finiteOr(partial.volume, 1)),
    muted: partial.muted === true,
    fades: {
      in: clamp(finiteOr(partial.fades?.in, 0), 0, dur / 2),
      out: clamp(finiteOr(partial.fades?.out, 0), 0, dur / 2),
    },
    effects: (partial.effects ?? []).map((f) => ({
      ...f,
      id: f.id || detUid('fx'),
      params: Object.fromEntries(Object.entries(f.params ?? {}).filter(([, v]) => typeof v !== 'number' || Number.isFinite(v))),
    })),
    keyframes: (partial.keyframes ?? [])
      .filter((k) => Number.isFinite(k.time) && Number.isFinite(k.value))
      .map((k) => ({ ...k, id: k.id || detUid('kf'), time: clamp(k.time, 0, dur) })),
    text: partial.text,
    motif: partial.motif,
    drawing: partial.drawing,
    speedPoints: partial.speedPoints
      ?.filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.speed))
      .map((pt) => ({ t: Math.max(0, pt.t), speed: clamp(pt.speed, 0.1, 8) })),
    reversed: partial.reversed ?? false,
    preservePitch: partial.preservePitch,
    audioTrackId: partial.audioTrackId,
    mask: partial.mask,
    blendMode: partial.blendMode,
    transitionIn: partial.transitionIn,
    transitionOut: partial.transitionOut,
    groupId: partial.groupId,
    label: partial.label,
    locked: partial.locked,
    name: partial.name ?? (media ? media.name : kind === 'text' ? (partial.text?.text ?? '').slice(0, 24) : kind === 'drawing' ? 'Drawing' : 'Motif'),
  };
}

function shiftFollowing(p: Project, trackIds: string[] | null, from: number, delta: number, includeAt: boolean) {
  for (const c of p.clips) {
    if (trackIds && !trackIds.includes(c.trackId)) continue;
    if (includeAt ? c.start >= from - 1e-6 : c.start > from + 1e-6) c.start = Math.max(0, c.start + delta);
  }
}

/** Split a piecewise speed ramp at clip-local `leftDur`: the left half keeps
 * the earlier points plus a boundary point, the right half is re-anchored at
 * 0 with the same boundary speed, so the ramp continues seamlessly. */
function splitSpeedPoints(c: Clip, leftDur: number): { left?: SpeedPoint[]; right?: SpeedPoint[] } {
  const pts = speedPointsOf(c);
  if (!pts) return {};
  const sAt = speedAtLocal(c, leftDur);
  const left = pts.filter((pt) => pt.t < leftDur - 1e-6).map((pt) => ({ ...pt }));
  if (!left.length || left[0].t > 1e-6) left.unshift({ t: 0, speed: pts[0].speed });
  left.push({ t: leftDur, speed: sAt });
  const right = pts.filter((pt) => pt.t > leftDur + 1e-6).map((pt) => ({ t: pt.t - leftDur, speed: pt.speed }));
  right.unshift({ t: 0, speed: sAt });
  return { left, right };
}

/* ------------------------------------------------------------------ *
 * Trim geometry
 *
 * Every trim mode below is expressed in TIMELINE seconds on purpose: the
 * caller (timeline drag, keyboard nudge or an AI tool) never has to reason
 * about clip speed or a speed ramp. Source limits are converted once, here.
 * ------------------------------------------------------------------ */

/** Shortest clip a trim may leave behind, in seconds. */
const MIN_CLIP = 0.04;
/** Two clips are "on the same cut" within this tolerance. Matches the
 *  renderer's prevClipOnTrack / nextClipOnTrack tolerance. */
const CUT_EPS = 0.06;

export interface SourceHeadroom {
  /** Timeline seconds this clip can grow at its head. */
  head: number;
  /** Timeline seconds this clip can grow at its tail. */
  tail: number;
  /** Timeline seconds the source window can shift forward (inPoint up). */
  up: number;
  /** Timeline seconds the source window can shift backward (inPoint down). */
  down: number;
}

/** Unused source still available on each side of the segment a clip consumes.
 * A reversed clip plays the same source interval backwards, so its head and
 * tail headroom are mirrored — slipping still moves the window, not the sink. */
export function sourceHeadroom(p: Project, c: Clip): SourceHeadroom {
  const media = getMedia(p, c.mediaId);
  if (c.kind !== 'media' || !media || media.type === 'image') {
    return { head: Infinity, tail: Infinity, up: Infinity, down: Infinity };
  }
  const span = Math.max(0, consumedSource(c));
  const rate = c.duration > 1e-6 ? span / c.duration : Math.max(0.1, c.speed);
  const r = Math.max(1e-6, rate);
  const up = Math.max(0, media.duration - (c.inPoint + span)) / r;
  const down = Math.max(0, c.inPoint) / r;
  return c.reversed ? { head: up, tail: down, up, down } : { head: down, tail: up, up, down };
}

/** The clips touching this one on its own track. Only exact-cut neighbours
 *  count: a clip across a gap has nothing to roll or slide against. */
export function neighbourClips(p: Project, c: Clip): { prev?: Clip; next?: Clip } {
  const same = p.clips.filter((x) => x.trackId === c.trackId && x.id !== c.id);
  return {
    prev: same
      .filter((x) => Math.abs(x.start + x.duration - c.start) <= CUT_EPS)
      .sort((a, b) => b.start - a.start)[0],
    next: same
      .filter((x) => Math.abs(x.start - (c.start + c.duration)) <= CUT_EPS)
      .sort((a, b) => a.start - b.start)[0],
  };
}

/** Move the cut between two adjacent clips by `delta` seconds: `left` grows,
 *  `right` shortens and re-anchors its in-point on the frame that used to sit
 *  on the cut, so no picture ever jumps. Returns the delta actually applied
 *  after clamping to source headroom and the minimum clip length. */
function moveCut(p: Project, left: Clip, right: Clip, delta: number): number {
  if (!Number.isFinite(delta) || Math.abs(delta) < 1e-9) return 0;
  if (left.trackId !== right.trackId) return 0;
  if (Math.abs(left.start + left.duration - right.start) > CUT_EPS) return 0;
  // A reversed clip anchors its source window at its tail; re-anchoring its
  // head would need the reverse mapping, so refuse rather than drift silently.
  if (left.reversed || right.reversed) return 0;
  const lh = sourceHeadroom(p, left);
  const rh = sourceHeadroom(p, right);
  const maxRight = Math.max(0, Math.min(lh.tail, right.duration - MIN_CLIP));
  const maxLeft = Math.max(0, Math.min(left.duration - MIN_CLIP, rh.head));
  const d = clamp(delta, -maxLeft, maxRight);
  if (Math.abs(d) < 1e-9) return 0;

  const oldRightStart = right.start;
  // Re-anchor BEFORE the start moves: this is the frame at the new cut.
  // `sourceTimeOf` clamps local time at the clip start, which would turn a
  // leftward roll/slide (`d < 0`) into a no-op. `forwardSourceTime` accepts
  // negative local time, so the incoming source frame moves back with the cut.
  const newIn = right.kind === 'media' ? Math.max(0, forwardSourceTime(right, d)) : right.inPoint;

  const speedAtCut = d > 0 ? speedAtLocal(right, d) : 0;
  left.duration = left.duration + d;
  right.start = Math.max(0, oldRightStart + d);
  right.duration = right.duration - d;
  right.inPoint = newIn;

  // A speed ramp is expressed in clip-local time, so it shifts with the head
  // exactly like keyframes. Leaving points past the new duration would make
  // the source mapping read outside the clip.
  if (right.speedPoints) {
    const shifted = right.speedPoints
      .filter((pt) => pt.t > d + 1e-6)
      .map((pt) => ({ ...pt, t: pt.t - d }));
    if (d > 0) shifted.unshift({ t: 0, speed: speedAtCut });
    right.speedPoints = shifted.filter((pt) => pt.t <= right.duration + 1e-6);
  }
  if (left.speedPoints) left.speedPoints = left.speedPoints.filter((pt) => pt.t <= left.duration + 1e-6);

  // Clip-local times shift with the head, exactly like a split would.
  right.keyframes = right.keyframes
    .filter((k) => k.time >= d - 1e-6)
    .map((k) => ({ ...k, time: k.time - d }));
  if (right.text?.words) {
    right.text.words = right.text.words
      .filter((w) => w.end > d)
      .map((w) => ({ ...w, start: Math.max(0, w.start - d), end: w.end - d }));
  }

  left.keyframes = left.keyframes.filter((k) => k.time <= left.duration + 1e-6);
  left.fades.in = Math.min(left.fades.in, left.duration / 2);
  left.fades.out = Math.min(left.fades.out, left.duration / 2);
  right.fades.in = Math.min(right.fades.in, right.duration / 2);
  right.fades.out = Math.min(right.fades.out, right.duration / 2);
  return d;
}

/** Apply ONE action, returning a new project (structural sharing via immer). */
export function applyAction(project: Project, action: Action): Project {
  enterDeterministicIds(`${project.id}|${JSON.stringify(action)}`);
  try {
    return produce(project, (p) => {
    const clip = (id: string) => p.clips.find((c) => c.id === id);
    switch (action.type) {
      case 'add_media': {
        if (!p.media.some((m) => m.id === action.asset.id)) p.media.push(action.asset);
        break;
      }
      case 'add_lut': {
        p.luts = p.luts ?? [];
        if (!p.luts.some((l) => l.id === action.lut.id)) p.luts.push(action.lut);
        break;
      }
      case 'remove_lut': {
        p.luts = (p.luts ?? []).filter((l) => l.id !== action.lutId);
        // Effects referencing a removed LUT are dropped so renders never see a dangling id.
        for (const c of p.clips) c.effects = c.effects.filter((e) => !(e.type === 'lut' && e.params.lut === action.lutId));
        break;
      }
      case 'set_transcript': {
        if (!p.analysis) p.analysis = {
          byMedia: {}, settings: { silenceThresholdDb: -38, silenceMinMs: 600 }, storyboard: '', updatedAt: Date.now(),
        };
        const existing = p.analysis.byMedia[action.mediaId];
        p.analysis.byMedia[action.mediaId] = existing ?? {
          mediaId: action.mediaId, duration: 0, silences: [], fillers: [], retakes: [], scenes: [], faces: [],
          faceMethod: 'none', loudness: [], integratedLoudness: 0, truePeak: 0, speechRatio: 0,
          isMusic: false, beats: [], bpm: 0, emphasis: [], keywords: [], analyzedAt: Date.now(), flags: [],
        };
        p.analysis.byMedia[action.mediaId].transcript = action.transcript;
        p.analysis.byMedia[action.mediaId].analyzedAt = Date.now();
        p.analysis.updatedAt = Date.now();
        break;
      }
      case 'remove_media': {
        p.media = p.media.filter((m) => m.id !== action.mediaId);
        p.clips = p.clips.filter((c) => c.mediaId !== action.mediaId);
        if (p.analysis) delete p.analysis.byMedia[action.mediaId];
        break;
      }
      case 'relink_media': {
        const m = p.media.find((x) => x.id === action.mediaId);
        if (!m) break;
        for (const [k, v] of Object.entries(action.patch ?? {})) {
          if (v !== undefined) (m as unknown as Record<string, unknown>)[k] = v;
        }
        break;
      }
      case 'add_track': {
        // An AI/tool action may carry a stale id. Reusing it creates duplicate
        // React keys and breaks track selection, so always mint a free id.
        let id = action.track.id ?? detUid('trk');
        if (p.tracks.some((x) => x.id === id)) id = detUid('trk');
        const t: Track = {
          id, kind: action.track.kind,
          name: action.track.name ?? (action.track.kind === 'video' ? `V${p.tracks.filter((x) => x.kind === 'video').length + 1}` : action.track.kind === 'audio' ? `A${p.tracks.filter((x) => x.kind === 'audio').length + 1}` : 'Text'),
          locked: action.track.locked ?? false, muted: action.track.muted ?? false,
          hidden: action.track.hidden ?? false, solo: action.track.solo ?? false,
          height: action.track.height,
        };
        if (action.index != null) p.tracks.splice(action.index, 0, t);
        else {
          // Append after existing tracks of the same kind, not at the very
          // top — a new audio track belongs with audio tracks.
          const last = p.tracks.reduce((best, x, i) => x.kind === t.kind ? i : best, -1);
          p.tracks.splice(last >= 0 ? last + 1 : p.tracks.length, 0, t);
        }
        break;
      }
      case 'remove_track': {
        // A timeline needs at least one track; Kdenlive refuses the last one.
        if (p.tracks.length <= 1 || !p.tracks.some((t) => t.id === action.trackId)) break;
        p.tracks = p.tracks.filter((t) => t.id !== action.trackId);
        p.clips = p.clips.filter((c) => c.trackId !== action.trackId);
        break;
      }
      case 'set_track': {
        const t = p.tracks.find((x) => x.id === action.trackId);
        if (t) {
          const patch = { ...action.patch };
          if (patch.volume != null) patch.volume = Math.max(0, finiteOr(patch.volume, t.volume ?? 1));
          if (patch.height != null) patch.height = clamp(finiteOr(patch.height, t.height ?? 72), 24, 400);
          Object.assign(t, patch);
        }
        break;
      }
      case 'lock_layout': {
        const t = p.tracks.find((x) => x.id === action.trackId);
        if (!t || t.kind !== 'video') break;
        t.layoutLocked = action.locked;
        if (!action.locked) break;
        const media = p.clips
          .filter((c) => c.trackId === t.id && c.kind === 'media')
          .sort((a, b) => a.start - b.start);
        if (!media.length) break;
        // Capture ONE layout and write it to every split on the track. Split
        // halves, region extracts and face-follow keyframes then can no longer
        // make the picture drift between timeline positions.
        const ref = (action.clipId && media.find((c) => c.id === action.clipId)) || media[0];
        const transform = JSON.parse(JSON.stringify(ref.transform)) as Transform;
        const fit = ref.fit;
        for (const c of media) {
          c.transform = JSON.parse(JSON.stringify(transform)) as Transform;
          c.fit = fit;
          c.keyframes = c.keyframes.filter((k) => !k.path.startsWith('transform.'));
          c.transitionIn = undefined;
          c.transitionOut = undefined;
        }
        break;
      }
      case 'move_track': {
        // Reorder tracks (z-order + track header order). Clips follow their
        // track id, so nothing else has to move.
        const i = p.tracks.findIndex((x) => x.id === action.trackId);
        if (i < 0) break;
        const [t] = p.tracks.splice(i, 1);
        const to = Math.max(0, Math.min(p.tracks.length, Math.round(action.toIndex)));
        p.tracks.splice(to, 0, t);
        break;
      }
      case 'add_clip': {
        // Ripple insert: shift everything on the target track that starts at
        // or after the insert point right by the new clip's duration, so the
        // new clip lands exactly where asked instead of being clamped into a
        // far-away gap. `placeClip` splits any clip SPANNING the point first.
        const mode = action.mode ?? (action.ripple ? 'insert' : undefined);
        const created = normalizeClip(p, action.clip, mode);
        p.clips.push(created);
        // A clip added to a pinned track inherits the shared layout, or the
        // first frame after a cut would silently look different.
        const t = p.tracks.find((x) => x.id === created.trackId);
        if (t?.layoutLocked && created.kind === 'media') {
          const ref = p.clips.find((x) => x.trackId === t.id && x.kind === 'media' && x.id !== created.id);
          if (ref) {
            created.transform = JSON.parse(JSON.stringify(ref.transform)) as Transform;
            created.fit = ref.fit;
          }
        }
        if (mode) placeClip(p, created, mode);
        break;
      }
      case 'remove_clip': {
        const c = clip(action.clipId);
        if (!c) break;
        const { start, duration, trackId } = c;
        p.clips = p.clips.filter((x) => x.id !== action.clipId);
        if (action.ripple) {
          for (const o of p.clips) if (o.trackId === trackId && o.start >= start + duration - 1e-6) o.start = Math.max(0, o.start - duration);
        }
        break;
      }
      case 'split_clip': {
        const c = clip(action.clipId);
        if (!c) break;
        const t = action.time;
        // Guard against undefined/NaN times (bad AI or UI input) — a NaN split
        // would otherwise write a corrupt half-clip into the project.
        if (!Number.isFinite(t)) break;
        if (t <= c.start + 0.02 || t >= c.start + c.duration - 0.02) break;
        const leftDur = t - c.start;
        const right = JSON.parse(JSON.stringify(c)) as Clip;
        right.id = detUid('clip');
        right.start = t;
        right.duration = c.duration - leftDur;
        right.inPoint = c.inPoint; // split anchor — flipped below for reversed
        const srcAtSplit = sourceTimeOf(c, t); // ramp-aware consumed-source split
        // Point-track samples are keyed by SOURCE time. Rebase them onto the
        // two halves by source interval (works for ramps and reversed clips,
        // where source time runs backward). A seed outside a half's source
        // range means that half has no usable track — drop it there.
        if (c.tracking) {
          const srcStart = sourceTimeOf(c, c.start);
          const srcEnd = sourceTimeOf(c, c.start + c.duration);
          const inRange = (s: number, a: number, b: number) =>
            s >= Math.min(a, b) - 1e-6 && s <= Math.max(a, b) + 1e-6;
          if (inRange(c.tracking.seed.t, srcStart, srcEnd)) {
            const seed = c.tracking.seed;
            const samples = c.tracking.samples;
            c.tracking = { seed, samples: samples.filter((s) => inRange(s.t, srcStart, srcAtSplit)) };
            right.tracking = { seed, samples: samples.filter((s) => inRange(s.t, srcAtSplit, srcEnd)) };
          } else {
            c.tracking = undefined;
            right.tracking = undefined;
          }
        }
        if (c.reversed) {
          // Reversed clips anchor at their consumed segment's END (inPoint).
          // The LEFT piece (this clip) takes the mapped source position; the
          // right piece keeps the copied anchor and plays toward it.
          c.inPoint = srcAtSplit;
        } else {
          right.inPoint = srcAtSplit;
        }
        right.fades = { in: 0, out: c.fades.out };
        right.transitionIn = undefined;
        right.keyframes = c.keyframes.filter((k) => k.time >= leftDur - 1e-6).map((k) => ({ ...k, id: detUid('kf'), time: k.time - leftDur }));
        right.speedPoints = splitSpeedPoints(c, leftDur).right;
        if (right.text?.words) right.text.words = right.text.words.filter((w) => w.end > leftDur).map((w) => ({ ...w, start: Math.max(0, w.start - leftDur), end: w.end - leftDur }));
        c.duration = leftDur;
        c.fades = { in: c.fades.in, out: 0 };
        c.transitionOut = undefined;
        c.keyframes = c.keyframes.filter((k) => k.time <= leftDur + 1e-6);
        c.speedPoints = splitSpeedPoints(c, leftDur).left;
        if (c.text?.words) c.text.words = c.text.words.filter((w) => w.start < leftDur);
        p.clips.push(right);
        break;
      }
      case 'trim_clip': {
        const c = clip(action.clipId);
        if (!c) break;
        const media = getMedia(p, c.mediaId);
        const oldStart = c.start, oldDur = c.duration;
        let start = c.start, dur = c.duration;
        let explicitIn: number | undefined;
        if (action.start != null && Number.isFinite(action.start)) {
          start = Math.max(0, action.start);
          dur = Math.max(0.04, c.duration - (start - c.start));
        }
        if (action.duration != null && Number.isFinite(action.duration)) dur = Math.max(0.04, action.duration);
        // The UI trim gesture supplies inPoint; it must not overwrite the
        // ramp-aware re-anchor computed below.
        if (action.inPoint != null && action.start == null && Number.isFinite(action.inPoint)) explicitIn = Math.max(0, action.inPoint);

        // Media clips may not overlap a neighbour on their track: clamp the
        // requested interval to the gap, exactly like the Timeline drag does.
        if (c.kind === 'media') {
          const hr = sourceHeadroom(p, c);
          // Clamp both directions to the unused source on each side.
          if (!c.reversed) {
            start = Math.max(start, oldStart - hr.head);
            start = Math.min(start, oldStart + hr.up);
          }
          for (const o of p.clips) {
            if (o.id === c.id || o.trackId !== c.trackId) continue;
            const oe = o.start + o.duration;
            if (start >= oe - 1e-6 || o.start >= start + dur - 1e-6) continue;
            if (oe <= oldStart + 1e-6) {
              const shift = oe - start;
              if (shift > 0) { start += shift; dur -= shift; }
            } else if (o.start >= oldStart + oldDur - 1e-6) {
              dur = Math.min(dur, o.start - start);
            }
          }
          if (dur < 0.04) { start = oldStart; dur = oldDur; }
        }

        // Forward clips re-anchor at the mapped source position. Reversed
        // clips anchor at the segment end (inPoint), so trimming the head
        // only shortens the run — the anchor must NOT move.
        // Re-anchor with the original start and `forwardSourceTime`; calling
        // `sourceTimeOf(c, action.start)` clamps local time at `c.start`,
        // making a leftward trim (`delta < 0`) leave `inPoint` unchanged and
        // shift the picture. `forwardSourceTime` accepts negative local time.
        if (c.kind === 'media' && !c.reversed) c.inPoint = Math.max(0, forwardSourceTime(c, start - oldStart));
        c.start = start;
        c.duration = dur;
        if (explicitIn != null) c.inPoint = explicitIn;
        if (media && c.kind === 'media' && media.type !== 'image') {
          // Source headroom is measured in TIMELINE seconds and honors speed
          // ramps + `consumedSource`, not `media.duration / c.speed` on a
          // constant-`c.speed` assumption. This also SHRINKS an already
          // over-long clip, which `c.duration + tail` (tail 0) did not.
          const rate = c.duration > 1e-6 ? Math.max(1e-6, consumedSource(c) / c.duration) : Math.max(0.1, c.speed);
          c.duration = Math.min(c.duration, Math.max(0.04, (media.duration - c.inPoint) / rate));
          // Defensive: a re-anchor must never leave inPoint past the source.
          c.inPoint = Math.min(c.inPoint, Math.max(0, media.duration - 0.04));
        }
        c.keyframes = c.keyframes.filter((k) => k.time <= c.duration + 0.001);
        // A long fade on a now-short clip leaves almost the whole clip black.
        c.fades.in = Math.min(c.fades.in, c.duration / 2);
        c.fades.out = Math.min(c.fades.out, c.duration / 2);
        break;
      }
      case 'slip_clip': {
        const c = clip(action.clipId);
        if (!c || c.kind !== 'media' || !Number.isFinite(action.delta)) break;
        const hr = sourceHeadroom(p, c);
        const d = clamp(action.delta, -hr.down, hr.up);
        if (Math.abs(d) < 1e-9) break;
        const span = Math.max(0, consumedSource(c));
        const rate = c.duration > 1e-6 ? span / c.duration : Math.max(0.1, c.speed);
        c.inPoint = Math.max(0, c.inPoint + d * rate);
        break;
      }
      case 'slide_clip': {
        const c = clip(action.clipId);
        if (!c || !Number.isFinite(action.delta)) break;
        // A pinned track layout is one fixed geometry; nothing may move on it.
        if (p.tracks.find((t) => t.id === c.trackId)?.layoutLocked) break;
        const { prev, next } = neighbourClips(p, c);
        const maxRight = Math.max(0, Math.min(
          prev ? sourceHeadroom(p, prev).tail : Infinity,
          next ? next.duration - MIN_CLIP : Infinity,
        ));
        const maxLeft = Math.max(0, Math.min(
          prev ? prev.duration - MIN_CLIP : Infinity,
          next ? sourceHeadroom(p, next).head : Infinity,
        ));
        const d = clamp(action.delta, -maxLeft, maxRight);
        if (Math.abs(d) < 1e-9) break;
        // The previous clip grows into the space this clip leaves behind.
        if (prev) {
          prev.duration = prev.duration + d;
          prev.keyframes = prev.keyframes.filter((k) => k.time <= prev.duration + 1e-6);
          prev.fades.out = Math.min(prev.fades.out, prev.duration / 2);
        }
        c.start = Math.max(0, c.start + d);
        // The next clip gives up (or gains) the same amount at its head.
        if (next) {
          const oldNextStart = next.start;
          // `sourceTimeOf` clamps local time at `next.start`, which made
          // leftward slide (`d < 0`) leave `next.inPoint` unchanged.
          const newIn = next.kind === 'media' && !next.reversed
            ? Math.max(0, forwardSourceTime(next, d))
            : next.inPoint;
          next.start = Math.max(0, oldNextStart + d);
          next.duration = Math.max(MIN_CLIP, next.duration - d);
          next.inPoint = newIn;
          next.keyframes = next.keyframes
            .filter((k) => k.time >= d - 1e-6)
            .map((k) => ({ ...k, time: k.time - d }));
          next.fades.in = Math.min(next.fades.in, next.duration / 2);
        }
        break;
      }
      case 'roll_edit': {
        const c = clip(action.clipId);
        if (!c || !Number.isFinite(action.delta)) break;
        if (p.tracks.find((t) => t.id === c.trackId)?.layoutLocked) break;
        const { prev, next } = neighbourClips(p, c);
        if (action.edge === 'in') {
          if (!prev) break;
          moveCut(p, prev, c, action.delta);
        } else {
          if (!next) break;
          moveCut(p, c, next, action.delta);
        }
        break;
      }
      case 'rate_stretch': {
        const c = clip(action.clipId);
        if (!c || c.kind !== 'media' || !Number.isFinite(action.duration)) break;
        const span = Math.max(0, consumedSource(c));
        if (!(span > 0) || c.duration <= 1e-6) break;
        // Never stretch into the next clip on the track: the clip grows from
        // its own start, so the following clip's start is the hard limit.
        const next = p.clips
          .filter((o) => o.id !== c.id && o.trackId === c.trackId && o.start >= c.start + c.duration - 1e-6)
          .sort((a, b) => a.start - b.start)[0];
        const target = Math.max(MIN_CLIP, Math.min(action.duration, next ? next.start - c.start : Infinity));
        const speed = clamp(span / target, 0.1, 8);
        const ratio = (span / speed) / c.duration;
        c.speed = speed;
        c.speedPoints = undefined;
        c.duration = span / speed;
        c.keyframes = c.keyframes
          .map((k) => ({ ...k, time: k.time * ratio }))
          .filter((k) => k.time <= c.duration + 1e-6);
        if (c.text?.words) {
          c.text.words = c.text.words
            .map((w) => ({ ...w, start: w.start * ratio, end: Math.min(c.duration, w.end * ratio) }))
            .filter((w) => w.end > 0);
        }
        c.fades = {
          in: Math.min(c.fades.in * ratio, c.duration / 2),
          out: Math.min(c.fades.out * ratio, c.duration / 2),
        };
        break;
      }
      case 'ripple_trim': {
        const c = clip(action.clipId);
        if (!c || !Number.isFinite(action.delta)) break;
        if (p.tracks.find((t) => t.id === c.trackId)?.layoutLocked) break;
        const hr = sourceHeadroom(p, c);
        if (action.edge === 'out') {
          // Grow or shrink the tail, then move everything after it so the
          // track stays gapless — the whole point of a ripple trim.
          const d = clamp(action.delta, -(c.duration - MIN_CLIP), Math.max(0, hr.tail));
          if (Math.abs(d) < 1e-9) break;
          const oldEnd = c.start + c.duration;
          c.duration = c.duration + d;
          shiftFollowing(p, [c.trackId], oldEnd, d, true);
          for (const m of p.markers) if (m.time > oldEnd + 1e-6) m.time += d;
          c.fades.in = Math.min(c.fades.in, c.duration / 2);
          c.fades.out = Math.min(c.fades.out, c.duration / 2);
          c.keyframes = c.keyframes.filter((k) => k.time <= c.duration + 1e-6);
        } else {
          // In-point trim: the end stays where it is, so downstream is untouched.
          const d = clamp(action.delta, -(c.duration - MIN_CLIP), Math.max(0, hr.head));
          if (Math.abs(d) < 1e-9) break;
          // `sourceTimeOf` clamps local time at `c.start`, which made
          // `d < 0` leave `inPoint` unchanged. `forwardSourceTime` accepts
          // negative local time, so head-trimming left re-anchors the source.
          const newIn = c.kind === 'media' && !c.reversed
            ? Math.max(0, forwardSourceTime(c, d))
            : c.inPoint;
          c.start = Math.max(0, c.start + d);
          c.duration = Math.max(MIN_CLIP, c.duration - d);
          c.inPoint = newIn;
          c.keyframes = c.keyframes
            .filter((k) => k.time >= d - 1e-6)
            .map((k) => ({ ...k, time: k.time - d }));
          c.fades.in = Math.min(c.fades.in, c.duration / 2);
          c.fades.out = Math.min(c.fades.out, c.duration / 2);
        }
        break;
      }
      case 'move_clip': {
        const c = clip(action.clipId);
        if (!c) break;
        // A stale or incompatible track id (e.g. from an AI action) must not
        // half-apply the move — otherwise the clip jumps in time while
        // silently staying on the old track.
        if (action.trackId) {
          const target = p.tracks.find((t) => t.id === action.trackId);
          // Compat rule (matches the Timeline drag check): audio assets only
          // on audio tracks, video/image on video tracks, text/motif on text.
          const wantKind = c.kind === 'media'
            ? (c.mediaRole === 'audio' || getMedia(p, c.mediaId)?.type === 'audio' ? 'audio' : 'video')
            : 'text'; // text/motif/drawing are overlay layers
          if (!target || target.kind !== wantKind) break;
          c.trackId = action.trackId;
        }
        if (action.start != null && Number.isFinite(action.start)) c.start = Math.max(0, action.start);
        if (action.mode && action.mode !== 'snap') placeClip(p, c, action.mode);
        // Plain move (the default UI path): keep media clips from overlapping.
        // The Timeline pre-resolves a free start, but AI/tool callers do not.
        if ((!action.mode || action.mode === 'snap') && c.kind === 'media') {
          c.start = nearestFreeStart(p.clips.filter((x) => x.trackId === c.trackId && x.id !== c.id), c.start, c.duration);
        }
        break;
      }
      case 'set_speed': {
        const c = clip(action.clipId);
        if (!c || c.kind !== 'media' || !Number.isFinite(action.speed)) break;
        const speed = clamp(action.speed, 0.1, 8);
        // Ramp- and direction-aware. For a reversed clip sourceTimeOf at the
        // end equals inPoint, which used to collapse the clip to zero length.
        const usedSource = consumedSource(c);
        if (!(usedSource > 0)) break;
        const ratio = usedSource / (c.duration * speed);
        c.speed = speed;
        c.duration = usedSource / speed;
        c.speedPoints = undefined; // a constant speed replaces the ramp
        for (const k of c.keyframes) k.time *= ratio;
        if (c.text?.words) for (const w of c.text.words) { w.start *= ratio; w.end *= ratio; }
        c.fades = { in: c.fades.in * ratio, out: c.fades.out * ratio };
        break;
      }
      case 'set_speed_ramp': {
        const c = clip(action.clipId);
        if (!c || c.kind !== 'media') break;
        const pts = [...action.points]
          .filter((pt) => Number.isFinite(pt.t) && Number.isFinite(pt.speed) && pt.t >= 0 && pt.t <= c.duration)
          .sort((a, b) => a.t - b.t)
          .map((pt) => ({ t: pt.t, speed: clamp(pt.speed, 0.1, 8) }));
        c.speedPoints = pts.length ? pts : undefined;
        break;
      }
      case 'set_transform': {
        const c = clip(action.clipId);
        if (!c) break;
        // Sanitize before writing: a NaN/Infinity or an over-1 crop total from
        // a stale AI action silently makes a clip invisible (drawW becomes
        // NaN) or unmatchable by the overlay.
        const patch = sanitizeTransform(action.patch, c.transform);
        const peers = lockedPeers(p, c);
        // One edit updates the whole pinned layout, not just the clicked split.
        for (const target of peers.length ? peers : [c]) Object.assign(target.transform, patch);
        break;
      }
      case 'set_clip_props': {
        const c = clip(action.clipId);
        if (!c) break;
        const patch = { ...action.patch };
        const peers = lockedPeers(p, c);
        if (peers.length && 'fit' in patch) {
          for (const target of peers) target.fit = patch.fit!;
          delete patch.fit;
        }
        // An AI/tool action can supply a stale or fabricated track id. An
        // invalid id would make preview silent and abort export, so drop it.
        if ('audioTrackId' in patch && patch.audioTrackId != null) {
          const asset = getMedia(p, c.mediaId);
          if (!asset?.audioTracks?.some((t) => t.id === patch.audioTrackId)) delete patch.audioTrackId;
        }
        if (patch.volume != null) patch.volume = Math.max(0, finiteOr(patch.volume, 1));
        if ('muted' in patch) patch.muted = patch.muted === true;
        if (patch.mask) {
          const m = { ...patch.mask };
          for (const k of ['x', 'y', 'w', 'h', 'feather'] as const) {
            if (m[k] != null) m[k] = Math.max(0, finiteOr(m[k], 0));
          }
          if (m.points) m.points = m.points.filter((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y));
          patch.mask = m;
        }
        Object.assign(c, patch);
        break;
      }
      case 'set_fades': {
        const c = clip(action.clipId);
        if (!c) break;
        if (action.fadeIn != null) c.fades.in = clamp(finiteOr(action.fadeIn, 0), 0, c.duration / 2);
        if (action.fadeOut != null) c.fades.out = clamp(finiteOr(action.fadeOut, 0), 0, c.duration / 2);
        break;
      }
      case 'add_effect': {
        const c = clip(action.clipId);
        if (c) c.effects.push({
          id: action.effect.id ?? detUid('fx'), type: action.effect.type, enabled: action.effect.enabled ?? true,
          params: Object.fromEntries(Object.entries(action.effect.params ?? {}).filter(([, v]) => typeof v !== 'number' || Number.isFinite(v))),
        });
        break;
      }
      case 'remove_effect': {
        const c = clip(action.clipId);
        if (c) {
          c.effects = c.effects.filter((e) => e.id !== action.effectId);
          c.keyframes = c.keyframes.filter((k) => !k.path.startsWith(`effects.${action.effectId}.`));
        }
        break;
      }
      case 'set_effect': {
        const c = clip(action.clipId);
        const e = c?.effects.find((x) => x.id === action.effectId);
        if (e) {
          if (action.params) {
            for (const [k, v] of Object.entries(action.params)) {
              if (typeof v === 'number' && !Number.isFinite(v)) continue;
              e.params[k] = v;
            }
          }
          if (action.enabled != null) e.enabled = action.enabled;
        }
        break;
      }
      case 'move_effect': {
        const c = clip(action.clipId);
        if (c) {
          const i = c.effects.findIndex((x) => x.id === action.effectId);
          const j = i + action.direction;
          if (i >= 0 && j >= 0 && j < c.effects.length) {
            [c.effects[i], c.effects[j]] = [c.effects[j], c.effects[i]];
          }
        }
        break;
      }
      case 'set_tracking': {
        const c = clip(action.clipId);
        if (c) c.tracking = action.tracking;
        break;
      }
      case 'add_keyframe': {
        const c = clip(action.clipId);
        if (!c || lockedPeers(p, c).length) break; // pinned layout has no animated geometry
        if (!Number.isFinite(action.time) || !Number.isFinite(action.value)) break;
        const existing = c.keyframes.find((k) => k.path === action.path && Math.abs(k.time - action.time) < 0.005);
        if (existing) { existing.value = action.value; existing.easing = action.easing ?? existing.easing; }
        else c.keyframes.push({ id: detUid('kf'), path: action.path, time: clamp(action.time, 0, c.duration), value: action.value, easing: action.easing ?? 'easeInOut' });
        break;
      }
      case 'update_keyframe': {
        const c = clip(action.clipId);
        if (c && lockedPeers(p, c).length) break;
        const k = c?.keyframes.find((x) => x.id === action.keyframeId);
        if (k && c) {
          // Mirror add_keyframe: a keyframe outside the clip never evaluates,
          // and `evalKeyframes` would silently shift interpolation/base.
          if (action.time != null && Number.isFinite(action.time)) k.time = clamp(action.time, 0, c.duration);
          if (action.value != null && Number.isFinite(action.value)) k.value = action.value;
          if (action.easing) k.easing = action.easing;
        }
        break;
      }
      case 'remove_keyframe': {
        const c = clip(action.clipId);
        if (c && !lockedPeers(p, c).length) c.keyframes = c.keyframes.filter((k) => k.id !== action.keyframeId);
        break;
      }
      case 'clear_keyframes': {
        const c = clip(action.clipId);
        // Pinned layout has no animated geometry: refuse, like add/update/
        // remove_keyframe. The old ternary was inverted and cleared ALL
        // keyframes when the track was pinned, and only the named path
        // otherwise.
        if (!c || lockedPeers(p, c).length) break;
        c.keyframes = action.path ? c.keyframes.filter((k) => k.path !== action.path) : [];
        break;
      }
      case 'add_text': {
        const trackId = action.trackId ?? p.tracks.find((t) => t.kind === 'text' && !t.locked)?.id ?? p.tracks.find((t) => t.kind === 'text')?.id;
        if (!trackId) break;
        const preset = action.preset ?? 'clean';
        const style = { ...defaultTextStyle(preset), ...(action.style ?? {}) };
        p.clips.push(normalizeClip(p, {
          trackId, start: action.start, duration: action.duration, kind: 'text',
          text: { text: action.text, style, words: action.words, role: action.role ?? 'caption', source: action.source },
        }));
        break;
      }
      case 'set_text': {
        const c = clip(action.clipId);
        if (c?.text) {
          if (action.text != null) c.text.text = action.text;
          if (action.words != null) c.text.words = action.words;
        }
        break;
      }
      case 'set_text_style': {
        const c = clip(action.clipId);
        if (c?.text) Object.assign(c.text.style, action.patch);
        break;
      }
      case 'add_motif': {
        const trackId = action.trackId ?? p.tracks.find((t) => t.kind === 'text')?.id ?? p.tracks.find((t) => t.kind === 'video')?.id;
        if (!trackId) break;
        p.clips.push(normalizeClip(p, { trackId, start: action.start, duration: action.duration, kind: 'motif', motif: action.motif, name: action.motif.type }));
        break;
      }
      case 'set_motif': {
        const c = clip(action.clipId);
        if (c?.motif) Object.assign(c.motif.params, action.params);
        break;
      }
      case 'add_drawing': {
        const trackId = action.trackId ?? p.tracks.find((t) => t.kind === 'text' && !t.locked)?.id ?? p.tracks.find((t) => t.kind === 'text')?.id ?? p.tracks.find((t) => t.kind === 'video')?.id;
        if (!trackId) break;
        p.clips.push(normalizeClip(p, { trackId, start: action.start, duration: action.duration, kind: 'drawing', drawing: { strokes: action.strokes }, id: action.id, name: 'Drawing' }));
        break;
      }
      case 'set_drawing': {
        const c = clip(action.clipId);
        if (c?.drawing) c.drawing = { strokes: action.strokes };
        else if (c) c.drawing = { strokes: action.strokes };
        break;
      }
      case 'set_transition': {
        const c = clip(action.clipId);
        // Transitions animate scale/position; a pinned track must never move.
        if (!c || lockedPeers(p, c).length) break;
        if (action.edge === 'in') c.transitionIn = action.transition;
        else c.transitionOut = action.transition;
        break;
      }
      case 'lift_range': {
        const { start, end } = action;
        if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) break;
        const ids = action.trackIds?.filter((id) => p.tracks.some((t) => t.id === id));
        if (action.trackIds && !ids?.length) break;
        p.clips = p.clips.filter((c) => {
          if (ids && !ids.includes(c.trackId)) return true;
          return c.start >= end - 1e-6 || c.start + c.duration <= start + 1e-6;
        });
        break;
      }
      case 'ripple_delete_range': {
        const { start, end } = action;
        const len = end - start;
        if (!Number.isFinite(start) || !Number.isFinite(end) || len <= 0) break;
        let ids = action.trackIds ?? null;
        if (ids) {
          ids = ids.filter((id) => p.tracks.some((t) => t.id === id));
          // No valid tracks means the edit was aimed at deleted ids — do not
          // shift markers or tacks as if a cut had happened.
          if (!ids.length) break;
        }
        for (const c of [...p.clips]) {
          if (ids && !ids.includes(c.trackId)) continue;
          const cEnd = c.start + c.duration;
          if (cEnd <= start + 1e-6 || c.start >= end - 1e-6) continue;
          if (c.start >= start - 1e-6 && cEnd <= end + 1e-6) {
            p.clips = p.clips.filter((x) => x.id !== c.id);
          } else if (c.start < start && cEnd > end) {
            // range strictly inside clip: split out the middle
            const right = JSON.parse(JSON.stringify(c)) as Clip;
            right.id = detUid('clip');
            const leftDur = start - c.start;
            right.start = start; // will shift below
            right.duration = cEnd - end;
            right.inPoint = c.inPoint; // split anchor — flipped below for reversed
            const srcAtEnd = sourceTimeOf(c, end); // ramp-aware consumed-source split
            const srcAtStart = sourceTimeOf(c, start);
            if (c.reversed) {
              // Reversed: left/middle piece anchors at the mapped position;
              // the right piece keeps the copied end anchor.
              c.inPoint = srcAtStart;
            } else {
              right.inPoint = srcAtEnd;
            }
            right.keyframes = c.keyframes.filter((k) => k.time >= end - c.start).map((k) => ({ ...k, id: detUid('kf'), time: k.time - (end - c.start) }));
            right.speedPoints = splitSpeedPoints(c, end - c.start).right;
            right.fades = { in: 0.015, out: c.fades.out };
            right.transitionIn = undefined;
            c.duration = leftDur;
            c.fades = { in: c.fades.in, out: 0.015 };
            c.transitionOut = undefined;
            c.keyframes = c.keyframes.filter((k) => k.time <= leftDur);
            c.speedPoints = splitSpeedPoints(c, leftDur).left;
            p.clips.push(right);
          } else if (c.start < start) {
            c.duration = start - c.start;
            c.fades.out = Math.min(c.fades.out || 0.015, c.duration / 2);
            c.keyframes = c.keyframes.filter((k) => k.time <= c.duration);
          } else {
            // Head-shave: for forward clips advance inPoint past the cut; for
            // reversed clips the end anchor is `inPoint` itself — untouched.
            const srcCut = c.kind === 'media' && !c.reversed ? sourceTimeOf(c, end) - c.inPoint : 0;
            const cut = end - c.start;
            c.start = start;
            c.duration = cEnd - end;
            if (c.kind === 'media' && !c.reversed) c.inPoint += srcCut;
            c.fades.in = Math.min(c.fades.in || 0.015, c.duration / 2);
            c.keyframes = c.keyframes.filter((k) => k.time >= cut).map((k) => ({ ...k, time: k.time - cut }));
          }
        }
        shiftFollowing(p, ids, end, -len, true);
        if (action.shiftMarkers !== false) {
          p.markers = p.markers.filter((m) => m.time < start || m.time >= end);
          for (const m of p.markers) if (m.time >= end) m.time -= len;
          // Filter by ORIGINAL time first — shifting before filtering deletes
          // notes shortly after the cut (they move into the removed range).
          p.tacks = p.tacks.filter((t) => t.time < start || t.time >= end);
          for (const t of p.tacks) if (t.time >= end) t.time = Math.max(start, t.time - len);
        }
        break;
      }
      case 'insert_gap': {
        // A NaN or negative gap used to shift every clip to NaN / backwards.
        if (!Number.isFinite(action.time) || !Number.isFinite(action.duration) || action.duration <= 0) break;
        let ids = action.trackIds ?? null;
        if (ids) {
          ids = ids.filter((id) => p.tracks.some((t) => t.id === id));
          if (!ids.length) break;
        }
        shiftFollowing(p, ids, action.time, action.duration, true);
        for (const m of p.markers) if (m.time >= action.time) m.time += action.duration;
        for (const t of p.tacks) if (t.time >= action.time) t.time += action.duration;
        break;
      }
      case 'group_clips': {
        const gid = detUid('grp');
        // Grouping B with C must not tear B away from A: every member of any
        // touched group joins the new group.
        const oldGroups = new Set(
          p.clips.filter((c) => action.clipIds.includes(c.id) && c.groupId).map((c) => c.groupId!),
        );
        for (const c of p.clips) {
          if (action.clipIds.includes(c.id) || (c.groupId && oldGroups.has(c.groupId))) c.groupId = gid;
        }
        break;
      }
      case 'ungroup': {
        for (const c of p.clips) if (c.groupId === action.groupId) c.groupId = undefined;
        break;
      }
      case 'add_marker': {
        p.markers.push({ id: action.marker.id ?? detUid('mk'), time: action.marker.time, label: action.marker.label, color: action.marker.color ?? '#38BDF8', kind: action.marker.kind ?? 'user' });
        break;
      }
      case 'update_marker': {
        const m = p.markers.find((x) => x.id === action.markerId);
        if (m) {
          if (action.patch.time !== undefined && Number.isFinite(action.patch.time)) m.time = Math.max(0, action.patch.time);
          if (action.patch.label !== undefined) m.label = action.patch.label;
          if (action.patch.color !== undefined) m.color = action.patch.color;
          if (action.patch.kind !== undefined) m.kind = action.patch.kind;
        }
        break;
      }
      case 'remove_marker': {
        p.markers = p.markers.filter((m) => m.id !== action.markerId);
        break;
      }
      case 'add_tack': {
        p.tacks.push({ id: action.tack.id ?? detUid('tack'), time: action.tack.time, clipId: action.tack.clipId, author: action.tack.author ?? 'user', text: action.tack.text, replies: [], resolved: false, createdAt: Date.now() });
        break;
      }
      case 'reply_tack': {
        const t = p.tacks.find((x) => x.id === action.tackId);
        if (t) t.replies.push({ author: action.author, text: action.text, at: Date.now() });
        break;
      }
      case 'resolve_tack': {
        const t = p.tacks.find((x) => x.id === action.tackId);
        if (t) t.resolved = action.resolved;
        break;
      }
      case 'remove_tack': {
        p.tacks = p.tacks.filter((t) => t.id !== action.tackId);
        break;
      }
      case 'set_settings': {
        const patch = { ...action.patch };
        // A non-finite canvas size poisons every later render/export.
        for (const k of ['width', 'height', 'fps', 'sampleRate'] as const) {
          if (k in patch && !(Number.isFinite(patch[k]) && (patch[k] as number) > 0)) delete patch[k];
        }
        if (patch.width != null) patch.width = Math.round(clamp(patch.width, 16, 7680));
        if (patch.height != null) patch.height = Math.round(clamp(patch.height, 16, 4320));
        Object.assign(p.settings, patch);
        break;
      }
      case 'set_style_pack': {
        p.stylePackId = action.packId;
        break;
      }
      case 'upsert_pack': {
        const i = p.customPacks.findIndex((x) => x.id === action.pack.id);
        if (i >= 0) p.customPacks[i] = action.pack; else p.customPacks.push(action.pack);
        break;
      }
      case 'add_rule': {
        p.rules.push({ id: action.rule.id ?? detUid('rule'), text: action.rule.text, kind: action.rule.kind, value: action.rule.value, enabled: action.rule.enabled ?? true, origin: action.rule.origin ?? 'user', createdAt: Date.now() });
        break;
      }
      case 'set_rule': {
        const r = p.rules.find((x) => x.id === action.ruleId);
        if (r) Object.assign(r, action.patch);
        break;
      }
      case 'remove_rule': {
        p.rules = p.rules.filter((r) => r.id !== action.ruleId);
        break;
      }
      case 'rename_project': {
        p.name = action.name;
        break;
      }
    }
    // `applyActions` stamps `updatedAt` once for the whole batch. Standalone
    // `applyAction` callers get a deterministic document; no-op actions no
    // longer advance `updatedAt`. `applyActions` sets it below.
    p.updatedAt = project.updatedAt;
    });
  } finally {
    exitDeterministicIds();
  }
}

/** Apply a group of actions as ONE undo step (caller manages history). */
export function applyActions(project: Project, actions: Action[]): Project {
  let p = project;
  for (const a of actions) p = applyAction(p, a);
  if (actions.length) p = { ...p, updatedAt: Date.now() };
  return p;
}

/** Validate actions against the current project; returns errors (empty = ok). */
export function validateActions(project: Project, actions: Action[]): string[] {
  const errors: string[] = [];
  let p = project;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (!ACTION_SCHEMA[a.type]) { errors.push(`action ${i}: unknown type ${a.type}`); continue; }
    if ('clipId' in a && !p.clips.some((c) => c.id === (a as { clipId: string }).clipId)) {
      // clip may be created earlier in this same group
      const createdEarlier = actions.slice(0, i).some((x) => x.type === 'add_clip' && x.clip.id === (a as { clipId: string }).clipId);
      if (!createdEarlier && a.type !== 'split_clip') errors.push(`action ${i} (${a.type}): clip ${(a as { clipId: string }).clipId} not found`);
    }
    try { p = applyAction(p, a); } catch (e) { errors.push(`action ${i} (${a.type}): ${(e as Error).message}`); }
  }
  return errors;
}
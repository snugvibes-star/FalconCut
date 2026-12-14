/**
 * Bake a region crop into a NEW media asset.
 *
 * The normal crop is non-destructive (crop fields on top of the full source).
 * This optional action re-encodes ONLY the selected rectangle for the whole
 * clip, using the same WebCodecs export pipeline as the Deliver tab, so the
 * resulting file physically contains no pixels outside the region. The
 * original asset is never modified.
 */
import { exportVideo, type ExportQuality, type VideoExportProgress } from '../../exporter/video';
import type { BlobLoader } from '../../exporter/lifecycle';
import {
  defaultTransform, evalKeyframes, getMedia, projectDuration, uid,
  type Clip, type Keyframe, type Project,
} from '../../engine';

/** True when a clip actually has a crop worth baking. */
export function needsBake(clip: Clip): boolean {
  if (clip.kind !== 'media') return false;
  const t = clip.transform;
  return t.cropL + t.cropR + t.cropT + t.cropB > 0.002;
}

export interface BakeSegment {
  /** Source position where this part starts. */
  inPoint: number;
  /** Timeline position where this part is placed. */
  start: number;
  duration: number;
}

/**
 * Large sources are baked in bounded parts so one encode never holds minutes
 * of decoded video in memory. The 64 MB / 30 s budget keeps each part small;
 * short clips stay a single part.
 *
 * Speed ramps and reversed playback are not split: their timeline→source map
 * is piecewise (or backwards), so a part boundary computed from a constant
 * speed would land on the wrong source frame. They bake as one part instead.
 */
export function planBakeChunks(clip: Clip, asset: { size?: number; duration?: number }): BakeSegment[] {
  const duration = Math.max(0, clip.duration);
  if (duration <= 0) return [];
  if (clip.speedPoints?.length || clip.reversed) {
    return [{ inPoint: clip.inPoint, start: clip.start, duration }];
  }
  const bytesPerSec = (asset.size ?? 0) > 0 && (asset.duration ?? 0) > 0
    ? (asset.size ?? 0) / (asset.duration ?? 0) : 0;
  const bytesBudget = bytesPerSec > 0 ? (64 * 1024 * 1024) / bytesPerSec : Infinity;
  const part = Math.max(4, Math.min(30, bytesBudget, duration));
  const count = Math.max(1, Math.ceil(duration / part));
  const speed = Math.max(0.1, clip.speed ?? 1);
  const out: BakeSegment[] = [];
  for (let i = 0; i < count; i++) {
    const elapsed = i * part;
    out.push({
      inPoint: clip.inPoint + elapsed * speed,
      start: clip.start + elapsed,
      duration: Math.min(part, duration - elapsed),
    });
  }
  return out;
}

/**
 * Keyframes for one baked part.
 *
 * A part is a fresh clip whose local time starts at `offset` in the original,
 * so every key must move by -offset and the segment edges get exact boundary
 * keys. Without the boundary keys an animated property would jump at every
 * part join (the first key of the part would become its base value).
 */
export function remapKeyframes(keyframes: Keyframe[], offset: number, duration: number): Keyframe[] {
  const out: Keyframe[] = [];
  const paths = [...new Set(keyframes.map((k) => k.path))];
  const end = offset + duration;
  for (const path of paths) {
    const keys = keyframes.filter((k) => k.path === path).sort((a, b) => a.time - b.time);
    if (!keys.length) continue;
    const last = keys[keys.length - 1];
    const prev = [...keys].reverse().find((k) => k.time <= offset + 1e-6);
    const inside = keys.filter((k) => k.time > offset + 1e-6 && k.time < end - 1e-6);
    if (prev) {
      out.push({
        id: uid('kf'), path, time: 0,
        value: evalKeyframes(keys, offset, prev.value),
        easing: prev.easing,
      });
    }
    for (const k of inside) out.push({ ...k, id: uid('kf'), time: k.time - offset });
    // A key at or after the segment end means the value keeps moving inside
    // this part: pin the exact end value so the next part starts where this
    // one stopped. When the last key is already behind the part, the start
    // key already describes the constant value and no end key is needed.
    if (last.time >= end - 1e-6 && (prev || inside.length)) {
      out.push({
        id: uid('kf'), path, time: duration,
        value: evalKeyframes(keys, end, last.value),
        easing: last.easing,
      });
    }
  }
  return out;
}

/**
 * The timeline clip that replaces one baked part.
 *
 * Baking only flattens the CROP: every other property (fit, transform without
 * the crop, look effects, mask, blend mode, volume, mute, fades, transitions)
 * is copied onto the new clip so the edit and the picture stay what they were.
 * Speed is 1 because the part file already has the original's time remap
 * rendered into it.
 */
export function bakePartClip(
  original: Clip,
  segment: BakeSegment,
  index: number,
  count: number,
  mediaId: string,
  encodedDuration: number,
  name: string,
): Partial<Clip> & { trackId: string; start: number; duration: number } {
  const offset = Math.max(0, segment.start - original.start);
  const duration = Math.max(0.04, Math.min(segment.duration, encodedDuration));
  const first = index === 0;
  const last = index === count - 1;
  return {
    trackId: original.trackId,
    mediaId,
    start: segment.start,
    duration,
    inPoint: 0,
    speed: 1,
    speedPoints: undefined,
    reversed: false,
    preservePitch: undefined,
    // Source rect is baked away; the rest of the geometry is unchanged, so
    // the part occupies exactly the same pixels as the original region did.
    transform: { ...original.transform, cropL: 0, cropR: 0, cropT: 0, cropB: 0 },
    fit: original.fit,
    volume: original.volume,
    muted: original.muted,
    fades: { in: first ? original.fades.in : 0, out: last ? original.fades.out : 0 },
    effects: original.effects,
    mask: original.mask,
    blendMode: original.blendMode,
    keyframes: remapKeyframes(original.keyframes, offset, duration),
    transitionIn: first ? original.transitionIn : undefined,
    transitionOut: last ? original.transitionOut : undefined,
    groupId: original.groupId,
    label: original.label,
    locked: original.locked,
    name,
  };
}

export interface CropBakeResult {
  blob: Blob;
  width: number;
  height: number;
  duration: number;
  container: 'mp4' | 'webm';
  hasAudio: boolean;
}

function closestAspect(ratio: number): Project['settings']['aspect'] {
  const r = Math.max(0.01, ratio);
  const options: [Project['settings']['aspect'], number][] = [
    ['16:9', 16 / 9], ['9:16', 9 / 16], ['1:1', 1], ['4:5', 4 / 5],
  ];
  let best = options[0];
  for (const o of options) {
    if (Math.abs(Math.log(o[1] / r)) < Math.abs(Math.log(best[1] / r))) best = o;
  }
  return best[0];
}

export async function bakeClipCrop(
  project: Project,
  clip: Clip,
  loadBlob: BlobLoader,
  onProgress: (p: VideoExportProgress) => void,
  signal?: AbortSignal,
  quality: ExportQuality = 'high',
  segment?: BakeSegment,
): Promise<CropBakeResult> {
  if (clip.kind !== 'media' || !clip.mediaId) throw new Error('Select a media clip first.');
  const asset = getMedia(project, clip.mediaId);
  if (!asset) throw new Error('That clip’s media is missing.');

  const sw = asset.width || project.settings.width;
  const sh = asset.height || project.settings.height;
  const tr = clip.transform;
  const x = Math.max(0, tr.cropL) * sw;
  const y = Math.max(0, tr.cropT) * sh;
  const w = Math.max(0, 1 - tr.cropL - tr.cropR) * sw;
  const h = Math.max(0, 1 - tr.cropT - tr.cropB) * sh;
  if (w < 8 || h < 8) throw new Error('The crop region is too small to bake.');

  // Even dimensions are required by H.264. Native region pixels are kept at
  // 1:1 — no upscale, no letterboxing inside the baked file.
  const width = Math.max(2, Math.round(w / 2) * 2);
  const height = Math.max(2, Math.round(h / 2) * 2);
  const trackId = uid('trk');
  const temp: Project = {
    ...project,
    name: `Baked crop — ${asset.name}`,
    settings: { ...project.settings, aspect: closestAspect(width / height), width, height },
    media: [asset],
    tracks: [{ id: trackId, kind: 'video', name: 'Bake', locked: false, muted: false, hidden: false }],
    clips: [{
      // Only the crop is flattened here. Everything else (look, mask, blend,
      // opacity, fades, transitions, keyframes) is copied onto the replacement
      // clip by bakePartClip and must NOT be rendered into the baked file, or
      // it would be applied twice.
      ...clip,
      id: uid('clip'),
      trackId,
      start: 0,
      inPoint: segment?.inPoint ?? clip.inPoint,
      duration: segment?.duration ?? clip.duration,
      fit: 'fill',
      transform: {
        ...defaultTransform(),
        cropL: Math.max(0, tr.cropL), cropR: Math.max(0, tr.cropR),
        cropT: Math.max(0, tr.cropT), cropB: Math.max(0, tr.cropB),
      },
      volume: 1,
      muted: false,
      fades: { in: 0, out: 0 },
      effects: [],
      mask: undefined,
      blendMode: undefined,
      transitionIn: undefined,
      transitionOut: undefined,
      keyframes: [],
      groupId: undefined,
      label: undefined,
      locked: false,
      name: `${asset.name} · region`,
    }],
  };
  const out = await exportVideo(temp, loadBlob, {
    quality, scale: 1, includeAudio: true,
    // Draft/standard use the faster realtime encoder path; high uses quality.
    latencyMode: quality === 'high' ? 'quality' : 'realtime',
  }, onProgress, signal);
  return {
    blob: out.blob, width: out.width, height: out.height,
    duration: projectDuration(temp), container: out.container, hasAudio: out.hasAudio,
  };
}

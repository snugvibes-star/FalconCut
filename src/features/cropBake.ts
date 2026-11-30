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
import { getMedia, projectDuration, uid, type Clip, type Project } from '../../engine';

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
 */
export function planBakeChunks(clip: Clip, asset: { size?: number; duration?: number }): BakeSegment[] {
  const duration = Math.max(0, clip.duration);
  if (duration <= 0) return [];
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

export interface CropBakeResult {
  blob: Blob;
  width: number;
  height: number;
  duration: number;
  container: 'mp4' | 'webm';
  hasAudio: boolean;
}

function closestAspect(ratio: number): Project['settings']['aspect'] {
  if (ratio > 1.2) return '16:9';
  if (ratio < 0.8) return '9:16';
  if (ratio > 0.95 && ratio < 1.05) return '1:1';
  return '4:5';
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
      ...clip,
      id: uid('clip'),
      trackId,
      start: 0,
      inPoint: segment?.inPoint ?? clip.inPoint,
      duration: segment?.duration ?? clip.duration,
      fit: 'fill',
      // Linked video halves are muted on the timeline; the baked file must
      // carry the source audio itself, so mix it at full volume here.
      volume: 1,
      name: `${asset.name} · region`,
      // Keep the crop fields: drawMediaLayer uses them as the SOURCE rect.
      // Output size equals that rect, so fit:'fill' maps it 1:1 into the file.
      transform: {
        ...tr, x: 0, y: 0, scale: 1, rotation: 0, skewX: 0, skewY: 0, opacity: 1,
      },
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

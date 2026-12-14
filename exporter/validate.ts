/**
 * Post-flight export validation.
 *
 * A rendered file is decoded back before it is offered for download and
 * checked against the project it came from: right size, right length, and not
 * a black rectangle where the timeline has picture. This is the cheapest way
 * to keep the app's core promise — a file that looks finished must play
 * finished.
 *
 * The validator never blocks a good export. Every failure mode it can hit
 * (slow decode, unsupported container, no <video> element) resolves as
 * "could not verify" rather than as an error, and only a MEASURED contradiction
 * between file and project is reported as a problem.
 */
import { getMedia, projectDuration, type Project } from '../engine/types';

export interface ValidationSample {
  t: number;
  /** Mean luma 0-255 of the decoded frame. */
  luma: number;
}

export interface ExportValidation {
  /** True when nothing contradicts the project (or nothing could be measured). */
  ok: boolean;
  /** False when the checks could not run at all. */
  verified: boolean;
  width: number;
  height: number;
  duration: number;
  expectedDuration: number;
  samples: ValidationSample[];
  issues: string[];
}

const SAMPLE_W = 160;
const SAMPLE_H = 90;
/** Below this mean luma a frame is treated as black. */
const BLACK_LUMA = 2.5;
/** Seeks slower than this are abandoned: never hang an export on the checker. */
const SEEK_TIMEOUT_MS = 4000;
const META_TIMEOUT_MS = 8000;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function meanLuma(canvas: HTMLCanvasElement, video: HTMLVideoElement): number {
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return -1;
    ctx.drawImage(video, 0, 0, SAMPLE_W, SAMPLE_H);
    const data = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    return sum / (data.length / 4);
  } catch {
    // A tainted/incomplete frame is "could not measure", never a black frame.
    return -1;
  }
}

/** True when the timeline itself has picture at this time. Used so a project
 *  that legitimately starts on black (a fade-in, a gap, a black background)
 *  is never reported as broken. Audio-only clips do not count as picture, so a
 *  music-only timeline is not flagged for producing a black video. */
export function projectHasPictureAt(project: Project, t: number): boolean {
  const hidden = new Set(project.tracks.filter((tr) => tr.hidden).map((tr) => tr.id));
  return project.clips.some((c) => {
    if (hidden.has(c.trackId)) return false;
    if (t < c.start || t >= c.start + c.duration) return false;
    if (c.kind === 'media') {
      const asset = getMedia(project, c.mediaId);
      return !!asset && asset.type !== 'audio';
    }
    if (c.kind === 'motif' || c.kind === 'drawing') return true;
    if (c.kind === 'text' && c.text) return true;
    return false;
  });
}

export async function validateVideoBlob(
  blob: Blob,
  project: Project,
  expected: { width: number; height: number },
  signal?: AbortSignal,
): Promise<ExportValidation> {
  const expectedDuration = projectDuration(project);
  const result: ExportValidation = {
    ok: true, verified: false,
    width: 0, height: 0, duration: 0, expectedDuration,
    samples: [], issues: [],
  };
  if (typeof document === 'undefined' || !blob.size) {
    result.issues.push('The encoder returned an empty file.');
    result.ok = false;
    return result;
  }

  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_W;
  canvas.height = SAMPLE_H;

  try {
    video.src = url;
    // Metadata first: without it nothing can be measured.
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      video.addEventListener('loadedmetadata', finish, { once: true });
      video.addEventListener('error', finish, { once: true });
      setTimeout(finish, META_TIMEOUT_MS);
    });

    result.width = video.videoWidth;
    result.height = video.videoHeight;
    result.duration = Number.isFinite(video.duration) ? video.duration : 0;

    if (!result.width || !result.height) {
      result.issues.push('The file has no decodable video track — no player can open it.');
      result.ok = false;
      return result;
    }
    if (Math.abs(result.width - expected.width) > 2 || Math.abs(result.height - expected.height) > 2) {
      result.issues.push(`The file is ${result.width}×${result.height} but the project exports ${expected.width}×${expected.height}.`);
    }
    const lengthTolerance = Math.max(0.5, expectedDuration * 0.03);
    if (result.duration > 0 && Math.abs(result.duration - expectedDuration) > lengthTolerance) {
      result.issues.push(`The file runs ${result.duration.toFixed(2)}s but the timeline is ${expectedDuration.toFixed(2)}s.`);
    }
    result.verified = true;

    // Sample across the body of the file, skipping the first/last frame where
    // encoders legitimately hold a reference frame.
    const times = [0.15, 0.35, 0.55, 0.75, 0.92]
      .map((f) => f * (result.duration || expectedDuration))
      .filter((t) => t > 0 && t < (result.duration || expectedDuration) - 0.05);

    for (const t of times) {
      if (signal?.aborted) break;
      let luma = -1;
      try {
        luma = await new Promise<number>((resolve) => {
          let settled = false;
          const settle = (v: number) => { if (!settled) { settled = true; resolve(v); } };
          video.addEventListener('seeked', () => settle(meanLuma(canvas, video)), { once: true });
          video.addEventListener('error', () => settle(-1), { once: true });
          setTimeout(() => settle(-1), SEEK_TIMEOUT_MS);
          try { video.currentTime = t; } catch { settle(-1); }
        });
      } catch { luma = -1; }
      if (luma < 0) continue; // could not measure — not evidence of a problem
      result.samples.push({ t, luma });
      if (luma <= BLACK_LUMA && projectHasPictureAt(project, t)) {
        result.issues.push(`The file is black at ${t.toFixed(1)}s, where the timeline has picture.`);
      }
    }

    if (result.issues.length) result.ok = false;
    return result;
  } finally {
    video.pause();
    video.removeAttribute('src');
    try { video.load(); } catch { /* already detached */ }
    URL.revokeObjectURL(url);
    await wait(0);
  }
}

/** One-line summary for a toast or the export dialog. */
export function describeValidation(v: ExportValidation): string {
  if (!v.verified) return 'Export finished; the file could not be re-opened for checking.';
  if (v.ok) {
    const avg = v.samples.length
      ? v.samples.reduce((a, s) => a + s.luma, 0) / v.samples.length
      : 0;
    return `Verified ${v.width}×${v.height}, ${v.duration.toFixed(1)}s, ${v.samples.length} frames sampled (mean luma ${avg.toFixed(0)}).`;
  }
  return v.issues.join(' ');
}

/**
 * One-click composition layouts built from ordinary clip transforms.
 * No special renderer path: preview, proxy-free playback and export all read
 * the same clip fields, so these layouts survive save/reload and undo.
 */
import { defaultTransform, type Transform } from '../../engine/types';

export type PipCorner = 'tl' | 'tr' | 'bl' | 'br';
export type SplitDirection = 'lr' | 'tb';

/** PIP scale is a fraction of the project's smaller edge. */
export const PIP_SCALE = 0.3;
export const PIP_MARGIN = 0.04;

export function pipTransform(projectW: number, projectH: number, corner: PipCorner): Transform {
  const min = Math.min(projectW, projectH);
  const margin = min * PIP_MARGIN;
  // The drawn PIP is the project frame scaled uniformly, so its half extents
  // are per-axis — using the smaller edge for both pushed it off-screen.
  const halfW = (projectW * PIP_SCALE) / 2;
  const halfH = (projectH * PIP_SCALE) / 2;
  const x = (corner === 'tl' || corner === 'bl' ? -1 : 1) * (projectW / 2 - margin - halfW);
  const y = (corner === 'tl' || corner === 'tr' ? -1 : 1) * (projectH / 2 - margin - halfH);
  return { ...defaultTransform(), scale: PIP_SCALE, x, y };
}

/** Crop + offset for one half of a split-screen pair. */
export function splitTransform(projectW: number, projectH: number, direction: SplitDirection, side: 0 | 1): { fit: 'contain'; transform: Transform } {
  const t = defaultTransform();
  if (direction === 'lr') {
    // Contain fits the half-width source region to half the frame at 1:1.
    if (side === 0) { t.cropR = 0.5; t.x = -projectW / 4; }
    else { t.cropL = 0.5; t.x = projectW / 4; }
  } else {
    if (side === 0) { t.cropB = 0.5; t.y = -projectH / 4; }
    else { t.cropT = 0.5; t.y = projectH / 4; }
  }
  return { fit: 'contain', transform: t };
}

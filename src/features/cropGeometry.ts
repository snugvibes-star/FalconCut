/**
 * Pure geometry shared by the crop overlay and the renderer.
 *
 * The crop rectangle is expressed in SOURCE pixels, but the user drags it on
 * a preview where the source is framed by the clip's `fit` mode. Keeping the
 * mapping in one tested place prevents the box from drifting away from the
 * pixels that actually reach the export.
 */
import { computeLayerRect } from '../../engine/previewLayout';
import { defaultTransform } from '../../engine/types';

export type FitMode = 'cover' | 'contain' | 'fill';

export interface Framing {
  /** Source→project scale on each axis (non-uniform only for `fill`). */
  fsX: number;
  fsY: number;
  /** Project-space offset of the source frame (negative when cropped). */
  ox: number;
  oy: number;
}

/** Match engine/render.ts drawMediaLayer's fit calculation exactly. */
export function fitFraming(fit: FitMode, sw: number, sh: number, W: number, H: number): Framing {
  const r = computeLayerRect({ w: sw, h: sh }, { w: W, h: H }, defaultTransform(), fit);
  return { fsX: r.scaleX, fsY: r.scaleY, ox: (W - r.cw * r.scaleX) / 2, oy: (H - r.ch * r.scaleY) / 2 };
}

/** Project pixel → source pixel. */
export function projectToSource(px: number, py: number, f: Framing): { x: number; y: number } {
  return { x: (px - f.ox) / f.fsX, y: (py - f.oy) / f.fsY };
}

/** Source pixel → project pixel. */
export function sourceToProject(x: number, y: number, f: Framing): { px: number; py: number } {
  return { px: f.ox + x * f.fsX, py: f.oy + y * f.fsY };
}

/**
 * Pure geometry shared by the crop overlay and the renderer.
 *
 * The crop rectangle is expressed in SOURCE pixels, but the user drags it on
 * a preview where the source is framed by the clip's `fit` mode. Keeping the
 * mapping in one tested place prevents the box from drifting away from the
 * pixels that actually reach the export.
 */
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
  const baseX = sw > 0 ? W / sw : 1;
  const baseY = sh > 0 ? H / sh : 1;
  const fsX = fit === 'fill' ? baseX : fit === 'contain' ? Math.min(baseX, baseY) : Math.max(baseX, baseY);
  const fsY = fit === 'fill' ? baseY : fsX;
  return { fsX, fsY, ox: (W - sw * fsX) / 2, oy: (H - sh * fsY) / 2 };
}

/** Project pixel → source pixel. */
export function projectToSource(px: number, py: number, f: Framing): { x: number; y: number } {
  return { x: (px - f.ox) / f.fsX, y: (py - f.oy) / f.fsY };
}

/** Source pixel → project pixel. */
export function sourceToProject(x: number, y: number, f: Framing): { px: number; py: number } {
  return { px: f.ox + x * f.fsX, py: f.oy + y * f.fsY };
}

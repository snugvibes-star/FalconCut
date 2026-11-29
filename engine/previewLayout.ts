/**
 * One geometry source for preview, overlay hit-testing, thumbnails and export.
 * Divergent copies of the fit math are what made the canvas shrink at random
 * timeline positions instead of staying letterboxed.
 */
import type { Clip, Transform } from './types';

export interface Size { w: number; h: number }
export interface PreviewLayout {
  cssW: number; cssH: number;
  backingW: number; backingH: number;
  renderScale: number;
  scrollable: boolean;
  fitScale: number;
}

const GUTTER = 24;
const positive = (v: number, fallback = 1) => (Number.isFinite(v) && v > 0 ? v : fallback);

export function computePreviewLayout(container: Size, project: Size, zoom: 'fit' | number, dpr = 1): PreviewLayout {
  const pw = positive(project.w), ph = positive(project.h);
  const cw = Math.max(0, container.w), ch = Math.max(0, container.h);
  const fitScale = cw && ch ? Math.max(0, Math.min((cw - GUTTER) / pw, (ch - GUTTER) / ph)) : 0;
  const scale = zoom === 'fit' ? fitScale : positive(zoom);
  const cssW = Math.max(0, Math.floor(pw * scale));
  const cssH = Math.max(0, Math.floor(ph * scale));
  const ratio = Math.max(1, positive(dpr));
  return {
    cssW, cssH,
    backingW: Math.max(1, Math.round(cssW * ratio)),
    backingH: Math.max(1, Math.round(cssH * ratio)),
    renderScale: cssW > 0 ? cssW / pw : 0,
    scrollable: zoom !== 'fit' && (cssW > cw || cssH > ch),
    fitScale,
  };
}

export interface LayerRect {
  sx: number; sy: number; cw: number; ch: number;
  scaleX: number; scaleY: number;
  drawW: number; drawH: number;
}

/** The exact fit/crop calculation used by engine/render.ts. */
export function computeLayerRect(source: Size, project: Size, tr: Transform, fit: Clip['fit']): LayerRect {
  const sw = positive(source.w), sh = positive(source.h);
  const W = positive(project.w), H = positive(project.h);
  const cw = sw * Math.max(0, 1 - tr.cropL - tr.cropR);
  const ch = sh * Math.max(0, 1 - tr.cropT - tr.cropB);
  let scaleX: number, scaleY: number;
  if (fit === 'fill') { scaleX = W / cw; scaleY = H / ch; }
  else {
    const s = fit === 'contain' ? Math.min(W / cw, H / ch) : Math.max(W / cw, H / ch);
    scaleX = s; scaleY = s;
  }
  return { sx: tr.cropL * sw, sy: tr.cropT * sh, cw, ch, scaleX, scaleY, drawW: cw * scaleX, drawH: ch * scaleY };
}

export function layerBounds(rect: LayerRect, project: Size, tr: Transform) {
  return {
    cx: positive(project.w) / 2 + tr.x,
    cy: positive(project.h) / 2 + tr.y,
    hw: Math.max(0, (rect.drawW * tr.scale) / 2),
    hh: Math.max(0, (rect.drawH * tr.scale) / 2),
  };
}

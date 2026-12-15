/**
 * THE deterministic renderer. renderFrame(project, t, ctx, resolver) draws the
 * exact frame for time t. Preview and export both call this — identical output.
 * Pure with respect to (project, t, resolver state). No DOM, no globals that
 * affect pixels, so it also runs in a worker with OffscreenCanvas.
 */
import type { Clip, Project, Transform } from './types';
import { getMedia, defaultTransform, sourceTimeOf } from './types';
import { evalKeyframes, keyframesByPath, NO_KEYFRAMES } from './easing';
import { resolveEffects, drawVignette } from './effects';
import { applyPixelOpsFast } from './gl/colorPass';
import { bakeLut } from './luts';
import { layoutCaption, drawCaption } from './captions';
import { drawGenerator } from './generators';
import { drawMotif } from './motifs';
import { strokeBounds, boundsSize, drawStrokes, type Bounds } from './drawing';
import type { DrawingStroke } from './types';
import type { MediaResolver } from './media';
import { computeLayerRect } from './previewLayout';

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

let filterSupport: boolean | null = null;
export function supportsFilter(ctx: Ctx2D): boolean {
  if (filterSupport === null) {
    try { filterSupport = typeof (ctx as CanvasRenderingContext2D).filter === 'string'; } catch { filterSupport = false; }
  }
  return filterSupport;
}

let fxCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
let fxCtx: Ctx2D | null = null;
const genCanvases = new Map<string, HTMLCanvasElement | OffscreenCanvas>();

function makeCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function getFx(w: number, h: number): { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx2D } {
  if (!fxCanvas) { fxCanvas = makeCanvas(w, h); fxCtx = fxCanvas.getContext('2d', { willReadFrequently: true }) as Ctx2D; }
  if (fxCanvas.width !== w || fxCanvas.height !== h) { fxCanvas.width = w; fxCanvas.height = h; }
  return { canvas: fxCanvas, ctx: fxCtx! };
}

/** Masks need their own buffer: with an effect also active, sharing getFx()
 * resizes and clears the matte canvas while it is being composited. */
let maskCanvas: HTMLCanvasElement | OffscreenCanvas | null = null;
let maskCtx: Ctx2D | null = null;
function getMaskFx(w: number, h: number): { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx2D } {
  if (!maskCanvas) { maskCanvas = makeCanvas(w, h); maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true }) as Ctx2D; }
  if (maskCanvas.width !== w || maskCanvas.height !== h) { maskCanvas.width = w; maskCanvas.height = h; }
  return { canvas: maskCanvas, ctx: maskCtx! };
}

/** Browser 2D contexts default to low-quality (bilinear) resampling. Crops and
 * export upscales are exactly the cases where that shows, so ask for the best
 * filter the browser implements. Setting an unknown property on a stub/test
 * context is harmless. */
function highQualityResample(ctx: Ctx2D): void {
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
}

/** Effect scratch canvases must not throw away source detail before the frame
 * is composited: a 1600 px scratch upscaled into a 4K export is visibly soft.
 * Keep at least 4K (or the output size, whichever is larger) while capping
 * memory for extreme scale values. */
function scratchCap(w: number, h: number): number {
  return Math.min(8192, Math.max(3840, w, h));
}

export function resolvedTransform(clip: Clip, localT: number): Transform {
  // Merge defaults so projects saved before skewX/skewY still render.
  const tr = { ...defaultTransform(), ...clip.transform };
  if (!clip.keyframes.length) return tr;
  const byPath = keyframesByPath(clip.keyframes);
  const kf = (path: string, base: number) => {
    const keys = byPath.get(path);
    return keys ? evalKeyframes(keys, localT, base) : base;
  };
  tr.x = kf('transform.x', tr.x);
  tr.y = kf('transform.y', tr.y);
  tr.scale = kf('transform.scale', tr.scale);
  tr.rotation = kf('transform.rotation', tr.rotation);
  tr.skewX = kf('transform.skewX', tr.skewX);
  tr.skewY = kf('transform.skewY', tr.skewY);
  tr.opacity = kf('transform.opacity', tr.opacity);
  return tr;
}

export function clipVolumeAt(clip: Clip, localT: number): number {
  // Mute is independent of automation: a hard-muted clip stays silent even when
  // a volume keyframe would otherwise bring it back up.
  if (clip.muted) return 0;
  const keys = clip.keyframes.length ? clip.keyframes.filter((k) => k.path === 'volume') : NO_KEYFRAMES;
  return Math.max(0, evalKeyframes(keys, localT, clip.volume));
}

interface LayerOpts { alpha?: number; dx?: number; extraScale?: number; extraRotation?: number; clipRect?: [number, number, number, number]; composite?: GlobalCompositeOperation }

/** Shape path in frame-normalized coordinates. Used for rect/ellipse/polygon
 * mattes; the mask is applied as an alpha operation so it can be soft-edged. */
function maskPath(ctx: Ctx2D, mask: NonNullable<Clip['mask']>, W: number, H: number) {
  if (mask.shape === 'polygon' && mask.points && mask.points.length >= 3) {
    mask.points.forEach((p, i) => {
      const x = Math.max(0, Math.min(1, p.x)) * W, y = Math.max(0, Math.min(1, p.y)) * H;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
  } else if (mask.shape === 'ellipse') {
    const cx = (mask.x + mask.w / 2) * W, cy = (mask.y + mask.h / 2) * H;
    ctx.ellipse(cx, cy, Math.max(1, mask.w * W / 2), Math.max(1, mask.h * H / 2), 0, 0, Math.PI * 2);
  } else {
    ctx.rect(mask.x * W, mask.y * H, Math.max(1, mask.w * W), Math.max(1, mask.h * H));
  }
}

function drawMediaLayer(p: Project, clip: Clip, t: number, ctx: Ctx2D, resolver: MediaResolver | null, o: LayerOpts = {}) {
  const W = p.settings.width, H = p.settings.height;
  const asset = getMedia(p, clip.mediaId);
  if (!asset) return;
  const localT = t - clip.start;
  const srcT = sourceTimeOf(clip, t);
  const tr = resolvedTransform(clip, localT);
  // Video fade in/out (visual half of clip.fades — audio.ts applies the
  // audible half with equal-power curves; video uses the standard linear
  // alpha ramp so preview and export agree).
  let vf = 1;
  if (clip.fades.in > 0 && localT < clip.fades.in) vf = Math.max(0, localT / clip.fades.in);
  if (clip.fades.out > 0 && localT > clip.duration - clip.fades.out) vf = Math.max(0, (clip.duration - localT) / clip.fades.out);
  const alpha = Math.max(0, Math.min(1, tr.opacity * vf * (o.alpha ?? 1)));
  if (alpha <= 0.003) return;

  let source: CanvasImageSource | null = null;
  let sw = asset.width || W, sh = asset.height || H;
  if (asset.type === 'generator' && asset.generator) {
    let gc = genCanvases.get(asset.id);
    if (!gc) { gc = makeCanvas(sw, sh); genCanvases.set(asset.id, gc); }
    if (gc.width !== sw || gc.height !== sh) { gc.width = sw; gc.height = sh; }
    const gctx = gc.getContext('2d') as Ctx2D;
    drawGenerator(gctx, asset.generator, srcT, sw, sh);
    source = gc;
  } else if (asset.type === 'image' || asset.type === 'video') {
    source = resolver?.frame(asset.id, srcT, clip.id) ?? null;
    const size = resolver?.size(asset.id);
    if (size) { sw = size.width; sh = size.height; }
    if (!source) return;
  } else return;

  // One fit/crop calculation for preview, export and hit testing.
  const rect = computeLayerRect({ w: sw, h: sh }, { w: W, h: H }, tr, clip.fit);
  const { sx, sy, cw, ch } = rect;
  if (cw <= 2 || ch <= 2) return;
  const drawW = rect.drawW * tr.scale * (o.extraScale ?? 1);
  const drawH = rect.drawH * tr.scale * (o.extraScale ?? 1);

  // Only the part of the layer that intersects the frame can reach the output.
  // A cover-fitted landscape source in a portrait project (or any zoomed
  // layer) used to push the WHOLE layer through the effect scratch: for
  // 1080x1920 that was 3413x1920 = 6.5 MP of grades, readbacks and resampling
  // for 2.1 MP of visible picture. With rotation/skew the intersection is a
  // quad, so the full layer is kept there.
  let visL = -drawW / 2, visT = -drawH / 2, visW = drawW, visH = drawH;
  if (Math.abs(tr.rotation + (o.extraRotation ?? 0)) < 0.01 && Math.abs(tr.skewX) < 0.01 && Math.abs(tr.skewY) < 0.01) {
    const cx = W / 2 + tr.x + (o.dx ?? 0);
    const cy = H / 2 + tr.y;
    let l = Math.max(-drawW / 2, -cx), rr = Math.min(drawW / 2, W - cx);
    let tp = Math.max(-drawH / 2, -cy), bb = Math.min(drawH / 2, H - cy);
    if (o.clipRect) {
      const [rx, ry, rw0, rh0] = o.clipRect;
      l = Math.max(l, rx - cx); rr = Math.min(rr, rx + rw0 - cx);
      tp = Math.max(tp, ry - cy); bb = Math.min(bb, ry + rh0 - cy);
    }
    if (rr - l <= 0.5 || bb - tp <= 0.5) return;
    visL = l; visT = tp; visW = rr - l; visH = bb - tp;
  }

  const fx = resolveEffects(clip, localT, supportsFilter(ctx));
  const mask = resolvedMask(clip, localT);
  const useMask = !!mask && mask.shape !== 'none' && (
    mask.shape === 'polygon' ? (mask.points?.length ?? 0) >= 3 : mask.w > 0 && mask.h > 0
  );
  /* A matte is an alpha operation on the composited layer, not a hard ctx.clip:
     that allows feathering, inversion and polygons, and keeps the matte fixed
     in frame space while the media underneath keeps its own transform. */
  let outCtx: Ctx2D = ctx;
  let maskLayer: ReturnType<typeof getFx> | null = null;
  if (useMask) {
    maskLayer = getMaskFx(W, H);
    maskLayer.ctx.setTransform(1, 0, 0, 1, 0, 0);
    maskLayer.ctx.clearRect(0, 0, W, H);
    outCtx = maskLayer.ctx;
  }
  outCtx.save();
  if (o.clipRect) { outCtx.beginPath(); outCtx.rect(...o.clipRect); outCtx.clip(); }
  outCtx.globalAlpha = alpha;
  // Blend mode is applied when compositing the masked layer back to the frame.
  if (!useMask) {
    if (o.composite) outCtx.globalCompositeOperation = o.composite;
    else if (clip.blendMode && clip.blendMode !== 'normal') outCtx.globalCompositeOperation = clip.blendMode;
  }
  outCtx.translate(W / 2 + tr.x + (o.dx ?? 0), H / 2 + tr.y);
  outCtx.rotate(((tr.rotation + (o.extraRotation ?? 0)) * Math.PI) / 180);
  if (Math.abs(tr.skewX) > 0.01 || Math.abs(tr.skewY) > 0.01) {
    outCtx.transform(1, Math.tan((tr.skewY * Math.PI) / 180), Math.tan((tr.skewX * Math.PI) / 180), 1, 0, 0);
  }

  const useScratch = fx.needsPixels || (fx.filter !== '' && !supportsFilter(ctx));
  if (fx.lut) {
    const lutObj = p.luts?.find((l) => l.id === fx.lut!.lut.id);
    if (lutObj) { fx.lut.lut = lutObj; fx.lut.baked = bakeLut(lutObj); }
    else fx.lut = undefined;
  }
  highQualityResample(outCtx);
  // A pure CSS-filter grade needs no pixel pass: applying the filter to the
  // single layer draw is the same picture as round-tripping through the
  // scratch canvas (which cost an extra full-layer draw and resample).
  if (fx.filter && !fx.needsPixels && supportsFilter(outCtx)) {
    outCtx.filter = fx.filter;
    outCtx.drawImage(source, sx, sy, cw, ch, visL, visT, visW, visH);
    outCtx.filter = 'none';
  } else if (useScratch || fx.filter) {
    // Use the actual destination canvas: an upscaled export renders into a
    // larger canvas than p.settings, and the scratch must not become the
    // bottleneck there either.
    const outScale = ctx.canvas.width / Math.max(1, p.settings.width);
    const capW = scratchCap(ctx.canvas.width, ctx.canvas.height);
    // drawW/drawH are in project coordinates; rasterize the scratch at the
    // destination canvas's scale so an upscaled export never stretches a
    // project-resolution intermediate. Only the visible intersection is
    // rasterized, so the scratch is never bigger than the output canvas.
    const rw = Math.max(2, Math.min(Math.round(visW * outScale), capW));
    const rh = Math.max(2, Math.round((rw * visH) / Math.max(1, visW)));
    const { canvas: fc, ctx: fctx } = getFx(rw, rh);
    fctx.save();
    fctx.setTransform(1, 0, 0, 1, 0, 0);
    fctx.clearRect(0, 0, rw, rh);
    highQualityResample(fctx);
    fctx.filter = supportsFilter(ctx) ? fx.filter || 'none' : 'none';
    // Source rectangle of just the visible part, in source pixels.
    const srcX = sx + ((visL + drawW / 2) / Math.max(1, drawW)) * cw;
    const srcY = sy + ((visT + drawH / 2) / Math.max(1, drawH)) * ch;
    const srcW = cw * (visW / Math.max(1, drawW));
    const srcH = ch * (visH / Math.max(1, drawH));
    fctx.drawImage(source, srcX, srcY, srcW, srcH, 0, 0, rw, rh);
    fctx.filter = 'none';
    fctx.restore();
    if (fx.needsPixels) applyPixelOpsFast(fc, fx, supportsFilter(ctx));
    highQualityResample(outCtx);
    outCtx.drawImage(fc, visL, visT, visW, visH);
  } else {
    outCtx.drawImage(source, sx, sy, cw, ch, -drawW / 2, -drawH / 2, drawW, drawH);
  }
  if (fx.vignette > 0.01) {
    outCtx.save();
    outCtx.beginPath();
    outCtx.rect(-drawW / 2, -drawH / 2, drawW, drawH);
    outCtx.clip();
    // drawVignette paints in top-left space. This context's origin is the
    // layer CENTER, so without the translate the gradient landed in the
    // bottom-right quadrant and the fill missed the clip rect.
    outCtx.translate(-drawW / 2, -drawH / 2);
    drawVignette(outCtx, drawW, drawH, fx.vignette);
    outCtx.restore();
  }
  outCtx.restore();

  if (useMask && maskLayer && mask) {
    const mctx = maskLayer.ctx;
    mctx.save();
    mctx.setTransform(1, 0, 0, 1, 0, 0);
    mctx.globalCompositeOperation = mask.invert ? 'destination-out' : 'destination-in';
    const feather = Math.max(0, Math.min(0.25, mask.feather ?? 0)) * Math.min(W, H);
    if (feather > 0.5 && supportsFilter(mctx)) mctx.filter = `blur(${feather.toFixed(1)}px)`;
    mctx.fillStyle = '#fff';
    mctx.beginPath();
    maskPath(mctx, mask, W, H);
    mctx.fill();
    mctx.restore();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (o.composite) ctx.globalCompositeOperation = o.composite;
    else if (clip.blendMode && clip.blendMode !== 'normal') ctx.globalCompositeOperation = clip.blendMode;
    ctx.drawImage(maskLayer.canvas, 0, 0);
    ctx.restore();
  }
}

export function prevClipOnTrack(p: Project, clip: Clip): Clip | undefined {
  // Single pass with no intermediate array: this runs per transitioned clip
  // per frame.
  let best: Clip | undefined;
  let bestEnd = -Infinity;
  const lo = clip.start - 0.5, hi = clip.start + 0.06;
  for (const c of p.clips) {
    if (c.trackId !== clip.trackId || c.kind !== 'media' || c.id === clip.id) continue;
    const end = c.start + c.duration;
    if (end > hi || end <= lo) continue;
    if (end > bestEnd) { bestEnd = end; best = c; }
  }
  return best;
}

export function nextClipOnTrack(p: Project, clip: Clip): Clip | undefined {
  let best: Clip | undefined;
  let bestStart = Infinity;
  const lo = clip.start + clip.duration - 0.06, hi = clip.start + clip.duration + 0.5;
  for (const c of p.clips) {
    if (c.trackId !== clip.trackId || c.kind !== 'media' || c.id === clip.id) continue;
    if (c.start < lo || c.start >= hi) continue;
    if (c.start < bestStart) { bestStart = c.start; best = c; }
  }
  return best;
}

export type BlendTransitionType =
  | 'blend-multiply' | 'blend-screen' | 'blend-overlay' | 'blend-soft-light'
  | 'blend-hard-light' | 'blend-difference' | 'blend-exclusion' | 'blend-lighten'
  | 'blend-darken' | 'blend-color-dodge' | 'blend-color-burn'
  | 'blend-hue' | 'blend-saturation' | 'blend-color' | 'blend-luminosity';

const BLEND_TRANSITIONS: Record<BlendTransitionType, GlobalCompositeOperation> = {
  'blend-multiply': 'multiply',
  'blend-screen': 'screen',
  'blend-overlay': 'overlay',
  'blend-soft-light': 'soft-light',
  'blend-hard-light': 'hard-light',
  'blend-difference': 'difference',
  'blend-exclusion': 'exclusion',
  'blend-lighten': 'lighten',
  'blend-darken': 'darken',
  'blend-color-dodge': 'color-dodge',
  'blend-color-burn': 'color-burn',
  'blend-hue': 'hue',
  'blend-saturation': 'saturation',
  'blend-color': 'color',
  'blend-luminosity': 'luminosity',
};

function drawMediaClip(p: Project, clip: Clip, t: number, ctx: Ctx2D, resolver: MediaResolver | null) {
  const W = p.settings.width, H = p.settings.height;
  const localT = t - clip.start;
  const tin = clip.transitionIn;
  if (tin && localT < tin.duration) {
    const prog = Math.max(0, Math.min(1, localT / tin.duration));
    const smooth = prog * prog * (3 - 2 * prog);
    // Intensity shapes the curve but always reaches 1 at the boundary, so
    // wipes/slides finish and alpha transitions never pop at the cut.
    const e = Math.pow(smooth, 2 - Math.max(0, Math.min(1, tin.intensity ?? 1)));
    const prev = prevClipOnTrack(p, clip);
    const prevT = prev ? prev.start + prev.duration - 0.001 : t;
    switch (tin.type) {
      case 'crossfade':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver);
        drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e });
        break;
      case 'dip-black':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { alpha: 1 - e });
        drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e });
        break;
      case 'dip-white':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { alpha: 1 - e });
        drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e });
        ctx.save(); ctx.globalAlpha = 4 * e * (1 - e) * 0.9; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); ctx.restore();
        break;
      case 'wipe-left':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver);
        drawMediaLayer(p, clip, t, ctx, resolver, { clipRect: [0, 0, e * W, H] });
        break;
      case 'slide-left':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { dx: -e * W });
        drawMediaLayer(p, clip, t, ctx, resolver, { dx: (1 - e) * W });
        break;
      case 'zoom-in':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { alpha: 1 - e, extraScale: 1 + e * 0.12 });
        drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e, extraScale: 1.12 - 0.12 * e });
        break;
      case 'push':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { dx: -e * W });
        drawMediaLayer(p, clip, t, ctx, resolver, { dx: (1 - e) * W });
        break;
      case 'spin':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { alpha: 1 - e, extraRotation: e * 35 });
        drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e, extraRotation: (1 - e) * -35, extraScale: 0.85 + 0.15 * e });
        break;
      case 'glitch': {
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { alpha: 1 - e });
        const jitter = Math.sin(localT * 90) * 12 * (1 - e);
        drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e, dx: jitter });
        ctx.save(); ctx.globalAlpha = 4 * e * (1 - e) * 0.35;
        ctx.fillStyle = e > 0.5 ? '#22D3EE' : '#FF2D95'; ctx.fillRect(0, 0, W, H); ctx.restore();
        break;
      }
      case 'light-leak':
      case 'film':
      case 'cinematic':
        if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver, { alpha: 1 - e });
        drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e });
        ctx.save();
        ctx.globalAlpha = 4 * e * (1 - e);
        ctx.fillStyle = tin.type === 'light-leak' ? '#FF8A3D' : tin.type === 'film' ? '#D8B07A' : '#102040';
        ctx.globalCompositeOperation = tin.type === 'cinematic' ? 'multiply' : 'screen';
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
        break;
      default: {
        // Blend transitions: incoming clip composited over the previous one
        // with the named canvas blend mode (multiply/screen/overlay/…).
        const op = BLEND_TRANSITIONS[tin.type as BlendTransitionType];
        if (op) {
          if (prev) drawMediaLayer(p, prev, prevT, ctx, resolver);
          drawMediaLayer(p, clip, t, ctx, resolver, { alpha: e, composite: op });
        }
        break;
      }
    }
  } else {
    drawMediaLayer(p, clip, t, ctx, resolver);
  }
  const tout = clip.transitionOut;
  if (tout && localT > clip.duration - tout.duration) {
    const prog = Math.max(0, Math.min(1, (localT - (clip.duration - tout.duration)) / tout.duration));
    const smooth = prog * prog * (3 - 2 * prog);
    const e = Math.pow(smooth, 2 - Math.max(0, Math.min(1, tout.intensity ?? 1)));
    const next = nextClipOnTrack(p, clip);
    if (next) {
      // Out transitions are the mirror of in transitions: the following clip
      // is composited over the current one using the selected type.
      const nextT = Math.max(next.start + 0.001, t);
      switch (tout.type) {
        case 'crossfade':
        case 'dip-black':
        case 'dip-white':
          drawMediaLayer(p, next, nextT, ctx, resolver, { alpha: e });
          if (tout.type !== 'crossfade') {
            ctx.save();
            ctx.globalAlpha = tout.type === 'dip-white' ? 4 * e * (1 - e) * 0.9 : 2 * Math.abs(e - 0.5) * 0.8;
            ctx.fillStyle = tout.type === 'dip-white' ? '#fff' : '#000';
            ctx.fillRect(0, 0, W, H);
            ctx.restore();
          }
          break;
        case 'wipe-left':
          drawMediaLayer(p, next, nextT, ctx, resolver, { clipRect: [0, 0, e * W, H] });
          break;
        case 'slide-left':
          drawMediaLayer(p, next, nextT, ctx, resolver, { dx: (1 - e) * W });
          break;
        case 'zoom-in':
          drawMediaLayer(p, next, nextT, ctx, resolver, { alpha: e, extraScale: 1.12 - 0.12 * e });
          break;
        case 'push':
          drawMediaLayer(p, next, nextT, ctx, resolver, { dx: (1 - e) * W });
          break;
        case 'spin':
          drawMediaLayer(p, next, nextT, ctx, resolver, { alpha: e, extraRotation: (1 - e) * -35, extraScale: 0.85 + 0.15 * e });
          break;
        case 'glitch': {
          const jitter = Math.sin(localT * 90) * 12 * e;
          drawMediaLayer(p, next, nextT, ctx, resolver, { alpha: e, dx: jitter });
          ctx.save(); ctx.globalAlpha = 4 * e * (1 - e) * 0.35;
          ctx.fillStyle = '#22D3EE'; ctx.fillRect(0, 0, W, H); ctx.restore();
          break;
        }
        case 'light-leak':
        case 'film':
        case 'cinematic':
          drawMediaLayer(p, next, nextT, ctx, resolver, { alpha: e });
          ctx.save();
          ctx.globalAlpha = 4 * e * (1 - e);
          ctx.fillStyle = tout.type === 'light-leak' ? '#FF8A3D' : tout.type === 'film' ? '#D8B07A' : '#102040';
          ctx.globalCompositeOperation = tout.type === 'cinematic' ? 'multiply' : 'screen';
          ctx.fillRect(0, 0, W, H);
          ctx.restore();
          break;
        default: {
          const op = BLEND_TRANSITIONS[tout.type as BlendTransitionType];
          if (op) drawMediaLayer(p, next, nextT, ctx, resolver, { alpha: e, composite: op });
          break;
        }
      }
    }
    // No successor: a transition needs two clips. Painting black here made a
    // trimmed/moved clip look broken, so simply skip the out transition.
  }
}

/** Adjustment layers: their effects are applied to the already-composited
 * frame, so they affect everything underneath without touching source media. */
function applyAdjustmentLayers(p: Project, t: number, ctx: Ctx2D) {
  const layers = p.clips.filter((c) => c.kind === 'adjustment'
    && t >= c.start && t < c.start + c.duration
    && !p.tracks.find((tr) => tr.id === c.trackId)?.hidden);
  if (!layers.length) return;
  const w = ctx.canvas.width, h = ctx.canvas.height;
  // Each layer is a separate pass: its own local time (so effect keyframes
  // animate), its own opacity and its own blend mode. Stacking order matters.
  for (const c of layers) {
    const effects = c.effects.filter((e) => e.enabled);
    if (!effects.length) continue;
    const localT = Math.max(0, t - c.start);
    const fx = resolveEffects({ ...c, effects }, localT, supportsFilter(ctx));
    if (fx.lut) {
      const lutObj = p.luts?.find((l) => l.id === fx.lut!.lut.id);
      if (lutObj) { fx.lut.lut = lutObj; fx.lut.baked = bakeLut(lutObj); }
      else fx.lut = undefined;
    }
    const scratch = getFx(w, h);
    scratch.ctx.setTransform(1, 0, 0, 1, 0, 0);
    scratch.ctx.clearRect(0, 0, w, h);
    highQualityResample(scratch.ctx);
    // CSS filters must be applied to the scratch copy even when a CPU pass is
    // also needed; otherwise brightness/contrast silently vanish on layers
    // that also contain temperature, grain or a LUT.
    scratch.ctx.filter = supportsFilter(scratch.ctx) ? fx.filter || 'none' : 'none';
    scratch.ctx.drawImage(ctx.canvas, 0, 0);
    scratch.ctx.filter = 'none';
    if (fx.needsPixels) applyPixelOpsFast(scratch.canvas, fx, supportsFilter(ctx));
    // Vignette is a separate radial overlay in the media path; the adjustment
    // pass used to drop it entirely. Scratch is canvas-sized, origin top-left.
    if (fx.vignette > 0.01) drawVignette(scratch.ctx, w, h, fx.vignette);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Opacity is keyframable on any clip: resolve it at local time instead of
    // reading only the base transform.
    const adjTr = resolvedTransform(c, localT);
    ctx.globalAlpha = Math.max(0, Math.min(1, adjTr.opacity));
    if (c.blendMode && c.blendMode !== 'normal') ctx.globalCompositeOperation = c.blendMode;
    highQualityResample(ctx);
    ctx.drawImage(scratch.canvas, 0, 0);
    ctx.restore();
  }
}

/* ---------------- Drawing clips (vector overlay layers) ---------------- */

const drawCache = new Map<string, { key: string; strokes: NonNullable<Clip['drawing']>['strokes']; canvas: HTMLCanvasElement | OffscreenCanvas; bounds: Bounds }>();

/** Rasterize a drawing clip's strokes onto a transparent bbox-sized layer,
 * cached by stroke data (invalidated automatically when the JSON changes). */
function getDrawingLayer(clip: Clip, clipKey: string): { canvas: HTMLCanvasElement | OffscreenCanvas; bounds: Bounds } | null {
  if (!clip.drawing || !clip.drawing.strokes.length) return null;
  const hit = drawCache.get(clipKey);
  // Edits replace the strokes array (set_drawing), so an unchanged reference
  // means unchanged pixels: skip the O(points) bounds walk and JSON string.
  if (hit && hit.strokes === clip.drawing.strokes) return { canvas: hit.canvas, bounds: hit.bounds };
  const bounds0 = strokeBounds(clip.drawing.strokes);
  if (!bounds0) return null;
  const minX = Math.floor(bounds0.minX), minY = Math.floor(bounds0.minY);
  const bounds: Bounds = { minX, minY, maxX: Math.ceil(bounds0.maxX), maxY: Math.ceil(bounds0.maxY) };
  const key = JSON.stringify(clip.drawing.strokes);
  if (hit && hit.key === key) {
    hit.strokes = clip.drawing.strokes;
    return { canvas: hit.canvas, bounds };
  }
  const { w, h } = boundsSize(bounds);
  const canvas = makeCanvas(w, h);
  const c = canvas.getContext('2d') as Ctx2D;
  drawStrokes(c, clip.drawing.strokes, -minX, -minY);
  drawCache.set(clipKey, { key, strokes: clip.drawing.strokes, canvas, bounds });
  return { canvas, bounds };
}

export function clearDrawingCache(clipId?: string) {
  if (clipId) drawCache.delete(clipId); else drawCache.clear();
}

function drawDrawingClip(p: Project, clip: Clip, t: number, ctx: Ctx2D) {
  const layer = getDrawingLayer(clip, clip.id);
  if (!layer) return;
  const localT = t - clip.start;
  const tr = resolvedTransform(clip, localT);
  let vf = 1;
  if (clip.fades.in > 0 && localT < clip.fades.in) vf = Math.max(0, localT / clip.fades.in);
  if (clip.fades.out > 0 && localT > clip.duration - clip.fades.out) vf = Math.max(0, (clip.duration - localT) / clip.fades.out);
  const alpha = Math.max(0, Math.min(1, tr.opacity * vf));
  if (alpha <= 0.003) return;
  const cx = (layer.bounds.minX + layer.bounds.maxX) / 2;
  const cy = (layer.bounds.minY + layer.bounds.maxY) / 2;
  ctx.save();
  if (clip.blendMode && clip.blendMode !== 'normal') ctx.globalCompositeOperation = clip.blendMode;
  ctx.globalAlpha = alpha;
  // Transform about the drawing's own bbox center: identity transform renders
  // the layer exactly where it was drawn; scale/rotation pivot on the element.
  ctx.translate(cx + tr.x, cy + tr.y);
  ctx.rotate((tr.rotation * Math.PI) / 180);
  ctx.scale(tr.scale, tr.scale);
  if (Math.abs(tr.skewX) > 0.01 || Math.abs(tr.skewY) > 0.01) {
    ctx.transform(1, Math.tan((tr.skewY * Math.PI) / 180), Math.tan((tr.skewX * Math.PI) / 180), 1, 0, 0);
  }
  ctx.translate(-cx, -cy);
  ctx.drawImage(layer.canvas, layer.bounds.minX, layer.bounds.minY);
  ctx.restore();
}

/** Draw the exact frame at timeline time t onto ctx (canvas already sized). */
export function renderFrame(p: Project, t: number, ctx: Ctx2D, resolver: MediaResolver | null) {
  const cw = ctx.canvas.width, chh = ctx.canvas.height;
  const s = cw / p.settings.width;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  // Start from a known-clean state every frame. A caller that reuses a canvas
  // (preview re-renders in place; exporters reuse `ctx` across frames) must
  // never inherit `globalAlpha`, composite mode, filter, line dash, text
  // alignment, or stale pixels from a previous frame. Clear before painting
  // the background so a transparent background can't accumulate old frames.
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.filter = 'none';
  ctx.setLineDash?.([]);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.clearRect(0, 0, cw, chh);
  highQualityResample(ctx);
  ctx.fillStyle = p.settings.background || '#000';
  ctx.fillRect(0, 0, cw, chh);
  ctx.scale(s, s);
  // Text tracks are overlays; preserve top-first ordering within each kind.
  const tracks = [...p.tracks].reverse().sort((a, b) => Number(a.kind === 'text') - Number(b.kind === 'text'));
  for (const track of tracks) {
    if (track.kind === 'audio' || track.hidden) continue;
    const clips = p.clips
      .filter((c) => c.trackId === track.id && t >= c.start && t < c.start + c.duration)
      .sort((a, b) => a.start - b.start);
    for (const clip of clips) {
      if (clip.kind === 'media') drawMediaClip(p, clip, t, ctx, resolver);
      else if (clip.kind === 'text' && clip.text) {
        const local = t - clip.start;
        // Text/title clips honour in/out transitions too: they fade over the
        // transition duration instead of popping hard onto the frame. The
        // renderer is shared by preview and export, so this is burned in.
        // `transform.opacity` (and its keyframes) must match overlay hit-
        // testing in `rectFor`: invisible text is not rendered or clickable.
        const tr = resolvedTransform(clip, local);
        let alpha = Math.max(0, Math.min(1, tr.opacity));
        if (clip.transitionIn?.duration) alpha = Math.min(alpha, Math.max(0, local / clip.transitionIn.duration));
        if (clip.transitionOut?.duration) alpha = Math.min(alpha, Math.max(0, (clip.duration - local) / clip.transitionOut.duration));
        if (alpha > 0.003) {
          ctx.save();
          ctx.globalAlpha *= alpha * alpha * (3 - 2 * alpha);
          if (clip.blendMode && clip.blendMode !== 'normal') ctx.globalCompositeOperation = clip.blendMode;
          // Text honours the same transform as media/drawings: x/y offset,
          // scale, rotation and skew around the text anchor. Without this the
          // Inspector's transform controls (and animated transform keyframes)
          // were silently ignored for every title and caption.
          const ax = clip.text.style.x * p.settings.width;
          const ay = clip.text.style.y * p.settings.height;
          ctx.translate(ax + tr.x, ay + tr.y);
          ctx.rotate((tr.rotation * Math.PI) / 180);
          if (Math.abs(tr.skewX) > 0.01 || Math.abs(tr.skewY) > 0.01) {
            ctx.transform(1, Math.tan((tr.skewY * Math.PI) / 180), Math.tan((tr.skewX * Math.PI) / 180), 1, 0, 0);
          }
          ctx.scale(tr.scale, tr.scale);
          ctx.translate(-ax, -ay);
          const layout = layoutCaption(ctx, clip.text.text, clip.text.style, p.settings.width, p.settings.height, local, clip.text.words);
          drawCaption(ctx, layout, clip.text.style, p.settings.width, p.settings.height, local, clip.duration);
          ctx.restore();
        }
      } else if (clip.kind === 'motif' && clip.motif) {
        {
          const tr = resolvedTransform(clip, t - clip.start);
          ctx.save();
          ctx.globalAlpha *= Math.max(0, Math.min(1, tr.opacity));
          ctx.translate(p.settings.width / 2 + tr.x, p.settings.height / 2 + tr.y);
          ctx.rotate((tr.rotation * Math.PI) / 180);
          ctx.scale(tr.scale, tr.scale);
          ctx.translate(-p.settings.width / 2, -p.settings.height / 2);
          drawMotif(ctx, clip.motif, t - clip.start, clip.duration, p.settings.width, p.settings.height);
          ctx.restore();
        }
      } else if (clip.kind === 'drawing' && clip.drawing) {
        drawDrawingClip(p, clip, t, ctx);
      }
    }
  }
  ctx.restore();
  applyAdjustmentLayers(p, t, ctx);
}

/** Resolve animated mask geometry at a clip-local time. Keyframes are ordinary
 *  clip keyframes — the same ones the Inspector edits — so preview, thumbnails
 *  and export all sample the identical matte. */
export function resolvedMask(clip: Clip, localT: number) {
  const m = clip.mask;
  if (!m) return m;
  const byPath = keyframesByPath(clip.keyframes);
  const ev = (path: string, base: number) => {
    const keys = byPath.get(path);
    return keys ? evalKeyframes(keys, localT, base) : base;
  };
  return {
    ...m,
    x: ev('mask.x', m.x),
    y: ev('mask.y', m.y),
    w: ev('mask.w', m.w),
    h: ev('mask.h', m.h),
    // Evaluate against 0 when the base is unset: a `mask.feather` keyframe on a
    // mask created without an explicit feather used to be silently ignored.
    feather: Math.max(0, ev('mask.feather', m.feather ?? 0)),
    points: m.points?.map((p, i) => ({
      x: ev(`mask.p${i}.x`, p.x),
      y: ev(`mask.p${i}.y`, p.y),
    })),
  };
}

/** Editor-only overlay (never part of exported pixels). */
export function drawSafeZones(ctx: Ctx2D, p: Project, margin = 0.05) {
  const W = p.settings.width, H = p.settings.height;
  const s = ctx.canvas.width / W;
  ctx.save();
  ctx.scale(s, s);
  ctx.strokeStyle = 'rgba(56,189,248,0.5)';
  ctx.setLineDash([8, 8]);
  ctx.lineWidth = 2 / s;
  ctx.strokeRect(W * margin, H * margin, W * (1 - margin * 2), H * (1 - margin * 2));
  if (p.settings.aspect === '9:16') {
    ctx.strokeStyle = 'rgba(251,113,133,0.45)';
    ctx.strokeRect(W * 0.03, H * 0.12, W * 0.94, H * 0.66);
  }
  ctx.restore();
}

/** Rule-of-thirds + centre cross overlay for composition. */
export function drawThirdsGrid(ctx: Ctx2D, p: Project) {
  const W = p.settings.width, H = p.settings.height;
  const s = ctx.canvas.width / W;
  ctx.save();
  ctx.scale(s, s);
  ctx.strokeStyle = 'rgba(255,255,255,0.32)';
  ctx.lineWidth = 1.5 / s;
  ctx.beginPath();
  for (let i = 1; i < 3; i++) {
    ctx.moveTo((W * i) / 3, 0);
    ctx.lineTo((W * i) / 3, H);
    ctx.moveTo(0, (H * i) / 3);
    ctx.lineTo(W, (H * i) / 3);
  }
  ctx.stroke();
  ctx.strokeStyle = 'rgba(76,154,255,0.55)';
  ctx.lineWidth = 1 / s;
  ctx.beginPath();
  ctx.moveTo(W / 2 - W * 0.02, H / 2); ctx.lineTo(W / 2 + W * 0.02, H / 2);
  ctx.moveTo(W / 2, H / 2 - H * 0.02); ctx.lineTo(W / 2, H / 2 + H * 0.02);
  ctx.stroke();
  ctx.restore();
}

export function clearGenCache(mediaId?: string) {
  if (mediaId) genCanvases.delete(mediaId);
  else genCanvases.clear();
}

/** Drop every per-document render cache when switching projects: generator
 *  canvases, drawing rasters and the effect/mask scratch buffers can hold tens
 *  of MB after a 4K session and nothing in a new project can reuse them. */
export function releaseRenderCaches(): void {
  clearGenCache();
  clearDrawingCache();
  if (fxCanvas) { fxCanvas.width = 1; fxCanvas.height = 1; }
  if (maskCanvas) { maskCanvas.width = 1; maskCanvas.height = 1; }
}
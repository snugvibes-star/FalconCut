/**
 * Region Crop / Extract Area workspace.
 *
 * Non-destructive region extraction. Shows the SELECTED media clip's SOURCE
 * frame (ignoring its current crop) fit to the preview; the user drags a
 * rectangle with resizable corners/edges. Everything commits as `set_transform`
 * crop fields — the SAME fields the renderer (preview) and the exporter consume
 * — so no re-encode, no resolution change, source pixels preserved.
 *
 *   - Apply Crop: crops the original clip in place (non-destructive).
 *   - Extract as New Clip: leaves the original untouched and adds an independent
 *     clip (same source mediaId / timing) whose content is only the selected
 *     region, on a free video track.
 *
 * Deliberately minimal UI (drag + two actions) so it fits any canvas aspect,
 * including tall 9:16 projects on small screens.
 */
import { useEffect, useRef, useState } from 'react';
import { useStore } from '../../state/store';
import { useUI } from '../../state/ui';
import { defaultTransform, getMedia, sourceTimeOf, uid, type Action, type Clip, type MediaAsset } from '../../../engine';
import { deleteBlob, getBlob, putBlob } from '../../state/persistence';
import { bakeClipCrop, bakePartClip, needsBake, planBakeChunks } from '../../features/cropBake';
import type { ExportQuality } from '../../../exporter/video';

interface Rect { x: number; y: number; w: number; h: number } // source pixels
type Handle = 'l' | 'r' | 't' | 'b' | 'tl' | 'tr' | 'bl' | 'br';
type Drag =
  | { kind: 'new'; start: { x: number; y: number } }
  | { kind: 'move'; start: { x: number; y: number }; orig: Rect }
  | { kind: 'handle'; h: Handle; start: { x: number; y: number }; orig: Rect };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function clampRect(r: Rect, sw: number, sh: number): Rect {
  const minW = Math.max(8, sw * 0.01), minH = Math.max(8, sh * 0.01);
  let { x, y, w, h } = r;
  w = clamp(w, minW, sw);
  h = clamp(h, minH, sh);
  x = clamp(x, 0, sw - w);
  y = clamp(y, 0, sh - h);
  return { x, y, w, h };
}

export function CropOverlay({ scale }: { scale: number }) {
  const project = useStore((s) => s.project);
  const playhead = useStore((s) => s.playhead);
  const frameTick = useStore((s) => s.frameTick);
  const selection = useStore((s) => s.selection);
  const pool = useStore.getState().pool;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const rectRef = useRef<Rect | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [baking, setBaking] = useState(false);
  const [bakeProgress, setBakeProgress] = useState(0);
  const [bakeQuality, setBakeQuality] = useState<ExportQuality>('standard');
  const bakeAbort = useRef<AbortController | null>(null);

  const clip: Clip | undefined = selection[0] ? project.clips.find((c) => c.id === selection[0]) : undefined;
  const asset = clip && clip.kind === 'media' ? getMedia(project, clip.mediaId) : undefined;
  const usable = !!asset && (asset.type === 'video' || asset.type === 'image');
  const size = usable
    ? pool.size(asset!.id) ?? { width: asset!.width || project.settings.width, height: asset!.height || project.settings.height }
    : null;

  const W = project.settings.width, H = project.settings.height;
  // `scale` is CSS pixels per project pixel (used for pointer hit-testing).
  // The canvas bitmap needs the device-pixel ratio; drawing uses S, pointer
  // mapping keeps using `scale` exactly as in the original crop workspace.
  const dpr = Math.max(1, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
  const S = scale * dpr;
  const fs = size ? Math.min(W / size.width, H / size.height) : 1;
  const ox = size ? (W - size.width * fs) / 2 : 0;
  const oy = size ? (H - size.height * fs) / 2 : 0;

  const clipId = clip?.id;
  const cropSig = clip
    ? `${clip.transform.cropL}|${clip.transform.cropR}|${clip.transform.cropT}|${clip.transform.cropB}`
    : '';
  useEffect(() => {
    if (!clip || !size) { rectRef.current = null; setRect(null); return; }
    const r: Rect = {
      x: (clip.transform.cropL || 0) * size.width,
      y: (clip.transform.cropT || 0) * size.height,
      w: (1 - (clip.transform.cropL || 0) - (clip.transform.cropR || 0)) * size.width,
      h: (1 - (clip.transform.cropT || 0) - (clip.transform.cropB || 0)) * size.height,
    };
    rectRef.current = r;
    setRect(r);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipId, cropSig, size?.width, size?.height]);

  const commitRect = (r: Rect | null) => { rectRef.current = r; setRect(r); };

  const redraw = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dw = Math.max(1, Math.round(W * S)), dh = Math.max(1, Math.round(H * S));
    if (canvas.width !== dw) canvas.width = dw;
    if (canvas.height !== dh) canvas.height = dh;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, dw, dh);
    ctx.fillStyle = '#0b0b0e';
    ctx.fillRect(0, 0, dw, dh);

    if (!size) {
      // Small canvases (9:16 on a phone) get shorter, smaller copy so the
      // hint never overflows the frame.
      const small = dw < 320;
      const fsPx = Math.max(9, Math.min(13, Math.round(dw / 24)));
      ctx.fillStyle = '#d7dbe6';
      ctx.font = `500 ${fsPx}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const lines = small
        ? ['Select a video clip', 'then drag a region']
        : ['Select a video or image clip on the timeline,', 'then drag a region to keep'];
      lines.forEach((line, i) => {
        ctx.fillText(line, dw / 2, dh / 2 + (i - (lines.length - 1) / 2) * fsPx * 1.5);
      });
      ctx.textAlign = 'start';
      ctx.textBaseline = 'alphabetic';
      return;
    }

    const src = usable ? pool.frame(asset!.id, sourceTimeOf(clip!, playhead), clip!.id) : null;
    const ix = ox * S, iy = oy * S, iw = size.width * fs * S, ih = size.height * fs * S;
    if (src) ctx.drawImage(src, ix, iy, iw, ih);
    else { ctx.strokeStyle = '#374151'; ctx.lineWidth = 1; ctx.strokeRect(ix, iy, iw, ih); }

    const r = rectRef.current;
    if (!r) return;
    const rx = (ox + r.x * fs) * S, ry = (oy + r.y * fs) * S;
    const rw = r.w * fs * S, rh = r.h * fs * S;

    ctx.fillStyle = 'rgba(3,4,7,0.72)';
    ctx.fillRect(ix, iy, iw, Math.max(0, ry - iy));
    ctx.fillRect(ix, ry + rh, iw, Math.max(0, iy + ih - (ry + rh)));
    ctx.fillRect(ix, ry, Math.max(0, rx - ix), rh);
    ctx.fillRect(rx + rw, ry, Math.max(0, ix + iw - (rx + rw)), rh);

    ctx.strokeStyle = '#FF3B30'; // selection border — the reference red box
    ctx.lineWidth = 2;
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.strokeStyle = 'rgba(255,59,48,0.45)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 3; i++) {
      ctx.beginPath(); ctx.moveTo(rx + (rw * i) / 3, ry); ctx.lineTo(rx + (rw * i) / 3, ry + rh); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(rx, ry + (rh * i) / 3); ctx.lineTo(rx + rw, ry + (rh * i) / 3); ctx.stroke();
    }
    ctx.fillStyle = '#fff';
    ctx.strokeStyle = '#FF3B30';
    ctx.lineWidth = 1;
    const handles: [number, number][] = [
      [rx, ry], [rx + rw / 2, ry], [rx + rw, ry],
      [rx, ry + rh / 2], [rx + rw, ry + rh / 2],
      [rx, ry + rh], [rx + rw / 2, ry + rh], [rx + rw, ry + rh],
    ];
    for (const [hx, hy] of handles) { ctx.fillRect(hx - 4, hy - 4, 8, 8); ctx.strokeRect(hx - 4, hy - 4, 8, 8); }
  };

  useEffect(redraw);

  const toSource = (e: React.PointerEvent) => {
    const el = canvasRef.current!;
    const r = el.getBoundingClientRect();
    const px = (e.clientX - r.left) / scale;
    const py = (e.clientY - r.top) / scale;
    return { x: clamp((px - ox) / fs, 0, size!.width), y: clamp((py - oy) / fs, 0, size!.height) };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!size || !rectRef.current) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    const p = toSource(e);
    const r = rectRef.current;
    const tol = 12 / scale / fs;
    const near = (a: number, b: number) => Math.abs(a - b) <= tol;
    const nx = near(p.x, r.x) ? 'l' : near(p.x, r.x + r.w) ? 'r' : null;
    const ny = near(p.y, r.y) ? 't' : near(p.y, r.y + r.h) ? 'b' : null;
    if (nx && ny) { dragRef.current = { kind: 'handle', h: `${ny}${nx}` as Handle, start: p, orig: { ...r } }; return; }
    if (nx || ny) { dragRef.current = { kind: 'handle', h: (nx || ny) as Handle, start: p, orig: { ...r } }; return; }
    // A full-frame "crop" cannot be moved anywhere (it is already clamped to
    // the source bounds). Treat a drag inside it as drawing a NEW region, so
    // the user is never stuck with an immovable rectangle.
    const fullFrame = r.w >= size!.width * 0.995 && r.h >= size!.height * 0.995;
    if (!fullFrame && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) {
      dragRef.current = { kind: 'move', start: p, orig: { ...r } };
      return;
    }
    dragRef.current = { kind: 'new', start: p };
    commitRect({ x: p.x, y: p.y, w: 0, h: 0 });
    redraw();
  };

  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || !size) return;
    const p = toSource(e);
    let next: Rect;
    if (drag.kind === 'new') {
      next = { x: Math.min(drag.start.x, p.x), y: Math.min(drag.start.y, p.y), w: Math.abs(p.x - drag.start.x), h: Math.abs(p.y - drag.start.y) };
    } else if (drag.kind === 'move') {
      next = { x: drag.orig.x + (p.x - drag.start.x), y: drag.orig.y + (p.y - drag.start.y), w: drag.orig.w, h: drag.orig.h };
    } else {
      next = resizeHandle(drag.orig, drag.h, p, size.width, size.height);
    }
    commitRect(clampRect(next, size.width, size.height));
    redraw();
  };

  const onUp = () => { dragRef.current = null; redraw(); };

  const patchFromRect = (r: Rect) => ({
    cropL: +clamp(r.x / size!.width, 0, 0.95).toFixed(5),
    cropR: +clamp((size!.width - (r.x + r.w)) / size!.width, 0, 0.95).toFixed(5),
    cropT: +clamp(r.y / size!.height, 0, 0.95).toFixed(5),
    cropB: +clamp((size!.height - (r.y + r.h)) / size!.height, 0, 0.95).toFixed(5),
  });

  /** Crop aspect presets: one tap frames a centered region of a chosen shape. */
  const setAspectPreset = (ratio: number | null) => {
    if (!size) return;
    const cur = rectRef.current ?? { x: 0, y: 0, w: size.width, h: size.height };
    let next: Rect;
    if (ratio == null) {
      next = { x: 0, y: 0, w: size.width, h: size.height };
    } else {
      const cx = cur.x + cur.w / 2, cy = cur.y + cur.h / 2;
      let w = size.width, h = w / ratio;
      if (h > size.height) { h = size.height; w = h * ratio; }
      next = {
        x: clamp(cx - w / 2, 0, size.width - w),
        y: clamp(cy - h / 2, 0, size.height - h),
        w, h,
      };
    }
    commitRect(clampRect(next, size.width, size.height));
    redraw();
  };

  /** Encode one clip's crop, splitting large videos into bounded parts. */
  const bakeOne = async (
    c: Clip,
    ctrl: AbortController,
    report: (pct: number) => void,
    createdKeys: string[],
  ) => {
    const p = useStore.getState().project;
    const source = getMedia(p, c.mediaId ?? '');
    if (!source) throw new Error(`Missing source video: ${c.mediaId}`);
    const segments = planBakeChunks(c, source);
    const mediaActions: Action[] = [];
    const clipActions: Action[] = [];
    const newIds: string[] = [];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const result = await bakeClipCrop(
        p, c, getBlob,
        (pr) => report((i + pr.pct) / segments.length),
        ctrl.signal, bakeQuality, seg,
      );
      const id = uid('media');
      const blobKey = `media_${id}`;
      await putBlob(blobKey, result.blob);
      createdKeys.push(blobKey);
      const fresh: MediaAsset = {
        id,
        name: segments.length > 1
          ? `${source.name} · crop ${i + 1}/${segments.length}`
          : `${source.name} · cropped`,
        type: 'video',
        duration: result.duration, width: result.width, height: result.height,
        hasAudio: result.hasAudio, mime: result.container === 'mp4' ? 'video/mp4' : 'video/webm',
        size: result.blob.size, source: 'file', blobKey,
      };
      await useStore.getState().pool.register(fresh, result.blob);
      const newId = uid('clip');
      newIds.push(newId);
      mediaActions.push({ type: 'add_media', asset: fresh });
      clipActions.push({
        type: 'add_clip',
        clip: {
          id: newId,
          ...bakePartClip(
            c, seg, i, segments.length, id,
            result.duration,
            `${c.name || source.name} · cropped${segments.length > 1 ? ` ${i + 1}/${segments.length}` : ''}`,
          ),
        },
      });
    }
    // Only the baked clip itself is replaced. Group peers (a linked audio half,
    // a grouped title, another split of a pinned layout) are left untouched:
    // the replacement copies the clip's own volume/mute, so the audio half
    // keeps carrying the sound and nothing grouped is silently deleted.
    const removeActions: Action[] = [
      { type: 'remove_clip', clipId: c.id, ripple: false },
    ];
    return { actions: [...mediaActions, ...removeActions, ...clipActions], newIds, parts: segments.length };
  };

  /** Smart bake: skip clips that have no crop, quality-aware, cancellable.
   *  `rectOverride` bakes the region currently drawn in the overlay even if it
   *  has not been applied as the clip's crop yet. */
  const bakeCrop = async (targets?: Clip[], rectOverride?: Rect) => {
    if (baking) { bakeAbort.current?.abort(); return; }
    const seed = targets ?? (clip ? [clip] : []);
    const patched = rectOverride
      ? seed.map((c) => ({ ...c, transform: { ...c.transform, ...patchFromRect(rectOverride) } }))
      : seed;
    // A locked clip (or one on a locked track) must not be re-encoded and
    // replaced behind the lock.
    const unlocked = patched.filter((c) => !c.locked && !useStore.getState().project.tracks.find((t) => t.id === c.trackId)?.locked);
    const list = unlocked.filter(needsBake);
    if (!list.length) {
      useUI.getState().toast(
        patched.length && !unlocked.length
          ? 'These clips are locked. Unlock them to bake.'
          : 'Nothing to bake — these clips have no crop.',
        'info',
      );
      return;
    }
    const ctrl = new AbortController();
    bakeAbort.current = ctrl;
    setBaking(true);
    setBakeProgress(0);
    const createdKeys: string[] = [];
    try {
      const all: Action[] = [];
      let firstId = '';
      let partCount = 0;
      for (let i = 0; i < list.length; i++) {
        const one = await bakeOne(list[i], ctrl, (pct) => setBakeProgress((i + pct) / list.length), createdKeys);
        all.push(...one.actions);
        partCount += one.parts;
        if (!firstId) firstId = one.newIds[0] ?? '';
      }
      useStore.getState().commit(
        all,
        partCount === 1 ? 'Bake crop into new media' : `Bake ${partCount} crop part${partCount === 1 ? '' : 's'}`,
        'human',
      );
      useStore.getState().select([firstId]);
      useUI.getState().toast(
        partCount === 1
          ? 'Baked crop: only the selected region remains. Original media untouched.'
          : `Baked ${partCount} small parts step by step. Original media untouched.`,
        'success',
      );
      useUI.getState().setDrawTool('select');
    } catch (e) {
      // Do not leave half-baked blobs behind when a long bake is cancelled.
      for (const key of createdKeys) { try { await deleteBlob(key); } catch { /* best effort */ } }
      if ((e as Error).name === 'AbortError') useUI.getState().toast('Crop bake cancelled.', 'info');
      else useUI.getState().toast(`Crop bake failed: ${(e as Error).message}`, 'error');
    } finally {
      setBaking(false);
      setBakeProgress(0);
      bakeAbort.current = null;
    }
  };

  const applyCrop = () => {
    if (!clip || !size || !rect) return;
    useStore.getState().commit([{ type: 'set_transform', clipId: clip.id, patch: patchFromRect(rect) }], 'Apply region crop', 'human');
    useUI.getState().setDrawTool('select');
  };

  const extractAsNewClip = () => {
    if (!clip || !asset || !size || !rect) return;
    const s = useStore.getState();
    const p = s.project;
    const start = clip.start, duration = clip.duration, inPoint = clip.inPoint;
    const end = start + duration;
    const free = (tid: string) => !p.clips.some((c) => c.trackId === tid && c.start < end && start < c.start + c.duration);
    const videoTracks = p.tracks.filter((t) => t.kind === 'video' && !t.locked);
    let trackId = videoTracks.find((t) => free(t.id))?.id;
    const actions: Action[] = [];
    if (!trackId) {
      trackId = uid('trk');
      actions.push({ type: 'add_track', track: { id: trackId, kind: 'video', name: `V${p.tracks.filter((t) => t.kind === 'video').length + 1}` }, index: 0 });
    }
    const tr = { ...defaultTransform(), ...patchFromRect(rect) };
    actions.push({
      type: 'add_clip',
      // 'contain' shows the ENTIRE selected region without stretching it.
      // 'fill' (the old behaviour) distorts, while 'cover' silently throws
      // away most of the region when its aspect differs from the project.
      clip: { trackId, mediaId: clip.mediaId, start, duration, inPoint, fit: 'contain', audioTrackId: clip.audioTrackId, name: `${clip.name || asset.name || 'Region'} · region`, transform: tr },
    });
    s.commit(actions, 'Extract region as new clip', 'human');
    useUI.getState().toast('Region extracted as an independent clip on a video track', 'success');
    useUI.getState().setDrawTool('select');
  };

  void frameTick;

  // Honest resolution readout: a crop can only ever contain the pixels that
  // were in the source rectangle. Showing the resampling factor makes it clear
  // when the editor is magnifying real source detail versus merely stretching
  // it (no AI detail is invented).
  const nativeW = rect ? Math.max(1, Math.round(rect.w)) : 0;
  const nativeH = rect ? Math.max(1, Math.round(rect.h)) : 0;
  const fitMode = clip?.fit ?? 'cover';
  const clipScale = Math.max(0.01, clip?.transform?.scale ?? 1);
  const sx = nativeW > 0 ? (W / nativeW) * clipScale : 1;
  const sy = nativeH > 0 ? (H / nativeH) * clipScale : 1;
  const sampleScale = fitMode === 'fill' ? Math.max(sx, sy) : fitMode === 'contain' ? Math.min(sx, sy) : Math.max(sx, sy);
  const fitHint = fitMode === 'fill' ? 'stretched to frame' : fitMode === 'contain' ? 'letterboxed to frame' : 'scaled to cover frame';

  return (
    <>
      <canvas
        ref={canvasRef}
        className="absolute inset-0 h-full w-full touch-none"
        style={{ cursor: 'crosshair' }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      />
      <div className="pointer-events-none absolute left-1.5 top-1.5 z-20 max-w-[calc(100%-0.75rem)] rounded-md border border-line bg-ink-950/85 px-1.5 py-0.5 text-[clamp(8px,2vw,10px)] leading-tight text-paper-dim">
        <span className="font-semibold text-signal">REGION</span>
        {nativeW > 0 && (
          <span className="ml-1" title="A crop keeps only the source pixels inside the box. Upscaling resamples them; it does not generate new detail. Choose a higher export resolution to give each source pixel more output pixels.">
            {nativeW}×{nativeH}px → {W}×{H} · {fitMode === 'fill' ? `${sx.toFixed(2)}×/${sy.toFixed(2)}×` : `${sampleScale.toFixed(2)}×`} resample ({fitHint})
          </span>
        )}
        <span className="ml-1 hidden min-[500px]:inline">drag the box or its handles</span>
      </div>
      <div className="pointer-events-auto absolute bottom-[54px] left-1/2 z-20 flex max-w-[calc(100%-0.75rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-lg border border-line bg-ink-950/90 px-1.5 py-1 shadow-panel">
        <span className="text-[9px] uppercase tracking-wide text-paper-faint">Crop</span>
        {([
          [null, 'Full'], [1, '1:1'], [9 / 16, '9:16'], [16 / 9, '16:9'], [4 / 5, '4:5'],
        ] as const).map(([ratio, label]) => (
          <button key={label} className="rounded px-1.5 py-0.5 text-[10px] text-paper-dim hover:bg-ink-750 hover:text-paper"
            onClick={() => setAspectPreset(ratio)} title={`Crop to ${label} aspect around the current region`}>{label}</button>
        ))}
      </div>
      <div className="absolute bottom-[92px] left-1/2 z-20 flex max-w-[calc(100%-0.75rem)] -translate-x-1/2 items-center gap-1 rounded-lg border border-line bg-ink-950/90 px-1.5 py-1 text-[10px] shadow-panel">
        <span className="text-paper-faint">Quality</span>
        <select className="rounded border border-line bg-ink-850 px-1 py-0.5 text-[10px] text-paper"
          value={bakeQuality} onChange={(e) => setBakeQuality(e.target.value as ExportQuality)}
          disabled={baking} title="Draft is fastest; High is slowest with the least generation loss">
          <option value="draft">Draft</option>
          <option value="standard">Standard</option>
          <option value="high">High</option>
        </select>
        <button className="rounded px-1.5 py-0.5 text-paper-dim hover:bg-ink-750 hover:text-paper disabled:opacity-40"
          disabled={baking || !project.clips.some(needsBake)}
          onClick={() => void bakeCrop(project.clips.filter(needsBake))}
          title="Bake every cropped clip on the timeline in one undo step">
          Bake all ({project.clips.filter(needsBake).length})
        </button>
      </div>
      {baking && (
        <div className="pointer-events-none absolute bottom-[124px] left-1/2 z-30 w-[min(320px,90%)] -translate-x-1/2 rounded-md border border-line bg-ink-950/95 px-2 py-1.5 text-center text-[10px] text-paper-dim shadow-panel">
          Baking the cropped region… {Math.round(bakeProgress * 100)}%
          <div className="mt-1 h-1 overflow-hidden rounded bg-ink-750">
            <div className="h-full bg-signal transition-[width]" style={{ width: `${Math.round(bakeProgress * 100)}%` }} />
          </div>
        </div>
      )}
      <div className="absolute bottom-1.5 left-1/2 z-20 flex max-w-[calc(100%-0.75rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-lg border border-line bg-ink-950/90 px-1.5 py-1 shadow-panel">
        <button className="btn-ghost px-2 py-1 text-[clamp(9px,2.2vw,11px)] leading-tight" onClick={applyCrop} disabled={!rect || !size || baking} title="Crop the original clip (non-destructive)">Apply Crop</button>
        <button className="btn-ghost px-2 py-1 text-[clamp(9px,2.2vw,11px)] leading-tight" onClick={() => void bakeCrop(undefined, rect ?? undefined)}
          disabled={!rect || !size || (!baking && clip?.kind !== 'media')}
          title={baking ? 'Cancel the crop bake' : 'Physically keep only this region: re-encodes the whole clip into a new file. The original stays untouched.'}>
          {baking ? 'Cancel bake' : 'Bake crop to file'}
        </button>
        <button className="btn-solid px-2 py-1 text-[clamp(9px,2.2vw,11px)] leading-tight" onClick={extractAsNewClip} disabled={!rect || !size || baking} title="Create an independent clip containing only the selected region">Extract as New Clip</button>
      </div>
    </>
  );
}

function resizeHandle(orig: Rect, h: Handle, p: { x: number; y: number }, sw: number, sh: number): Rect {
  const minW = Math.max(8, sw * 0.01), minH = Math.max(8, sh * 0.01);
  let x = orig.x, y = orig.y, w = orig.w, hh = orig.h;
  // Each edge keeps its opposite edge fixed and never crosses it, so dragging
  // a side past the other side stops cleanly instead of flipping the box.
  if (h.includes('l')) { const right = orig.x + orig.w; x = clamp(p.x, 0, right - minW); w = right - x; }
  else if (h.includes('r')) w = clamp(p.x - orig.x, minW, sw - orig.x);
  if (h.includes('t')) { const bottom = orig.y + orig.h; y = clamp(p.y, 0, bottom - minH); hh = bottom - y; }
  else if (h.includes('b')) hh = clamp(p.y - orig.y, minH, sh - orig.y);
  return { x, y, w, h: hh };
}

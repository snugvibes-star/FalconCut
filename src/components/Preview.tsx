import { useEffect, useMemo, useRef, useState } from 'react';
import { Play, Pause, SkipBack, SkipForward, ChevronsLeft, ChevronsRight, Grid3x3, LayoutGrid, Maximize2, Minimize2, Theater, Repeat, PenLine, Camera, Download, Crop, SlidersHorizontal, Upload, Clapperboard, Music, Image as ImageIcon } from 'lucide-react';
import { useStore } from '../state/store';
import { useUI } from '../state/ui';
import { renderFrame, drawSafeZones, drawThirdsGrid, projectDuration, activeClips, getMedia, sourceTimeOf, prevClipOnTrack, nextClipOnTrack, resolvedTransform, computePreviewLayout, type Action } from '../../engine';
import { toggleMarkerLoop } from '../features/zoneLoop';
import { downloadBlob, projectPNG } from '../../exporter/artifacts';
import { getBlob } from '../state/persistence';
import { OverlayEditor } from './preview/OverlayEditor';
import { CropOverlay } from './preview/CropOverlay';
import { DrawBar } from './preview/DrawBar';
import { useDeviceClass } from '../hooks/useDeviceClass';

function timecode(t: number, fps: number): string {
  const total = Math.max(0, t);
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  // Round (clamped to a valid frame index) so the displayed frame timecode is
  // the nearest frame — re-entering it drifts less than with truncation.
  const f = Math.min(Math.max(1, Math.round(fps) || 30) - 1, Math.floor((total % 1) * fps + 0.5));
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
}

/** Accepts HH:MM:SS:FF, MM:SS:FF, HH:MM:SS.ss, MM:SS.ss, MM:SS, or raw seconds.
 * A fractional final segment always means SECONDS (never frames) — frame
 * indices are integers, so "00:00:06.12" must seek to 6.12s, not 0.204s. */
function parseTimecode(input: string, fps: number): number | null {
  const text = input.trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Number(text));
  const segments = text.split(':');
  const parts = segments.map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const fractionalSeconds = segments[segments.length - 1].includes('.');
  if (fractionalSeconds) {
    if (parts.length === 2) return parts[0] * 60 + parts[1];             // MM:SS.ss
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]; // HH:MM:SS.ss
    return null;
  }
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 60 + parts[1] + parts[2] / fps; // MM:SS:FF
  if (parts.length === 4) return parts[0] * 3600 + parts[1] * 60 + parts[2] + parts[3] / fps; // HH:MM:SS:FF
  return null;
}

function TimecodeInput({ value, fps, playing, onSeek }: { value: number; fps: number; playing: boolean; onSeek: (t: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  // A half-typed draft must never freeze the readout while the clock runs.
  useEffect(() => { if (playing) { setDraft(null); setInvalid(false); } }, [playing]);
  const commit = () => {
    if (draft === null) return;
    const t = parseTimecode(draft, fps);
    if (t === null) { setInvalid(true); return; } // keep the text so it can be fixed
    setInvalid(false);
    onSeek(t);
    setDraft(null);
  };
  return (
    <input
      className={`w-[76px] rounded bg-transparent px-0.5 font-mono text-[11px] tabular-nums text-paper focus:bg-ink-800 focus:outline-none sm:text-xs ${invalid ? 'ring-1 ring-heat text-heat' : ''}`}
      value={draft ?? timecode(value, fps)}
      onChange={(e) => { setDraft(e.target.value); setInvalid(false); }}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { setDraft(null); setInvalid(false); } }}
      title={invalid ? 'Invalid timecode — use MM:SS:FF, HH:MM:SS.ss, MM:SS or seconds' : 'Go to timecode — MM:SS:FF, HH:MM:SS.ss, MM:SS or seconds'}
      aria-label="Go to timecode"
      aria-invalid={invalid}
    />
  );
}

const ZOOM_STEPS: { label: string; value: 'fit' | number }[] = [
  { label: 'Fit', value: 'fit' },
  { label: '25%', value: 0.25 },
  { label: '50%', value: 0.5 },
  { label: '100%', value: 1 },
  { label: '200%', value: 2 },
];

export function Preview() {
  const project = useStore((s) => s.project);
  const playhead = useStore((s) => s.playhead);
  const playing = useStore((s) => s.playing);
  const frameTick = useStore((s) => s.frameTick);
  const pool = useStore((s) => s.pool);
  const focusMode = useUI((s) => s.focusMode);
  const tool = useUI((s) => s.draw.tool);
  const railVisible = useUI((s) => s.railVisible);
  const setRailVisible = useUI((s) => s.setRailVisible);
  const zoneLoop = useStore((s) => !!s.zone?.loop);
  const clockSource = useStore((s) => s.clockSource);
  const zoom = useUI((s) => s.previewZoom);
  const previewRate = useUI((s) => s.previewRate);
  const setPreviewRate = useUI((s) => s.setPreviewRate);
  const toggleFocusMode = useUI((s) => s.toggleFocusMode);
  const setZoom = useUI((s) => s.setPreviewZoom);
  const device = useDeviceClass();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [safe, setSafe] = useState(false);
  const [grid, setGrid] = useState(false);
  /* Phone transport keeps play + frame-step + timecode on the bar and hides
     the thirteen secondary controls behind one discoverable "More" sheet. */
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [moreOpen]);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [dpr, setDpr] = useState(() => (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1));
  const [full, setFull] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [demoBusy, setDemoBusy] = useState<null | 'showcase' | 'minimal'>(null);
  const [debugOn, setDebugOn] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'F9') { e.preventDefault(); setDebugOn((v) => !v); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  /** Drag-over highlight + click-to-pick import, so media can go straight onto
   *  the canvas even when the left panel is hidden. */
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  /** Import dropped/picked files onto the canvas; failures are reported. */
  const importDropped = async (files: File[]) => {
    if (!files.length) return;
    try {
      const { imported, skipped } = await useStore.getState().importFiles(files, { addToTimeline: true });
      if (imported === 0) {
        useUI.getState().toast(skipped.length ? `Could not import: ${skipped.slice(0, 3).join(', ')}` : 'Nothing to import.', 'error');
      } else {
        const note = skipped.length ? ` (${skipped.length} skipped)` : '';
        useUI.getState().toast(`Imported ${imported} file${imported === 1 ? '' : 's'}${note}`, 'success');
      }
    } catch (e) {
      useUI.getState().toast(e instanceof Error ? e.message : 'Import failed', 'error');
    }
  };

  /** Both demo buttons fetch/import real media, so they must be single-flight
   * and must report failure instead of silently doing nothing. */
  const loadDemo = async (kind: 'showcase' | 'minimal') => {
    if (demoBusy) return;
    setDemoBusy(kind);
    try {
      const s = useStore.getState();
      if (kind === 'showcase') await s.loadShowcaseDemo();
      else await s.loadDemoTimeline();
    } catch (e) {
      useUI.getState().toast(e instanceof Error ? e.message : 'Could not load the demo', 'error');
    } finally {
      setDemoBusy(null);
    }
  };

  /** Lossless PNG export of the exact rendered frame at the playhead. */
  const saveFrame = async () => {
    const s = useStore.getState();
    s.pause();
    setCapturing(true);
    try {
      const blob = await projectPNG(s.project, s.playhead, getBlob);
      const name = `falconcut-frame-${s.playhead.toFixed(2).replace('.', '_')}s.png`;
      downloadBlob(blob, name);
      useUI.getState().toast(`Frame saved as PNG (${s.project.settings.width}×${s.project.settings.height})`, 'success');
    } catch (e) {
      useUI.getState().toast(e instanceof Error ? e.message : 'Frame export failed', 'error');
    } finally {
      setCapturing(false);
    }
  };

  /** Freeze frame: render the EXACT frame at the playhead (full resolution,
   * same renderFrame as export), import it as an image and drop a 2s clip at
   * the playhead. Two real commits: import + insert (both undoable). */
  const freezeFrame = async () => {
    const s = useStore.getState();
    s.pause();
    setCapturing(true);
    try {
      const blob = await projectPNG(s.project, s.playhead, getBlob);
      const name = `freeze-${s.playhead.toFixed(2)}s.png`;
      const { ids } = await s.importFiles([new File([blob], name, { type: 'image/png' })], { addToTimeline: false });
      const st = useStore.getState();
      const mediaId = ids[0];
      if (!mediaId) throw new Error('Could not import the captured frame.');
      const trackId = st.project.tracks.find((t) => t.kind === 'video')?.id;
      if (!trackId) throw new Error('No video track to place the freeze frame on.');
      // Insert at the playhead like a real NLE: if a clip spans the playhead,
      // split it there first, then ripple-insert the still so following clips
      // shift right instead of the still being clamped to a far-away gap.
      const spanning = st.project.clips.find((c) => c.trackId === trackId && c.kind === 'media' && c.start < s.playhead - 1e-6 && c.start + c.duration > s.playhead + 1e-6);
      const actions: Action[] = spanning ? [{ type: 'split_clip', clipId: spanning.id, time: s.playhead }] : [];
      actions.push({ type: 'add_clip', clip: { trackId, mediaId, start: s.playhead, duration: 2, inPoint: 0, name: 'Freeze frame' }, ripple: true });
      st.commit(actions, 'Freeze frame');
      useUI.getState().toast('Freeze frame added — 2s at the playhead (trim as needed)', 'success');
    } catch (e) {
      useUI.getState().toast((e as Error).message, 'error');
    } finally {
      setCapturing(false);
    }
  };

  const { width, height, fps } = project.settings;
  const dur = projectDuration(project);
  const hasContent = project.clips.length > 0;
  // ONE layout calculation. `box` is only a React trigger; the render effect
  // re-measures the live container so a stale observer value can never leave
  // the canvas at the wrong size after play/pause or a panel resize.
  const layout = useMemo(
    () => computePreviewLayout(box, { w: width, h: height }, zoom, dpr),
    [box, width, height, zoom, dpr],
  );
  const { cssW: dispW, cssH: dispH, backingW, backingH, scrollable, fitScale, renderScale } = layout;

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const next = { w: el.clientWidth, h: el.clientHeight };
      setBox((prev) => (prev.w === next.w && prev.h === next.h ? prev : next));
      setDpr(window.devicePixelRatio || 1);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('resize', measure);
    measure();
    return () => { ro.disconnect(); window.removeEventListener('resize', measure); };
  }, []);

  // Fullscreen API — real browser fullscreen on the preview pane.
  useEffect(() => {
    const onChange = () => setFull(!!document.fullscreenElement && document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  // Escape exits theater mode too (fullscreen has its own Esc handling).
  // Esc priority is layered: dialogs > context menu > selection clear are
  // handled elsewhere; theater mode only toggles when nothing else consumed Esc.
  useEffect(() => {
    if (!focusMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const ui = useUI.getState();
      if (Object.values(ui.dialogs).some(Boolean)) return;
      if (document.querySelector('[data-falconcut-menu]')) return;
      if (useStore.getState().selection.length) return; // global handler clears selection first
      useUI.getState().toggleFocusMode();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusMode]);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) { void document.exitFullscreen(); return; }
    const p = rootRef.current?.requestFullscreen?.();
    if (!p) { useUI.getState().toast('Fullscreen is not available in this browser', 'error'); return; }
    p.catch(() => useUI.getState().toast('Fullscreen was blocked by the browser', 'error'));
    // Some embedded browsers never settle the promise — verify shortly after.
    setTimeout(() => {
      if (!document.fullscreenElement) useUI.getState().toast('Fullscreen was blocked by the browser', 'error');
    }, 450);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    // Read the REAL container on every draw, not just the observer's last
    // report. This is the guard against the shrink-to-top-left state.
    const live = computePreviewLayout(
      { w: wrap.clientWidth, h: wrap.clientHeight },
      { w: width, h: height }, zoom, dpr,
    );
    if (wrap.clientWidth !== box.w || wrap.clientHeight !== box.h) {
      setBox({ w: wrap.clientWidth, h: wrap.clientHeight });
    }
    const parent = canvas.parentElement;
    if (parent) { parent.style.width = `${live.cssW}px`; parent.style.height = `${live.cssH}px`; }
    canvas.style.width = `${live.cssW}px`;
    canvas.style.height = `${live.cssH}px`;
    if (canvas.width !== live.backingW) canvas.width = live.backingW;
    if (canvas.height !== live.backingH) canvas.height = live.backingH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    // Prefetch the exact source frame for every active layer before drawing —
    // otherwise a freshly created per-clip element can paint a black frame.
    const active = activeClips(project, playhead);
    for (const clip of active) {
      if (clip.kind !== 'media' || !clip.mediaId) continue;
      pool.hint(clip.mediaId, sourceTimeOf(clip, playhead), clip.id);
    }
    // Transitions paint the neighbour's frame too; prefetch it at the exact
    // source time renderFrame will request so crossfades never show a stale
    // frame on their first painted tick.
    for (const clip of active) {
      if (clip.kind !== 'media' || !clip.mediaId) continue;
      const local = playhead - clip.start;
      const tin = clip.transitionIn;
      if (tin && local < tin.duration) {
        const prev = prevClipOnTrack(project, clip);
        if (prev?.mediaId) pool.hint(prev.mediaId, sourceTimeOf(prev, Math.max(prev.start + 0.001, playhead)), prev.id);
      }
      const tout = clip.transitionOut;
      if (tout && local > clip.duration - tout.duration) {
        const next = nextClipOnTrack(project, clip);
        if (next?.mediaId) pool.hint(next.mediaId, sourceTimeOf(next, Math.max(next.start + 0.001, playhead)), next.id);
      }
    }
    renderFrame(project, playhead, ctx, pool);
    if (safe) drawSafeZones(ctx, project);
    if (grid) drawThirdsGrid(ctx, project);
  }, [project, playhead, frameTick, pool, width, height, safe, grid, box, zoom, dpr]);

  // keep video elements aligned to the paused playhead
  useEffect(() => {
    if (playing) return;
    const active = activeClips(project, playhead).map((c) => ({ clip: c, asset: getMedia(project, c.mediaId)! })).filter((x) => x.asset);
    pool.syncPlayback(active, playhead, false);
  }, [playhead, project, playing, pool]);

  const step = (dir: number) => {
    const s = useStore.getState();
    s.pause();
    s.setPlayhead(s.playhead + dir / (fps || 30));
  };
  const jump = (dir: number) => {
    const s = useStore.getState();
    s.pause();
    s.setPlayhead(dir < 0 ? 0 : projectDuration(s.project));
  };

  /** Loop the section between the nearest markers around the playhead (or the
   * whole timeline when there are none). Shift+M toggles it too. Real loop:
   * backed by the store playback zone (stops/loops at the edges). */
  const toggleLoop = toggleMarkerLoop;
  const toggleCrop = () => {
    const ui = useUI.getState();
    const next = ui.draw.tool === 'crop' ? 'select' : 'crop';
    useStore.getState().pause();
    if (next === 'crop' && !useStore.getState().selection.length) {
      ui.toast('Select a video or image clip on the timeline first, then drag the crop box', 'info');
    }
    ui.setDrawTool(next);
  };

  /** One compact sheet so every control stays reachable on a phone instead of
   * being clipped off the end of a horizontal strip. */
  const phoneExtras = (
    <div className="absolute bottom-full right-2 z-50 mb-1 w-[min(330px,calc(100vw-16px))] max-h-[min(60vh,420px)] overflow-y-auto overscroll-contain panel p-2 shadow-panel">
      <div className="flex items-center justify-between px-1 pb-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-paper-dim">Preview controls</span>
        <button className="text-[11px] text-signal px-2 py-1" onClick={() => setMoreOpen(false)}>Done</button>
      </div>
      {/* Any action in this sheet must dismiss it — otherwise it covers the
          canvas and the crop/freeze UI the user just opened. */}
      <div className="grid grid-cols-2 gap-1.5"
        onClick={(e) => { if ((e.target as HTMLElement).closest('button')) setMoreOpen(false); }}>
        <button className="btn-ghost text-[11px] justify-start" onClick={() => jump(-1)}><ChevronsLeft size={14} /> Jump start</button>
        <button className="btn-ghost text-[11px] justify-start" onClick={() => jump(1)}><ChevronsRight size={14} /> Jump end</button>
        <button className={`btn-ghost text-[11px] justify-start ${zoneLoop ? '!text-signal' : ''}`} onClick={toggleLoop}><Repeat size={14} /> Loop zone</button>
        <button className={`btn-ghost text-[11px] justify-start ${safe ? '!text-signal' : ''}`} onClick={() => setSafe((v) => !v)}><Grid3x3 size={14} /> Safe zones</button>
        <button className={`btn-ghost text-[11px] justify-start ${grid ? '!text-signal' : ''}`} onClick={() => setGrid((v) => !v)}><LayoutGrid size={14} /> Grid</button>
        <button className="btn-ghost text-[11px] justify-start" onClick={() => void freezeFrame()} disabled={capturing || !hasContent}><Camera size={14} /> Freeze</button>
        <button className="btn-ghost text-[11px] justify-start" onClick={() => void saveFrame()} disabled={capturing || !hasContent}><Download size={14} /> Save PNG</button>
        <button className={`btn-ghost text-[11px] justify-start ${tool === 'crop' ? '!text-signal' : ''}`} onClick={toggleCrop} disabled={!hasContent}><Crop size={14} /> Crop</button>
        <button className={`btn-ghost text-[11px] justify-start ${focusMode ? '!text-signal' : ''}`} onClick={toggleFocusMode}><Theater size={14} /> Theater</button>
        <button className="btn-ghost text-[11px] justify-start" onClick={toggleFullscreen}>{full ? <Minimize2 size={14} /> : <Maximize2 size={14} />} Fullscreen</button>
      </div>
      <label className="block px-1 pt-2 text-[10px] text-paper-faint">Preview speed (never affects export)
        <select className="field mt-1 w-full py-1 text-[11px] cursor-pointer" value={String(previewRate)} onChange={(e) => setPreviewRate(Number(e.target.value))}>
          {[0.25, 0.5, 1, 1.5, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
        </select>
      </label>
      <label className="block px-1 pt-2 text-[10px] text-paper-faint">Preview zoom
        <select className="field mt-1 w-full py-1 text-[11px] cursor-pointer" value={zoom === 'fit' ? 'fit' : String(zoom)} onChange={(e) => setZoom(e.target.value === 'fit' ? 'fit' : Number(e.target.value))}>
          {ZOOM_STEPS.map((z) => <option key={z.label} value={String(z.value)}>{z.label}</option>)}
        </select>
      </label>
    </div>
  );

  return (
    <div ref={rootRef} className="relative flex-1 min-h-0 flex flex-col bg-ink-950">
      <div
        ref={wrapRef}
        className={`flex-1 min-h-0 flex items-center justify-center relative overflow-hidden p-3 cf-aurora ${scrollable ? 'overflow-auto' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragEnter={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={(e) => { if (!wrapRef.current?.contains(e.relatedTarget as Node)) setDragOver(false); }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const files = Array.from(e.dataTransfer?.files ?? []);
          void importDropped(files);
        }}
      >
        {/* Whole-canvas drop target, layered above content. */}
        {dragOver && (
          <div className="absolute inset-1 z-40 rounded-xl border-2 border-dashed border-signal bg-ink-950/70 backdrop-blur-sm flex flex-col items-center justify-center gap-2 text-signal pointer-events-none">
            <Upload size={26} />
            <span className="text-sm font-semibold">Drop to import media</span>
            <span className="text-[11px] text-paper-dim">Video · audio · image</span>
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="video/*,audio/*,image/*"
          className="hidden"
          onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ''; void importDropped(files); }}
        />
        {hasContent ? (
          <div className="relative m-auto shrink-0">
            {/* Hidden rail: dock icon in the gutter on desktop, INSIDE the
                video box on phones (the 12px gutter clips an outside icon). */}
            {!railVisible && (
              <button
                className="absolute z-20 flex items-center justify-center w-8 h-8 rounded-md bg-ink-900/90 border border-line text-paper-dim hover:text-paper hover:border-signal/50 shadow-panel"
                style={device === 'phone' ? { right: 4, top: 4 } : { right: -32, top: '50%', transform: 'translateY(-50%)' }}
                onClick={() => setRailVisible(true)}
                title="Show draw tools (hidden — nothing overlays the video)"
              >
                <PenLine size={13} />
              </button>
            )}
            <div
              className="relative shadow-panel rounded-md overflow-hidden ring-1 ring-line shrink-0"
              style={{ width: dispW, height: dispH }}
            >
              <canvas ref={canvasRef} className="block" style={{ width: dispW, height: dispH, imageRendering: 'auto' }} />
              {tool === 'crop' ? <CropOverlay scale={renderScale * dpr} /> : <OverlayEditor scale={renderScale * dpr} />}
              {tool !== 'crop' && device !== 'phone' && <DrawBar />}
            </div>
            {/* Phone: the drawing tools live in the preview gutter, not inside
                the small (often 9:16) video box where they get clipped. */}
            {tool !== 'crop' && device === 'phone' && (
              <div className="absolute inset-0 z-30 pointer-events-none">
                <div className="pointer-events-auto"><DrawBar /></div>
              </div>
            )}
          </div>
        ) : (
          <div className="relative w-full max-w-md rounded-2xl border border-line bg-ink-900/70 px-6 py-7 text-center shadow-panel backdrop-blur">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-signal/30 bg-gradient-to-br from-signal/20 to-mind/15">
              <Clapperboard size={24} className="text-signal" />
            </div>
            <h2 className="font-display text-lg font-semibold tracking-tight text-paper">Start with your media</h2>
            <p className="mx-auto mt-1 max-w-[300px] text-xs leading-relaxed text-paper-dim">
              Drop a video, audio file or image anywhere on the canvas. Everything is processed on this device.
            </p>
            <div className="mt-5 flex flex-col items-center gap-2">
              <button
                className="btn-signal px-4 py-2 text-xs"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={13} /> Import media
              </button>
              <div className="flex items-center gap-3 text-[10px] text-paper-faint">
                <span className="inline-flex items-center gap-1"><Clapperboard size={11} /> Video</span>
                <span className="inline-flex items-center gap-1"><Music size={11} /> Audio</span>
                <span className="inline-flex items-center gap-1"><ImageIcon size={11} /> Image</span>
              </div>
              <div className="my-2 h-px w-full bg-line" />
              <button
                className="btn-ghost text-[11px] disabled:opacity-60"
                disabled={demoBusy !== null}
                aria-busy={demoBusy === 'showcase'}
                onClick={() => { void loadDemo('showcase'); }}
              >
                {demoBusy === 'showcase' ? 'Loading demo footage…' : 'Load a demo — cut · reverse · speed · titles'}
              </button>
              <button
                className="text-[10px] text-paper-faint transition-colors hover:text-paper disabled:opacity-50"
                disabled={demoBusy !== null}
                aria-busy={demoBusy === 'minimal'}
                onClick={() => { void loadDemo('minimal'); }}
              >
                {demoBusy === 'minimal' ? 'Loading minimal demo…' : 'or use the minimal demo'}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="relative shrink-0 border-t border-line bg-ink-900">
        <div className="h-12 flex items-center gap-2 px-3 cf-hscroll">
          <div className="flex items-center gap-0.5">
            {device !== 'phone' && (
              <button className="icon-btn" onClick={() => jump(-1)} title="Jump to start (Home)"><ChevronsLeft size={16} /></button>
            )}
            <button className="icon-btn" onClick={() => step(-1)} title="Previous frame (Shift+←)"><SkipBack size={16} /></button>
            <button className="w-9 h-9 rounded-full bg-signal text-ink-950 flex items-center justify-center hover:bg-signal-dim transition-colors" onClick={() => useStore.getState().togglePlay()} title="Play / Pause (Space)">
              {playing ? <Pause size={17} /> : <Play size={17} className="ml-0.5" />}
            </button>
            <button className="icon-btn" onClick={() => step(1)} title="Next frame (Shift+→)"><SkipForward size={16} /></button>
            {device !== 'phone' && (
              <button className="icon-btn" onClick={() => jump(1)} title="Jump to end (End)"><ChevronsRight size={16} /></button>
            )}
          </div>
          <div className="flex items-center font-mono text-[11px] sm:text-xs text-paper-dim ml-1 sm:ml-2 tabular-nums whitespace-nowrap">
            <TimecodeInput value={playhead} fps={fps || 30} playing={playing} onSeek={(t) => { const s = useStore.getState(); s.pause(); s.setPlayhead(Math.max(0, Math.min(dur, t))); }} />
            <span className="text-paper-faint"> / {timecode(dur, fps || 30)}</span>
          </div>
          <div className="flex-1" />
          {device === 'phone' ? (
            <button
              className={`icon-btn shrink-0 ${moreOpen ? 'text-signal' : ''}`}
              onClick={() => setMoreOpen((v) => !v)}
              aria-expanded={moreOpen}
              aria-label="More preview controls"
              title="More preview controls"
            >
              <SlidersHorizontal size={17} />
            </button>
          ) : (
            <>
              <select
                className="field py-0.5 text-[11px] w-auto cursor-pointer"
                value={String(previewRate)}
                onChange={(e) => setPreviewRate(Number(e.target.value))}
                title="Preview playback speed only — does not change clips or export"
              >
                {[0.25, 0.5, 1, 1.5, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
              </select>
              <select
                className="field py-0.5 text-[11px] w-auto cursor-pointer"
                value={zoom === 'fit' ? 'fit' : String(zoom)}
                onChange={(e) => setZoom(e.target.value === 'fit' ? 'fit' : Number(e.target.value))}
                title="Preview zoom — Fit scales to the pane; fixed zooms scroll"
              >
                {ZOOM_STEPS.map((z) => <option key={z.label} value={String(z.value)}>{z.label}</option>)}
              </select>
              <button
                className={`icon-btn ${zoneLoop ? 'text-signal' : ''}`}
                onClick={toggleLoop}
                title="Loop between markers (Shift+M) — playback loops the section"
              >
                <Repeat size={16} />
              </button>
              <button className={`icon-btn ${safe ? 'text-signal' : ''}`} onClick={() => setSafe((v) => !v)} title="Toggle caption safe zones"><Grid3x3 size={16} /></button>
              <button className={`icon-btn ${grid ? 'text-signal' : ''}`} onClick={() => setGrid((v) => !v)} title="Toggle rule-of-thirds composition grid"><LayoutGrid size={16} /></button>
              <button
                className="icon-btn"
                onClick={() => void freezeFrame()}
                disabled={capturing || !hasContent}
                title={capturing ? 'Capturing frame…' : 'Freeze frame — insert the current frame as a 2s still at the playhead'}
              >
                <Camera size={16} />
              </button>
              <button
                className="icon-btn"
                onClick={() => void saveFrame()}
                disabled={capturing || !hasContent}
                title={capturing ? 'Capturing frame…' : 'Save current frame as PNG (lossless, full project resolution)'}
              >
                <Download size={16} />
              </button>
              <button
                className={`icon-btn ${tool === 'crop' ? 'text-signal' : ''}`}
                onClick={toggleCrop}
                disabled={!hasContent}
                title={tool === 'crop' ? 'Finish cropping' : 'Crop — isolate a region without re-encoding (non-destructive)'}
              >
                <Crop size={16} />
              </button>
              <button
                className={`icon-btn ${focusMode ? 'text-signal' : ''}`}
                onClick={toggleFocusMode}
                title="Theater mode — large preview, hide side panels (Esc exits)"
              >
                <Theater size={16} />
              </button>
              <button className="icon-btn" onClick={toggleFullscreen} title={full ? 'Exit fullscreen (Esc)' : 'Fullscreen preview'}>
                {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
            </>
          )}
        </div>
        {/* Transport scrub bar: a familiar seek surface even when the timeline
            is collapsed or the preview is in theater mode. */}
        <div
          className="group relative h-1.5 cursor-pointer bg-ink-850 touch-none"
          title="Click or drag to seek"
          aria-label="Seek"
          onPointerDown={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const s = useStore.getState();
            const seek = (clientX: number) => {
              const frac = Math.max(0, Math.min(1, (clientX - box.left) / Math.max(1, box.width)));
              s.pause();
              s.setPlayhead(frac * dur);
            };
            e.currentTarget.setPointerCapture(e.pointerId);
            seek(e.clientX);
            const move = (ev: PointerEvent) => seek(ev.clientX);
            const up = () => {
              e.currentTarget.removeEventListener('pointermove', move);
              e.currentTarget.removeEventListener('pointerup', up);
              e.currentTarget.removeEventListener('pointercancel', up);
            };
            e.currentTarget.addEventListener('pointermove', move);
            e.currentTarget.addEventListener('pointerup', up);
            e.currentTarget.addEventListener('pointercancel', up);
          }}
        >
          <div className="absolute inset-y-0 left-0 rounded-r bg-signal/70 transition-colors group-hover:bg-signal"
            style={{ width: `${dur > 0 ? Math.min(100, (playhead / dur) * 100) : 0}%` }} />
          <div className="absolute top-1/2 h-2.5 w-2.5 -translate-y-1/2 rounded-full border border-ink-950 bg-signal shadow"
            style={{ left: `calc(${dur > 0 ? Math.min(100, (playhead / dur) * 100) : 0}% - 5px)` }} />
        </div>
        {device === 'phone' && moreOpen && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setMoreOpen(false)} aria-hidden />
            {phoneExtras}
          </>
        )}
      </div>
      {debugOn && (() => {
        const c = canvasRef.current, w = wrapRef.current;
        const cr = c?.getBoundingClientRect(), pr = c?.parentElement?.getBoundingClientRect();
        const active = activeClips(project, playhead).filter((x) => x.kind === 'media');
        const layers = active.map((x) => {
          const a = getMedia(project, x.mediaId ?? ''), sz = pool.size(x.mediaId ?? '');
          const tr = resolvedTransform(x, playhead - x.start);
          const sw = sz?.width || a?.width || width, sh = sz?.height || a?.height || height;
          const cw = sw * (1 - tr.cropL - tr.cropR), ch = sh * (1 - tr.cropT - tr.cropB);
          const s = x.fit === 'fill' ? null : x.fit === 'contain' ? Math.min(width / cw, height / ch) : Math.max(width / cw, height / ch);
          const dw = s == null ? width * tr.scale : cw * s * tr.scale;
          const dh = s == null ? height * tr.scale : ch * s * tr.scale;
          return `${x.id.slice(-4)} fit=${x.fit} src=${sourceTimeOf(x, playhead).toFixed(2)} xy=${tr.x.toFixed(0)},${tr.y.toFixed(0)} s=${tr.scale.toFixed(2)} draw=${dw.toFixed(0)}x${dh.toFixed(0)} media=${sw}x${sh}`;
        });
        return (
          <div className="pointer-events-none absolute left-2 top-2 z-50 max-w-[min(760px,calc(100%-1rem))] rounded-lg border border-heat/40 bg-ink-950/95 p-2 font-mono text-[9px] leading-tight text-paper-dim shadow-panel">
            <div className="font-bold text-heat">F9 DEBUG</div>
            <div>wrap={w?.clientWidth}x{w?.clientHeight} canvasCSS={cr?.width.toFixed(1)}x{cr?.height.toFixed(1)} at {cr?.left.toFixed(0)},{cr?.top.toFixed(0)} parent={pr?.width.toFixed(1)}x{pr?.height.toFixed(1)} parentStyle={c?.parentElement?.getAttribute('style')}</div>
            <div>backing={c?.width}x{c?.height} dpr={devicePixelRatio} fitScale={box.w && box.h ? Math.min((box.w - 24) / width, (box.h - 24) / height).toFixed(3) : '0'} disp={dispW}x{dispH} zoom={String(zoom)} renderS={c && width ? (c.width / width).toFixed(3) : '0'}</div>
            <div>project={width}x{height} playing={String(playing)} playhead={playhead.toFixed(3)} dur={dur.toFixed(3)} clock={clockSource}</div>
            {layers.map((l) => <div key={l}>{l}</div>)}
            {pool.debugEntries().map((v) => <div key={v.key}>{v.key.slice(-8)} {v.vw}x{v.vh} t={v.t} {v.paused ? 'PAUSED' : 'PLAY'} r={v.ready} seek={v.seeking}</div>)}
          </div>
        );
      })()}
    </div>
  );
}

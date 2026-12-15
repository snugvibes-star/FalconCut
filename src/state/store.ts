/**
 * The single app store. Humans (UI) and AI (tools/agents) both edit through
 * commit() → History.apply() → the SAME engine functions. Holds the project,
 * undo/redo, selection, playback, media pool, background analysis, lint,
 * versions, AI chat/plan, co-editing locks and autosave/recovery.
 */
import { create } from 'zustand';
import {
  History, MediaPool, createProject, diffProjects,
  projectDuration, uid, getMedia, applyActions, encodeWAV,
  probeIsoBmff, probeAudioTracks, languageName, audioBufferKey, LARGE_MEDIA_BYTES, LONG_MEDIA_SECONDS,
  sourceTimeOf, buildTrackActions, templateFromGrey, matchTemplate, resolveMatch, releaseRenderCaches,
  type Project, type Action, type Clip, type MediaAsset, type Aspect, type ProjectDiff,
  type TrackSample, type TrackSeed,
} from '../../engine';
import { runTool, type ToolResult } from '../../tools/registry';
import { isolateVoice } from '../../analysis/voiceIsolation';
import { splitStems as splitStemArrays } from '../../analysis/stemSplit';
import { loadBackgroundModel, removeBackground } from '../../analysis/segmentation';
import { lintProject, type LintReport } from '../../quality/lint';
import { getPack } from '../../styles/packs';
import { effectivePack } from '../../styles/rules';
import { analyzeMedia, mergeAnalysis, recomputeSilences, defaultAnalyzeOptions, taskQueue, type AnalyzeOptions } from '../../analysis/analyze';
import { makeAIFn, saveAISettings, hasAI, resolveAISettings, getActiveAIProfileId, getAIProfile, saveAIProfile, isToolEnabled, type AISettings } from '../../ai/client';
import { type Plan, type PlanStep } from '../../ai/planner';
import { respond, undoIntent, type HistoryTurn } from '../../ai/agent';
import { saveProject, loadProject, latestProject, listProjects, putBlob, getBlob, deleteBlob, garbageCollectBlobs, saveVersion as persistVersion, loadVersions, deleteVersionRecord } from './persistence';
import { useUI } from './ui';
import { clearClipboard } from '../features/clipClipboard';

export interface Version {
  id: string;
  name: string;
  at: number;
  project: Project;
  thumbnail?: string;
  score: number;
  source: 'manual' | 'ai' | 'auto';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  at: number;
  plan?: Plan;
  diff?: ProjectDiff;
  /** A failure the user can retry — never a fake assistant reply. */
  error?: boolean;
  retry?: string;
}

export interface AgentSession {
  token: string;
  projectId: string;
  createdAt: number;
  connected: boolean;
  relayUrl: string;
  activity: { at: number; text: string }[];
}

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

interface QueueStatus {
  label: string;
  stage: string;
  pct: number;
  note?: string;
  pending: number;
}

interface State {
  project: Project;
  history: History;
  pool: MediaPool;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string;
  redoLabel: string;
  lint: LintReport;

  selection: string[];
  playhead: number;
  playing: boolean;
  /** The single clock that last advanced `playhead`. */
  clockSource: 'paused' | 'audio' | 'fallback';
  frameTick: number;
  zoom: number; // pixels per second
  ready: boolean;
  /** Playback zone (in/out points on the timeline). While set, playback stops
   * at `out` (or loops back to `in` when loop=true). Set with I/O keys. */
  zone: { in: number; out: number; loop: boolean } | null;

  analyzeOptions: AnalyzeOptions;
  queue: QueueStatus | null;

  versions: Version[];
  chat: ChatMessage[];
  plan: Plan | null;
  planRunning: boolean;
  aiSettings: AISettings;
  aiBusy: boolean;

  locks: Record<string, number>;
  session: AgentSession | null;
  autopilot: boolean;
  saveStatus: SaveStatus;
  lastSaved: number | null;

  /* lifecycle */
  init: () => Promise<void>;
  newProject: (name?: string, aspect?: Aspect) => Promise<void>;
  openProject: (id: string) => Promise<void>;
  /** Write the latest project to disk now (hidden tab / page close). Resolves
   * after any in-flight save and the flush itself finish. */
  flushSave: () => Promise<void>;

  /* editing — the ONE path for human + AI */
  commit: (actions: Action[], label: string, source?: 'human' | 'ai', coalesceKey?: string) => boolean;
  previewTool: (name: string, params?: Record<string, unknown>, source?: 'human' | 'ai') => Promise<ToolResult>;
  applyTool: (name: string, params?: Record<string, unknown>, source?: 'human' | 'ai') => Promise<ToolResult>;
  undo: () => void;
  redo: () => void;
  replaceProject: (project: Project, label: string) => void;

  /* media */
  importFiles: (files: File[], opts?: { addToTimeline?: boolean }) => Promise<{ imported: number; skipped: string[]; ids: string[] }>;
  loadDemoTimeline: () => Promise<void>;
  loadShowcaseDemo: () => Promise<void>;
  removeMedia: (mediaId: string) => void;
  /** Kdenlive-style solo: plain click is exclusive, additive keeps other solos. */
  setSolo: (trackId: string, additive?: boolean) => void;
  /** Kdenlive-style "Extract audio": decode the video's audio into a new WAV
   * asset + audio-track clip at the same position, and mute the original.
   * Returns 'ok' | 'no-clip' | 'no-buffer' | 'undecodable'. */
  extractAudio: (clipId: string) => Promise<'ok' | 'no-clip' | 'no-buffer' | 'undecodable'>;
  /** Kdenlive-style multi-stream extraction: one WAV clip per decodable audio
   * stream, on separate audio tracks. Only offered when the file has >1 stream. */
  extractAudioStreams: (clipId: string) => Promise<number>;
  /** Real DSP voice isolation → derived WAV asset, same path in preview/export. */
  isolateVoice: (clipId: string, opts?: { reduction?: number; noiseWindow?: number }) => Promise<'ok' | 'no-clip' | 'no-buffer' | 'undecodable'>;
  /** DSP vocal / instrumental split → two derived WAV assets on audio tracks. */
  splitStems: (clipId: string, opts?: { removal?: number }) => Promise<'ok' | 'no-clip' | 'no-buffer' | 'undecodable'>;
  /** Raise project output resolution with high-quality resampling + mild
   * sharpen. Honest: no new detail is invented (no AI super-resolution). */
  upscaleOutput: (factor: 2 | 4) => void;
  /** Local ONNX background removal for still images → transparent PNG asset. */
  removeBackground: (clipId: string, onProgress?: (v: number) => void) => Promise<'ok' | 'no-clip' | 'not-image' | 'error'>;

  /* analysis */
  setAnalyzeOptions: (patch: Partial<AnalyzeOptions>) => void;
  analyze: (mediaId: string) => void;
  analyzeAll: () => void;
  refreshSilences: () => void;
  /** Single-point patch track on a media clip. `samples` are explicit source
   * times; when omitted the whole consumed source range is sampled at 0.5 s.
   * One commit: tracking data + editable transform keyframes (new 📍 sticker
   * unless `targetClipId` is given). */
  trackPoint: (clipId: string, opts: { box: TrackSeed; targetClipId?: string; samples?: number[] }) => Promise<void>;

  /* playback + selection */
  setPlayhead: (t: number, opts?: { fromPlayback?: boolean; clock?: 'audio' | 'fallback' }) => void;
  play: () => void;
  pause: () => void;
  togglePlay: () => void;
  select: (ids: string[], additive?: boolean) => void;
  setZoom: (z: number) => void;
  /** Set/clear the playback zone. in/out are clamped (out > in + 0.05). */
  setZone: (z: { in: number; out: number; loop?: boolean } | null) => void;

  /* versions */
  snapshot: (name: string, source?: Version['source'], thumbnail?: string) => Version;
  restoreVersion: (id: string) => void;
  deleteVersion: (id: string) => void;
  diffVersion: (id: string) => ProjectDiff | null;

  /* AI */
  setAISettings: (patch: Partial<AISettings>) => void;
  /** Re-read the active profile / legacy Settings connection after profile changes. */
  refreshAISettings: () => void;
  sendChat: (text: string) => Promise<void>;
  executePlan: (plan: Plan) => Promise<{ applied: number; diff: ProjectDiff; idle: string[]; failed: string[] }>;
  approvePlan: () => Promise<void>;
  rejectPlan: () => void;
  clearChat: () => void;

  /* co-editing */
  touch: (clipIds: string[]) => void;
  lockedIds: () => Set<string>;
  setAutopilot: (on: boolean) => void;

  /* agent session */
  createSession: (relayUrl: string) => AgentSession;
  revokeSession: () => void;
  setSessionConnected: (on: boolean) => void;
  logActivity: (text: string) => void;

  /* helpers */
  getAnalysis: () => Project['analysis'];
  duration: () => number;
}

const LOCK_MS = 10_000;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Set while an edit is waiting to be written. Cleared when the queued write
 * starts, so edits made during a write queue exactly one follow-up. */
let saveDirty = false;
/** True while `saveProject` is in flight, so a pagehide flush can wait for it
 * instead of racing a second write against the first. */
let saveWriting = false;
let saveWaiters: (() => void)[] = [];
/** Lint is O(clips × tracks) and runs after every edit. A slider drag commits
 *  at frame rate, so lint at most every LINT_INTERVAL and once more after the
 *  gesture settles. The first edit in a quiet period still lints immediately. */
let lintTimer: ReturnType<typeof setTimeout> | null = null;
let lintedAt = 0;
const LINT_INTERVAL = 200;

/** Blob GC reads every saved project to build its keep-set, so it must not run
 *  on every autosave (800 ms) or overlap itself. Once a minute is plenty for
 *  orphaned blobs. */
let gcRunning = false;
let lastGcAt = 0;
const BLOB_GC_INTERVAL = 60_000;
function scheduleBlobGc(extra: Project[]): void {
  if (gcRunning || Date.now() - lastGcAt < BLOB_GC_INTERVAL) return;
  gcRunning = true;
  lastGcAt = Date.now();
  void garbageCollectBlobs(extra)
    .catch(() => {})
    .finally(() => { gcRunning = false; });
}

function packOf(p: Project) {
  return effectivePack(getPack(p), p.rules);
}

function relint(p: Project): LintReport {
  return lintProject(p, packOf(p));
}

export const useStore = create<State>()((set, get) => {
  const history = new History(createProject('Untitled project'));
  const pool = new MediaPool();
  let projectEpoch = 0;

  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveDirty = true;
    set({ saveStatus: 'saving' });
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void drainSave();
    }, 800);
  };

  /** One serialized writer loop: never let two IndexedDB writes overlap, and
   * if an edit lands while a write is in flight, write the newer project once
   * afterwards. A failed write stops the loop instead of spinning on a full
   * quota; the next edit (or flush) tries again. */
  const drainSave = async (): Promise<void> => {
    if (saveWriting) return;
    saveWriting = true;
    try {
      while (saveDirty) {
        saveDirty = false;
        const p = get().project;
        set({ saveStatus: 'saving' });
        try {
          await saveProject(p);
          set({ saveStatus: 'saved', lastSaved: Date.now() });
          // Reclaim storage from blobs no project references (failed imports,
          // removed media, deleted projects) so quota deaths stay rare.
          // Keep blobs referenced by undo/redo history and saved versions too —
          // deleting media must remain undoable and versions restorable.
          const referenced = new Set<string>();
          for (const snap of [...history.snapshots(), ...get().versions.map((v) => v.project)]) {
            for (const m of snap.media) referenced.add(m.id);
          }
          for (const m of get().project.media) referenced.add(m.id);
          scheduleBlobGc([
            ...history.snapshots(),
            ...get().versions.map((v) => v.project),
          ]);
          // Decoded buffers are the dominant memory cost. Drop assets that no
          // current/history/version project references, with a grace period so
          // a just-registered derived asset (before its commit) is never lost.
          get().pool.retain(referenced, 30_000);
        } catch {
          set({ saveStatus: 'error' });
        }
      }
    } finally {
      saveWriting = false;
      const waiters = saveWaiters;
      saveWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  /** Wait for an in-flight save without queueing another write. */
  const waitForWrite = async (): Promise<void> => {
    if (!saveWriting) return;
    await new Promise<void>((resolve) => saveWaiters.push(resolve));
  };

  /** Save the exact project supplied, for project switches where a failure
   * must abort the switch rather than be swallowed by autosave. */
  const saveNow = async (p: Project): Promise<void> => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    saveDirty = false;
    await waitForWrite();
    set({ saveStatus: 'saving' });
    await saveProject(p);
    set({ saveStatus: 'saved', lastSaved: Date.now() });
  };

  const afterChange = (p: Project, label: string) => {
    const dur = projectDuration(p);
    const cur = get();
    const playhead = Math.min(cur.playhead, dur);
    const stopAtEnd = cur.playing && playhead >= dur;
    // Lint at most every LINT_INTERVAL while an edit is streaming in (slider
    // drags, live captions), then once more when it settles.
    const now = Date.now();
    if (lintTimer) { clearTimeout(lintTimer); lintTimer = null; }
    const lintNow = now - lintedAt >= LINT_INTERVAL;
    if (lintNow) lintedAt = now;
    else lintTimer = setTimeout(() => {
      lintTimer = null;
      lintedAt = Date.now();
      set((s) => ({ lint: relint(s.project) }));
    }, LINT_INTERVAL - (now - lintedAt));
    // Set lookup instead of selection × clips scans on every commit.
    const liveIds = new Set(p.clips.map((c) => c.id));
    set({
      project: p,
      playhead,
      // Undo/redo can remove the selected clip; drop stale ids so the preview
      // never looks like the selected layer vanished.
      selection: cur.selection.filter((id) => liveIds.has(id)),
      playing: stopAtEnd ? false : cur.playing,
      canUndo: history.canUndo,
      canRedo: history.canRedo,
      undoLabel: history.undoLabel,
      redoLabel: history.redoLabel,
      lint: lintNow ? relint(p) : cur.lint,
    });
    if (stopAtEnd) cur.pool.pauseAll();
    void label;
    scheduleSave();
  };

  // keep the media pool's frame/buffer readiness reactive
  pool.onFrameReady = () => set((s) => ({ frameTick: s.frameTick + 1 }));

  taskQueue.onUpdate = () => {
    const cur = taskQueue.current;
    set({
      queue: cur
        ? { label: cur.task.label, stage: cur.stage, pct: cur.pct, note: cur.note, pending: taskQueue.pending }
        : null,
    });
  };

  return {
    project: history.current,
    history,
    pool,
    canUndo: false,
    canRedo: false,
    undoLabel: '',
    redoLabel: '',
    lint: relint(history.current),

    selection: [],
    playhead: 0,
    playing: false,
    clockSource: 'paused',
    frameTick: 0,
    zoom: 80,
    ready: false,
    zone: null,

    analyzeOptions: { ...defaultAnalyzeOptions },
    queue: null,

    versions: [],
    chat: [],
    plan: null,
    planRunning: false,
    aiSettings: resolveAISettings(),
    aiBusy: false,

    locks: {},
    session: null,
    autopilot: true,
    saveStatus: 'idle',
    lastSaved: null,

    async init() {
      try {
        const recent = await latestProject();
        if (recent) {
          const epoch = projectEpoch;
          history.reset(recent);
          // The document came from disk: saying "Not saved yet" here would
          // make a returning user think their work is at risk.
          set({
            project: history.current, lint: relint(history.current),
            ready: true, canUndo: false, canRedo: false,
            saveStatus: 'saved', lastSaved: recent.updatedAt ?? Date.now(),
          });
          // Rehydrate media and versions AFTER first paint. register() waits up
          // to 5 s for video metadata per asset, which used to keep a returning
          // user on the loading screen for tens of seconds. The pool reports
          // late readiness through onFrameReady/onBufferReady.
          void (async () => {
            for (const asset of recent.media) {
              if (projectEpoch !== epoch) return;
              try {
                if (asset.blobKey) {
                  const blob = await getBlob(asset.blobKey);
                  if (projectEpoch !== epoch) return;
                  if (blob) await pool.register(asset, blob);
                } else if (asset.type === 'generator') {
                  await pool.register(asset);
                }
              } catch { /* one unreadable asset must not discard the project */ }
            }
            let savedVersions: Version[] = [];
            try {
              savedVersions = (await loadVersions(recent.id)).map(({ projectId: _projectId, ...v }) => v);
            } catch { /* version store unavailable — keep working without it */ }
            if (projectEpoch === epoch && get().project.id === recent.id) set({ versions: savedVersions });
          })();
          return;
        }
      } catch { /* storage unavailable — start fresh */ }
      set({ ready: true });
    },

    async newProject(name = 'Untitled project', aspect: Aspect = '16:9') {
      projectEpoch++;
      clearClipboard();
      if (saveTimer) clearTimeout(saveTimer);
      // Switching projects is destructive to the current session state — the
      // outgoing document must be on disk before we reset anything.
      if (get().ready) {
        try { await saveNow(get().project); }
        catch { set({ saveStatus: 'error' }); throw new Error('Could not save the current project. Export a project JSON backup before starting a new one.'); }
      }
      taskQueue.cancelAll();
      get().pool.dispose();
      releaseRenderCaches();
      const fresh = new MediaPool();
      fresh.onFrameReady = () => set((s) => ({ frameTick: s.frameTick + 1 }));
      history.reset(createProject(name, aspect));
      set({
        project: history.current, pool: fresh, selection: [], playhead: 0, playing: false, clockSource: 'paused',
        versions: [], chat: [], locks: {}, session: null, plan: null, aiBusy: false, planRunning: false,
        lint: relint(history.current), canUndo: false, canRedo: false, undoLabel: '', redoLabel: '',
      });
      scheduleSave();
    },

    async openProject(id: string) {
      const epoch = ++projectEpoch;
      clearClipboard();
      get().pause();
      get().revokeSession();
      taskQueue.cancelAll();
      if (saveTimer) clearTimeout(saveTimer);
      await saveNow(get().project);
      const p = await loadProject(id);
      if (!p) throw new Error('Project not found on this device.');
      const fresh = new MediaPool();
      let installed = false;
      try {
        fresh.onFrameReady = () => set((s) => ({ frameTick: s.frameTick + 1 }));
        for (const asset of p.media) {
          if (asset.blobKey) {
            const blob = await getBlob(asset.blobKey);
            if (blob) await fresh.register(asset, blob);
          } else if (asset.type === 'generator') await fresh.register(asset);
        }
        if (epoch !== projectEpoch) return;
        let savedVersions: Version[] = [];
        try {
          savedVersions = (await loadVersions(p.id)).map(({ projectId: _projectId, ...v }) => v);
        } catch { /* version store unavailable — keep working without it */ }
        get().pool.dispose();
        releaseRenderCaches();
        history.reset(p);
        installed = true;
        set({ project: p, pool: fresh, selection: [], playhead: 0, playing: false, clockSource: 'paused',
          versions: savedVersions, chat: [], locks: {}, session: null, plan: null, aiBusy: false, planRunning: false,
          lint: relint(p), canUndo: false, canRedo: false, undoLabel: '', redoLabel: '', saveStatus: 'saved' });
      } finally {
        // A decode/register failure or a project switch mid-load must not leak
        // the newly created pool (video elements, object URLs, AudioContext).
        if (!installed) fresh.dispose();
      }
    },

    async flushSave() {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      saveDirty = true;
      // An in-flight write may already be past its dirty check; wait for it to
      // finish, then write once more if this flush queued anything.
      await waitForWrite();
      await drainSave();
    },

    commit(actions, label, source = 'human', coalesceKey) {
      if (!actions.length) return false;
      const before = get().project;
      const locks = source === 'ai' ? get().lockedIds() : new Set<string>();
      const protectedClips = before.clips.filter((c) => c.locked || locks.has(c.id) || before.tracks.find((t) => t.id === c.trackId)?.locked);
      const unlocking = source === 'human' && actions.every((a) => a.type === 'set_track' || a.type === 'lock_layout' || (a.type === 'set_clip_props' && Object.keys(a.patch).every((k) => k === 'locked')));
      // Lock means no adding/removing/moving clips on that track and no
      // structural deletion of the track itself (Kdenlive semantics).
      const lockedTracks = new Set(before.tracks.filter((t) => t.locked).map((t) => t.id));
      const touchesLockedTrack = actions.some((a) => {
        if (a.type === 'remove_track' || a.type === 'move_track') return lockedTracks.has(a.trackId);
        if ('clip' in a && a.clip && 'trackId' in a.clip) return lockedTracks.has((a.clip as { trackId?: string }).trackId ?? '');
        return false;
      });
      if ((protectedClips.length || touchesLockedTrack) && !unlocking) {
        const candidate = applyActions(before, actions);
        if (touchesLockedTrack || protectedClips.some((c) => JSON.stringify(c) !== JSON.stringify(candidate.clips.find((next) => next.id === c.id)))) {
          if (source === 'ai') throw new Error('Edit would modify a locked clip. Wait for the human lock to expire or change the edit.');
          useUI.getState().toast('That clip or track is locked. Unlock it to edit.', 'info');
          return false;
        }
      }
      const p = history.apply(actions, label, coalesceKey);
      if (source === 'human') {
        const ids = actions.map((a) => ('clipId' in a ? (a as { clipId?: string }).clipId : undefined)).filter(Boolean) as string[];
        if (ids.length) get().touch(ids);
      }
      afterChange(p, label);
      return true;
    },

    async previewTool(name, params = {}, source = 'human') {
      // Permission checks apply to AI-driven calls only: manual buttons and the
      // command palette keep working even when a tool is hidden from the model.
      if (source === 'ai' && !isToolEnabled(name)) {
        throw new Error('That tool is turned off in AI Control Center → Tools. Turn it on to let AI use it.');
      }
      const locked = source === 'ai' ? get().lockedIds() : undefined;
      const aiSettings = resolveAISettings();
      const ai = hasAI(aiSettings) ? makeAIFn(aiSettings) : undefined;
      return runTool(get().project, name, params, { locked, ai, selection: get().selection });
    },

    async applyTool(name, params = {}, source = 'human') {
      const before = get().project;
      const epoch = projectEpoch;
      const result = await get().previewTool(name, params, source);
      if (get().project !== before || epoch !== projectEpoch) throw new Error('Project changed while preparing the edit. Preview again.');
      if (result.actions.length) {
        if (source === 'ai') get().snapshot(`Before ${name}`, 'ai');
        get().commit(result.actions, `${name}`, source);
      }
      return result;
    },

    undo() {
      const r = history.undo();
      if (r) afterChange(r.project, `Undo ${r.label}`);
    },

    redo() {
      const r = history.redo();
      if (r) afterChange(r.project, `Redo ${r.label}`);
    },

    replaceProject(project, label) {
      const p = history.replace(project, label);
      afterChange(p, label);
    },

    async importFiles(files, opts = {}) {
      const addToTimeline = opts.addToTimeline ?? true;
      const p0 = get().project;
      const epoch = projectEpoch;
      const actions: Action[] = [];
      const skipped: string[] = [];
      const ids: string[] = [];
      let imported = 0;
      let cursor = projectDuration(p0);
      const videoTrack = p0.tracks.find((t) => t.kind === 'video')?.id;
      const audioTrack = p0.tracks.find((t) => t.kind === 'audio')?.id;
      /** Drop the same file twice and the existing asset is reused instead of
       *  storing a second copy and polluting the media library. */
      const addedThisBatch: MediaAsset[] = [];
      const placeOnTimeline = (id: string, asset: MediaAsset, type: MediaAsset['type']) => {
        if (!addToTimeline) return;
        const dur = Math.max(0.5, asset.duration || 5);
        const link = type === 'video' && asset.hasAudio && !!videoTrack && !!audioTrack
          && asset.duration <= LONG_MEDIA_SECONDS && (asset.size ?? 0) <= LARGE_MEDIA_BYTES;
        if (link) {
          const groupId = uid('grp');
          actions.push({ type: 'add_clip', clip: { trackId: videoTrack!, mediaId: id, start: cursor, duration: dur, inPoint: 0, volume: 0, groupId, mediaRole: 'video' } });
          actions.push({ type: 'add_clip', clip: { trackId: audioTrack!, mediaId: id, start: cursor, duration: dur, inPoint: 0, groupId, mediaRole: 'audio' } });
          cursor += dur;
          return;
        }
        const trackId = type === 'audio' ? audioTrack : videoTrack;
        if (!trackId) return;
        // Music should score the existing picture, so the FIRST audio file
        // lands at 0. Further audio files append in free space instead of
        // stacking on top of it.
        const hasAudioClips = !!audioTrack && p0.clips.some((c) => c.trackId === audioTrack);
        const start = type === 'audio' && !hasAudioClips ? 0 : cursor;
        actions.push({ type: 'add_clip', clip: { trackId, mediaId: id, start, duration: dur, inPoint: 0 } });
        cursor = Math.max(cursor, start + dur);
      };
      for (const file of files) {
        let writtenKey: string | null = null;
        try {
          const type = classifyFile(file);
          // Same name + size + MIME from this project's own imports = the same
          // file dropped again. Reuse it rather than writing a duplicate blob.
          const sameFile = (m: MediaAsset) => m.source === 'file' && m.name === file.name && m.size === file.size && (m.mime || '') === (file.type || '');
          const existing = [...addedThisBatch, ...p0.media].find(sameFile);
          if (existing) {
            // A JSON-restored project keeps the asset entry but not the blob.
            // Re-importing the source is the documented way back, so actually
            // reconnect it instead of silently reusing an empty entry.
            const missingBlob = existing.source === 'file' && (!existing.blobKey || !(await getBlob(existing.blobKey)));
            if (missingBlob) {
              const key = existing.blobKey ?? `media_${existing.id}`;
              await putBlob(key, file);
              await get().pool.register(existing, file);
              actions.push({ type: 'relink_media', mediaId: existing.id, patch: { blobKey: key, size: file.size, mime: file.type || existing.mime } });
            }
            placeOnTimeline(existing.id, existing, type);
            imported++;
            ids.push(existing.id);
            continue;
          }
          const id = uid('media');
          const blobKey = `media_${id}`;
          // Preflight local storage. A multi-GB movie that does not fit must
          // fail with a clear reason, not a generic "skipped" toast.
          try {
            const estimate = await navigator.storage?.estimate?.();
            if (estimate?.quota != null && file.size > estimate.quota - (estimate.usage ?? 0)) {
              throw new Error('Not enough local storage for this file. Free space or import a shorter clip.');
            }
          } catch (e) {
            if (e instanceof Error && /Not enough local storage/.test(e.message)) throw e;
          }
          await putBlob(blobKey, file);
          writtenKey = blobKey;
          const asset: MediaAsset = {
            id, name: file.name, type, duration: type === 'image' ? 5 : 0,
            width: 0, height: 0, hasAudio: type !== 'image', blobKey,
            mime: file.type, size: file.size, source: 'file',
          };
          // probe real duration/dimensions
          if (type === 'video' || type === 'audio') {
            const meta = await probeMedia(file, type);
            asset.duration = meta.duration; asset.width = meta.width; asset.height = meta.height;
            asset.hasAudio = type === 'audio' ? true : meta.hasAudio;
            // Header-only MP4 scan: exposes every audio stream without
            // loading the movie payload. For long files whose metadata probe
            // times out, the ISO header gives the true duration.
            const iso = await probeIsoBmff(file, file.name);
            if (iso) {
              if (iso.tracks.length) {
                asset.audioTracks = iso.tracks;
                asset.hasAudio = true;
              }
              if (!asset.duration && Number.isFinite(iso.duration) && iso.duration > 0) asset.duration = iso.duration;
            }
            // A file the browser cannot read must not become a normal-looking
            // 5 s black clip: that is the first impression of a new user.
            if (!(asset.duration > 0) && !(asset.width > 0 && asset.height > 0)) {
              throw new Error('could not read its duration or dimensions (unreadable file)');
            }
          } else if (type === 'image') {
            const bmp = await createImageBitmap(file);
            asset.width = bmp.width; asset.height = bmp.height; bmp.close();
          }
          if (epoch !== projectEpoch) throw new Error('Project changed during import.');
          await get().pool.register(asset, file);
          if (get().pool.hasFailed(asset.id)) {
            throw new Error('the browser cannot decode this video (unsupported codec or container)');
          }
          actions.push({ type: 'add_media', asset });
          placeOnTimeline(id, asset, type);
          addedThisBatch.push(asset);
          imported++;
          ids.push(id);
        } catch (err) {
          // One unreadable/corrupt file must not abort the whole import and
          // orphan every blob written before it — skip it and keep going.
          if (writtenKey) { try { await deleteBlob(writtenKey); } catch { /* GC will get it */ } }
          skipped.push(`${file.name}: ${err instanceof Error ? err.message : 'could not be imported'}`);
          if (projectEpoch !== epoch) throw err;
        }
      }
      if (get().project.id !== p0.id) throw new Error('Project changed during import. Import files again in the current project.');
      if (actions.length) {
        get().commit(actions, `Import ${imported} file${imported === 1 ? '' : 's'}`);
        for (const action of actions) if (action.type === 'add_media') get().analyze(action.asset.id);
      }
      return { imported, skipped, ids };
    },

    /** First-run demo: imports the bundled sample media and lays out a tiny
     * timeline (video + music + title) in a single undoable action, so a new
     * user can press Play and see the editor working within seconds. */
    async loadDemoTimeline() {
      const p = get().project;
      const videoAsset = p.media.find((m) => m.name === 'testvideo.mp4');
      const audioAsset = p.media.find((m) => m.name === 'tone.wav');
      const mediaIds: string[] = [];
      const load = async (name: string) => {
        const res = await fetch(`/${name}`);
        if (!res.ok) throw new Error(`Demo media missing: ${name}`);
        const blob = await res.blob();
        const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
        const id = uid('media');
        await putBlob(`media_${id}`, file);
        const type = name.endsWith('.mp4') ? 'video' : 'audio';
        const asset: MediaAsset = {
          id, name, type, duration: type === 'video' ? 4 : 5,
          width: type === 'video' ? 1920 : 0, height: type === 'video' ? 1080 : 0,
          hasAudio: type === 'audio', blobKey: `media_${id}`,
          mime: file.type, size: blob.size, source: 'file',
        };
        if (type === 'video') {
          const tracks = await probeAudioTracks(file, name);
          if (tracks?.length) { asset.audioTracks = tracks; asset.hasAudio = true; }
        }
        await get().pool.register(asset, file);
        return { id, asset };
      };
      const loaded: MediaAsset[] = [];
      const videoLoaded = videoAsset ? null : await load('testvideo.mp4');
      const audioLoaded = audioAsset ? null : await load('tone.wav');
      mediaIds.push(videoLoaded?.id ?? videoAsset!.id, audioLoaded?.id ?? audioAsset!.id);
      if (videoLoaded) loaded.push(videoLoaded.asset);
      if (audioLoaded) loaded.push(audioLoaded.asset);

      const videoTrack = p.tracks.find((t) => t.kind === 'video')?.id;
      const audioTrack = p.tracks.find((t) => t.kind === 'audio')?.id;
      const textTrack = p.tracks.find((t) => t.kind === 'text')?.id;
      const videoId = mediaIds[0];
      const audioId = mediaIds[1];
      const actions: Action[] = loaded.map((asset) => ({ type: 'add_media', asset }));
      if (videoTrack && videoId) actions.push({ type: 'add_clip', clip: { trackId: videoTrack, mediaId: videoId, start: 0, duration: 4, inPoint: 0 } });
      if (audioTrack && audioId) actions.push({ type: 'add_clip', clip: { trackId: audioTrack, mediaId: audioId, start: 0, duration: 5, inPoint: 0 } });
      if (textTrack) actions.push({ type: 'add_text', trackId: textTrack, start: 0, duration: 4, text: 'FalconCut Demo', role: 'title', preset: 'word-pop', style: { fontSize: 0.1, y: 0.12 } });
      if (actions.length) {
        get().commit(actions, 'Load demo timeline');
        for (const asset of loaded) get().analyze(asset.id);
      }
    },

    /** Feature-showcase demo built from the bundled real-footage sample
     * (public/sample-scarlet.mp4, 9:16 vertical with its own audio). Uses the
     * same public import/probe/commit path as a human drag-and-drop, so it
     * also exercises the real import pipeline. Falls back to the legacy
     * synthetic demo if the sample file is not served. */
    async loadShowcaseDemo() {
      const p = get().project;
      const res = await fetch('/sample-scarlet.mp4');
      if (!res.ok) {
        await get().loadDemoTimeline();
        useUI.getState().toast('Sample footage unavailable — minimal demo loaded instead', 'info');
        return;
      }
      const blob = await res.blob();
      const file = new File([blob], 'sample-scarlet.mp4', { type: 'video/mp4' });
      const id = uid('media');
      await putBlob(`media_${id}`, file);
      const meta = await probeMedia(file, 'video');
      const asset: MediaAsset = {
        id, name: 'sample-scarlet.mp4', type: 'video',
        duration: meta.duration, width: meta.width, height: meta.height,
        hasAudio: meta.hasAudio, blobKey: `media_${id}`,
        mime: 'video/mp4', size: file.size, source: 'file',
      };
      const showcaseTracks = await probeAudioTracks(file, file.name);
      if (showcaseTracks?.length) { asset.audioTracks = showcaseTracks; asset.hasAudio = true; }
      await get().pool.register(asset, file);
      const videoTrack = p.tracks.find((t) => t.kind === 'video')?.id;
      const textTrack = p.tracks.find((t) => t.kind === 'text')?.id;
      // One click = one undo step, including the vertical canvas change.
      const actions: Action[] = [
        { type: 'add_media', asset },
        { type: 'set_settings', patch: { aspect: '9:16', width: 1080, height: 1920, fps: 30 } },
      ];
      if (videoTrack) {
        // One clip per showcase section, each demonstrating a different tool:
        // 1) straight cut · 2) reverse · 3) 1.5x speed · 4) outro.
        actions.push({ type: 'add_clip', clip: { trackId: videoTrack, mediaId: id, start: 0, duration: 5, inPoint: 0 } });
        actions.push({ type: 'add_clip', clip: { trackId: videoTrack, mediaId: id, start: 5, duration: 3, inPoint: 24, reversed: true } });
        actions.push({ type: 'add_clip', clip: { trackId: videoTrack, mediaId: id, start: 8, duration: 3, inPoint: 13, speed: 1.5 } });
        actions.push({ type: 'add_clip', clip: { trackId: videoTrack, mediaId: id, start: 11, duration: 2.5, inPoint: 18 } });
      }
      if (textTrack) {
        actions.push({ type: 'add_text', trackId: textTrack, start: 0.3, duration: 2.2, text: 'SCARLET WITCH', role: 'title', preset: 'word-pop', style: { fontSize: 0.07, y: 0.12 } });
        actions.push({ type: 'add_text', trackId: textTrack, start: 11.2, duration: 2.2, text: 'edited in FalconCut — every cut is one undo step', role: 'caption', preset: 'word-pop', style: { fontSize: 0.035, y: 0.86 } });
      }
      get().commit(actions, 'Load showcase timeline');
      get().analyze(id);
    },

    removeMedia(mediaId) {
      // Keep the source available for undo and version restore.
      get().commit([{ type: 'remove_media', mediaId }], 'Remove media');
    },

    setSolo(trackId, additive = false) {
      const s = get();
      const track = s.project.tracks.find((t) => t.id === trackId);
      if (!track || track.kind === 'text') return;
      const actions: Action[] = [];
      if (!additive) {
        for (const t of s.project.tracks) {
          if (t.kind === track.kind && t.id !== trackId && t.solo) {
            actions.push({ type: 'set_track', trackId: t.id, patch: { solo: false, soloMode: 'exclusive' } });
          }
        }
      }
      actions.push({ type: 'set_track', trackId, patch: { solo: !track.solo, soloMode: additive ? 'additive' : 'exclusive' } });
      s.commit(actions, track.solo ? 'Solo off' : 'Solo track');
    },

    async extractAudio(clipId) {
      const s = get();
      const clip = s.project.clips.find((c) => c.id === clipId);
      const asset = clip ? getMedia(s.project, clip.mediaId) : undefined;
      if (!clip || !asset) return 'no-clip';
      const trackId = clip.audioTrackId;
      const targetTrack = trackId ?? asset.audioTracks?.[0]?.id ?? null;
      // Reuse a previous extraction of the same source window instead of
      // duplicating a 40-minute WAV (and its memory) on every click.
      const existing = s.project.media.find((m) => m.derivedFrom === clip.mediaId
        && m.op === 'extract-audio'
        && (m.opParams?.trackId ?? -1) === (targetTrack ?? -1)
        && Math.abs(Number(m.opParams?.start ?? -1) - clip.start) < 0.01
        && Math.abs(Number(m.opParams?.duration ?? -1) - clip.duration) < 0.01);
      if (existing) {
        const audioTrack = s.project.tracks.find((t) => t.kind === 'audio');
        const actions: Action[] = [{ type: 'add_media', asset: existing }];
        if (audioTrack) {
          actions.push({
            type: 'add_clip',
            clip: {
              trackId: audioTrack.id, mediaId: existing.id, start: clip.start, duration: clip.duration,
              inPoint: Math.max(0, Math.min(clip.inPoint, existing.duration - 0.05)), volume: 1,
            },
          });
          actions.push({ type: 'set_clip_props', clipId: clip.id, patch: { volume: 0, muted: true } });
        }
        get().commit(actions, `Extract audio from ${asset.name}`);
        return 'ok';
      }
      let buffer = clip.mediaId ? s.pool.getBuffer(clip.mediaId, trackId) : undefined;
      // A selected language track may still be decoding. Share that decode
      // instead of starting a second whole-file read and PCM allocation.
      if (!buffer && clip.mediaId) {
        // Long videos have no whole-file AudioBuffer; decode the first real
        // stream with WebCodecs instead of silently refusing extraction.
        const target = trackId ?? asset.audioTracks?.[0]?.id;
        if (target != null) buffer = await s.pool.getOrDecodeTrackBuffer(clip.mediaId, target);
      }
      if (!buffer) {
        return s.pool.decodeFailedFor(asset.id, trackId) && !s.pool.usesElementAudio(asset.id)
          ? 'undecodable' : 'no-buffer';
      }
      const wav = encodeWAV(buffer);
      const id = uid('media');
      const blobKey = `media_${id}`;
      await putBlob(blobKey, wav);
      const chosen = asset.audioTracks?.find((t) => t.id === trackId);
      const newAsset: MediaAsset = {
        id,
        name: `${asset.name.replace(/\.[^.]+$/, '')}${(asset.audioTracks?.length ?? 0) > 1 && chosen ? ` - stream ${chosen.index}` : ''} (audio).wav`,
        type: 'audio',
        duration: buffer.duration,
        width: 0, height: 0,
        hasAudio: true,
        blobKey,
        mime: 'audio/wav',
        size: wav.size,
        source: 'reference',
        derivedFrom: clip.mediaId,
        op: 'extract-audio',
        opParams: { trackId: targetTrack ?? -1, start: clip.start, duration: clip.duration },
      };
      await s.pool.register(newAsset, wav);
      const audioTrack = get().project.tracks.find((t) => t.kind === 'audio');
      const actions: Action[] = [{ type: 'add_media', asset: newAsset }];
      if (audioTrack) {
        actions.push({
          type: 'add_clip',
          clip: {
            trackId: audioTrack.id, mediaId: id,
            start: clip.start, duration: clip.duration,
            inPoint: Math.max(0, Math.min(clip.inPoint, buffer.duration - 0.05)),
            volume: 1,
          },
        });
        // Mute the original clip's audio so the sound is not doubled — the
        // extracted audio clip now carries it (same position, same inPoint).
        actions.push({ type: 'set_clip_props', clipId: clip.id, patch: { volume: 0, muted: true } });
      }
      get().commit(actions, `Extract audio from ${asset.name}`);
      get().analyze(id);
      return 'ok';
    },

    async extractAudioStreams(clipId) {
      const s = get();
      const clip = s.project.clips.find((c) => c.id === clipId);
      const asset = clip && clip.mediaId ? getMedia(s.project, clip.mediaId) : undefined;
      if (!clip || !asset?.audioTracks || asset.audioTracks.length < 2 || !clip.mediaId) return 0;
      const base = asset.name.replace(/\.[^.]+$/, '');
      const actions: Action[] = [];
      const used = new Set<string>();
      const audioTracks = get().project.tracks.filter((t) => t.kind === 'audio' && !t.locked);
      let created = 0;
      for (const stream of asset.audioTracks) {
        const buffer = await s.pool.getOrDecodeTrackBuffer(clip.mediaId, stream.id);
        if (!buffer) continue;
        const wav = encodeWAV(buffer);
        const id = uid('media');
        const blobKey = `media_${id}`;
        await putBlob(blobKey, wav);
        const newAsset: MediaAsset = {
          id, name: `${base} - stream ${stream.index}.wav`, type: 'audio',
          duration: buffer.duration, width: 0, height: 0, hasAudio: true,
          blobKey, mime: 'audio/wav', size: wav.size, source: 'reference',
        };
        await s.pool.register(newAsset, wav);
        actions.push({ type: 'add_media', asset: newAsset });
        let track = audioTracks.find((t) => !used.has(t.id));
        if (!track) {
          track = { id: uid('trk'), kind: 'audio', name: `A${audioTracks.length + ++created}`, muted: false, solo: false, hidden: false, locked: false, height: 64 };
          actions.push({ type: 'add_track', track, index: get().project.tracks.length });
          audioTracks.push(track);
        }
        used.add(track.id);
        actions.push({
          type: 'add_clip',
          clip: {
            trackId: track.id, mediaId: id, start: clip.start, duration: clip.duration,
            inPoint: Math.max(0, Math.min(clip.inPoint, buffer.duration - 0.05)), volume: 1,
          },
        });
      }
      if (!actions.length) return 0;
      actions.push({ type: 'set_clip_props', clipId: clip.id, patch: { volume: 0, muted: true } });
      get().commit(actions, `Extract ${used.size} audio streams from ${asset.name}`);
      for (const a of actions) if (a.type === 'add_media') get().analyze(a.asset.id);
      return used.size;
    },

    async isolateVoice(clipId, opts) {
      const s = get();
      const clip = s.project.clips.find((c) => c.id === clipId);
      const asset = clip ? getMedia(s.project, clip.mediaId) : undefined;
      if (!clip || !asset || !clip.mediaId) return 'no-clip';
      const buffer = s.pool.getBuffer(clip.mediaId);
      if (!buffer) return s.pool.decodeFailedFor(clip.mediaId) ? 'undecodable' : 'no-buffer';
      const clean = isolateVoice(buffer, opts);
      const wav = encodeWAV(clean);
      const id = uid('media');
      const blobKey = `media_${id}`;
      await putBlob(blobKey, wav);
      const newAsset: MediaAsset = {
        id, name: `${asset.name.replace(/\.[^.]+$/, '')} (voice isolated).wav`,
        type: 'audio', duration: clean.duration, width: 0, height: 0, hasAudio: true,
        blobKey, mime: 'audio/wav', size: wav.size, source: 'reference',
        derivedFrom: clip.mediaId, op: 'voice-isolation',
        opParams: { reduction: opts?.reduction ?? 0.85 },
      };
      await s.pool.register(newAsset, wav);
      const audioTrack = get().project.tracks.find((t) => t.kind === 'audio');
      const actions: Action[] = [
        { type: 'add_media', asset: newAsset },
        { type: 'add_clip', clip: {
          trackId: audioTrack?.id ?? clip.trackId, mediaId: id, start: clip.start, duration: clip.duration,
          inPoint: clip.inPoint, volume: clip.volume,
        }, nonce: uid('voice') },
        { type: 'remove_clip', clipId: clip.id },
      ];
      get().commit(actions, `Voice isolation — ${asset.name}`);
      get().analyze(id);
      return 'ok';
    },

    async splitStems(clipId, opts) {
      const s = get();
      const clip = s.project.clips.find((c) => c.id === clipId);
      const asset = clip ? getMedia(s.project, clip.mediaId) : undefined;
      if (!clip || !asset || !clip.mediaId) return 'no-clip';
      const buffer = s.pool.getBuffer(clip.mediaId);
      if (!buffer) return s.pool.decodeFailedFor(clip.mediaId) ? 'undecodable' : 'no-buffer';
      const left = buffer.getChannelData(0);
      const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
      const parts = splitStemArrays(left, right, {
        sampleRate: buffer.sampleRate,
        removal: opts?.removal ?? 0.85,
      });
      const makeBuffer = (a: Float32Array, b: Float32Array) => {
        const out = new AudioBuffer({ length: a.length, numberOfChannels: 2, sampleRate: buffer.sampleRate });
        out.copyToChannel(a, 0);
        out.copyToChannel(b, 1);
        return out;
      };
      const vocalBuf = makeBuffer(parts.vocalsL, parts.vocalsR);
      const instBuf = makeBuffer(parts.instrumentalL, parts.instrumentalR);
      const vocalWav = encodeWAV(vocalBuf);
      const instWav = encodeWAV(instBuf);
      const base = asset.name.replace(/\.[^.]+$/, '');
      const vocalId = uid('media'), instId = uid('media');
      const vocalKey = `media_${vocalId}`, instKey = `media_${instId}`;
      await putBlob(vocalKey, vocalWav);
      await putBlob(instKey, instWav);
      const mk = (id: string, key: string, name: string, wav: Blob, buf: AudioBuffer): MediaAsset => ({
        id, name, type: 'audio', duration: buf.duration, width: 0, height: 0, hasAudio: true,
        blobKey: key, mime: 'audio/wav', size: wav.size, source: 'reference',
        derivedFrom: clip.mediaId, op: 'stem-split', opParams: { removal: opts?.removal ?? 0.85 },
      });
      const vocalAsset = mk(vocalId, vocalKey, `${base} (vocals).wav`, vocalWav, vocalBuf);
      const instAsset = mk(instId, instKey, `${base} (instrumental).wav`, instWav, instBuf);
      await s.pool.register(vocalAsset, vocalWav);
      await s.pool.register(instAsset, instWav);

      const actions: Action[] = [{ type: 'add_media', asset: vocalAsset }, { type: 'add_media', asset: instAsset }];
      const trackIds = get().project.tracks.filter((t) => t.kind === 'audio' && !t.locked).map((t) => t.id);
      if (trackIds.length < 2) {
        const extra = uid('trk');
        actions.push({ type: 'add_track', track: { id: extra, kind: 'audio', name: `A${trackIds.length + 1}` } });
        trackIds.push(extra);
      }
      const inPoint = Math.max(0, Math.min(clip.inPoint, buffer.duration - 0.05));
      actions.push({ type: 'add_clip', clip: { trackId: trackIds[0], mediaId: vocalId, start: clip.start, duration: clip.duration, inPoint, volume: 1 } });
      actions.push({ type: 'add_clip', clip: { trackId: trackIds[1], mediaId: instId, start: clip.start, duration: clip.duration, inPoint, volume: 1 } });
      // The original stays on the timeline; muting it prevents doubled sound.
      actions.push({ type: 'set_clip_props', clipId: clip.id, patch: { volume: 0, muted: true } });
      get().commit(actions, `Split stems — ${asset.name}`, 'human');
      return 'ok';
    },

    upscaleOutput(factor) {
      const st = get();
      const cur = st.project.settings;
      // Scale both axes by the SAME factor, limited by whichever output cap
      // binds first. Capping them independently turned 9:16 into 1:1.
      const scale = Math.min(factor, 3840 / Math.max(1, cur.width), 2160 / Math.max(1, cur.height));
      const width = Math.max(2, Math.round((cur.width * scale) / 2) * 2);
      const height = Math.max(2, Math.round((cur.height * scale) / 2) * 2);
      const actions: Action[] = [{ type: 'set_settings', patch: { width, height, aspect: cur.aspect } }];
      for (const c of st.project.clips) {
        if (c.kind !== 'media' || !c.mediaId) continue;
        if (c.effects.some((e) => e.type === 'sharpen')) continue;
        actions.push({ type: 'add_effect', clipId: c.id, effect: { type: 'sharpen', enabled: true, params: { amount: 0.18 } } });
      }
      st.commit(actions, `Upscale output ${factor}× (resample)`);
    },

    async removeBackground(clipId, onProgress) {
      const s = get();
      const clip = s.project.clips.find((c) => c.id === clipId);
      const asset = clip ? getMedia(s.project, clip.mediaId) : undefined;
      if (!clip || !asset || !asset.blobKey) return 'no-clip';
      if (asset.type !== 'image') return 'not-image'; // honest still-image scope
      try {
        await loadBackgroundModel((p) => onProgress?.(p.value));
        const blob = await getBlob(asset.blobKey);
        if (!blob) return 'error';
        const cut = await removeBackground(blob);
        const canvas = document.createElement('canvas');
        canvas.width = cut.width; canvas.height = cut.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return 'error';
        const rgba = new Uint8ClampedArray(cut.width * cut.height * 4);
        if (cut.channels === 4) rgba.set(cut);
        else for (let i = 0, j = 0; i < rgba.length; i += 4, j += cut.channels) {
          rgba[i] = cut[j] ?? 0; rgba[i + 1] = cut[j + 1] ?? 0; rgba[i + 2] = cut[j + 2] ?? 0; rgba[i + 3] = 255;
        }
        ctx.putImageData(new ImageData(rgba, cut.width, cut.height), 0, 0);
        const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => b ? resolve(b) : reject(new Error('PNG encode failed')), 'image/png'));
        const id = uid('media');
        const blobKey = `media_${id}`;
        await putBlob(blobKey, png);
        const newAsset: MediaAsset = {
          id, name: `${asset.name.replace(/\.[^.]+$/, '')} (cutout).png`,
          type: 'image', duration: clip.duration, width: cut.width, height: cut.height,
          hasAudio: false, blobKey, mime: 'image/png', size: png.size, source: 'reference',
          derivedFrom: clip.mediaId, op: 'background-removal', opParams: { model: 'Xenova/modnet q8' },
        };
        await s.pool.register(newAsset, png);
        const cutoutClip = JSON.parse(JSON.stringify(clip)) as any;
        cutoutClip.id = undefined;
        cutoutClip.mediaId = id;
        cutoutClip.inPoint = 0;
        cutoutClip.effects = clip.effects.map((e) => ({ ...e, id: undefined }));
        cutoutClip.keyframes = clip.keyframes.map((k) => ({ ...k, id: undefined }));
        const actions: Action[] = [
          { type: 'add_media', asset: newAsset },
          { type: 'add_clip', clip: cutoutClip, nonce: uid('cutout') },
          { type: 'remove_clip', clipId: clip.id },
        ];
        get().commit(actions, `Remove background — ${asset.name}`);
        return 'ok';
      } catch (err) {
        useUI.getState().toast(`Background removal failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
        return 'error';
      }
    },

    setAnalyzeOptions(patch) {
      set({ analyzeOptions: { ...get().analyzeOptions, ...patch } });
    },

    analyze(mediaId) {
      const asset = getMedia(get().project, mediaId);
      if (!asset) return;
      const opts = get().analyzeOptions;
      const epoch = projectEpoch;
      taskQueue.push({
        id: uid('task'),
        label: `Analyze ${asset.name}`,
        run: async (onProgress) => {
          const blob = asset.blobKey ? await getBlob(asset.blobKey) : null;
          const ma = await analyzeMedia(asset, blob ?? null, opts, onProgress);
          const cur = get().project;
          if (epoch !== projectEpoch || !getMedia(cur, mediaId)) return;
          const analysis = mergeAnalysis(cur, ma, { silenceThresholdDb: opts.silenceThresholdDb, silenceMinMs: opts.silenceMinMs });
          const withAnalysis: Project = { ...cur, analysis };
          history.current = withAnalysis;
          set({ project: withAnalysis, lint: relint(withAnalysis) });
          scheduleSave();
        },
      });
    },

    analyzeAll() {
      for (const m of get().project.media) get().analyze(m.id);
    },

    refreshSilences() {
      const p = get().project;
      if (!p.analysis) return;
      const opts = get().analyzeOptions;
      const byMedia = { ...p.analysis.byMedia };
      for (const id of Object.keys(byMedia)) {
        byMedia[id] = recomputeSilences(byMedia[id], opts.silenceThresholdDb, opts.silenceMinMs);
      }
      const analysis = { ...p.analysis, byMedia, settings: { silenceThresholdDb: opts.silenceThresholdDb, silenceMinMs: opts.silenceMinMs }, updatedAt: Date.now() };
      const next: Project = { ...p, analysis };
      history.current = next;
      set({ project: next, lint: relint(next) });
      scheduleSave();
    },

    async trackPoint(clipId, opts) {
      const p = get().project;
      const clip = p.clips.find((c) => c.id === clipId);
      if (!clip || clip.kind !== 'media' || !clip.mediaId) return;
      const asset = getMedia(p, clip.mediaId);
      if (!asset || asset.type !== 'video') {
        useUI.getState().toast('Point tracking needs a video clip', 'info');
        return;
      }
      const epoch = projectEpoch;
      const pool = get().pool;
      const sourceSize = pool.size(asset.id) ?? { width: asset.width, height: asset.height };
      if (!(sourceSize.width > 0 && sourceSize.height > 0)) {
        useUI.getState().toast('Could not read this video’s frame size', 'error');
        return;
      }
      const srcStart = sourceTimeOf(clip, clip.start), srcEnd = sourceTimeOf(clip, clip.start + clip.duration);
      const lo = Math.min(srcStart, srcEnd), hi = Math.max(srcStart, srcEnd);
      let times: number[];
      if (opts.samples?.length) {
        times = [...new Set(opts.samples
          .filter((t) => Number.isFinite(t) && t >= lo - 1e-6 && t <= hi + 1e-6)
          .map((t) => Math.round(t * 1000) / 1000))].sort((a, b) => a - b).slice(0, 240);
      } else {
        times = [];
        for (let t = lo; t <= hi + 1e-6 && times.length < 240; t += 0.5) times.push(t);
        if (!times.length || hi - times[times.length - 1] > 0.05) times.push(hi);
      }
      // Always resolve the seeded frame first — it defines the template.
      if (opts.box.t >= lo - 1e-6 && opts.box.t <= hi + 1e-6 && !times.some((t) => Math.abs(t - opts.box.t) < 0.001)) {
        times.unshift(opts.box.t);
      }
      if (!times.length) return;

      taskQueue.push({
        id: uid('task'),
        label: `Track point — ${asset.name}`,
        run: async (onProgress) => {
          const samples: TrackSample[] = [];
          let previous = { x: opts.box.x, y: opts.box.y };
          let template: ReturnType<typeof templateFromGrey> | null = null;
          let accepted = 0;
          for (let i = 0; i < times.length; i++) {
            if (epoch !== projectEpoch) return;
            onProgress('tracking', i / times.length, `Sample ${i + 1}/${times.length}`);
            const grey = await pool.sampleGrey(asset.id, times[i], 160);
            if (epoch !== projectEpoch) return;
            if (!grey) continue;
            if (!template) template = templateFromGrey(grey, opts.box);
            const match = resolveMatch(previous, matchTemplate(grey, template, previous));
            previous = { x: match.x, y: match.y };
            if (match.accepted) accepted++;
            samples.push({ t: times[i], x: match.x, y: match.y });
            // Yield between samples so the queue's progress text can paint.
            await new Promise<void>((res) => setTimeout(res, 0));
          }
          if (epoch !== projectEpoch) return;
          if (!samples.length) {
            useUI.getState().toast('No frames could be decoded — nothing was tracked', 'error');
            return;
          }
          const cur = get().project;
          const sourceClip = cur.clips.find((c) => c.id === clipId);
          if (!sourceClip) return;
          const newClipId = opts.targetClipId ? undefined : uid('clip');
          const actions = buildTrackActions(cur, sourceClip, opts.box, samples, {
            sourceSize, targetClipId: opts.targetClipId, newClipId,
          });
          get().commit(actions, `Track point — ${asset.name}`);
          const held = samples.length - accepted;
          useUI.getState().toast(
            `Tracked ${samples.length} frames (${accepted} confident${held ? `, ${held} held` : ''}) — editable transform keyframes on ${opts.targetClipId ? 'the target clip' : 'a new 📍 sticker'}`,
            'success',
          );
          onProgress('done', 1);
        },
      });
    },

    setPlayhead(t, opts) {
      // Seeking while playing would leave the audio graph playing from the old
      // position (it's built at play() time) — pause first, matching scrubbing.
      // The playback clock passes fromPlayback so its own advances stay silent.
      if (!Number.isFinite(t)) return;
      if (get().playing && !opts?.fromPlayback) get().pause();
      set({
        playhead: Math.max(0, Math.min(t, projectDuration(get().project))),
        clockSource: opts?.fromPlayback ? (opts.clock ?? 'audio') : 'paused',
      });
    },
    play() {
      // Pressing play at (or past) the end of the timeline restarts from 0 —
      // otherwise the play button appears dead right after a preview finishes.
      if (get().playhead >= projectDuration(get().project) - 0.05) set({ playhead: 0 });
      set({ playing: true });
    },
    pause() { get().pool.pauseAll(); set({ playing: false }); },
    togglePlay() { get().playing ? get().pause() : get().play(); },
    setZone(z) {
      if (!z) { set({ zone: null }); return; }
      const dur = projectDuration(get().project);
      const inT = Math.max(0, Math.min(z.in, dur));
      const outT = Math.max(inT + 0.05, Math.min(z.out, Math.max(dur, inT + 0.05)));
      set({ zone: { in: inT, out: outT, loop: z.loop ?? get().zone?.loop ?? false } });
    },

    select(ids, additive = false) {
      set((s) => ({ selection: additive ? [...new Set([...s.selection, ...ids])] : ids }));
    },
    setZoom(z) { set({ zoom: Math.max(2, Math.min(600, z)) }); },

    snapshot(name, source = 'manual', thumbnail) {
      const p = get().project;
      const v: Version = { id: uid('ver'), name, at: Date.now(), project: JSON.parse(JSON.stringify(p)), thumbnail, score: relint(p).score, source };
      set((s) => ({ versions: [v, ...s.versions].slice(0, 40) }));
      // Durable: survive reloads and project switches. Fire-and-forget — a
      // storage failure must never block the edit that triggered the snapshot.
      void persistVersion({ ...v, projectId: p.id }).catch(() => {});
      return v;
    },
    restoreVersion(id) {
      const v = get().versions.find((x) => x.id === id);
      if (!v) return;
      get().snapshot('Before restore', 'auto');
      get().replaceProject(JSON.parse(JSON.stringify(v.project)), `Restore "${v.name}"`);
    },
    deleteVersion(id) {
      set((s) => ({ versions: s.versions.filter((v) => v.id !== id) }));
      void deleteVersionRecord(id).catch(() => {});
    },
    diffVersion(id) {
      const v = get().versions.find((x) => x.id === id);
      return v ? diffProjects(v.project, get().project) : null;
    },

    refreshAISettings() {
      set({ aiSettings: resolveAISettings() });
    },

    setAISettings(patch) {
      // Settings → AI edits the connection the app is actually using. If a
      // profile is active, mirror the edit into it so the form is never
      // cosmetic; the legacy single-settings key stays in sync as well.
      const next = saveAISettings(patch);
      const activeId = getActiveAIProfileId();
      const active = activeId ? getAIProfile(activeId) : undefined;
      if (active) {
        saveAIProfile({
          ...active,
          endpoint: next.endpoint,
          apiKey: next.apiKey,
          model: next.model,
          temperature: next.temperature,
          maxTokens: next.maxTokens ?? 0,
          provider: next.provider ?? active.provider,
        });
      }
      set({ aiSettings: next });
    },

    async sendChat(text) {
      const clean = text.trim();
      if (!clean) return;
      const userMsg: ChatMessage = { id: uid('msg'), role: 'user', text: clean, at: Date.now() };
      set((s) => ({ chat: [...s.chat, userMsg], aiBusy: true, plan: null }));

      // "undo that" is deterministic — never send it to a model.
      const intent = undoIntent(clean);
      if (intent) {
        const label = intent === 'undo' ? get().undoLabel : get().redoLabel;
        if (intent === 'undo') get().undo(); else get().redo();
        set((s) => ({
          aiBusy: false,
          chat: [...s.chat, {
            id: uid('msg'), role: 'assistant' as const,
            text: label
              ? (intent === 'undo' ? 'Undone — the last edit has been reverted.' : 'Redone — the last edit is back.')
              : `Nothing to ${intent}.`,
            at: Date.now(),
          }],
        }));
        return;
      }

      // The model sees the conversation, not just the last sentence.
      const history: HistoryTurn[] = get().chat
        .slice(0, -1)
        .filter((m) => m.role !== 'system' && m.text.trim())
        .slice(-20)
        .map((m) => ({ role: m.role as 'user' | 'assistant', text: m.text }));

      let live: string | null = null;
      const onDelta = (delta: string) => {
        const id = live;
        if (!id) {
          live = uid('msg');
          set((s) => ({ chat: [...s.chat, { id: live as string, role: 'assistant', text: delta, at: Date.now() }] }));
        } else {
          set((s) => ({ chat: s.chat.map((m) => (m.id === id ? { ...m, text: m.text + delta } : m)) }));
        }
      };

      try {
        const turn = await respond(get().project, clean, history, resolveAISettings(), onDelta, 'chat');

        // Conversation: plain text, no plan, no tools.
        if (turn.mode === 'chat' || !turn.plan) {
          const reply: ChatMessage = { id: live ?? uid('msg'), role: 'assistant', text: turn.text, at: Date.now() };
          set((s) => ({
            chat: live ? s.chat.map((m) => (m.id === live ? reply : m)) : [...s.chat, reply],
            aiBusy: false,
            plan: null,
          }));
          return;
        }

        // One clear edit: do it now, then confirm in one sentence.
        if (turn.mode === 'action') {
          const res = await get().executePlan(turn.plan);
          const idle = res.idle.length
            ? ` Nothing changed for ${res.idle.join(', ')} — that needs analysed media; run Analyze on the clip first.`
            : '';
          const failed = res.failed.length ? ` ${res.failed.join(' ')}` : '';
          const fromRules = /^Matched your request|^Built-in rules/i.test(turn.text);
          const detail = res.diff.identical
            ? 'The project was already in that state — nothing changed.'
            : (res.applied && turn.text && !fromRules ? turn.text : `Done — ${res.diff.summary.toLowerCase()}.`);
          const reply: ChatMessage = { id: live ?? uid('msg'), role: 'assistant', text: `${detail}${idle}${failed}`, at: Date.now(), diff: res.diff };
          set((s) => ({
            chat: live ? s.chat.map((m) => (m.id === live ? reply : m)) : [...s.chat, reply],
            aiBusy: false,
            plan: null,
          }));
          return;
        }

        // Real multi-step plan. It is shown for review because it changes a lot.
        const reply: ChatMessage = { id: live ?? uid('msg'), role: 'assistant', text: turn.text, at: Date.now(), plan: turn.plan };
        set((s) => ({
          chat: live ? s.chat.map((m) => (m.id === live ? reply : m)) : [...s.chat, reply],
          aiBusy: false,
          plan: turn.plan,
        }));
        if (get().autopilot && get().session?.connected) await get().approvePlan();
      } catch (e) {
        // Honest failure with a retry button — never a fabricated reply.
        const err: ChatMessage = {
          id: uid('msg'), role: 'system',
          text: (e as Error).message || 'The AI request failed. Check the endpoint and key, then retry.',
          at: Date.now(), error: true, retry: clean,
        };
        set((s) => ({
          chat: live ? s.chat.map((m) => (m.id === live ? err : m)) : [...s.chat, err],
          aiBusy: false,
        }));
      }
    },

    async executePlan(plan) {
      get().snapshot('Before AI run', 'ai');
      const before = get().project;
      const idle: string[] = [];
      const failed: string[] = [];
      let applied = 0;
      // Visible text uses the human reason from the plan, never the tool id.
      const labelOf = (step: PlanStep) => (step.why?.trim() || step.tool.replace(/_/g, ' ')).replace(/\.+$/, '');
      for (const step of plan.steps) {
        try {
          const r = await get().previewTool(step.tool, step.params, 'ai');
          if (r.actions.length) {
            get().commit(r.actions, step.tool, 'ai');
            applied++;
          } else {
            idle.push(labelOf(step));
          }
        } catch (e) {
          failed.push(`${labelOf(step)} failed: ${(e as Error).message}`);
        }
      }
      return { applied, diff: diffProjects(before, get().project), idle, failed };
    },

    async approvePlan() {
      const plan = get().plan;
      if (!plan || get().planRunning) return;
      set({ planRunning: true });
      try {
        const res = await get().executePlan(plan);
        // A step that produces no actions is usually waiting for analysis (no
        // transcript → no captions, no silences → no dead-air cuts). Say so
        // instead of quietly reporting a smaller number.
        const idleNote = res.idle.length
          ? ` ${res.idle.length === 1 ? 'One step made' : `${res.idle.length} steps made`} no changes (${res.idle.join(', ')}) — they need analysed media: run Analyze on the clip first (transcript, silences and beats).`
          : '';
        const failNote = res.failed.length ? ` ${res.failed.join(' ')}` : '';
        const done: ChatMessage = {
          id: uid('msg'), role: 'assistant',
          text: res.applied
            ? res.diff.identical
              ? `Ran ${res.applied} step${res.applied === 1 ? '' : 's'} — the project was already in that state, so nothing changed.${idleNote}${failNote}`
              : `Applied ${res.applied} step${res.applied === 1 ? '' : 's'}. ${res.diff.summary}${idleNote}${failNote}`
            : `No changes were made.${idleNote}${failNote}`,
          at: Date.now(), diff: res.diff,
        };
        set((s) => ({ chat: [...s.chat, done], plan: null, planRunning: false }));
      } catch (e) {
        set((s) => ({
          chat: [...s.chat, {
            id: uid('msg'), role: 'system' as const,
            text: `Could not run the plan: ${(e as Error).message}`,
            at: Date.now(), error: true,
          }],
          planRunning: false,
        }));
      }
    },

    rejectPlan() {
      const plan = get().plan;
      set((s) => ({
        plan: null,
        chat: plan ? [...s.chat, { id: uid('msg'), role: 'system', text: 'Plan rejected — no changes applied.', at: Date.now() }] : s.chat,
      }));
    },

    clearChat() { set({ chat: [], plan: null }); },

    touch(clipIds) {
      const until = Date.now() + LOCK_MS;
      set((s) => {
        const locks = { ...s.locks };
        for (const id of clipIds) locks[id] = until;
        return { locks };
      });
    },
    lockedIds() {
      const now = Date.now();
      const out = new Set<string>();
      for (const [id, exp] of Object.entries(get().locks)) if (exp > now) out.add(id);
      return out;
    },
    setAutopilot(on) { set({ autopilot: on }); },

    createSession(relayUrl) {
      const token = crypto.randomUUID().replace(/-/g, '');
      const session: AgentSession = { token, projectId: get().project.id, createdAt: Date.now(), connected: false, relayUrl, activity: [] };
      set({ session });
      return session;
    },
    revokeSession() { set({ session: null }); },
    setSessionConnected(on) {
      set((s) => ({ session: s.session ? { ...s.session, connected: on } : null }));
    },
    logActivity(text) {
      set((s) => ({
        session: s.session
          ? { ...s.session, activity: [{ at: Date.now(), text }, ...s.session.activity].slice(0, 100) }
          : null,
      }));
    },

    getAnalysis() { return get().project.analysis; },
    duration() { return projectDuration(get().project); },
  };
});

// Debug hook for browser DevTools/testing (harmless in production).
if (typeof window !== 'undefined') {
  (window as unknown as { __falconcut?: unknown }).__falconcut = {
    useStore,
    get pool() { return useStore.getState().pool; },
  };
}

/** Probe duration/dimensions/audio of a video or audio file via a temp element. */
/** Classify an imported file. MIME first; when it's missing or generic
 * (drag-dropped files, some .m4a/.wav from certain apps), fall back to the
 * extension — misclassifying audio as video breaks the probe (duration 0),
 * lands clips on the wrong track kind, and armed the add_music hang. */
function classifyFile(file: File): MediaAsset['type'] {
  const mime = file.type || '';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  const ext = (file.name.toLowerCase().split('.').pop() ?? '');
  if (['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'mpg', 'mpeg', 'wmv', 'flv', 'ts'].includes(ext)) return 'video';
  if (['wav', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'aif', 'aiff', 'wma', 'amr'].includes(ext)) return 'audio';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'heic', 'heif'].includes(ext)) return 'image';
  return 'video';
}

function probeMedia(file: File, type: 'video' | 'audio'): Promise<{ duration: number; width: number; height: number; hasAudio: boolean }> {  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const el = document.createElement(type);
    el.preload = 'metadata';
    el.muted = true;
    const done = (duration: number, width: number, height: number, hasAudio: boolean) => {
      URL.revokeObjectURL(url);
      resolve({ duration: Number.isFinite(duration) ? duration : 0, width, height, hasAudio });
    };
    el.addEventListener('loadedmetadata', () => {
      const v = el as HTMLVideoElement;
      const hasAudio = type === 'audio' ? true : (v.videoWidth === 0 ? true : detectAudioTrack(v));
      done(el.duration || 0, v.videoWidth || 0, v.videoHeight || 0, hasAudio);
    }, { once: true });
    el.addEventListener('error', () => done(0, 0, 0, type === 'audio'), { once: true });
    el.src = url;
    setTimeout(() => done(el.duration || 0, (el as HTMLVideoElement).videoWidth || 0, (el as HTMLVideoElement).videoHeight || 0, type === 'audio'), 4000);
  });
}

function detectAudioTrack(v: HTMLVideoElement): boolean {
  // Best-effort: webkitAudioDecodedByteCount / mozHasAudio / audioTracks where available.
  const anyV = v as unknown as { webkitAudioDecodedByteCount?: number; mozHasAudio?: boolean; audioTracks?: { length: number } };
  if (typeof anyV.mozHasAudio === 'boolean') return anyV.mozHasAudio;
  if (anyV.audioTracks) return anyV.audioTracks.length > 0;
  if (typeof anyV.webkitAudioDecodedByteCount === 'number') return anyV.webkitAudioDecodedByteCount > 0;
  return true; // assume audio; analysis flags it if undecodable
}

export type { Clip, ToolResult, Plan, ProjectDiff };
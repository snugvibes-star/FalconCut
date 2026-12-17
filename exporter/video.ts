/**
 * Real video export through WebCodecs. Frames come from the SAME deterministic
 * renderFrame used by the preview (via ExportFrameResolver), audio from the SAME
 * mixProjectAudio graph, so what you see/hear is what you get. H.264/AAC into MP4
 * when the browser supports it, otherwise VP9/VP8 + Opus into WebM.
 */
import { Muxer as Mp4Muxer, StreamTarget as Mp4StreamTarget } from 'mp4-muxer';
import { Muxer as WebmMuxer, StreamTarget as WebmStreamTarget } from 'webm-muxer';
import { projectDuration, type Project } from '../engine/types';
import { renderFrame } from '../engine/render';
import { collectFrameRequests, ExportFrameResolver, prepareExportFonts } from './frames';
import { mixProjectAudio, type AudioBufferLookup } from './artifacts';
import { checkAbort, type BlobLoader } from './lifecycle';

export type ExportQuality = 'draft' | 'standard' | 'high';
export interface VideoExportOptions {
  quality: ExportQuality;
  /** Output resolution multiplier (1 = project resolution). */
  scale: number;
  includeAudio: boolean;
  /** Explicit video bitrate in bits/sec. Omit (or 0) to derive it from
   * quality + resolution as before. */
  bitrate?: number;
  /** 'realtime' trades a little efficiency for noticeably faster encoding. */
  latencyMode?: 'quality' | 'realtime';
  /** Reuse the preview's already-decoded audio buffers when available. */
  getAudioBuffer?: AudioBufferLookup;
}
export interface VideoExportProgress {
  stage: 'prepare' | 'video' | 'audio' | 'finalize';
  pct: number; // 0..1 overall
  frame: number;
  totalFrames: number;
}
export interface VideoExportResult {
  blob: Blob;
  container: 'mp4' | 'webm';
  videoCodec: string;
  hasAudio: boolean;
  frames: number;
  width: number;
  height: number;
}

/**
 * Order muxer writes by absolute file position and keep reserved-but-unwritten
 * space as zeros.
 *
 * A streaming MP4 muxer with Fast Start reserves the moov area up front and
 * fills it at the end, so writes arrive out of order and with a hole between
 * the metadata and the media. Concatenating only the written chunks collapsed
 * that hole and shifted every sample offset in moov (the video could still
 * resync, the audio track could not). Overlapping writes are trimmed to the
 * not-yet-written suffix.
 */
export function orderMuxerParts(parts: { position: number; blob: Blob }[]): Blob[] {
  const sorted = [...parts].sort((a, b) => a.position - b.position);
  const ordered: Blob[] = [];
  let cursor = 0;
  for (const part of sorted) {
    if (part.position > cursor) {
      ordered.push(new Blob([new Uint8Array(part.position - cursor)]));
    } else if (part.position < cursor) {
      const skip = cursor - part.position;
      if (skip >= part.blob.size) continue;
      ordered.push(part.blob.slice(skip));
      cursor += part.blob.size - skip;
      continue;
    }
    ordered.push(part.blob);
    cursor = part.position + part.blob.size;
  }
  return ordered;
}

const QUALITY_MULT: Record<ExportQuality, number> = { draft: 0.55, standard: 1, high: 1.7 };

interface CodecPlan {
  container: 'mp4' | 'webm';
  videoCodec: string;
  muxVideoCodec: string;
  audioCodec: string | null;
  muxAudioCodec: string | null;
}

async function pickCodecPlan(width: number, height: number, fps: number, bitrate: number, wantAudio: boolean): Promise<CodecPlan> {
  const vBase = { width, height, bitrate, framerate: fps };
  const candidates: { container: 'mp4' | 'webm'; codec: string; mux: string; extra?: Record<string, unknown> }[] = [
    { container: 'mp4', codec: 'avc1.640028', mux: 'avc', extra: { avc: { format: 'avc' } } },
    { container: 'mp4', codec: 'avc1.42001f', mux: 'avc', extra: { avc: { format: 'avc' } } },
    { container: 'webm', codec: 'vp09.00.10.08', mux: 'V_VP9' },
    { container: 'webm', codec: 'vp8', mux: 'V_VP8' },
  ];
  for (const c of candidates) {
    const cfg = { ...vBase, codec: c.codec, ...(c.extra ?? {}) } as VideoEncoderConfig;
    try {
      const sup = await VideoEncoder.isConfigSupported(cfg);
      if (!sup.supported) continue;
    } catch { continue; }
    let audioCodec: string | null = null;
    let muxAudioCodec: string | null = null;
    if (wantAudio) {
      const aCodec = c.container === 'mp4' ? 'mp4a.40.2' : 'opus';
      try {
        const sup = await AudioEncoder.isConfigSupported({ codec: aCodec, sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 });
        if (sup.supported) { audioCodec = aCodec; muxAudioCodec = c.container === 'mp4' ? 'aac' : 'A_OPUS'; }
      } catch { /* no audio */ }
    }
    return { container: c.container, videoCodec: c.codec, muxVideoCodec: c.mux, audioCodec, muxAudioCodec };
  }
  throw new Error('This browser has no usable WebCodecs video encoder (H.264/VP9/VP8). Try Chrome or Edge.');
}

function backpressure(enc: VideoEncoder | AudioEncoder, max: number, signal?: AbortSignal): Promise<void> {
  if (enc.encodeQueueSize <= max) return Promise.resolve();
  return new Promise((resolve, reject) => {
    // A full queue plus an encoder error would otherwise wait for a 'dequeue'
    // event that never arrives, hanging the export forever.
    const cleanup = () => {
      clearInterval(timer);
      enc.removeEventListener('dequeue', h);
      signal?.removeEventListener('abort', onAbort);
    };
    const done = () => { cleanup(); resolve(); };
    const h = () => { if (enc.encodeQueueSize <= max || enc.state === 'closed') done(); };
    const timer = setInterval(h, 50);
    const onAbort = () => { cleanup(); reject(new DOMException('Export cancelled.', 'AbortError')); };
    enc.addEventListener('dequeue', h);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

export async function exportVideo(
  project: Project,
  loadBlob: BlobLoader,
  opts: VideoExportOptions,
  onProgress: (p: VideoExportProgress) => void,
  signal?: AbortSignal,
): Promise<VideoExportResult> {
  const duration = projectDuration(project);
  if (duration <= 0) throw new Error('Add clips before exporting video.');
  const fps = Math.max(1, Math.round(project.settings.fps || 30));
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  const width = even(project.settings.width * opts.scale);
  const height = even(project.settings.height * opts.scale);
  const totalFrames = Math.max(1, Math.ceil(duration * fps));
  const bitrate = opts.bitrate && opts.bitrate > 0
    ? Math.round(opts.bitrate)
    : Math.round(width * height * fps * 0.09 * QUALITY_MULT[opts.quality]);

  onProgress({ stage: 'prepare', pct: 0, frame: 0, totalFrames });
  checkAbort(signal);
  const plan = await pickCodecPlan(width, height, fps, bitrate, opts.includeAudio);
  await prepareExportFonts(project, signal);

  // Audio is optional: mixed through the same graph as preview/WAV export.
  let audio: AudioBuffer | null = null;
  if (plan.audioCodec) {
    // Never downgrade to a silent video behind the user's back: if the mix
    // fails (missing source, undecodable audio, >30 min), fail loudly instead.
    try { audio = await mixProjectAudio(project, loadBlob, opts.getAudioBuffer); }
    catch (e) { throw new Error(`Audio mix failed — export stopped to avoid a silent video. ${e instanceof Error ? e.message : String(e)}`); }
  }
  const hasAudio = !!audio && !!plan.muxAudioCodec;

  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  if (!ctx) throw new Error('Cannot create a 2D context for export.');
  const resolver = new ExportFrameResolver(project, loadBlob, signal);

  let encError: Error | null = null;
  const fail = (e: Error) => { encError = e; };

  // Muxer + encoders ------------------------------------------------------
  // Stream the container out as it is produced instead of growing one
  // ArrayBuffer with the whole movie (a 10-minute 1080p export is ~420 MB,
  // and the muxer's doubling growth briefly holds two copies). Each callback
  // becomes a Blob part, which the browser can keep off the JS heap.
  const parts: { position: number; blob: Blob }[] = [];
  const onData = (data: Uint8Array, position: number) => {
    parts.push({ position, blob: new Blob([data]) });
  };
  let mp4: Mp4Muxer<Mp4StreamTarget> | null = null;
  let webm: WebmMuxer<WebmStreamTarget> | null = null;
  /** A muxer limit exceeded inside an encoder callback would otherwise be
   *  swallowed by WebCodecs and silently truncate a track. */
  let muxError: Error | null = null;
  const addVideo = (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => {
    try {
      if (mp4) mp4.addVideoChunk(chunk, meta);
      else if (webm) webm.addVideoChunk(chunk, meta);
    } catch (e) { muxError = e instanceof Error ? e : new Error(String(e)); }
  };
  const addAudio = (chunk: EncodedAudioChunk, meta?: EncodedAudioChunkMetadata) => {
    try {
      if (mp4) mp4.addAudioChunk(chunk, meta);
      else if (webm) webm.addAudioChunk(chunk, meta);
    } catch (e) { muxError = e instanceof Error ? e : new Error(String(e)); }
  };

  if (plan.container === 'mp4') {
    // Reserve the metadata space up front so Fast Start survives streaming.
    // The counts are upper bounds and must be in ENCODED chunks: AAC emits one
    // chunk per 1024 samples, Opus per 960 (480 at low rates), not one per
    // AudioData block fed to the encoder. Underestimating silently truncated
    // the audio track (33 of 118 samples) when the moov was written.
    const audioChunkSamples = plan.audioCodec === 'mp4a.40.2' ? 1024 : plan.audioCodec === 'opus' ? 480 : 512;
    mp4 = new Mp4Muxer({
      target: new Mp4StreamTarget({ onData, chunked: true }),
      video: { codec: plan.muxVideoCodec as 'avc', width, height, frameRate: fps },
      ...(hasAudio ? { audio: { codec: plan.muxAudioCodec as 'aac', numberOfChannels: audio!.numberOfChannels, sampleRate: audio!.sampleRate } } : {}),
      fastStart: {
        expectedVideoChunks: totalFrames + 8,
        ...(hasAudio ? { expectedAudioChunks: Math.ceil(audio!.length / audioChunkSamples) + 16 } : {}),
      },
    });
  } else {
    webm = new WebmMuxer({
      target: new WebmStreamTarget({ onData, chunked: true }),
      video: { codec: plan.muxVideoCodec, width, height, frameRate: fps },
      ...(hasAudio ? { audio: { codec: plan.muxAudioCodec!, numberOfChannels: audio!.numberOfChannels, sampleRate: audio!.sampleRate } } : {}),
    });
  }

  const videoConfig = {
    codec: plan.videoCodec, width, height, bitrate, framerate: fps,
    latencyMode: opts.latencyMode ?? 'quality',
    ...(plan.container === 'mp4' ? { avc: { format: 'avc' } } : {}),
  } as VideoEncoderConfig;
  // Support was probed at 720p earlier; check the ACTUAL export size before
  // spending minutes on fonts and audio mixing.
  try {
    const actual = await VideoEncoder.isConfigSupported(videoConfig);
    if (!actual.supported) throw new Error('unsupported at this resolution');
  } catch {
    throw new Error(`This browser cannot encode ${width}×${height} ${fps}fps ${plan.videoCodec}. Try a lower resolution or another browser.`);
  }
  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => addVideo(chunk, meta),
    error: (e) => fail(e instanceof Error ? e : new Error(String(e))),
  });
  videoEncoder.configure(videoConfig);

  let audioEncoder: AudioEncoder | null = null;
  if (hasAudio) {
    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => addAudio(chunk, meta),
      error: (e) => fail(e instanceof Error ? e : new Error(String(e))),
    });
    audioEncoder.configure({ codec: plan.audioCodec!, sampleRate: audio!.sampleRate, numberOfChannels: audio!.numberOfChannels, bitrate: 128000 });
  }

  const cleanup = () => {
    resolver.dispose();
    try { videoEncoder.close(); } catch { /* already closed */ }
    try { audioEncoder?.close(); } catch { /* already closed */ }
  };

  try {
    // Video frames -------------------------------------------------------
    const keyEvery = Math.max(1, Math.round(fps * 2));
    for (let i = 0; i < totalFrames; i++) {
      checkAbort(signal);
      if (encError) throw encError;
      const t = Math.min(duration - 0.0001, i / fps);
      const requests = collectFrameRequests(project, t, ctx);
      await resolver.prepare(requests);
      renderFrame(project, t, ctx, resolver);
      const timestamp = Math.round((i * 1e6) / fps);
      const frame = new VideoFrame(canvas, { timestamp, duration: Math.round(1e6 / fps) });
      videoEncoder.encode(frame, { keyFrame: i % keyEvery === 0 });
      frame.close();
      await backpressure(videoEncoder, 8, signal);
      onProgress({ stage: 'video', pct: (i / totalFrames) * 0.8, frame: i, totalFrames });
    }
    checkAbort(signal);
    if (encError) throw encError;
    await videoEncoder.flush();
    if (muxError) throw muxError;

    // Audio --------------------------------------------------------------
    if (audioEncoder && audio) {
      const sr = audio.sampleRate;
      const ch = audio.numberOfChannels;
      const chunkFrames = 4800;
      const total = audio.length;
      for (let off = 0; off < total; off += chunkFrames) {
        checkAbort(signal);
        if (encError) throw encError;
        const n = Math.min(chunkFrames, total - off);
        const planar = new Float32Array(n * ch);
        for (let c = 0; c < ch; c++) {
          planar.set(audio.getChannelData(c).subarray(off, off + n), c * n);
        }
        const data = new AudioData({
          format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: ch,
          timestamp: Math.round((off * 1e6) / sr), data: planar,
        });
        audioEncoder.encode(data);
        data.close();
        await backpressure(audioEncoder, 16, signal);
        onProgress({ stage: 'audio', pct: 0.8 + (off / total) * 0.15, frame: totalFrames, totalFrames });
      }
      await audioEncoder.flush();
      if (muxError) throw muxError;
    }

    checkAbort(signal);
    if (encError) throw encError;
    if (muxError) throw muxError;
    onProgress({ stage: 'finalize', pct: 0.97, frame: totalFrames, totalFrames });
    if (mp4) mp4.finalize();
    if (webm) webm.finalize();
    // The Fast Start reservation is filled at the end, so the metadata chunk
    // arrives after the media: order the parts by their file position.
    const ordered = orderMuxerParts(parts);
    const mime = plan.container === 'mp4' ? 'video/mp4' : 'video/webm';
    onProgress({ stage: 'finalize', pct: 1, frame: totalFrames, totalFrames });
    return {
      blob: new Blob(ordered, { type: mime }),
      container: plan.container, videoCodec: plan.videoCodec,
      hasAudio, frames: totalFrames, width, height,
    };
  } catch (error) {
    throw error;
  } finally {
    cleanup();
  }
}

/** Cheap capability probe for the Export UI (does not encode). */
export async function videoExportSupport(): Promise<{ supported: boolean; label: string }> {
  if (typeof VideoEncoder === 'undefined') return { supported: false, label: 'WebCodecs unavailable in this browser' };
  const plan = await pickCodecPlan(1280, 720, 30, 2_500_000, true).catch(() => null);
  if (!plan) return { supported: false, label: 'No usable hardware/software encoder' };
  return {
    supported: true,
    label: plan.container === 'mp4' ? `MP4 · H.264${plan.audioCodec ? ' + AAC' : ''}` : `WebM · ${plan.videoCodec.startsWith('vp09') ? 'VP9' : 'VP8'}${plan.audioCodec ? ' + Opus' : ''}`,
  };
}
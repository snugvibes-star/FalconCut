/** Human duration used by media chips and the transport readout.
 *  342.7 -> "5:42.7", 3661.2 -> "1:01:01.2" */
export function formatDuration(seconds: number, decimals = 1): string {
  const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const ss = sec.toFixed(decimals).padStart(decimals ? 3 + decimals : 2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Single timecode formatter for the transport and status bar: HH:MM:SS:FF. */
export function formatTimecode(seconds: number, fps: number): string {
  const total = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const rate = Math.max(1, Math.round(fps) || 30);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = Math.floor(total % 60);
  const f = Math.min(rate - 1, Math.floor((total % 1) * rate + 0.5));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}:${pad(f)}`;
}

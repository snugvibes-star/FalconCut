/** Output resolution presets that preserve the project's frame shape. */
export function resolutionForShortEdge(width: number, height: number, shortEdge: number): { width: number; height: number } {
  const w = Math.max(2, width || 1920);
  const h = Math.max(2, height || 1080);
  const ratio = w / h;
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  if (ratio >= 1) return { width: even(shortEdge * ratio), height: even(shortEdge) };
  return { width: even(shortEdge), height: even(shortEdge / ratio) };
}

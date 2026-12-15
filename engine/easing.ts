import type { Easing } from './types';

export const easings: Record<Easing, (t: number) => number> = {
  linear: (t) => t,
  easeIn: (t) => t * t * t,
  easeOut: (t) => 1 - Math.pow(1 - t, 3),
  easeInOut: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  easeOutBack: (t) => { const c = 1.70158; return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2); },
  easeOutExpo: (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t)),
};

export function ease(name: Easing, t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return (easings[name] ?? easings.linear)(clamped);
}

/** Group keyframes by property path in one pass. Callers that evaluate many
 *  animated properties of the same clip should group once per frame instead
 *  of filtering the whole keyframe list for every property. */
export function keyframesByPath<T extends { path: string }>(kfs: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const k of kfs) {
    const list = out.get(k.path);
    if (list) list.push(k);
    else out.set(k.path, [k]);
  }
  return out;
}

/** Shared empty list: `?? []` would allocate on every unanimated property. */
export const NO_KEYFRAMES: never[] = [];

/** Interpolate a keyframed numeric property at clip-local time. */
export function evalKeyframes(
  kfs: { time: number; value: number; easing: Easing }[],
  t: number,
  base: number
): number {
  if (!kfs.length) return base;
  // Most lists are already time-ordered (keyframes are appended or edited in
  // place). Check first: copying and sorting on every evaluation was by far
  // the most expensive part of the per-frame hot path.
  let sorted = kfs;
  for (let i = 1; i < kfs.length; i++) {
    if (kfs[i].time < kfs[i - 1].time) {
      sorted = [...kfs].sort((a, b) => a.time - b.time);
      break;
    }
  }
  if (t <= sorted[0].time) return sorted[0].value;
  if (t >= sorted[sorted.length - 1].time) return sorted[sorted.length - 1].value;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i], b = sorted[i + 1];
    if (t >= a.time && t <= b.time) {
      const span = b.time - a.time;
      const f = span <= 0 ? 1 : ease(b.easing, (t - a.time) / span);
      return a.value + (b.value - a.value) * f;
    }
  }
  return base;
}
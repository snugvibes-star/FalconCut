import { describe, it, expect } from 'vitest';
import { evalKeyframes, keyframesByPath } from '../engine/easing';
import type { Easing } from '../engine/types';

const kf = (time: number, value: number, easing: Easing = 'linear') => ({ time, value, easing });

describe('keyframe evaluation', () => {
  it('is identical for sorted and unsorted keyframe lists', () => {
    const sorted = [kf(0, 0), kf(1, 10, 'easeIn'), kf(2, 0)];
    const shuffled = [sorted[2], sorted[0], sorted[1]];
    for (const t of [0, 0.25, 1, 1.5, 2, 3]) {
      expect(evalKeyframes(shuffled, t, 99)).toBe(evalKeyframes(sorted, t, 99));
    }
  });

  it('returns the base value when a path has no keys', () => {
    expect(evalKeyframes([], 1, 0.5)).toBe(0.5);
  });

  it('groups keys by path in one pass without reordering them', () => {
    const keys = [
      { path: 'transform.x', ...kf(1, 10) },
      { path: 'volume', ...kf(0, 0.2) },
      { path: 'transform.x', ...kf(0, 0) },
    ];
    const map = keyframesByPath(keys);
    expect(map.get('transform.x')?.map((k) => k.value)).toEqual([10, 0]);
    expect(map.get('volume')?.map((k) => k.value)).toEqual([0.2]);
    expect(map.get('mask.x')).toBeUndefined();
  });
});

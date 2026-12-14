import { describe, it, expect } from 'vitest';
import { MediaPool } from '../engine/media';
import type { MediaAsset } from '../engine/types';

const generator = (id: string): MediaAsset => ({
  id, name: `${id}.gen`, type: 'generator', duration: 5, width: 320, height: 180,
  hasAudio: false, source: 'file',
});

describe('MediaPool.retain', () => {
  it('releases unreferenced assets but keeps the requested ids', async () => {
    const pool = new MediaPool();
    await pool.register(generator('a'));
    await pool.register(generator('b'));
    expect(pool.retain(new Set(['a']), 0)).toBe(1);
    // a was kept, b was released
    expect(pool.retain(new Set(['a']), 0)).toBe(0);
  });

  it('gives freshly registered assets a grace period', async () => {
    const pool = new MediaPool();
    await pool.register(generator('fresh'));
    expect(pool.retain(new Set(), 60_000)).toBe(0);
    expect(pool.retain(new Set(), 0)).toBe(1);
  });
});

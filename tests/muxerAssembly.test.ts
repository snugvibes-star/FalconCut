import { describe, it, expect } from 'vitest';
import { orderMuxerParts } from '../exporter/video';

async function bytes(parts: Blob[]): Promise<number[]> {
  return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
}

describe('streaming muxer part assembly', () => {
  it('sorts by file position and keeps reserved space as zeros', async () => {
    const parts = [
      { position: 8, blob: new Blob([new Uint8Array([4, 5, 6])]) },
      { position: 0, blob: new Blob([new Uint8Array([1, 2, 3])]) },
    ];
    // ftyp/moov at 0..3, the Fast Start reservation 3..8 is unwritten, media at 8.
    expect(await bytes(orderMuxerParts(parts))).toEqual([1, 2, 3, 0, 0, 0, 0, 0, 4, 5, 6]);
  });

  it('trims the already-written prefix of an overlapping write', async () => {
    const parts = [
      { position: 0, blob: new Blob([new Uint8Array([1, 2, 3, 4])]) },
      { position: 2, blob: new Blob([new Uint8Array([9, 9, 5, 6])]) },
    ];
    expect(await bytes(orderMuxerParts(parts))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('drops a write that is fully covered', async () => {
    const parts = [
      { position: 0, blob: new Blob([new Uint8Array([1, 2, 3, 4])]) },
      { position: 1, blob: new Blob([new Uint8Array([9, 9])]) },
    ];
    expect(await bytes(orderMuxerParts(parts))).toEqual([1, 2, 3, 4]);
  });
});

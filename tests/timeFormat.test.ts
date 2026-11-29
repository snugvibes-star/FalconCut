import { describe, it, expect } from 'vitest';
import { formatDuration, formatTimecode } from '../src/features/timeFormat';

describe('duration + timecode formatting', () => {
  it('shows 342.7s as a clock instead of raw seconds', () => {
    expect(formatDuration(342.7)).toBe('5:42.7');
    expect(formatDuration(3661.2)).toBe('1:01:01.2');
    expect(formatDuration(0)).toBe('0:00.0');
  });

  it('uses the same frame math for playhead and total', () => {
    expect(formatTimecode(2, 30)).toBe('00:00:02:00');
    expect(formatTimecode(2.5, 30)).toBe('00:00:02:15');
    expect(formatTimecode(65.2, 30)).toBe('00:01:05:06');
  });
});

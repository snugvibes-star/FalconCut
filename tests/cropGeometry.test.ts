import { describe, expect, it } from 'vitest';
import { fitFraming, projectToSource, sourceToProject, type FitMode } from '../src/features/cropGeometry';

describe('crop overlay geometry', () => {
  const fits: FitMode[] = ['cover', 'contain', 'fill'];
  const sources = [
    { sw: 1920, sh: 1080, W: 1080, H: 1920 }, // 16:9 source in a 9:16 project
    { sw: 1080, sh: 1920, W: 1920, H: 1080 }, // tall source in a wide project
    { sw: 1000, sh: 1000, W: 1920, H: 1080 }, // square source
  ];

  for (const fit of fits) {
    for (const { sw, sh, W, H } of sources) {
      it(`${fit} maps source pixels to the same project pixels the renderer paints (${sw}x${sh} -> ${W}x${H})`, () => {
        const f = fitFraming(fit, sw, sh, W, H);
        // The painted source rectangle must have the frame's extent for its fit.
        if (fit === 'fill') {
          expect(f.fsX * sw).toBeCloseTo(W, 6);
          expect(f.fsY * sh).toBeCloseTo(H, 6);
        } else if (fit === 'cover') {
          expect(f.fsX * sw).toBeGreaterThanOrEqual(W - 1e-6);
          expect(f.fsY * sh).toBeGreaterThanOrEqual(H - 1e-6);
        } else {
          expect(f.fsX * sw).toBeLessThanOrEqual(W + 1e-6);
          expect(f.fsY * sh).toBeLessThanOrEqual(H + 1e-6);
        }
        // A crop box placed on the drawn frame must round-trip into source pixels.
        for (const p of [
          { x: sw * 0.1, y: sh * 0.2 },
          { x: sw * 0.5, y: sh * 0.5 },
          { x: sw * 0.9, y: sh * 0.8 },
        ]) {
          const screen = sourceToProject(p.x, p.y, f);
          const back = projectToSource(screen.px, screen.py, f);
          expect(back.x).toBeCloseTo(p.x, 6);
          expect(back.y).toBeCloseTo(p.y, 6);
        }
      });
    }
  }

  it('uses independent axis scales only for fill', () => {
    const cover = fitFraming('cover', 1920, 1080, 1080, 1920);
    expect(cover.fsX).toBeCloseTo(cover.fsY, 6);
    const fill = fitFraming('fill', 1920, 1080, 1080, 1920);
    expect(fill.fsX).not.toBeCloseTo(fill.fsY, 3);
  });
});

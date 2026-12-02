import { describe, it, expect } from 'vitest';
import { COLOR_PRESETS, IDENTITY_CURVE } from '../engine';
import { matchPreset } from '../src/components/color/GradePanel';

/** Mimic GradePanel.applyPreset(): neutralGrade() merged under preset.params,
 * with identity curves + neutral HSL that `set_effect` merge preserves. */
function appliedPresetParams(key: string): Record<string, number | string> {
  const p: Record<string, number | string> = {
    brightness: 1, contrast: 1, saturation: 1, temperature: 0, grayscale: 0, sepia: 0, hue: 0,
    lift_r: 0, lift_g: 0, lift_b: 0, gamma_r: 1, gamma_g: 1, gamma_b: 1, gain_r: 1, gain_g: 1, gain_b: 1,
  };
  for (const band of ['r', 'y', 'g', 'c', 'b', 'm']) {
    p[`hsl_${band}_h`] = 0; p[`hsl_${band}_s`] = 1; p[`hsl_${band}_l`] = 0;
  }
  for (const k of ['curve', 'curve_r', 'curve_g', 'curve_b']) p[k] = IDENTITY_CURVE;
  return { ...p, ...COLOR_PRESETS[key].params };
}

describe('matchPreset', () => {
  it('returns null for no params', () => {
    expect(matchPreset(null)).toBeNull();
    expect(matchPreset(undefined)).toBeNull();
  });

  it('matches a preset applied with neutralGrade + identity curves + neutral HSL', () => {
    expect(matchPreset(appliedPresetParams('natural'))).toBe('natural');
    expect(matchPreset(appliedPresetParams('warm'))).toBe('warm');
    expect(matchPreset(appliedPresetParams('black-white'))).toBe('black-white');
  });

  it('is not broken by unknown keys', () => {
    expect(matchPreset({ ...appliedPresetParams('natural'), extraFlag: 'x', unknownNumber: 7 })).toBe('natural');
  });

  it('fails when a tonal curve differs from identity', () => {
    expect(matchPreset({ ...appliedPresetParams('natural'), curve: '0,0;64,32;128,128;192,192;255,255' })).toBeNull();
  });

  it('fails when a neutral HSL key is not neutral', () => {
    expect(matchPreset({ ...appliedPresetParams('natural'), hsl_r_h: 5 })).toBeNull();
  });
});

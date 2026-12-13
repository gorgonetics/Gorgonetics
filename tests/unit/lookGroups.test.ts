import { describe, expect, it } from 'vitest';
import { colourSwatch, formatLookValue, groupLook } from '#lib/utils/lookGroups.js';

describe('groupLook', () => {
  it('groups by name shape only', () => {
    const g = groupLook({
      coatcolorh: 64,
      coatcolors: 44,
      coatcolorv: 50,
      glowcolorb: 2,
      hashorn: 1,
      ismagical: 0,
      scalebody: 98,
      scalelookup_head: 10,
      deformitylookup_leftleg: -15,
      rand_face: 3,
      coatsheen: 7,
    });
    expect(g.colours).toEqual([
      {
        key: 'coatcolor',
        label: 'coat',
        channels: [
          ['h', 64],
          ['s', 44],
          ['v', 50],
        ],
      },
      { key: 'glowcolor', label: 'glow', channels: [['b', 2]] },
    ]);
    expect(g.flags.map((f) => f.label)).toEqual(['horn', 'magical']);
    expect(g.scales.map((s) => s.label)).toEqual(['body', 'head']);
    expect(g.deformities[0]).toMatchObject({ label: 'leftleg', value: -15 });
    expect(g.random[0].label).toBe('face');
    expect(g.other[0].key).toBe('coatsheen');
  });

  it('formats floats compactly', () => {
    expect(formatLookValue(1.0512345)).toBe('1.051');
    expect(formatLookValue(-15)).toBe('-15');
  });
});

describe('colourSwatch', () => {
  it('reads channels on the chosen scale', () => {
    expect(
      colourSwatch(
        [
          ['h', 0],
          ['s', 100],
          ['v', 100],
        ],
        '100',
      ),
    ).toBe('rgb(255, 0, 0)');
    expect(
      colourSwatch(
        [
          ['h', 85],
          ['s', 255],
          ['v', 255],
        ],
        '255',
      ),
    ).toBe('rgb(0, 255, 0)');
    expect(
      colourSwatch(
        [
          ['h', 240],
          ['s', 1],
          ['v', 1],
        ],
        'deg',
      ),
    ).toBe('rgb(0, 0, 255)');
    expect(
      colourSwatch(
        [
          ['h', 0],
          ['s', 0],
          ['b', 50],
        ],
        '100',
      ),
    ).toBe('rgb(128, 128, 128)');
    expect(colourSwatch([['s', 1]], '100')).toBeNull();
  });
});

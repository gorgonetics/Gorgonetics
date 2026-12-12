import { describe, expect, it } from 'vitest';
import { formatLookValue, groupLook } from '#lib/utils/lookGroups.js';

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

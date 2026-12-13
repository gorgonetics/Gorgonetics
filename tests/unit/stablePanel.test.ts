import { describe, expect, it } from 'vitest';
import { matchPetName, type PanelLine, parseStablePanel } from '#lib/utils/stablePanel.js';

/** OCR output of real captures (2× panel crops), as `x, y, h, text`. */
function lines(rows: [number, number, number, string][]): PanelLine[] {
  return rows.map(([x, y, h, text]) => ({ x, y, h, w: text.length * 14, text }));
}

const HORSE = lines([
  [31, 31, 29, 'Name:'],
  [31, 98, 30, 'Breed:'],
  [30, 167, 36, 'Husbandry:'],
  [30, 235, 31, 'Father:'],
  [31, 304, 30, 'Mother:'],
  [31, 373, 30, 'Breeder:'],
  [30, 441, 31, 'Stabled:'],
  [272, 30, 28, 'Kb F 28 98 100 9883 26 25'],
  [272, 98, 36, 'Kurbone (Kb)'],
  [321, 168, 34, 'Horse - Pregnant! Gives birth in 2 days, 12 hours'],
  [272, 236, 28, 'Kb M 28 93 100 95 70 26 28 SH'],
  [272, 306, 28, 'Kb F 36 93 95 96 86 30 27 SH'],
  [272, 374, 34, 'Konekonyan'],
  [28, 512, 34, 'Temperament 28'],
  [28, 578, 37, 'Toughness'],
  [31, 647, 36, 'Ruggedness'],
  [31, 717, 29, 'Enthusiasm'],
  [31, 785, 30, 'Friendliness'],
  [31, 854, 35, 'Intelligence'],
  [30, 922, 36, 'Fertility'],
  [270, 582, 26, '98'],
  [272, 650, 26, '100+'],
  [270, 718, 28, '98'],
  [270, 787, 27, '83'],
  [272, 856, 26, '26'],
  [271, 924, 28, '25'],
  [258, 1004, 22, 'Rename'],
]);

const BEE = lines([
  [31, 31, 29, 'Name:'],
  [31, 98, 30, 'Behavior:'],
  [31, 235, 31, 'Bond Level:'],
  [31, 373, 30, 'Breeder:'],
  [31, 443, 29, 'Bom:'],
  [31, 511, 35, 'Ferocity'],
  [28, 578, 37, 'Toughness'],
  [29, 922, 36, 'Virility'],
  [272, 32, 26, 'Bee M 62 54 56 65 54 47 62'],
  [272, 99, 29, 'Poison and Poison Debuff'],
  [272, 238, 26, '62'],
  [272, 374, 34, 'Konekonyan'],
  [272, 512, 28, '62'],
  [272, 582, 26, '54'],
  [272, 924, 28, '62'],
]);

describe('parseStablePanel', () => {
  it('reads a horse panel, parents, inline values and capped values', () => {
    const p = parseStablePanel(HORSE);
    expect(p.name).toBe('Kb F 28 98 100 9883 26 25');
    expect(p.breed).toBe('Kurbone (Kb)');
    expect(p.father).toBe('Kb M 28 93 100 95 70 26 28 SH');
    expect(p.mother).toBe('Kb F 36 93 95 96 86 30 27 SH');
    expect(p.husbandry).toContain('Pregnant');
    expect(p.attributes).toEqual({
      temperament: { value: 28, capped: false },
      toughness: { value: 98, capped: false },
      ruggedness: { value: 100, capped: true },
      enthusiasm: { value: 98, capped: false },
      friendliness: { value: 83, capped: false },
      intelligence: { value: 26, capped: false },
      virility: { value: 25, capped: false },
    });
  });

  it('reads a bee panel without parents', () => {
    const p = parseStablePanel(BEE);
    expect(p.name).toBe('Bee M 62 54 56 65 54 47 62');
    expect(p.father).toBeNull();
    expect(p.attributes.ferocity).toEqual({ value: 62, capped: false });
    expect(p.attributes.virility).toEqual({ value: 62, capped: false });
  });
});

describe('matchPetName', () => {
  const pets = [{ name: 'Kb F 28 98 100 98 83 26 25' }, { name: 'Kb F 28 89 100 95 83 29 31 SH' }, { name: 'Roach' }];

  it('matches ignoring spaces, and tolerates a slip', () => {
    expect(matchPetName('Kb F 28 98 100 9883 26 25', pets)).toBe(pets[0]);
    expect(matchPetName('Kb F 28 98 100 98 83 26 26', pets)).toBe(pets[0]);
    expect(matchPetName('Roach', pets)).toBe(pets[2]);
  });

  it('refuses unknown or ambiguous names', () => {
    expect(matchPetName('Sardinilla', pets)).toBeNull();
    expect(matchPetName('Roach', [...pets, { name: 'Ro ach' }])).toBeNull();
  });
});

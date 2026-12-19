import { describe, expect, it } from 'vitest';
import { HORSE_BREEDS } from '#lib/types/index.js';
import {
  breedFromPanel,
  fixBreedPrefix,
  genderInName,
  identifyPet,
  matchPetName,
  ocrKey,
  type PanelLine,
  parseStablePanel,
} from '#lib/utils/stablePanel.js';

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

/** A horse with Intelligence 0: OCR drops a lone "0"; the Rust side re-reads it (as "00", halved). */
const HORSE_ZERO = lines([
  [31, 31, 29, 'Name:'],
  [31, 98, 30, 'Breed:'],
  [30, 167, 36, 'Husbandry:'],
  [28, 235, 31, 'Tamed:'],
  [30, 304, 30, 'Stabled:'],
  [272, 30, 28, 'Bl M 1413 254544023'],
  [272, 98, 36, 'Blanketed (81)'],
  [322, 168, 34, 'Horse - Registered'],
  [272, 236, 28, 'Unknown'],
  [272, 303, 35, '11/20/2026 00:10:41'],
  [28, 374, 35, 'Temperament 14'],
  [28, 441, 37, 'Toughness'],
  [31, 510, 36, 'Ruggedness'],
  [31, 578, 31, 'Enthusiasm'],
  [31, 648, 30, 'Friendliness'],
  [31, 717, 35, 'Intelligence'],
  [29, 785, 36, 'Virility'],
  [272, 444, 26, '13'],
  [271, 512, 28, '25'],
  [270, 582, 26, '45'],
  [270, 650, 26, '44'],
  [272, 787, 27, '23'],
  [187, 866, 22, 'Rename'],
  [616, 864, 24, 'Release'],
  [790, 948, 25, 'Show Stats »'],
  [1050, 866, 22, 'Genes'],
  [235, 717, 35, '0'],
]);

describe('parseStablePanel', () => {
  it('reads a single-digit value recovered for a lone glyph', () => {
    const p = parseStablePanel(HORSE_ZERO);
    expect(p.attributes.intelligence).toEqual({ value: 0, capped: false });
    expect(p.attributes.toughness).toEqual({ value: 13, capped: false });
    expect(p.attributes.virility).toEqual({ value: 23, capped: false });
    expect(Object.keys(p.attributes)).toHaveLength(7);
  });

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

describe('fixBreedPrefix', () => {
  it('restores a breed code OCR read with I for l', () => {
    expect(fixBreedPrefix('BI M 14 13 25 45 44 0 23')).toBe('Bl M 14 13 25 45 44 0 23');
    expect(fixBreedPrefix('II F 78 65 65 94 53 17 32')).toBe('Il F 78 65 65 94 53 17 32');
    expect(fixBreedPrefix('Kb F 36 87')).toBe('Kb F 36 87');
    expect(fixBreedPrefix('Roach')).toBe('Roach');
  });
});

describe('values OCR reads as letters', () => {
  it('reads "Temperament O" as 0 and an "I" value as 1', () => {
    const p = parseStablePanel([
      { text: 'Name:', x: 10, y: 10, w: 50, h: 15 },
      { text: 'Temperament O', x: 10, y: 249, w: 133, h: 20 },
      { text: 'Toughness', x: 10, y: 283, w: 88, h: 20 },
      { text: 'I', x: 132, y: 285, w: 8, h: 15 },
    ]);
    expect(p.attributes.temperament).toEqual({ value: 0, capped: false });
    expect(p.attributes.toughness).toEqual({ value: 1, capped: false });
  });
});

describe('identifyPet', () => {
  const pet = (name: string, extra: object = {}) => ({ name, ...extra });

  it('prefers an exact owned name over a near stabled one', () => {
    const near = pet('Bl M 14 28 38', { stabled: true });
    const exact = pet('Bl M 14 28 30');
    expect(identifyPet(['Bl M 14 28 30'], [near, exact])).toEqual({ kind: 'match', pet: exact });
  });

  it('folds the characters OCR mixes up: 5 and S, 1 and I, 0 and O, and spaces', () => {
    expect(ocrKey('F Sb 7D2 KEEP 5int')).toBe(ocrKey('FSb7D2KEEPSint'));
    expect(ocrKey('F 8B2 44I3 folder')).toBe(ocrKey('F 8B2 4413 folder'));
    expect(ocrKey('O1')).toBe(ocrKey('0l'));
    const sint = pet('F Sb 7D2 KEEP 5int');
    expect(identifyPet(['Sb 7D2 KEEP Sint'], [sint, pet('Roach')])).toEqual({ kind: 'match', pet: sint });
    expect(identifyPet(['F Sb 7D2 KEEP Sint'], [sint])).toEqual({ kind: 'match', pet: sint });
  });

  it('tells two pets named alike apart by the M or F in their names', () => {
    const female = pet('F 8B2 44I3 folder');
    const male = pet('M 8B2 44I3 folder');
    // The Genetics window title, misread and with a stray letter after it.
    expect(identifyPet(['F 8B2 4413 folder S'], [male, female])).toEqual({ kind: 'match', pet: female });
    // With only the male in the app, a read of the female is no match when the panel shows a female.
    expect(identifyPet(['F 8B2 4413 folder'], [male], { gender: 'Female' })).toEqual({ kind: 'none' });
    // A name that lost its first letter fits both: the panel's gender decides.
    expect(identifyPet(['8B2 4413 folder'], [male, female], { gender: 'Female' })).toEqual({
      kind: 'match',
      pet: female,
    });
  });

  it('rules out another breed', () => {
    const paint = pet('Roach', { breed: 'Paint' });
    const kurbone = pet('Roach', { breed: 'Kurbone' });
    expect(identifyPet(['Roach'], [kurbone, paint], { breed: 'Paint (Pt)' })).toEqual({ kind: 'match', pet: paint });
  });

  it('uses attributes and parents to break a tie', () => {
    const a = pet('Roach', { attributes_measured: true, toughness: 96, intelligence: 57 });
    const b = pet('Roach', { attributes_measured: true, toughness: 80, intelligence: 51 });
    const attributes = { toughness: { value: 96, capped: false }, intelligence: { value: 57, capped: false } };
    expect(identifyPet(['Roach'], [b, a], { attributes })).toEqual({ kind: 'match', pet: a });
    const facts = (p: { name: string }) => ({ father: p === b ? 'M PURE BEST CLONER' : 'Someone' });
    const c = pet('Roach');
    const d = pet('Roach');
    expect(identifyPet(['Roach'], [c, d], { father: 'M PURE BEST CLONER' }, (p) => facts(p === c ? b : a))).toEqual({
      kind: 'match',
      pet: c,
    });
  });

  it('lets the gene grid settle it, and rules out a pet whose genes differ', () => {
    const a = pet('Roach');
    const b = pet('Roach');
    expect(identifyPet(['Roach'], [a, b], {}, (p) => ({ genomeDiff: p === b ? 0 : 124 }))).toEqual({
      kind: 'match',
      pet: b,
      byGenome: true,
    });
    expect(identifyPet(['Roach'], [a], {}, () => ({ genomeDiff: 124 }))).toEqual({ kind: 'none' });
  });

  it('asks the user when several pets still fit', () => {
    const a = pet('Roach');
    const b = pet('Ro ach');
    expect(identifyPet(['Roach'], [a, b])).toEqual({ kind: 'choose', pets: [a, b] });
    const s = pet('Roach', { stabled: true });
    expect(identifyPet(['Roach'], [a, s])).toEqual({ kind: 'match', pet: s });
  });
});

describe('genderInName', () => {
  it('reads M or F from a structured name or a leading word', () => {
    expect(genderInName('Kb F 28 98 100 98 83 26 25')).toBe('Female');
    expect(genderInName('M PURE BEST CLONER')).toBe('Male');
    expect(genderInName('F 8B2 44I3 folder')).toBe('Female');
    expect(genderInName('Roach')).toBeNull();
    expect(genderInName('Fancy M')).toBeNull();
  });
});

describe('breedFromPanel', () => {
  it("takes the breed the panel's Breed line names", () => {
    expect(breedFromPanel('Kurbone (Kb)', HORSE_BREEDS)).toBe('Kurbone');
    expect(breedFromPanel('Plateau Pony (Po)', HORSE_BREEDS)).toBe('Plateau Pony');
  });

  it('allows an OCR slip in the name, or falls back on the code', () => {
    expect(breedFromPanel('Kurb0ne (Kb)', HORSE_BREEDS)).toBe('Kurbone');
    expect(breedFromPanel('Xyzzyq (Pt)', HORSE_BREEDS)).toBe('Paint');
  });

  it('gives nothing for a line that names no breed', () => {
    expect(breedFromPanel(null, HORSE_BREEDS)).toBeNull();
    expect(breedFromPanel('', HORSE_BREEDS)).toBeNull();
    expect(breedFromPanel('Konekonyan', HORSE_BREEDS)).toBeNull();
  });
});

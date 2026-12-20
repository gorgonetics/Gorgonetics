import { describe, expect, it } from 'vitest';
import { DEFAULT_ATTRIBUTE_VALUE, type SharedPet } from '#lib/types/index.js';
import { dedupeLatest, PREVIEW_PET_ID, resolveNameAndBreed, sharedPetToPet } from '#lib/utils/sharedPet.js';

function makeShared(overrides: Partial<SharedPet> = {}): SharedPet {
  return {
    contentHash: 'hash-1',
    name: 'Buzz',
    character: 'Player',
    species: 'BeeWasp',
    gender: 'Female',
    breed: '',
    breeder: 'Player',
    notes: '',
    tags: [],
    uploadedAt: new Date('2026-05-10T12:00:00Z'),
    schemaVersion: 1,
    appVersion: '1.0.0',
    ...overrides,
  } as SharedPet;
}

describe('sharedPetToPet', () => {
  it('maps published attributes onto the pet fields', () => {
    const pet = sharedPetToPet(
      makeShared({
        attributes: { intelligence: 62, toughness: 55, ferocity: 71 },
        genomeData: 'GENOME',
      }),
    );
    expect(pet.intelligence).toBe(62);
    expect(pet.toughness).toBe(55);
    expect(pet.ferocity).toBe(71);
    // Absent keys fall back to the neutral default.
    expect(pet.virility).toBe(DEFAULT_ATTRIBUTE_VALUE);
    expect(pet.genome_text).toBe('GENOME');
    expect(pet.id).toBe(PREVIEW_PET_ID);
  });

  it('uses neutral defaults for legacy entries with no attributes map', () => {
    const pet = sharedPetToPet(makeShared());
    for (const k of ['intelligence', 'toughness', 'temperament', 'ferocity'] as const) {
      expect(pet[k]).toBe(DEFAULT_ATTRIBUTE_VALUE);
    }
  });

  it('carries species/breed/gender/name through for the visualizer', () => {
    const pet = sharedPetToPet(makeShared({ species: 'Horse', breed: 'Standardbred', name: 'Dobbin' }));
    expect(pet.species).toBe('Horse');
    expect(pet.breed).toBe('Standardbred');
    expect(pet.name).toBe('Dobbin');
  });
});

describe('resolveNameAndBreed (name and breed are correction-eligible)', () => {
  const base = { name: 'Thunderr', breed: '', isCorrection: false, appVersion: '0.13.2' };
  const fix = { name: 'Thunder', breed: 'Kurbone', isCorrection: true, appVersion: '0.13.3' };

  it('takes the newest correction that changes them', () => {
    expect(resolveNameAndBreed([fix, base], base)).toEqual({ name: 'Thunder', breed: 'Kurbone' });
  });

  it("ignores an older app's correction that repeats the first share's values", () => {
    const oldApp = { name: 'Thunderr', breed: '', isCorrection: true, appVersion: '0.13.2' };
    expect(resolveNameAndBreed([oldApp, fix, base], base)).toEqual({ name: 'Thunder', breed: 'Kurbone' });
  });

  it("honours a current app's correction back to the first share's name", () => {
    const revert = { name: 'Thunderr', breed: '', isCorrection: true, appVersion: '0.14.0' };
    expect(resolveNameAndBreed([revert, fix, base], base)).toEqual({ name: 'Thunderr', breed: 'Kurbone' });
  });

  it('falls back to the first share, or the newest value with no base in hand', () => {
    expect(resolveNameAndBreed([base], base)).toEqual({ name: 'Thunderr', breed: '' });
    expect(resolveNameAndBreed([fix], undefined)).toEqual({ name: 'Thunder', breed: 'Kurbone' });
  });

  it('dedupeLatest resolves them across every doc, as the detail view does', () => {
    const doc = (over: Partial<SharedPet>) =>
      ({ contentHash: 'h', tags: [], species: 'Horse', ...over }) as unknown as SharedPet;
    const rows = dedupeLatest([
      doc({ name: 'Thunderr', breed: '', isCorrection: true, appVersion: '0.13.2' }),
      doc({ name: 'Thunder', breed: 'Kurbone', isCorrection: true, appVersion: '0.13.3' }),
      doc({ name: 'Thunderr', breed: '', isCorrection: false, appVersion: '0.13.2' }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Thunder', breed: 'Kurbone' });
  });
});

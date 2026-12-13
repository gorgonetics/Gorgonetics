import { describe, expect, it } from 'vitest';
import type { Pet } from '#lib/types/index.js';
import {
  appearanceSpecies,
  expectedBreedCode,
  groupSightings,
  needsAppearance,
  needsAttributes,
  observationsFromPairs,
  pickManual,
  pickShownInStable,
} from '#lib/utils/appearanceCapture.js';
import type { AnimalDescriptor, AppearancePair } from '#lib/utils/appearanceLog.js';

function look(key: string, breed = 'Kb', species: AnimalDescriptor['species'] = 'horse'): AnimalDescriptor {
  return { species, breed, params: { hashorn: 1 }, key, at: Date.UTC(2026, 11, 12, 10), line: 1 };
}

function pet(over: Partial<Pet>): Pet {
  return {
    species: 'Horse',
    breed: 'Kurbone',
    content_hash: 'h1',
    stabled: true,
    wild: false,
    attributes_measured: true,
    ...over,
  } as Pet;
}

describe('appearanceSpecies / expectedBreedCode', () => {
  it('maps stored species names', () => {
    expect(appearanceSpecies('Horse')).toBe('horse');
    expect(appearanceSpecies('BeeWasp')).toBe('beewasp');
    expect(appearanceSpecies('Cat')).toBeNull();
  });

  it('asks a breed code of horses only', () => {
    expect(expectedBreedCode(pet({}))).toBe('Kb');
    expect(expectedBreedCode(pet({ species: 'BeeWasp', breed: 'Bee' }))).toBe('');
    expect(expectedBreedCode(pet({ breed: '' }))).toBe('');
  });
});

describe('observationsFromPairs', () => {
  it('stores only paired saves whose genome is known, as inferred', () => {
    const save = { file: 'Genes_A.txt', at: 1, character: null };
    const pairs: AppearancePair[] = [
      { save, descriptor: look('a'), gapMs: 8000, status: 'paired' },
      { save: { ...save, file: 'Genes_B.txt' }, descriptor: look('b'), gapMs: 5, status: 'paired' },
      { save: { ...save, file: 'Genes_C.txt' }, descriptor: look('c'), gapMs: 5, status: 'reused' },
    ];
    const out = observationsFromPairs(
      pairs,
      new Map([
        ['Genes_A.txt', 'ha'],
        ['Genes_C.txt', 'hc'],
      ]),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ content_hash: 'ha', status: 'inferred', source: 'save', gap_ms: 8000 });
  });
});

describe('pickManual', () => {
  it('takes the single look of the right breed', () => {
    const pick = pickManual(pet({}), [look('a', 'Pt'), look('b', 'Kb')], new Map());
    expect(pick).toMatchObject({ kind: 'one', descriptor: { key: 'b' } });
  });

  it('asks the player when several looks qualify', () => {
    expect(pickManual(pet({}), [look('a'), look('b')], new Map()).kind).toBe('choose');
  });

  it('refuses a look already paired to another genome, but not to this one', () => {
    expect(pickManual(pet({}), [look('a')], new Map([['a', 'other']])).kind).toBe('none');
    expect(pickManual(pet({}), [look('a')], new Map([['a', 'h1']])).kind).toBe('one');
  });

  it('refuses when nothing recent or nothing of the breed', () => {
    expect(pickManual(pet({}), [], new Map()).kind).toBe('none');
    expect(pickManual(pet({}), [look('a', 'Pt')], new Map()).kind).toBe('none');
  });

  it('ignores breed for bees', () => {
    const bee = pet({ species: 'BeeWasp', breed: 'Bee' });
    expect(pickManual(bee, [look('a', '', 'beewasp')], new Map()).kind).toBe('one');
  });
});

describe('queues', () => {
  const pets = [
    pet({ content_hash: 'seen' }),
    pet({ content_hash: 'todo', attributes_measured: false }),
    pet({ content_hash: 'away', stabled: false, attributes_measured: false }),
    pet({ content_hash: 'wild', wild: true, attributes_measured: false }),
  ];

  it('offers stabled, captured animals only', () => {
    expect(needsAppearance(pets, new Set(['seen'])).map((p) => p.content_hash)).toEqual(['todo']);
    expect(needsAttributes(pets).map((p) => p.content_hash)).toEqual(['todo']);
  });
});

describe('groupSightings', () => {
  const row = (id: number, key: string, viewed: string, status: 'inferred' | 'confirmed') => ({
    id,
    descriptor_key: key,
    viewed_at: viewed,
    status,
  });

  it('lists one look once however often it was seen, preferring a confirmed sighting', () => {
    const groups = groupSightings([
      row(1, 'k1', '2026-12-13T15:01:00.000Z', 'confirmed'),
      row(2, 'k1', '2026-12-13T17:50:00.000Z', 'inferred'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ confirmed: true, ids: [2, 1], lastSeen: '2026-12-13T17:50:00.000Z' });
    expect(groups[0].look.id).toBe(1);
  });

  it('keeps different looks apart, newest first', () => {
    const groups = groupSightings([
      row(1, 'k1', '2026-12-13T15:01:00.000Z', 'confirmed'),
      row(2, 'k2', '2026-12-13T17:50:00.000Z', 'inferred'),
    ]);
    expect(groups.map((g) => g.look.descriptor_key)).toEqual(['k2', 'k1']);
    expect(groups[0].confirmed).toBe(false);
  });
});

describe('pickShownInStable', () => {
  it('takes the newest look, even with others of the breed loaded', () => {
    const pick = pickShownInStable(pet({}), [look('b'), look('a')], new Map());
    expect(pick).toMatchObject({ kind: 'one', descriptor: { key: 'b' } });
  });

  it('refuses a newest look of another breed or already another animal', () => {
    expect(pickShownInStable(pet({}), [look('a', 'Pt'), look('b')], new Map()).kind).toBe('none');
    expect(pickShownInStable(pet({}), [look('a'), look('b')], new Map([['a', 'other']])).kind).toBe('none');
    expect(pickShownInStable(pet({}), [], new Map()).kind).toBe('none');
  });
});

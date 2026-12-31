import { beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, initDatabase } from '#lib/services/database.js';
import * as geneService from '#lib/services/geneService.js';
import { runMigrations } from '#lib/services/migrationService.js';
import * as petService from '#lib/services/petService.js';
import {
  loadActiveTargets,
  loadTargetPlan,
  loadTargetProgress,
  targetDraftFromPet,
} from '#lib/services/petTargetService.js';
import { createTargetGenome, setActiveTargetGenome } from '#lib/services/targetGenomeService.js';
import { Gender, type Pet } from '#lib/types/index.js';
import type { Allele } from '#lib/utils/geneticQuality.js';

const genome = (name: string, alleles: string, species: string) => `[Overview]
Format=1.0
Character=Tester
Entity=${name}
Genome=${species}

[Genes]
1=${alleles}
`;

async function upload(name: string, gender: Gender, alleles: string, species = 'BeeWasp'): Promise<Pet> {
  const { pet_id } = await petService.uploadPet(genome(name, alleles, species), { name, gender });
  await petService.updatePet(pet_id as number, { stabled: true });
  return (await petService.getPet(pet_id as number)) as Pet;
}

async function aim(genes: Record<string, Allele>, species = 'beewasp'): Promise<void> {
  const id = await createTargetGenome({ species, name: 'Base', genes: new Map(Object.entries(genes)) });
  await setActiveTargetGenome(id);
}

beforeEach(async () => {
  await closeDatabase();
  await initDatabase();
  await runMigrations();
  for (const position of [1, 2, 3, 4]) {
    await geneService.upsertGene('beewasp', '01', `01A${position}`, {
      effectDominant: 'Toughness-',
      effectRecessive: 'Intelligence+',
    });
  }
  geneService.clearGeneEffectsCache();
});

describe('progress of the roster', () => {
  it('counts both copies as done, and a hidden gene apart from those to go', async () => {
    await aim({ '01A1': 'R', '01A2': 'R', '01A3': 'R', '01A4': 'R', '99Z9': 'D' });
    const pet = await upload('Ash', Gender.MALE, 'RxD?');
    const horse = await upload('Oak', Gender.MALE, 'RxD?', 'Horse');
    const targets = await loadActiveTargets(['beewasp', 'horse']);
    expect([...targets.keys()]).toEqual(['beewasp']);
    const { progress, stabled } = await loadTargetProgress([pet, horse], targets);
    // The gene that the table does not have is not part of the total.
    expect(progress.get(pet.id)).toEqual({ total: 4, done: 1, one: 1, none: 1, hidden: 1 });
    expect(progress.has(horse.id)).toBe(false);
    expect([...stabled.keys()]).toEqual([pet.id]);
  });

  it('reads no target that is not active or has no genes', async () => {
    await createTargetGenome({ species: 'beewasp', name: 'Idle', genes: new Map([['01A1', 'R']]) });
    expect((await loadActiveTargets(['beewasp'])).size).toBe(0);
    await aim({});
    expect((await loadActiveTargets(['beewasp'])).size).toBe(0);
  });
});

describe('roles for the active target', () => {
  it('is null without an active target', async () => {
    const pet = await upload('Ash', Gender.MALE, 'RRDD');
    expect(await loadTargetPlan('beewasp', [pet], {})).toBeNull();
  });

  it('keeps the line, prices the only donor of a gene, and lets the rest go', async () => {
    await aim({ '01A1': 'R', '01A2': 'R', '01A3': 'R' });
    const pets = [
      await upload('Sire', Gender.MALE, 'RRDD'),
      await upload('Dam', Gender.FEMALE, 'RRDD'),
      await upload('Donor', Gender.FEMALE, 'DDRD'),
      await upload('Plain', Gender.FEMALE, 'DDDD'),
      await upload('Half', Gender.MALE, 'RDDD'),
    ];
    const kept = async (options = {}) => {
      const found = await loadTargetPlan('beewasp', pets, options);
      return pets.filter((p) => found?.roles.get(p.id)?.cost === null).map((p) => p.name);
    };
    expect(await kept()).toEqual(['Sire', 'Dam']);
    const plan = await loadTargetPlan('beewasp', pets, {});
    const free = { lost: [], restarts: [], pair: false };
    expect(plan?.roles.get(pets[2].id)).toEqual({
      role: 'donor',
      place: 'used',
      cost: { lost: ['01A3'], restarts: [], pair: true },
    });
    expect(plan?.roles.get(pets[3].id)).toEqual({ role: 'none', place: 'go', cost: free });
    // The cost depends on who is left.
    const all = pets.map((p) => p.id);
    expect(plan?.costOf(pets[3].id, all)).toEqual(free);
    expect(plan?.rankOf(pets[3].id, all)).toEqual([0, 0, 0, 0]);
    expect(plan?.rankOf(pets[2].id, all).at(-1)).toBe(1);
    // A benched pet is breeding already, so it stays.
    expect(await kept({ busy: new Set([pets[3].id]) })).toContain('Plain');
  });
});

describe('a target from a pet', () => {
  it('takes the better version of a mixed gene and leaves a hidden one out', async () => {
    const pet = await upload('Ash', Gender.MALE, 'DRx?');
    const draft = await targetDraftFromPet(pet);
    expect(draft?.breed).toBeNull();
    expect(Object.fromEntries(draft?.genes ?? [])).toEqual({ '01A1': 'D', '01A2': 'R', '01A3': 'R' });
  });

  it("covers the pet's own breed when the table has genes for it", async () => {
    await geneService.upsertGene('horse', '01', '01A1', { effectDominant: 'Toughness-', effectRecessive: 'Virility+' });
    await geneService.upsertGene('horse', '01', '01A2', {
      effectDominant: 'Toughness+',
      effectRecessive: 'None',
      breed: 'Kurbone',
    });
    geneService.clearGeneEffectsCache('horse');
    const pet = await upload('Oak', Gender.MALE, 'RD', 'Horse');
    expect((await targetDraftFromPet({ ...pet, breed: 'Kurbone' }))?.genes.size).toBe(2);
    expect(await targetDraftFromPet({ ...pet, breed: 'Ilmarian' })).toEqual({
      breed: null,
      genes: new Map([['01A1', 'R']]),
    });
  });

  it('is null when every gene is hidden', async () => {
    expect(await targetDraftFromPet(await upload('Fog', Gender.MALE, '????'))).toBeNull();
  });
});

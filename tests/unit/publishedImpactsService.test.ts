import { beforeEach, describe, expect, it, vi } from 'vitest';

// The bundled file is the input under test; everything else is the real app.
const bundledText = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('#lib/services/fileService.js', async (original) => ({
  ...(await original<object>()),
  loadBundledResource: vi.fn(async (path: string) => {
    if (path === 'resources/assets/impacts/horse.json' && bundledText.value !== null) return bundledText.value;
    throw new Error(`no bundled ${path}`);
  }),
}));
vi.mock('#lib/services/shareService.js', () => ({ listPets: vi.fn(), listGenomes: vi.fn() }));

import { get } from 'svelte/store';
import { closeDatabase, initDatabase } from '#lib/services/database.js';
import * as geneService from '#lib/services/geneService.js';
import { runMigrations } from '#lib/services/migrationService.js';
import * as petService from '#lib/services/petService.js';
import {
  publishedImpactsChanges,
  publishedImpactsFor,
  resetBundledImpactsForTests,
  USE_PUBLISHED_IMPACTS_KEY,
} from '#lib/services/publishedImpactsService.js';
import { setSetting } from '#lib/services/settingsService.js';
import {
  attributeMagnitudesFor,
  clearAttributeMagnitudesCache,
  loadGeneImpact,
  pinnedFromPublished,
  publishedImpactsSummary,
  publishedImpactsToggled,
  studyInputsKey,
  studyRunFor,
} from '#lib/services/studyService.js';
import { coverageOf, magnitudeOf } from '#lib/utils/attributePoints.js';
import { type PublishedImpactsFile, serializePublishedImpacts } from '#lib/utils/publishedImpacts.js';

const GENES: Array<[string, { effectDominant?: string; effectRecessive?: string; breed?: string }]> = [
  ['01A1', { effectDominant: 'Temperament+', breed: '' }],
  ['01A2', { effectDominant: 'Temperament-', breed: '' }],
  ['01A3', { effectRecessive: 'Toughness-', breed: '' }],
  ['01A4', { effectDominant: 'Temperament+', breed: 'Kurbone' }],
];

function file(overrides: Partial<PublishedImpactsFile> = {}): string {
  return serializePublishedImpacts({
    schema: 1,
    species: 'horse',
    generatedAt: '2026-12-17T23:34:55Z',
    impacts: [
      {
        gene: '01A1',
        expression: 'dominant',
        attribute: 'temperament',
        sign: 1,
        breed: '',
        magnitude: 3,
      },
      {
        gene: '01A3',
        expression: 'recessive',
        attribute: 'toughness',
        sign: -1,
        breed: '',
        magnitude: -2,
      },
    ],
    swings: [],
    bases: [],
    ...overrides,
  });
}

function genome(entity: string, genes: string): string {
  return `[Overview]\nFormat=1.0\nCharacter=Tester\nEntity=${entity}\nGenome=Horse\n\n[Genes]\n1=${genes}\n`;
}

async function upload(entity: string, genes: string): Promise<void> {
  const result = await petService.uploadPet(genome(entity, genes));
  if (!(result as { pet_id?: number }).pet_id) throw new Error(`upload failed: ${JSON.stringify(result)}`);
}

const name = (temperament: number, toughness: number, label: string) =>
  `Kb F ${temperament} ${toughness} 70 70 70 70 70 ${label}`;

beforeEach(async () => {
  await closeDatabase();
  await initDatabase();
  await runMigrations();
  geneService.clearGeneEffectsCache();
  for (const [gene, data] of GENES) await geneService.upsertGene('horse', '01', gene, data);
  resetBundledImpactsForTests();
  clearAttributeMagnitudesCache();
  bundledText.value = file();
});

describe('published impacts in the scoring table', () => {
  it('gives sizes with no animals at all', async () => {
    const magnitudes = await attributeMagnitudesFor('horse');
    expect(magnitudeOf(magnitudes, '01A1', 'dominant')).toBe(3);
    expect(magnitudeOf(magnitudes, '01A3', 'recessive')).toBe(-2);
    expect(coverageOf(magnitudes, 'Temperament').known).toBe(1);
    expect(coverageOf(magnitudes, 'Toughness').known).toBe(1);
  });

  it('takes precedence over a local finding, which is reported as a dispute', async () => {
    await upload(name(45, 80, 'With'), 'DRRR');
    await upload(name(40, 80, 'Without'), 'RRRR');
    expect(magnitudeOf(await attributeMagnitudesFor('horse'), '01A1', 'dominant')).toBe(3);

    const summary = await publishedImpactsSummary('horse', await studyRunFor('horse'));
    expect(summary?.disputes).toEqual([
      expect.objectContaining({ gene: '01A1', expression: 'dominant', pinned: 3, observed: 5 }),
    ]);
    expect(summary?.values.size).toBe(2);
    expect(summary?.generatedAt).toBe('2026-12-17T23:34:55Z');
  });

  it('is taken as known by the study, which solves what it leaves open', async () => {
    // Both − None = 01A1 + 01A2 = 1. Alone that is two unknowns; with 01A1
    // published at 3, 01A2 is −2.
    await upload(name(41, 80, 'Both'), 'DDRR');
    await upload(name(40, 80, 'None'), 'RRRR');
    const run = await studyRunFor('horse');
    const temperament = run.studies.find((s) => s.attribute === 'temperament');
    expect(temperament?.pinned).toBe(1);
    expect(temperament?.findings).toEqual([
      expect.objectContaining({ gene: '01A2', expression: 'dominant', magnitude: -2 }),
    ]);
    const magnitudes = await attributeMagnitudesFor('horse');
    expect(magnitudeOf(magnitudes, '01A1', 'dominant')).toBe(3);
    expect(magnitudeOf(magnitudes, '01A2', 'dominant')).toBe(-2);
    expect(coverageOf(magnitudes, 'Temperament').known).toBe(2);
  });

  it('is left out when the player switches it off, and back when switched on', async () => {
    await upload(name(45, 80, 'With'), 'DRRR');
    await upload(name(40, 80, 'Without'), 'RRRR');
    const before = studyInputsKey('horse');

    await setSetting(USE_PUBLISHED_IMPACTS_KEY, false);
    publishedImpactsToggled();
    expect(studyInputsKey('horse')).not.toBe(before);
    const off = await attributeMagnitudesFor('horse');
    expect(magnitudeOf(off, '01A1', 'dominant')).toBe(5);
    expect(magnitudeOf(off, '01A3', 'recessive')).toBeUndefined();
    expect(await publishedImpactsSummary('horse', await studyRunFor('horse'))).toBeNull();

    await setSetting(USE_PUBLISHED_IMPACTS_KEY, true);
    publishedImpactsToggled();
    expect(magnitudeOf(await attributeMagnitudesFor('horse'), '01A1', 'dominant')).toBe(3);
  });

  it('tells mounted views when the switch moves, after it is written', async () => {
    const before = get(publishedImpactsChanges);
    await setSetting(USE_PUBLISHED_IMPACTS_KEY, false);
    publishedImpactsToggled();
    expect(get(publishedImpactsChanges)).toBe(before + 1);
    expect(await publishedImpactsFor('horse')).toBeNull();
  });

  it("keeps the published values when the player's own study fails", async () => {
    const failing = vi.spyOn(petService, 'getAllPets').mockRejectedValue(new Error('database is locked'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    clearAttributeMagnitudesCache();
    const magnitudes = await attributeMagnitudesFor('horse');
    expect(magnitudeOf(magnitudes, '01A1', 'dominant')).toBe(3);
    expect(magnitudeOf(magnitudes, '01A3', 'recessive')).toBe(-2);
    expect(coverageOf(magnitudes, 'Temperament')).toEqual({ known: 1, total: 3 });
    expect((await loadGeneImpact('horse')).studyFailed).toBe(true);
    failing.mockRestore();
    error.mockRestore();
  });

  it('counts pinned slots in the run totals, apart from what the study found', async () => {
    await upload(name(45, 80, 'With'), 'DRRR');
    await upload(name(40, 80, 'Without'), 'RRRR');
    const run = await studyRunFor('horse');
    expect(run.totals.pinned).toBe(2);
    expect(run.totals.pinned).toBe(run.studies.reduce((sum, study) => sum + study.pinned, 0));
    expect(run.totals.found).toBe(run.studies.reduce((sum, study) => sum + study.findings.length, 0));
  });

  it('drops the published bases of every attribute a retired entry touches', async () => {
    bundledText.value = file({
      bases: [
        { attribute: 'temperament', breed: 'Kurbone', value: 40 },
        { attribute: 'toughness', breed: 'Kurbone', value: 50 },
        { attribute: 'virility', breed: 'Kurbone', value: 60 },
      ],
    });
    resetBundledImpactsForTests();
    const keys = async () => [...((await pinnedFromPublished('horse'))?.bases?.keys() ?? [])].sort();
    expect(await keys()).toEqual(['temperament\u0000Kurbone', 'toughness\u0000Kurbone', 'virility\u0000Kurbone']);

    // 01A1 moves from temperament to toughness: both lose their bases.
    await geneService.upsertGene('horse', '01', '01A1', { effectDominant: 'Toughness+', breed: '' });
    geneService.clearGeneEffectsCache('horse');
    expect(await keys()).toEqual(['virility\u0000Kurbone']);
  });

  it('retires an entry whose gene declaration has changed', async () => {
    await geneService.upsertGene('horse', '01', '01A1', { effectDominant: 'Toughness+', breed: '' });
    geneService.clearGeneEffectsCache('horse');
    clearAttributeMagnitudesCache();
    const magnitudes = await attributeMagnitudesFor('horse');
    expect(magnitudeOf(magnitudes, '01A1', 'dominant')).toBeUndefined();
    expect(magnitudeOf(magnitudes, '01A3', 'recessive')).toBe(-2);
    expect((await publishedImpactsFor('horse'))?.applicable.retired).toEqual(['01A1:dominant']);
  });

  it('ignores a file this build cannot read', async () => {
    bundledText.value = file().replace('"schema": 1', '"schema": 2');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(magnitudeOf(await attributeMagnitudesFor('horse'), '01A1', 'dominant')).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('works without a bundled file', async () => {
    bundledText.value = null;
    expect(await publishedImpactsFor('horse')).toBeNull();
    expect(magnitudeOf(await attributeMagnitudesFor('horse'), '01A1', 'dominant')).toBeUndefined();
  });

  it('marks published slots in the display table', async () => {
    const { magnitudes } = await loadGeneImpact('horse');
    expect(magnitudes.published?.has('01A1:dominant')).toBe(true);
    expect(magnitudes.published?.has('01A2:dominant')).toBe(false);
  });
});

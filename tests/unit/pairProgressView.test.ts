import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breedingView } from '#lib/stores/breeding.svelte.js';
import { GeneType, type Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import type { PetLoci } from '#lib/utils/petLoci.js';

const { DOMINANT: D, MIXED: x, RECESSIVE: R } = GeneType;
const IDS = ['01A1', '01A2', '02A1'];
const genome = (...types: GeneType[]): PetLoci => new Map(types.map((t, i) => [IDS[i], t]));

const GENOMES = new Map([
  [1, genome(R, x, D)], // Ash, male
  [2, genome(D, R, D)], // Birch, male
  [3, genome(R, x, D)], // Clover, female
  [4, genome(D, D, R)], // Daisy, female
  [5, genome(R, R, R)], // Elm, no usable gender
]);

vi.mock('#lib/utils/petLoci.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#lib/utils/petLoci.js')>()),
  loadAllPetLoci: vi.fn(async (ids: number[]) => new Map(ids.map((id) => [id, GENOMES.get(id)]))),
}));

// jsdom has no layout, so the grid keeps its fallback cell size.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

import PairProgress from '#lib/components/breeding/PairProgress.svelte';

const pet = (id: number, name: string, gender: string): Pet =>
  ({ id, name, gender, species: 'BeeWasp', stabled: true, attributes_measured: false }) as unknown as Pet;
const PETS = [
  pet(1, 'Ash', 'Male'),
  pet(2, 'Birch', 'Male'),
  pet(3, 'Clover', 'Female'),
  pet(4, 'Daisy', 'Female'),
  pet(5, 'Elm', ''),
];
const gene = {
  dominantAttribute: null,
  dominantSign: null,
  recessiveAttribute: 'toughness',
  recessiveSign: '+' as const,
  breed: '',
};

// Only the first gene has a measured size.
const SIZES: AttributeMagnitudes = { points: new Map([['01A1:recessive', 8]]), coverage: new Map() };

async function show(pets = PETS) {
  render(PairProgress, {
    species: 'beewasp',
    targetName: 'Perfect',
    genes: Object.fromEntries(IDS.map((id) => [id, gene])),
    scope: IDS,
    targets: new Map(IDS.map((id) => [id, R])),
    magnitudes: SIZES,
    sizesLoading: false,
    pets,
  });
  if (pets.length > 0) await waitFor(() => screen.getByTestId('progress-verdict'));
}

const text = (id: string) => (screen.getByTestId(id).textContent ?? '').replace(/\s+/g, ' ').trim();
const picked = (id: string) => (screen.getByTestId(id) as HTMLSelectElement).selectedOptions[0].textContent;
const rows = (id: string) =>
  within(screen.getByTestId(id))
    .getAllByRole('row')
    .slice(1)
    .map((row) => [...row.querySelectorAll('td')].map((td) => (td.textContent ?? '').replace(/\s+/g, ' ').trim()));

describe('PairProgress', () => {
  beforeEach(() => {
    breedingView.targetPairs = {};
    breedingView.benchedIds = new Set();
  });
  afterEach(cleanup);

  it('opens on the pair likeliest to give a better offspring and states the odds', async () => {
    await show();
    expect([picked('progress-sire'), picked('progress-dam')]).toEqual(['Ash', 'Clover']);
    expect(text('progress-verdict')).toContain(
      'A male offspring has a 25% chance (about 1 in 4) of breeding true for more target genes than Ash.',
    );
    // Breeds true, one copy, no copy: Ash, Clover, average offspring.
    expect(rows('progress-summary')).toEqual([
      ['1', '1', '1.3'],
      ['1', '1', '0.5'],
      ['1', '1', '1.3'],
    ]);
    expect(text('progress-range')).toContain('breed true for 1 to 2 target genes');
  });

  it('lists what can be gained, lost and not reached, with effects and odds', async () => {
    await show();
    expect(text('progress-gain')).toContain('An offspring can gain: 1 gene, 0.3 on average, about 0 points');
    expect(rows('progress-gain')).toEqual([['01A2', 'Toughness up, not measured', '25%']]);
    expect(text('progress-lose')).toContain('can lose: 0 genes');
    expect(rows('progress-missing')).toEqual([['02A1', 'Toughness up, not measured', 'Daisy and 1 more']]);

    await fireEvent.change(screen.getByTestId('progress-dam'), { target: { value: '4' } });
    expect(rows('progress-lose')).toEqual([['01A1', 'Toughness +8', '100%']]);
    const toughness = screen.getByTestId('progress-attributes').querySelector('[data-attribute="toughness"]');
    // Every offspring shows the dominant version of 01A1, as Daisy does and Ash does not.
    expect([...(toughness?.querySelectorAll('td') ?? [])].map((td) => td.textContent?.trim())).toEqual([
      '▼ −8',
      '= 0',
      '▼ −8',
      '1',
    ]);
    expect(text('progress-missing')).toContain('can carry them but not breed true');
  });

  it('compares the lists with the parent the player picks', async () => {
    await show();
    await fireEvent.change(screen.getByTestId('progress-dam'), { target: { value: '4' } });
    await fireEvent.click(within(screen.getByTestId('progress-side')).getByRole('button', { name: /against Daisy/ }));
    expect(rows('progress-lose')).toEqual([['02A1', 'Toughness up, not measured', '100%']]);
  });

  it('ranks the pairs by the chance of a better offspring, and shows a picked one', async () => {
    await show();
    const ranked = rows('progress-ranking');
    expect(ranked).toHaveLength(4);
    expect(ranked[0]).toEqual(['Ash', 'Clover', '25%', '25%', '25%', '1.3', '+0.3', '0', '0', 'Shown']);
    const birch = within(screen.getByTestId('progress-ranking'))
      .getAllByRole('row')
      .find((row) => row.textContent?.includes('Birch') && row.textContent.includes('Clover')) as HTMLElement;
    await fireEvent.click(within(birch).getByRole('button', { name: 'Show' }));
    expect(picked('progress-sire')).toBe('Birch');
  });

  it('leaves benched pets out of the ranking', async () => {
    breedingView.benchedIds = new Set([2]);
    await show();
    expect(rows('progress-ranking').map(([sire]) => sire)).toEqual(['Ash', 'Ash']);
    expect(text('progress-ranking')).toContain('1 benched pet left out');
  });

  it('says what an offspring gained, lost and shows, and why to keep it or not', async () => {
    await show();
    const pick = screen.getByTestId('progress-offspring-pick');
    await fireEvent.change(pick, { target: { value: '2' } });
    const birch = text('progress-offspring-result');
    expect(birch).toContain("Don't keep: it breeds true for as many target genes as Ash and carries 1 fewer copy.");
    expect(birch).toContain('Gained 1 gene breeding true: 01A2.');
    expect(birch).toContain('Lost 1 gene breeding true: 01A1.');
    expect(birch).toContain('Shows Toughness −8 against Ash, and 1 change of no known size.');

    await fireEvent.change(pick, { target: { value: '5' } });
    expect(text('progress-offspring-result')).toContain('Keep: it breeds true for 2 more target genes than Ash.');
    expect(text('progress-offspring')).toContain('Its gender is not recorded');
    await fireEvent.change(screen.getByTestId('progress-offspring-against'), { target: { value: 'dam' } });
    await waitFor(() => expect(text('progress-offspring-result')).toContain('than Clover'));
  });

  it('says so when nothing is stabled', async () => {
    await show([]);
    expect(screen.getByTestId('pair-progress').textContent).toContain('No stabled Beewasp pets');
  });
});

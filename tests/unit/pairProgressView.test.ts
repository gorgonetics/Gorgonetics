import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breedingView } from '#lib/stores/breeding.svelte.js';
import { GeneType, type Pet } from '#lib/types/index.js';
import { EMPTY_MAGNITUDES } from '#lib/utils/attributePoints.js';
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

async function show(pets = PETS) {
  render(PairProgress, {
    species: 'beewasp',
    genes: Object.fromEntries(IDS.map((id) => [id, gene])),
    scope: IDS,
    targets: new Map(IDS.map((id) => [id, R])),
    magnitudes: EMPTY_MAGNITUDES,
    attributes: ['toughness'],
    pets,
  });
  if (pets.length > 0) await waitFor(() => screen.getByTestId('progress-advice'));
}

const picked = (id: string) => (screen.getByTestId(id) as HTMLSelectElement).selectedOptions[0].textContent;
const ranking = () =>
  within(screen.getByTestId('progress-ranking'))
    .getAllByRole('row')
    .slice(1)
    .map((row) => [...row.querySelectorAll('td')].slice(0, 2).map((td) => td.textContent));

describe('PairProgress', () => {
  beforeEach(() => {
    breedingView.targetPairs = {};
    breedingView.benchedIds = new Set();
  });
  afterEach(cleanup);

  it('opens on the pair nearest the target and names who has a missing gene', async () => {
    await show();
    expect([picked('progress-sire'), picked('progress-dam')]).toEqual(['Ash', 'Clover']);
    expect(screen.getByTestId('progress-advice').textContent).toContain(
      '1 target gene is in neither parent (1 in another',
    );
    // Elm breeds true for it, and so does Daisy.
    expect(screen.getByTestId('progress-bring-in').textContent).toContain('Daisy (breeds true), 1 more');
  });

  it('ranks pairs, marks and hides those that undo genes, and shows a picked one', async () => {
    await show();
    expect(ranking()).toHaveLength(4);
    expect(ranking()[0]).toEqual(['Birch', 'Clover']);
    const row = within(screen.getByTestId('progress-ranking')).getAllByRole('row')[1];
    expect(row.textContent).toContain('⚠ 1');
    await fireEvent.click(within(row).getByRole('button', { name: 'Show' }));
    expect(picked('progress-sire')).toBe('Birch');
    await fireEvent.click(screen.getByTestId('progress-hide-undoing'));
    expect(ranking()).toEqual([['Ash', 'Clover']]);
  });

  it('leaves benched pets out of the ranking', async () => {
    breedingView.benchedIds = new Set([2]);
    await show();
    expect(ranking().map(([sire]) => sire)).toEqual(['Ash', 'Ash']);
    expect(screen.getByTestId('progress-ranking').textContent).toContain('1 benched pet left out');
  });

  it('compares an offspring with the parent of its gender, or asks when it has none', async () => {
    await show();
    const pick = screen.getByTestId('progress-offspring-pick');
    await fireEvent.change(pick, { target: { value: '2' } });
    // Birch loses 01A1 and finishes 01A2: half a copy short of Ash.
    expect(screen.getByTestId('progress-verdict').textContent).toContain("Don't keep: not better than Ash");
    await fireEvent.change(pick, { target: { value: '5' } });
    expect(screen.getByTestId('progress-verdict').textContent).toContain('Keep: better than Ash');
    expect(screen.getByTestId('progress-offspring').textContent).toContain('Its gender is not recorded');
    await fireEvent.change(within(screen.getByTestId('progress-offspring')).getAllByRole('combobox')[1], {
      target: { value: 'dam' },
    });
    await waitFor(() => expect(screen.getByTestId('progress-verdict').textContent).toContain('better than Clover'));
  });

  it('says so when nothing is stabled', async () => {
    await show([]);
    expect(screen.getByTestId('pair-progress').textContent).toContain('No stabled Beewasp pets');
  });
});

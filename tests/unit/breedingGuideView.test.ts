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

import BreedingGuide from '#lib/components/breeding/BreedingGuide.svelte';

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

async function show(pets = PETS, targets = new Map(IDS.map((id) => [id, R]))) {
  render(BreedingGuide, {
    species: 'beewasp',
    targetName: 'Perfect',
    genes: Object.fromEntries(IDS.map((id) => [id, gene])),
    scope: IDS,
    targets,
    magnitudes: SIZES,
    sizesLoading: false,
    pets,
  } as never);
  if (pets.length > 0 && targets.size > 0) await waitFor(() => screen.getByTestId('guide-standing'));
}

const text = (id: string) => (screen.getByTestId(id).textContent ?? '').replace(/\s+/g, ' ').trim();
const crosses = () => screen.queryAllByTestId('guide-pair').map((el) => (el.textContent ?? '').replace(/\s+/g, ' '));
const role = (name: string) =>
  within(screen.getByTestId('guide-pets')).getByText(name).closest('tr')?.getAttribute('data-role');

describe('BreedingGuide', () => {
  beforeEach(() => {
    breedingView.guideLine = {};
    breedingView.guideFirst = {};
    breedingView.parallelPairs = 6;
    breedingView.benchedIds = new Set();
  });
  afterEach(cleanup);

  it('suggests a line and says what each pet is for', async () => {
    await show();
    expect(text('guide-line-sire')).toContain('Suggested: Ash');
    expect(text('guide-line-dam')).toContain('Suggested: Clover');
    // Ash and Clover share 01A1 in two copies and 01A2 in one. Nobody but Daisy and Elm has 02A1.
    expect(text('guide-standing')).toContain('1 of 3 target genes are kept');
    expect([role('Ash'), role('Daisy'), role('Birch')]).toEqual(['line', 'donor', 'none']);
    expect(text('guide-breed-now')).toContain('Left out: 1 pet with no recorded gender');
  });

  it('brings a gene in and says that kept genes drop on purpose', async () => {
    breedingView.guideFirst = { beewasp: ['02A1'] };
    breedingView.guideLine = { beewasp: { sire: 2, dam: 3 } };
    await show();
    breedingView.guideLine = { beewasp: { sire: 1, dam: 3 } };
    await waitFor(() => expect(text('guide-next')).toContain('02A1'));
    expect(text('guide-next')).toContain('Daisy (two copies)');
  });

  it('opens a pair in detail and comes back', async () => {
    await show();
    expect(crosses().length).toBeGreaterThan(0);
    await fireEvent.click(screen.getAllByRole('button', { name: 'See every gene of this pair' })[0]);
    expect(text('pair-progress')).toContain('would be, measured against Perfect');
    expect(text('progress-summary')).toContain('Target genes, out of 3');
    await fireEvent.click(screen.getByTestId('progress-back'));
    expect(screen.getByTestId('guide-breed-now')).toBeTruthy();
  });

  it('fixes a gene that both line animals carry first', async () => {
    await show();
    expect(crosses()[0]).toContain('Fix 01A2');
    expect(crosses()[0]).toContain('25% of offspring get two copies of 01A2');
  });

  it('judges a pet, and leaves benched ones out', async () => {
    breedingView.benchedIds = new Set([2]);
    await show();
    const pick = screen.getByTestId('guide-check-pick');
    expect(pick.textContent).not.toContain('Birch');
    await fireEvent.change(pick, { target: { value: '4' } });
    expect(text('guide-check-result')).toContain('Keep as a donor: it has 02A1');
    expect(text('guide-breed-now')).toContain('1 benched pet');
  });

  it('says so when nothing is stabled, or no gene is set', async () => {
    await show([]);
    expect(screen.getByTestId('breeding-guide').textContent).toContain('No stabled Beewasp pets');
    cleanup();
    await show(PETS, new Map());
    await waitFor(() => expect(screen.getByTestId('breeding-guide').textContent).toContain('no genes yet'));
  });
});

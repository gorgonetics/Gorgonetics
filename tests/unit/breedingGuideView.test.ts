import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breedingView } from '#lib/stores/breeding.svelte.js';
import { pets } from '#lib/stores/pets.js';
import { settings } from '#lib/stores/settings.js';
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
  [6, genome(D, D, D)], // Fir and Gum, only in the test of the releases
  [7, genome(D, D, D)],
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

async function show(stabled = PETS, targets = new Map(IDS.map((id) => [id, R])), props = {}) {
  const view = render(BreedingGuide, {
    species: 'beewasp',
    targetName: 'Perfect',
    genes: Object.fromEntries(IDS.map((id) => [id, gene])),
    scope: IDS,
    targets,
    magnitudes: SIZES,
    sizesLoading: false,
    pets: stabled,
    ...props,
  } as never);
  if (stabled.length > 0 && targets.size > 0) await waitFor(() => screen.getByTestId('guide-standing'));
  return view;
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
    pets.set([]);
    settings.set({});
  });
  afterEach(cleanup);

  it('suggests a line and says what each pet is for', async () => {
    await show();
    expect(text('guide-line-sire')).toContain('Suggested: Ash');
    expect(text('guide-line-dam')).toContain('Suggested: Clover');
    // Ash and Clover share 01A1 in two copies and 01A2 in one. Nobody but Daisy and Elm has 02A1.
    expect(text('guide-standing')).toContain('1 of 3 target genes are kept');
    expect([role('Ash'), role('Daisy'), role('Birch')]).toEqual(['line', 'donor', 'none']);
    expect(text('guide-breed-now')).toContain('Left out of the pairs: 1 pet with no recorded gender');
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

  it('closes the open pair when the target changes', async () => {
    const view = await show();
    await fireEvent.click(screen.getAllByRole('button', { name: 'See every gene of this pair' })[0]);
    expect(screen.getByTestId('pair-progress')).toBeTruthy();
    // The pair is about the second gene, and the next target has only one.
    await view.rerender({ targets: new Map([['01A1', R]]) } as never);
    expect(screen.queryByTestId('pair-progress')).toBeNull();
    expect(text('guide-standing')).toContain('of 1 target genes');
  });

  it('warns when the effect sizes could not be read', async () => {
    await show(PETS, undefined, { sizesFailed: true });
    expect(text('guide-sizes-failed')).toContain('Could not load the effect sizes');
  });

  it('offers a better animal than the one the player picked', async () => {
    breedingView.guideLine = { beewasp: { sire: 2, dam: 4 } };
    await show([PETS[0], PETS[1], PETS[3], pet(5, 'Elm', 'Male')]);
    expect(text('guide-upgrade')).toContain('Elm is a better line animal than Birch');
    expect(text('guide-release')).not.toContain('Elm');
    await fireEvent.click(screen.getByRole('button', { name: 'Use it in your line' }));
    expect(breedingView.guideLine.beewasp).toEqual({ sire: 5, dam: 4 });
    expect(screen.queryByTestId('guide-upgrade')).toBeNull();
  });

  it('fixes a gene that both line animals carry first', async () => {
    await show();
    expect(crosses()[0]).toContain('Fix 01A2');
    expect(crosses()[0]).toContain('25% of offspring get two copies of 01A2');
  });

  it('judges a pet, and leaves benched ones out of the pairs', async () => {
    breedingView.benchedIds = new Set([2]);
    await show();
    const pick = screen.getByTestId('guide-check-pick');
    await fireEvent.change(pick, { target: { value: '4' } });
    expect(text('guide-check-result')).toContain('Keep, as a donor: it has 02A1');
    expect(text('guide-breed-now')).toContain('1 benched pet');
    // A benched pet is breeding, so it is in no pair and is not offered for release.
    expect(crosses().join()).not.toContain('Birch');
    expect(text('guide-release')).not.toContain('Birch');
  });

  it('says who can go, and that it is for this target only', async () => {
    await show();
    expect(text('guide-room')).toContain('1 can go at no cost to the target');
    expect(text('guide-release')).toContain('The order is by what Perfect loses');
    expect(text('guide-release')).toMatch(/1 ?Birch ?none ?It has no gene that your line lacks/);
    await fireEvent.change(screen.getByTestId('guide-check-pick'), { target: { value: '2' } });
    expect(text('guide-check-result')).toContain("Don't keep");
    cleanup();
    await show(PETS.map((p) => (p.id === 2 ? { ...p, starred: true } : p)));
    expect(text('guide-room')).toContain('0 can go at no cost to the target');
    expect(text('guide-release')).not.toContain('Birch');
  });

  it('counts the releases that the pairs need from the stable size', async () => {
    const all = [...PETS, pet(6, 'Fir', 'Male'), { ...pet(7, 'Gum', 'Female'), starred: true }];
    pets.set(all);
    settings.set({ 'stable.size': 20 });
    await show(all);
    const pairs = crosses().length;
    const rows = () => screen.getByTestId('guide-release').querySelectorAll('tbody tr');
    expect(pairs).toBeGreaterThan(0);
    expect(text('guide-room')).toContain('so no release is needed');
    expect(text('guide-release-sum')).toBe('No release is needed now.');
    expect(rows()).toHaveLength(0);
    expect(screen.queryByTestId('guide-spaces')).toBeNull();
    // The player may still ask for more.
    await fireEvent.change(screen.getByTestId('guide-extra'), { target: { value: '1' } });
    expect(rows()).toHaveLength(1);
    await fireEvent.change(screen.getByTestId('guide-extra'), { target: { value: '0' } });
    // Full: one release for each foal.
    settings.set({ 'stable.size': 7 });
    await waitFor(() => expect(rows()).toHaveLength(pairs));
    expect(text('guide-room')).toContain(`Release ${pairs} pet`);
    // Over-full: those that do not fit must go too, and only three can.
    settings.set({ 'stable.size': 4 });
    await waitFor(() => expect(text('guide-release-sum')).toContain(`${pairs + 3} pets must go before you breed`));
    expect(text('guide-release-sum')).toContain('That leaves a space for 0 of the');
    expect(text('guide-breed-now')).toContain('3 too many');
  });

  it('says how many spaces remain with a foal that stays', async () => {
    pets.set(PETS);
    settings.set({ 'stable.size': 6 });
    await show();
    await fireEvent.change(screen.getByTestId('guide-check-pick'), { target: { value: '4' } });
    expect(text('guide-check-space')).toBe('With it in your stable, 1 space is free.');
  });

  it('asks for a space for each pair, and says what more spaces would cost', async () => {
    // Three pets always stay, so it takes six that can breed to release three.
    await show([...PETS, pet(6, 'Fir', 'Male'), { ...pet(7, 'Gum', 'Female'), starred: true }]);
    const pairs = crosses().length;
    expect(text('guide-room')).toContain(`${pairs} empty space`);
    expect(text('guide-room')).toContain('The plan counts on 3 of your 7 stabled pets');
    const spaces = screen.getByTestId('guide-spaces') as HTMLInputElement;
    expect(spaces.value).toBe(String(pairs));
    const rows = () =>
      [...screen.getByTestId('guide-release').querySelectorAll('tbody tr')].map((tr) => tr.textContent);
    await fireEvent.change(spaces, { target: { value: '3' } });
    // The plan keeps its size. The third one is the only pet with 02A1.
    expect(text('guide-room')).toContain('The plan counts on 3 of your 7 stabled pets');
    expect(rows()).toHaveLength(3);
    expect(rows()[2]).toMatch(/^3 ?Daisy.*loses 1 target gene.*no other pet has: 02A1/);
    expect(text('guide-release-sum')).toContain('Releasing these 3 loses 1 target gene: 02A1');
    await fireEvent.change(spaces, { target: { value: '5' } });
    expect(text('guide-release-sum')).toContain('Only 3 pets can go');
  });

  it('says so when nothing is stabled, or no gene is set', async () => {
    await show([]);
    expect(screen.getByTestId('breeding-guide').textContent).toContain('No stabled Beewasp pets');
    cleanup();
    await show(PETS, new Map());
    await waitFor(() => expect(screen.getByTestId('breeding-guide').textContent).toContain('no genes yet'));
  });
});

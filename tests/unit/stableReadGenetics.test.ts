import { beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, initDatabase } from '#lib/services/database.js';
import { runMigrations } from '#lib/services/migrationService.js';
import type { Pet } from '#lib/types/index.js';

// Read stable with the game's Genetics window on screen: the genes drawn red
// are stored per genome, and a grid cut short stores nothing.

// The database runs in-memory only outside Tauri; switch on for the read.
let tauri = false;
vi.mock('#lib/utils/environment.js', async (orig) => ({
  ...(await orig<object>()),
  isTauri: () => tauri,
}));
const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }));

const { applyChoice, importFromScreen, loadMutations, panelBreed, readStable } = await import(
  '#lib/services/stableReadService.js'
);
const { appState, pets } = await import('#lib/stores/pets.js');
const { get } = await import('svelte/store');
const { sha256Hex } = await import('#lib/utils/hash.js');

const NAME = 'Kb F 36 87 100 92 80 31 31';
const pet = {
  id: 7,
  name: NAME,
  species: 'horse',
  content_hash: 'hash-7',
  wild: false,
  stabled: true,
  attributes_measured: 1,
} as unknown as Pet;

const { GENOME_LAYOUT } = await import('#lib/utils/genomeFromScreen.js');
const GENOME = GENOME_LAYOUT.horse.map((n, i) => 'DRxR?D'.repeat(10).slice(i % 3, (i % 3) + n));

function genetics(rows: number, mutated: string[], genome: string[] = GENOME.slice(0, rows)) {
  return { lines: [], portrait: null, genetics: { name: NAME, mutated, rows, columns: 48, symbols: 1521, genome } };
}

describe('Read stable: Genetics window', () => {
  beforeEach(async () => {
    invoke.mockReset();
    tauri = false;
    await closeDatabase();
    await initDatabase();
    await runMigrations();
    tauri = true;
  });

  it('stores the mutated genes for the pet the window names', async () => {
    invoke.mockResolvedValueOnce(genetics(48, ['24G1', '35B4']));
    const result = await readStable([pet], { portrait: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.read.pet?.id).toBe(7);
    expect(result.read.genetics).toMatchObject({ kind: 'stored', mutated: ['24G1', '35B4'] });
    tauri = false;
    expect((await loadMutations()).get('hash-7')?.genes).toEqual(['24G1', '35B4']);
  });

  it('records a clean read as no mutations, replacing an older one', async () => {
    invoke.mockResolvedValueOnce(genetics(48, ['24G1']));
    await readStable([pet], { portrait: false });
    invoke.mockResolvedValueOnce(genetics(48, []));
    await readStable([pet], { portrait: false });
    const all = await loadMutations();
    expect(all.size).toBe(1);
    expect(all.get('hash-7')?.genes).toEqual([]);
  });

  it('stores nothing when part of the grid is hidden', async () => {
    invoke.mockResolvedValueOnce(genetics(30, []));
    const result = await readStable([pet], { portrait: false });
    expect(result.ok && result.read.genetics).toMatchObject({
      kind: 'partial',
      problems: ['30 of 48 chromosome rows are visible'],
    });
    tauri = false;
    expect((await loadMutations()).size).toBe(0);
  });

  it('reports a window whose name matches no pet', async () => {
    invoke.mockResolvedValueOnce(genetics(48, ['01A1']));
    const result = await readStable([{ ...pet, name: 'Someone else' } as Pet], { portrait: false });
    expect(result.ok && result.read.genetics).toMatchObject({ kind: 'unmatched', name: NAME });
    tauri = false;
    expect((await loadMutations()).size).toBe(0);
  });

  it('adds an unknown animal from a complete grid, with its mutations', async () => {
    invoke.mockResolvedValueOnce(genetics(48, ['02A1']));
    const result = await readStable([], { portrait: false });
    const g = result.ok ? result.read.genetics : null;
    expect(g).toMatchObject({ kind: 'unmatched', name: NAME, importable: { species: 'horse', mutated: ['02A1'] } });
    if (g?.kind !== 'unmatched' || !g.importable) return;

    tauri = false;
    const added = await importFromScreen(g.importable, NAME, 'Tester');
    expect(added.ok).toBe(true);
    await appState.loadPets();
    const pet = get(pets).find((p) => p.name === NAME);
    expect(pet?.species?.toLowerCase()).toBe('horse');
    expect((await loadMutations()).get(pet?.content_hash ?? '')?.genes).toEqual(['02A1']);
    expect(pet?.content_hash).toBe(await sha256Hex(pet?.genome_text ?? ''));
    expect(pet?.genome_text).toContain('Character=Tester\n');
  });

  it('takes the breed from the panel when the name gives none, on add and on a later read', async () => {
    invoke.mockResolvedValueOnce(genetics(48, []));
    const result = await readStable([], { portrait: false });
    const g = result.ok ? result.read.genetics : null;
    if (g?.kind !== 'unmatched' || !g.importable) throw new Error('expected an importable read');
    tauri = false;
    expect((await importFromScreen(g.importable, 'Roach', 'Tester', null, 'Paint (Pt)')).ok).toBe(true);
    expect((await importFromScreen(g.importable, 'Bran', 'Tester')).ok).toBe(true);
    await appState.loadPets();
    expect(get(pets).find((p) => p.name === 'Roach')?.breed).toBe('Paint');
    const bran = get(pets).find((p) => p.name === 'Bran');
    expect(bran?.breed).toBe('');

    tauri = true;
    invoke.mockResolvedValueOnce({
      lines: [
        { text: 'Name:', x: 10, y: 10, w: 50, h: 15 },
        { text: 'Bran', x: 120, y: 10, w: 60, h: 15 },
        { text: 'Breed:', x: 10, y: 40, w: 50, h: 15 },
        { text: 'Kurbone (Kb)', x: 120, y: 40, w: 90, h: 15 },
      ],
      portrait: null,
      genetics: null,
    });
    const reread = await readStable(get(pets), { portrait: false });
    if (!reread.ok) throw new Error(reread.reason);
    expect(reread.read.pet?.id).toBe(bran?.id);
    expect(reread.read.breedFilled).toBe('Kurbone');
    tauri = false;
    await appState.loadPets();
    expect(get(pets).find((p) => p.name === 'Bran')?.breed).toBe('Kurbone');
  });

  it("asks about a pet whose saved breed disagrees with the panel's, and warns once picked", async () => {
    const roach = { ...pet, id: 31, name: 'Roach', breed: 'Paint', content_hash: 'hash-31' } as Pet;
    invoke.mockResolvedValueOnce({
      lines: [
        { text: 'Name:', x: 10, y: 10, w: 50, h: 15 },
        { text: 'Roach', x: 120, y: 10, w: 60, h: 15 },
        { text: 'Breed:', x: 10, y: 40, w: 50, h: 15 },
        { text: 'Kurbone (Kb)', x: 120, y: 40, w: 90, h: 15 },
      ],
      portrait: null,
      genetics: null,
    });
    // Another animal may share the name: nothing is written until the user says.
    const result = await readStable([roach], { portrait: false });
    if (!result.ok) throw new Error(result.reason);
    expect(result.read.pet).toBeNull();
    expect(result.read.breedConflict.map((p) => p.id)).toEqual([31]);
    const done = await applyChoice(result.read, roach, { portrait: false });
    expect(done.pet?.id).toBe(31);
    expect(done.breedFilled).toBeNull();
    expect(done.breedDiffers).toEqual({ app: 'Paint', game: 'Kurbone' });
  });

  it('matches a pet whose breed disagrees when the Genetics window shows its genes', async () => {
    invoke.mockResolvedValueOnce(genetics(48, []));
    const first = await readStable([], { portrait: false });
    const g = first.ok ? first.read.genetics : null;
    if (g?.kind !== 'unmatched' || !g.importable) throw new Error('expected an importable read');
    tauri = false;
    expect((await importFromScreen(g.importable, 'Roach', 'Tester', null, 'Paint (Pt)')).ok).toBe(true);
    await appState.loadPets();
    const roach = get(pets).find((p) => p.name === 'Roach');

    tauri = true;
    invoke.mockResolvedValueOnce({
      lines: [
        { text: 'Name:', x: 10, y: 10, w: 50, h: 15 },
        { text: 'Roach', x: 120, y: 10, w: 60, h: 15 },
        { text: 'Breed:', x: 10, y: 40, w: 50, h: 15 },
        { text: 'Kurbone (Kb)', x: 120, y: 40, w: 90, h: 15 },
      ],
      portrait: null,
      genetics: { name: 'Roach', mutated: [], rows: 48, columns: 48, symbols: 1521, genome: GENOME },
    });
    const result = await readStable(get(pets), { portrait: false });
    if (!result.ok) throw new Error(result.reason);
    expect(result.read.pet?.id).toBe(roach?.id);
    expect(result.read.breedConflict).toEqual([]);
    expect(result.read.breedDiffers).toEqual({ app: 'Paint', game: 'Kurbone' });
  });

  it("reads a breed only off a horse's panel: a bee or wasp's has no Breed line", () => {
    expect(panelBreed('Kurbone (Kb)', 'horse')).toBe('Kurbone');
    expect(panelBreed('Bee', 'beewasp')).toBeNull();
  });

  it('does not fill in the breed from a name matched with a slip', async () => {
    const sint = { ...pet, id: 32, name: 'Sint', breed: '', content_hash: 'hash-32' } as Pet;
    invoke.mockResolvedValueOnce({
      lines: [
        { text: 'Name:', x: 10, y: 10, w: 50, h: 15 },
        { text: '5int', x: 120, y: 10, w: 60, h: 15 },
        { text: 'Breed:', x: 10, y: 40, w: 50, h: 15 },
        { text: 'Kurbone (Kb)', x: 120, y: 40, w: 90, h: 15 },
      ],
      portrait: null,
      genetics: null,
    });
    const result = await readStable([sint], { portrait: false });
    if (!result.ok) throw new Error(result.reason);
    expect(result.read.pet?.id).toBe(32);
    expect(result.read.breedFilled).toBeNull();
    expect(result.read.breedDiffers).toEqual({ app: '', game: 'Kurbone' });
  });

  it('needs the owning character to add from the screen', async () => {
    invoke.mockResolvedValueOnce(genetics(48, []));
    const result = await readStable([], { portrait: false });
    const g = result.ok ? result.read.genetics : null;
    if (g?.kind !== 'unmatched' || !g.importable) throw new Error('expected an importable read');
    tauri = false;
    expect(await importFromScreen(g.importable, NAME, '  ')).toMatchObject({ ok: false });
    await appState.loadPets();
    expect(get(pets).some((p) => p.name === NAME)).toBe(false);
  });

  it("saves no mutations when the grid disagrees with the pet's gene file", async () => {
    invoke.mockResolvedValueOnce(genetics(48, []));
    const first = await readStable([], { portrait: false });
    const g = first.ok ? first.read.genetics : null;
    if (g?.kind !== 'unmatched' || !g.importable) throw new Error('expected an importable read');
    tauri = false;
    await importFromScreen(g.importable, NAME, 'Tester');
    await appState.loadPets();
    const added = get(pets).find((p) => p.name === NAME);
    if (!added) throw new Error('expected the pet');
    const before = (await loadMutations()).get(added.content_hash)?.genes;

    // A covered symbol reads as '?' where the file has a known gene.
    const misread = GENOME.map((r, i) => (i === 5 ? `??${r.slice(2)}` : r));
    tauri = true;
    invoke.mockResolvedValueOnce(genetics(48, [], misread));
    const result = await readStable([added], { portrait: false });
    const outcome = result.ok ? result.read.genetics : null;
    expect(outcome?.kind).toBe('partial');
    if (outcome?.kind === 'partial') expect(outcome.problems[0]).toMatch(/differ from the gene file/);
    tauri = false;
    expect((await loadMutations()).get(added.content_hash)?.genes).toEqual(before);
  });

  it('offers no import when a gene could not be read', async () => {
    invoke.mockResolvedValueOnce(genetics(48, [], ['DR_D', ...GENOME.slice(1)]));
    const result = await readStable([], { portrait: false });
    expect(result.ok && result.read.genetics).toMatchObject({ kind: 'unmatched', importable: null });
  });

  it('does not save mutations from a grid cut off at the right or covered', async () => {
    const cut = GENOME.map((r) => r.slice(0, 29));
    invoke.mockResolvedValueOnce(genetics(48, [], cut));
    const a = await readStable([pet], { portrait: false });
    expect(a.ok && a.read.genetics).toMatchObject({ kind: 'partial' });
    expect(a.ok && a.read.genetics?.kind === 'partial' && a.read.genetics.problems[0]).toMatch(/cut off/);

    const covered = GENOME.map((r, i) => (i === 3 ? `__${r.slice(2)}` : r));
    invoke.mockResolvedValueOnce(genetics(48, [], covered));
    const b = await readStable([], { portrait: false });
    expect(b.ok && b.read.genetics).toMatchObject({
      kind: 'unmatched',
      importable: null,
      problems: ['2 genes could not be read (something covering the grid?)'],
    });
    tauri = false;
    expect((await loadMutations()).size).toBe(0);
  });

  it('reports a Genetics window whose grid could not be found', async () => {
    invoke.mockResolvedValueOnce(genetics(0, [], []));
    const result = await readStable([pet], { portrait: false });
    expect(result.ok && result.read.genetics).toMatchObject({
      kind: 'partial',
      problems: ['the gene grid could not be found in the Genetics window'],
    });
  });

  it('tells two animals named alike apart by their genes, not calling the grid covered', async () => {
    // The female, added from the screen; the male has the same name but for its M.
    invoke.mockResolvedValueOnce(genetics(48, []));
    const first = await readStable([], { portrait: false });
    const g = first.ok ? first.read.genetics : null;
    if (g?.kind !== 'unmatched' || !g.importable) throw new Error('expected an importable read');
    tauri = false;
    await importFromScreen(g.importable, 'F 8B2 44I3 folder', 'Tester', 'Female');
    await appState.loadPets();
    const female = get(pets).find((p) => p.name === 'F 8B2 44I3 folder');
    if (!female) throw new Error('expected the pet');
    expect(female.gender).toBe('Female');
    const male = { ...pet, id: 99, name: 'M 8B2 44I3 folder', content_hash: 'hash-m' } as Pet;

    // A title that lost its F and read I as 1 fits both by name.
    tauri = true;
    invoke.mockResolvedValueOnce({
      ...genetics(48, ['03C2']),
      genetics: { ...genetics(48, ['03C2']).genetics, name: '8B2 4413 folder' },
    });
    const result = await readStable([male, female], { portrait: false });
    expect(result.ok && result.read.genetics).toMatchObject({ kind: 'stored', mutated: ['03C2'] });
    expect(result.ok && result.read.pet?.id).toBe(female.id);
  });

  it('asks which animal it is when several fit, then finishes the read for the one picked', async () => {
    const a = { ...pet, id: 21, name: 'Roach', species: 'dragon', content_hash: 'hash-a', stabled: false } as Pet;
    const b = { ...a, id: 22, content_hash: 'hash-b' } as Pet;
    invoke.mockResolvedValueOnce({
      lines: [
        { text: 'Name:', x: 10, y: 10, w: 50, h: 15 },
        { text: 'Roach', x: 120, y: 10, w: 60, h: 15 },
      ],
      portrait: null,
      genetics: null,
    });
    const result = await readStable([a, b], { portrait: false });
    if (!result.ok) throw new Error(result.reason);
    expect(result.read.pet).toBeNull();
    expect(result.read.choices.map((p) => p.id)).toEqual([21, 22]);
    const done = await applyChoice(result.read, b, { portrait: false });
    expect(done.pet?.id).toBe(22);
    expect(done.choices).toEqual([]);
  });
});

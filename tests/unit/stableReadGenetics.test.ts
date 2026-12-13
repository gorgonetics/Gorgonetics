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

const { loadMutations, readStable } = await import('#lib/services/stableReadService.js');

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

function genetics(rows: number, mutated: string[]) {
  return { lines: [], portrait: null, genetics: { name: NAME, mutated, rows, columns: 48, symbols: 1521 } };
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
    expect(result.ok && result.read.genetics).toMatchObject({ kind: 'partial', rows: 30, expected: 48 });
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
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase, getDb, initDatabase } from '#lib/services/database.js';
import { runMigrations } from '#lib/services/migrationService.js';
import { createTargetGenome, listTargetGenomes, setActiveTargetGenome } from '#lib/services/targetGenomeService.js';
import { targetEditor } from '#lib/stores/targetEditor.svelte.js';
import type { Allele } from '#lib/utils/geneticQuality.js';

const genes = (entries: Record<string, Allele>) => new Map(Object.entries(entries));
const openGenes = () => Object.fromEntries(targetEditor.open?.genes ?? []);

describe('targetEditor', () => {
  beforeEach(async () => {
    await closeDatabase();
    await initDatabase();
    await runMigrations();
    // The store outlives a test: another species, then back, drops its list.
    await targetEditor.load('beewasp');
    await targetEditor.load('horse');
  });

  it('creates an empty target, opens it and makes the first one active', async () => {
    expect(targetEditor.open).toBeNull();
    await targetEditor.create();
    expect(targetEditor.open).toMatchObject({ name: 'Target 1', active: true, breed: null });
    await targetEditor.create();
    expect(targetEditor.open).toMatchObject({ name: 'Target 2', active: false });
    expect(targetEditor.targets).toHaveLength(2);
  });

  it('creates a target from a named draft, and leaves the active one active', async () => {
    await targetEditor.create();
    const draft = { name: 'Ash', breed: 'Kurbone', genes: genes({ '01A1': 'R' }) };
    await targetEditor.create(draft);
    expect(targetEditor.open).toMatchObject({ name: 'Ash', active: false, breed: 'Kurbone' });
    expect(openGenes()).toEqual({ '01A1': 'R' });
    await targetEditor.create(draft);
    expect(targetEditor.targets.map((t) => [t.name, t.active])).toEqual([
      ['Target 1', true],
      ['Ash', false],
      ['Ash (2)', false],
    ]);
  });

  it('saves edits, undo and redo in order', async () => {
    await targetEditor.create();
    targetEditor.edit({ breed: null, genes: genes({ '01A1': 'R' }) });
    targetEditor.edit({ breed: 'Kurbone', genes: genes({ '01A1': 'R', '13A1': 'D' }) });
    targetEditor.undo();
    expect(targetEditor.open?.breed).toBeNull();
    expect(openGenes()).toEqual({ '01A1': 'R' });
    targetEditor.redo();
    expect(targetEditor.canRedo).toBe(false);
    // Read back from the database, after the pending saves.
    await targetEditor.load('horse');
    const [saved] = await listTargetGenomes('horse');
    expect(saved.breed).toBe('Kurbone');
    expect(Object.fromEntries(saved.genes)).toEqual({ '01A1': 'R', '13A1': 'D' });
    expect(targetEditor.canUndo).toBe(true);
  });

  it('settles once every edit is stored', async () => {
    await targetEditor.create();
    targetEditor.edit({ breed: null, genes: genes({ '01A1': 'R' }) });
    await targetEditor.settled();
    const [saved] = await listTargetGenomes('horse');
    expect(Object.fromEntries(saved.genes)).toEqual({ '01A1': 'R' });
  });

  it('a new edit drops what could be redone', async () => {
    await targetEditor.create();
    targetEditor.edit({ breed: null, genes: genes({ '01A1': 'R' }) });
    targetEditor.undo();
    expect(targetEditor.canRedo).toBe(true);
    targetEditor.edit({ breed: null, genes: genes({ '01A2': 'R' }) });
    expect(targetEditor.canRedo).toBe(false);
  });

  it('renames, activates and deletes', async () => {
    await targetEditor.create();
    await targetEditor.create();
    const id = targetEditor.open?.id ?? 0;
    targetEditor.rename(id, ' Base ');
    targetEditor.rename(id, '  ');
    targetEditor.activate(id);
    await targetEditor.load('horse');
    expect(targetEditor.open).toMatchObject({ name: 'Base', active: true });
    expect(targetEditor.targets.filter((t) => t.active)).toHaveLength(1);
    await targetEditor.remove(id);
    expect(targetEditor.open?.name).toBe('Target 1');
  });

  it('reports a failed save', async () => {
    await targetEditor.create();
    targetEditor.edit({ breed: null, genes: new Map([['01A1', 'x' as Allele]]) });
    await targetEditor.load('beewasp').catch(() => {});
    expect(targetEditor.targets).toEqual([]);
    expect(Object.fromEntries((await listTargetGenomes('horse'))[0].genes)).toEqual({});
  });

  describe('when the database fails', () => {
    /** Make every statement that matches fail, until restored. */
    const failOn = (method: 'execute' | 'select' | 'transaction', match: RegExp) => {
      const db = getDb();
      const real = db[method].bind(db) as (...args: unknown[]) => Promise<unknown>;
      return vi
        .spyOn(db, method)
        .mockImplementation(((...args: unknown[]) =>
          match.test(JSON.stringify(args[0])) ? Promise.reject(new Error('locked')) : real(...args)) as never);
    };
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('keeps a target and its undo history when it cannot be deleted, and says so', async () => {
      await targetEditor.create();
      const id = targetEditor.open?.id ?? 0;
      targetEditor.edit({ breed: null, genes: genes({ '01A1': 'R' }) });
      const broken = failOn('execute', /DELETE/);
      await targetEditor.remove(id);
      await targetEditor.load('horse');
      expect(targetEditor.error).toContain('Could not delete');
      expect([targetEditor.open?.id, targetEditor.canUndo]).toEqual([id, true]);
      broken.mockRestore();
      await targetEditor.remove(id);
      expect([targetEditor.error, targetEditor.open]).toEqual([null, null]);
    });

    it('does not create a target while the list is unknown', async () => {
      const base = await createTargetGenome({ species: 'horse', name: 'Base' });
      await setActiveTargetGenome(base);
      await targetEditor.load('beewasp');
      const broken = failOn('select', /target_genomes/);
      await targetEditor.load('horse');
      expect([targetEditor.failed, targetEditor.ready]).toEqual([true, false]);
      broken.mockRestore();
      expect(await targetEditor.create()).toBeUndefined();
      await targetEditor.load('horse');
      expect([targetEditor.failed, targetEditor.ready]).toEqual([false, true]);
      expect(targetEditor.targets).toMatchObject([{ id: base, active: true }]);
    });

    it('shows a new target that could not be made active', async () => {
      failOn('transaction', /is_active/);
      expect(await targetEditor.create()).toBe(targetEditor.open?.id);
      expect(targetEditor.open).toMatchObject({ name: 'Target 1', active: false });
      expect(targetEditor.error).toContain('Could not make the target active');
    });

    it('returns nothing for a target it could not create, and keeps the open one', async () => {
      const id = await targetEditor.create();
      failOn('execute', /INSERT/);
      expect(await targetEditor.create()).toBeUndefined();
      expect(targetEditor.open?.id).toBe(id);
    });
  });

  it('reads the targets again after a restore, and reports an edit to one that is gone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await targetEditor.create();
    await getDb().execute('DELETE FROM target_genomes');
    targetEditor.edit({ breed: null, genes: genes({ '01A1': 'R' }) });
    await vi.waitFor(() => expect(targetEditor.error).toContain('Could not save'));
    const restored = await createTargetGenome({ species: 'horse', name: 'Restored' });
    await targetEditor.reload();
    expect(targetEditor.targets).toMatchObject([{ id: restored }]);
    expect([targetEditor.open?.name, targetEditor.canUndo]).toEqual(['Restored', false]);
    vi.restoreAllMocks();
  });
});

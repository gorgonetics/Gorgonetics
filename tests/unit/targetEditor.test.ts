import { beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, initDatabase } from '#lib/services/database.js';
import { runMigrations } from '#lib/services/migrationService.js';
import { listTargetGenomes } from '#lib/services/targetGenomeService.js';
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
});

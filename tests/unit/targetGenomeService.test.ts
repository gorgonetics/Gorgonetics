import { beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, getDb, initDatabase } from '#lib/services/database.js';
import { getSchemaVersion, runMigrations } from '#lib/services/migrationService.js';
import {
  createTargetGenome,
  deleteTargetGenome,
  getActiveTargetGenome,
  getTargetGenome,
  listTargetGenomes,
  renameTargetGenome,
  setActiveTargetGenome,
  updateTargetGenes,
} from '#lib/services/targetGenomeService.js';
import type { Allele } from '#lib/utils/geneticQuality.js';

describe('targetGenomeService', () => {
  beforeEach(async () => {
    await closeDatabase();
    await initDatabase();
    await runMigrations();
  });

  it('is added by migration 28 to a v27 database', async () => {
    await closeDatabase();
    await initDatabase();
    await runMigrations(27);
    expect(await getSchemaVersion()).toBe(27);
    await runMigrations();
    expect(await listTargetGenomes('horse')).toEqual([]);
  });

  it('creates a target and reads it back', async () => {
    const id = await createTargetGenome({
      species: 'Horse',
      name: '  Base  ',
      breed: 'Kurbone',
      genes: new Map([['01A1', 'R']]),
    });
    expect(await getTargetGenome(id)).toMatchObject({
      id,
      species: 'horse',
      name: 'Base',
      breed: 'Kurbone',
      genes: new Map([['01A1', 'R']]),
      active: false,
    });
    expect(await getTargetGenome(id + 1)).toBeNull();
  });

  it('lists one species only', async () => {
    await createTargetGenome({ species: 'horse', name: 'A' });
    await createTargetGenome({ species: 'beewasp', name: 'B' });
    const listed = await listTargetGenomes('horse');
    expect(listed.map((t) => t.name)).toEqual(['A']);
    expect(listed[0].breed).toBeNull();
    expect(listed[0].genes.size).toBe(0);
  });

  it('lists the other targets when one has unreadable genes', async () => {
    const bad = await createTargetGenome({ species: 'horse', name: 'Bad' });
    await createTargetGenome({ species: 'horse', name: 'Good' });
    await getDb().execute('UPDATE target_genomes SET genes = $genes WHERE id = $id', { genes: '{"01A1":', id: bad });
    expect((await listTargetGenomes('horse')).map((t) => t.name)).toEqual(['Good']);
  });

  it('updates genes, renames and deletes', async () => {
    const id = await createTargetGenome({ species: 'horse', name: 'A' });
    expect(await updateTargetGenes(id, new Map([['02A1', 'D']]))).toBe(true);
    expect(await renameTargetGenome(id, 'B')).toBe(true);
    expect(await getTargetGenome(id)).toMatchObject({ name: 'B', genes: new Map([['02A1', 'D']]) });
    expect(await deleteTargetGenome(id)).toBe(true);
    expect(await deleteTargetGenome(id)).toBe(false);
    expect(await updateTargetGenes(id, new Map())).toBe(false);
  });

  it('changes the breed with the genes, and keeps it when none is given', async () => {
    const id = await createTargetGenome({ species: 'horse', name: 'A' });
    await updateTargetGenes(id, new Map([['13A1', 'R']]), 'Kurbone');
    await updateTargetGenes(id, new Map([['13A1', 'D']]));
    expect(await getTargetGenome(id)).toMatchObject({ breed: 'Kurbone', genes: new Map([['13A1', 'D']]) });
    await updateTargetGenes(id, new Map(), null);
    expect((await getTargetGenome(id))?.breed).toBeNull();
  });

  it('refuses mixed and unknown genes, an empty name and an unknown species', async () => {
    const id = await createTargetGenome({ species: 'horse', name: 'A', genes: new Map([['01A1', 'R']]) });
    for (const bad of ['x', '?']) {
      const genes = new Map([['01A1', bad as Allele]]);
      await expect(updateTargetGenes(id, genes)).rejects.toThrow(/must be D or R/);
      await expect(createTargetGenome({ species: 'horse', name: 'B', genes })).rejects.toThrow(/must be D or R/);
    }
    await expect(renameTargetGenome(id, ' ')).rejects.toThrow(/name/);
    await expect(createTargetGenome({ species: 'dragon', name: 'A' })).rejects.toThrow(/species/);
    expect((await getTargetGenome(id))?.genes.get('01A1')).toBe('R');
    expect(await listTargetGenomes('horse')).toHaveLength(1);
  });

  it('keeps one active target per species', async () => {
    const a = await createTargetGenome({ species: 'horse', name: 'A' });
    const b = await createTargetGenome({ species: 'horse', name: 'B' });
    const bee = await createTargetGenome({ species: 'beewasp', name: 'C' });
    await setActiveTargetGenome(bee);
    await setActiveTargetGenome(a);
    expect(await setActiveTargetGenome(b)).toBe(true);
    const rows = await getDb().select<{ id: number }[]>('SELECT id FROM target_genomes WHERE is_active = $on', {
      on: 1,
    });
    expect(rows.map((r) => r.id).sort()).toEqual([b, bee].sort());
    expect(await setActiveTargetGenome(999)).toBe(false);
    expect((await getTargetGenome(b))?.active).toBe(true);
    expect((await getActiveTargetGenome('horse'))?.name).toBe('B');
    await deleteTargetGenome(b);
    expect(await getActiveTargetGenome('horse')).toBeNull();
  });
});

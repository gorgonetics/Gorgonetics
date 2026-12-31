/**
 * Saved target genomes (issue #674): named breeding targets per species, at
 * most one of them active.
 *
 * Kept in their own table, apart from `pets`, so a target can never count in
 * quality scores, studies or shared pets.
 */

import { decodeTargets, encodeTargets, type Targets } from '#lib/utils/targetGenome.js';
import { now } from '#lib/utils/timestamp.js';
import { normalizeSpecies } from './configService.js';
import { getDb } from './database.js';

export interface TargetGenome {
  id: number;
  /** Normalized species key, e.g. `horse`. */
  species: string;
  name: string;
  /** The breed whose own genes are in scope, or null for generic genes only. */
  breed: string | null;
  genes: Targets;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

interface TargetRow {
  id: number;
  species: string;
  name: string;
  breed: string | null;
  genes: string;
  is_active: number;
  created_at: string;
  updated_at: string;
}

function fromRow(row: TargetRow): TargetGenome {
  const genes = decodeTargets(row.genes);
  if (!genes) throw new Error(`Target genome ${row.id} has unreadable genes`);
  return {
    id: row.id,
    species: row.species,
    name: row.name,
    breed: row.breed || null,
    genes,
    active: Number(row.is_active) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireSpecies(species: string): string {
  const normalized = normalizeSpecies(species);
  if (!normalized) throw new Error(`Unknown species: ${species}`);
  return normalized;
}

function requireName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('A target genome needs a name');
  return trimmed;
}

/**
 * Every target of a species, oldest first. One with unreadable genes is left
 * out, so that it does not hide the others.
 */
export async function listTargetGenomes(species: string): Promise<TargetGenome[]> {
  const rows = await getDb().select<TargetRow[]>(
    'SELECT * FROM target_genomes WHERE species = $species ORDER BY created_at, id',
    { species: requireSpecies(species) },
  );
  return rows.flatMap((row) => {
    try {
      return [fromRow(row)];
    } catch (err) {
      console.warn('Skipped a saved target genome:', err);
      return [];
    }
  });
}

export async function getTargetGenome(id: number): Promise<TargetGenome | null> {
  const rows = await getDb().select<TargetRow[]>('SELECT * FROM target_genomes WHERE id = $id', { id });
  return rows.length > 0 ? fromRow(rows[0]) : null;
}

/** The target a species is bred towards, or null when none is active. */
export async function getActiveTargetGenome(species: string): Promise<TargetGenome | null> {
  const rows = await getDb().select<TargetRow[]>(
    'SELECT * FROM target_genomes WHERE species = $species AND is_active = $on',
    { species: requireSpecies(species), on: 1 },
  );
  return rows.length > 0 ? fromRow(rows[0]) : null;
}

/** Save a new target and return its id. It is not active until `setActiveTargetGenome`. */
export async function createTargetGenome(input: {
  species: string;
  name: string;
  breed?: string | null;
  genes?: Targets;
}): Promise<number> {
  const timestamp = now();
  const result = await getDb().execute(
    `INSERT INTO target_genomes (species, name, breed, genes, is_active, created_at, updated_at)
     VALUES ($species, $name, $breed, $genes, $is_active, $created_at, $updated_at)`,
    {
      species: requireSpecies(input.species),
      name: requireName(input.name),
      breed: input.breed || null,
      genes: encodeTargets(input.genes ?? new Map()),
      is_active: 0,
      created_at: timestamp,
      updated_at: timestamp,
    },
  );
  return result.lastInsertId;
}

/**
 * Replace a target's genes, and its breed when one is given (null for generic
 * genes only). One statement, so a scope change cannot be saved in half.
 * False when there is no such target.
 */
export async function updateTargetGenes(id: number, genes: Targets, breed?: string | null): Promise<boolean> {
  const encoded = encodeTargets(genes);
  const result =
    breed === undefined
      ? await getDb().execute('UPDATE target_genomes SET genes = $genes, updated_at = $updated_at WHERE id = $id', {
          genes: encoded,
          updated_at: now(),
          id,
        })
      : await getDb().execute(
          'UPDATE target_genomes SET genes = $genes, breed = $breed, updated_at = $updated_at WHERE id = $id',
          { genes: encoded, breed: breed || null, updated_at: now(), id },
        );
  return result.rowsAffected > 0;
}

export async function renameTargetGenome(id: number, name: string): Promise<boolean> {
  const result = await getDb().execute(
    'UPDATE target_genomes SET name = $name, updated_at = $updated_at WHERE id = $id',
    { name: requireName(name), updated_at: now(), id },
  );
  return result.rowsAffected > 0;
}

export async function deleteTargetGenome(id: number): Promise<boolean> {
  const result = await getDb().execute('DELETE FROM target_genomes WHERE id = $id', { id });
  return result.rowsAffected > 0;
}

/** Make this the species' only active target. False when there is no such target. */
export async function setActiveTargetGenome(id: number): Promise<boolean> {
  const db = getDb();
  const rows = await db.select<{ species: string }[]>('SELECT species FROM target_genomes WHERE id = $id', { id });
  if (rows.length === 0) return false;
  // Clear first: the unique index allows one active row per species at a time.
  await db.transaction([
    {
      sql: 'UPDATE target_genomes SET is_active = $off WHERE species = $species',
      params: { off: 0, species: rows[0].species },
    },
    { sql: 'UPDATE target_genomes SET is_active = $on WHERE id = $id', params: { on: 1, id } },
  ]);
  return true;
}

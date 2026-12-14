/**
 * Local side of the catalogue extras (see `utils/shareExtras.ts`): read
 * what this app recorded about a genome for publishing, and store what a
 * community entry carries when it is imported.
 */
import { getDb, type TxStatement } from '#lib/services/database.js';
import { descriptorKey } from '#lib/utils/appearanceLog.js';
import { cleanLook, type ShareExtras } from '#lib/utils/shareExtras.js';

interface ObservationRow {
  species: string;
  breed_code: string;
  params: string;
  status: string;
  viewed_at: string;
}

/** What to publish for `contentHash`: its best look, mutations and parents. */
export async function loadShareExtras(contentHash: string): Promise<ShareExtras> {
  const db = getDb();
  const params = { hash: contentHash };
  const [looks, mutations, panels] = await Promise.all([
    db.select<ObservationRow[]>('SELECT * FROM appearance_observations WHERE content_hash = $hash', params),
    db.select<{ genes: string }[]>('SELECT * FROM gene_mutations WHERE content_hash = $hash', params),
    db.select<{ father: string; mother: string }[]>(
      'SELECT * FROM stable_panel_reads WHERE content_hash = $hash',
      params,
    ),
  ]);
  const out: ShareExtras = {};
  // A confirmed look first, then the newest view.
  const best = [...looks].sort(
    (a, b) =>
      Number(b.status === 'confirmed') - Number(a.status === 'confirmed') || b.viewed_at.localeCompare(a.viewed_at),
  )[0];
  if (best) {
    try {
      const look = cleanLook({
        species: best.species,
        breed: best.breed_code,
        status: best.status,
        params: JSON.parse(best.params),
      });
      if (look) out.appearance = look;
    } catch {
      /* a corrupt row publishes no look */
    }
  }
  if (mutations[0]) {
    try {
      const genes = JSON.parse(mutations[0].genes) as unknown;
      // An empty list is a read that found none: worth publishing as such.
      if (Array.isArray(genes)) out.mutations = genes.filter((g): g is string => typeof g === 'string');
    } catch {
      /* a corrupt row publishes nothing */
    }
  }
  if (panels[0]?.father) out.father = panels[0].father;
  if (panels[0]?.mother) out.mother = panels[0].mother;
  return out;
}

/**
 * Keep what a community entry carries for `contentHash`, without
 * overwriting anything this app recorded itself (its own reads are of the
 * animal in front of the player).
 */
export async function storeCommunityExtras(contentHash: string, name: string, extras: ShareExtras): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();
  const statements: TxStatement[] = [];
  const look = extras.appearance ? cleanLook(extras.appearance) : null;
  if (look) {
    const existing = await db.select<unknown[]>('SELECT * FROM appearance_observations WHERE content_hash = $hash', {
      hash: contentHash,
    });
    if (existing.length === 0) {
      statements.push({
        sql: `INSERT OR IGNORE INTO appearance_observations
          (content_hash, species, breed_code, params, descriptor_key, viewed_at, status, source, gap_ms, created_at)
          VALUES ($hash, $species, $breed, $params, $key, $viewed, $status, $source, $gap, $created)`,
        params: {
          hash: contentHash,
          species: look.species,
          breed: look.breed ?? '',
          params: JSON.stringify(look.params),
          key: descriptorKey(look.species, { breed: look.breed ?? '', params: look.params }),
          // No view time is published; the import time stands in for it.
          viewed: now,
          status: look.status,
          source: 'community',
          gap: null,
          created: now,
        },
      });
    }
  }
  if (extras.mutations) {
    statements.push({
      sql: 'INSERT OR IGNORE INTO gene_mutations (content_hash, genes, read_at) VALUES ($hash, $genes, $read_at)',
      params: { hash: contentHash, genes: JSON.stringify(extras.mutations), read_at: now },
    });
  }
  if (extras.father || extras.mother) {
    statements.push({
      sql: `INSERT OR IGNORE INTO stable_panel_reads (content_hash, panel_name, father, mother, breeder, husbandry, attributes, read_at)
        VALUES ($hash, $name, $father, $mother, $breeder, $husbandry, $attributes, $read_at)`,
      params: {
        hash: contentHash,
        name,
        father: extras.father ?? '',
        mother: extras.mother ?? '',
        breeder: '',
        husbandry: '',
        attributes: '{}',
        read_at: now,
      },
    });
  }
  if (statements.length > 0) await db.transaction(statements);
}

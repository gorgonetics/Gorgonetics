/**
 * Pet data service for Gorgonetics.
 */

import type { GeneStatsEntry, GeneType, Genome, Pet } from '#lib/types/index.js';
import { GENOME_FILE_MARKERS } from '#lib/types/index.js';
import { fromGeneId, type ParsedChromosome, type ParsedGene, toGeneId } from '#lib/utils/geneAnalysis.js';
import { sha256Hex } from '#lib/utils/hash.js';
import { decodeLoci, encodeLoci, storedGenomeEntries } from '#lib/utils/lociCodec.js';
import { ATTRIBUTE_KEYS } from '#lib/utils/sharedPet.js';
import { capitalize } from '#lib/utils/string.js';
import { now } from '#lib/utils/timestamp.js';
import { breedFromSelectors, wildEntity, wildPetName } from '#lib/utils/wildPet.js';
import { runBatchBackfill } from './backfill.js';
import { getAttributeConfig, getDefaultValues, normalizeSpecies } from './configService.js';
import { buildInClauseParams, getDb, type TxStatement, withTransaction } from './database.js';
import { getParsedGenesCached, isHorseBreedFiltered } from './geneService.js';
import { compareBlockLetters, isValidGenomeFile, parseGenome } from './genomeParser.js';
import { parseStructuredPetName } from './nameParser.js';
import { getSetting, setSetting } from './settingsService.js';

type GeneCountSummary = { total: number; known: number; unknown: number };

/**
 * Bumped whenever an animal already in the roster is **revised or removed**,
 * so a consumer that caches something derived from the roster can tell its
 * cache apart from a stale one.
 *
 * The attribute study is the consumer this exists for, and the distinction
 * is what makes the counter cheap. A *new* animal only adds equations, and a
 * memoised study that is merely short of the latest corpus costs coverage
 * rather than correctness — an unknown slot scores nothing rather than an
 * estimate — so an upload deliberately does not bump. An edit is the other
 * case: attribute readings are parsed from the pet's name, so renaming a
 * stabled animal *revises* every magnitude deduced from it, and a delete
 * withdraws the equations it supported. Without this, the Study tab and the
 * Breeding tab can disagree for a whole session.
 *
 * A counter read by the consumer rather than a callback fired at it, because
 * `studyService` already imports this module and the reverse edge would be a
 * cycle.
 */
let rosterRevision = 0;

/** Current roster revision; see `rosterRevision`. */
export function localPetsRevision(): number {
  return rosterRevision;
}

/**
 * Counts fresh uploads, which `rosterRevision` deliberately ignores.
 *
 * The magnitude table may lag a new animal, since that costs coverage and
 * not correctness. The Study tab may not: it lists the corpus, so an animal
 * the player just imported has to appear the next time the tab opens.
 */
let rosterAdditions = 0;

/** Current upload count; see `rosterAdditions`. */
export function localPetsAdded(): number {
  return rosterAdditions;
}

/**
 * Counts genomes written in place under an existing pet id: the legacy
 * `genome_text` backfill on re-import, and the `loci` repair.
 *
 * A genome cannot be edited, so every other roster change adds or removes ids,
 * and a cache keyed on the id set sees it. These two can turn a pet that had
 * no usable genome into one that has, under the same id. The rarity baselines
 * read this rather than being cleared on every pet edit.
 */
let genomeRevision = 0;

/** Current in-place genome write count; see `genomeRevision`. */
export function localGenomesRevision(): number {
  return genomeRevision;
}

/** A parsed genome's loci as `gene id → genotype` entries, in file order. */
function genomeEntries(genome: Genome): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const chrGenes of Object.values(genome.genes ?? {})) {
    if (!Array.isArray(chrGenes)) continue;
    for (const g of chrGenes) {
      if (!g || typeof g !== 'object') continue;
      entries.push([toGeneId(g), g.gene_type]);
    }
  }
  return entries;
}

/** Count total / known / unknown loci. */
function countLoci(loci: Iterable<readonly [string, string]>): GeneCountSummary {
  let total = 0;
  let unknown = 0;
  for (const [, type] of loci) {
    total++;
    if (type === '?') unknown++;
  }
  return { total, known: total - unknown, unknown };
}

/** Build an empty stats entry — exported so the comparison view can fall back on it. */
export function emptyStatsEntry(): GeneStatsEntry {
  return { positive: 0, negative: 0, dominant: 0, recessive: 0, mixed: 0 };
}

/**
 * Count the loci that express a declared positive effect for `breed`.
 * Returns 0 for a species with no gene table — upload and update can't abort
 * on a single bad row.
 */
export async function countPositiveGenes(
  loci: Iterable<readonly [string, string]>,
  species: string,
  breed: string | undefined,
): Promise<number> {
  const key = normalizeSpecies(species);
  if (!key) return 0;
  try {
    const parsedGenes = await getParsedGenesCached(key);
    let count = 0;
    for (const [geneId, type] of loci) {
      if (!type || type === '?') continue;
      const gd = parsedGenes[geneId];
      if (!gd) continue;
      if (isHorseBreedFiltered(key, breed, gd.breed)) continue;
      const sign = type === 'R' ? gd.recessiveSign : gd.dominantSign;
      if (sign === '+') count++;
    }
    return count;
  } catch {
    return 0;
  }
}

/** Layout id → ordered gene ids. Layouts are content-addressed, so an entry never goes stale. */
const layoutCache = new Map<string, string[]>();

async function loadLayouts(layouts: Iterable<string>): Promise<void> {
  const missing = [...new Set(layouts)].filter((layout) => layout && !layoutCache.has(layout));
  if (missing.length === 0) return;
  const { placeholders, params } = buildInClauseParams(missing, 'layout');
  const rows = await getDb().select<{ layout: string; ids: string }[]>(
    `SELECT layout, ids FROM locus_layouts WHERE layout IN (${placeholders})`,
    params,
  );
  for (const row of rows) layoutCache.set(row.layout, row.ids.split(','));
}

/**
 * Decode stored `loci` / `loci_layout` columns from any table that keys its
 * layouts into `locus_layouts`. A row whose columns are empty, name an unknown
 * layout or disagree with it in length decodes to null.
 */
export async function decodeLociColumns(
  rows: ReadonlyArray<{ loci: string | null; loci_layout: string | null }>,
): Promise<Array<Map<string, GeneType> | null>> {
  await loadLayouts(rows.filter((row) => row.loci && row.loci_layout).map((row) => row.loci_layout as string));
  return rows.map((row) => {
    if (!row.loci || !row.loci_layout) return null;
    const ids = layoutCache.get(row.loci_layout);
    return ids ? decodeLoci(ids, row.loci) : null;
  });
}

/**
 * Loci of stored genomes: decoded from `loci` where the row has it, otherwise
 * parsed from `genome_text`. Empty for a row with neither, or with a file that
 * does not parse — one bad row must not fail the rest.
 */
export async function lociOfStoredGenomes(
  rows: ReadonlyArray<{ loci: string | null; loci_layout: string | null; genome_text: string | null }>,
): Promise<Array<Map<string, GeneType>>> {
  const decoded = await decodeLociColumns(rows);
  return rows.map(
    (row, i) => decoded[i] ?? new Map(storedGenomeEntries(null, row.genome_text) as Array<[string, GeneType]>),
  );
}

/**
 * Read the `loci` column for a set of pets, decoded to `gene id → genotype`.
 *
 * One row per pet instead of one per locus (#554). Pets whose column is still
 * empty — imported before it existed and not yet backfilled — are omitted;
 * `loadAllPetLoci` fills those in and retries.
 */
export async function readPetLoci(petIds: readonly number[]): Promise<Map<number, Map<string, GeneType>>> {
  const out = new Map<number, Map<string, GeneType>>();
  const db = getDb();
  // Chunked: a roster can outgrow SQLite's parameter ceiling.
  const chunk = 500;
  for (let i = 0; i < petIds.length; i += chunk) {
    const { placeholders, params } = buildInClauseParams(petIds.slice(i, i + chunk), 'id');
    const rows = await db.select<{ id: number; loci: string | null; loci_layout: string | null }[]>(
      `SELECT id, loci, loci_layout FROM pets WHERE id IN (${placeholders})`,
      params,
    );
    const decoded = await decodeLociColumns(rows);
    rows.forEach((row, i) => {
      const loci = decoded[i];
      if (loci) out.set(Number(row.id), loci);
    });
  }
  return out;
}

/**
 * Loci for many pets in one read, filling any empty column first. A pet with
 * no usable genome is omitted. `loadAllPetLoci` is the public face of this.
 */
export async function loadPetLociMany(petIds: readonly number[]): Promise<Map<number, Map<string, GeneType>>> {
  const map = await readPetLoci(petIds);
  if (map.size === petIds.length) return map;
  const populated: number[] = [];
  for (const id of petIds) if (!map.has(id) && (await ensurePetLociPopulated(id))) populated.push(id);
  if (populated.length > 0) for (const [id, loci] of await readPetLoci(populated)) map.set(id, loci);
  return map;
}

/** One pet's loci, filling an empty column first; undefined if it has no genome. */
async function loadPetLociFor(petId: number): Promise<Map<string, GeneType> | undefined> {
  return (await loadPetLociMany([petId])).get(petId);
}

async function selectLociRows(petId: number): Promise<{ gene_id: string; gene_type: string }[]> {
  const loci = await loadPetLociFor(petId);
  return loci ? [...loci].map(([gene_id, gene_type]) => ({ gene_id, gene_type })) : [];
}

/**
 * Fill the `loci` column for a single pet from its stored genome text. Used
 * as a fallback for a pet whose column is empty — a backup restored without
 * it, or a write that failed — so the visualizer (and any other loci reader)
 * never renders empty for an otherwise-valid pet.
 *
 * Returns `true` if the column was written; `false` if the pet doesn't exist
 * or has no genome text to read.
 */
export async function ensurePetLociPopulated(petId: number): Promise<boolean> {
  const db = getDb();
  const rows = await db.select<{ genome_text: string | null }[]>('SELECT genome_text FROM pets WHERE id = $id', {
    id: petId,
  });
  const text = rows[0]?.genome_text;
  if (!text) return false;
  // A text that is not a genome file throws in the parser, and a write can
  // fail. Either way this pet stays empty and every other pet in the same
  // `loadAllPetLoci` call is unaffected.
  try {
    const entries = genomeEntries(parseGenome(text));
    if (entries.length === 0) return false;
    await withTransaction(() => writePetLoci(petId, entries));
  } catch (e) {
    console.warn(`ensurePetLociPopulated: failed for pet ${petId}`, e);
    return false;
  }
  genomeRevision++;
  return true;
}

/**
 * Load a pet's grid from its `loci` column as a per-chromosome, per-block
 * structure. Used by the visualizer and the comparison view's grid
 * diff — no genome parse on the read path.
 *
 * Block ordering matches `blockLetter`: shorter strings before longer,
 * lex within length (A, B, ..., Z, AA, AB, ...). Chromosomes sort by
 * numeric value, positions ascend within a block. `globalPosition` is
 * assigned in iteration order across blocks of a chromosome.
 *
 * If `loci` is empty for a pet that does exist (un-backfilled
 * legacy row), this populates it inline and retries — so the visualizer
 * never sees a phantom empty grid for an otherwise-valid pet.
 */
export async function loadPetGridFromDb(petId: number): Promise<Record<string, ParsedChromosome>> {
  const rows = await selectLociRows(petId);

  type RawGene = { id: string; type: string; position: number };
  const byChromosome = new Map<string, Map<string, RawGene[]>>();

  for (const row of rows) {
    const parsed = fromGeneId(row.gene_id);
    if (!parsed) continue;
    let chrMap = byChromosome.get(parsed.chromosome);
    if (!chrMap) {
      chrMap = new Map();
      byChromosome.set(parsed.chromosome, chrMap);
    }
    let blockGenes = chrMap.get(parsed.block);
    if (!blockGenes) {
      blockGenes = [];
      chrMap.set(parsed.block, blockGenes);
    }
    blockGenes.push({ id: row.gene_id, type: row.gene_type, position: parsed.position });
  }

  const sortedChromosomes = [...byChromosome.keys()].sort((a, b) => Number(a) - Number(b));
  const result: Record<string, ParsedChromosome> = {};

  for (const chromosome of sortedChromosomes) {
    const chrMap = byChromosome.get(chromosome);
    if (!chrMap) continue;
    const sortedBlockLetters = [...chrMap.keys()].sort(compareBlockLetters);

    const allGenes: ParsedGene[] = [];
    const blocks: Array<{ letter: string; genes: ParsedGene[] }> = [];

    for (const letter of sortedBlockLetters) {
      const blockRaw = chrMap.get(letter);
      if (!blockRaw) continue;
      blockRaw.sort((a, b) => a.position - b.position);
      const blockGenes: ParsedGene[] = [];
      for (const g of blockRaw) {
        const gene: ParsedGene = {
          id: g.id,
          type: g.type,
          block: letter,
          position: g.position,
          globalPosition: allGenes.length + 1,
        };
        blockGenes.push(gene);
        allGenes.push(gene);
      }
      blocks.push({ letter, genes: blockGenes });
    }

    result[chromosome] = { blocks, allGenes };
  }

  return result;
}

/**
 * Per-attribute gene stats for one pet, aggregated from its loci against
 * the cached parsed-effect columns. Breed-mismatched horse genes count
 * toward `totalGenes` but contribute to neither `stats` nor `neutralGenes`.
 */
export async function getPetGeneStats(
  petId: number,
  species: string,
  breed?: string,
): Promise<{ stats: Record<string, GeneStatsEntry>; totalGenes: number; neutralGenes: number }> {
  const speciesKey = normalizeSpecies(species);
  const rows = await selectLociRows(petId);
  const parsedGenes = await getParsedGenesCached(speciesKey);
  const stats: Record<string, GeneStatsEntry> = {};
  for (const attr of getAttributeConfig(speciesKey).attributes) {
    stats[attr.key] = emptyStatsEntry();
  }

  let totalGenes = 0;
  let neutralGenes = 0;

  for (const row of rows) {
    if (row.gene_type === '?') continue;
    totalGenes++;

    const gd = parsedGenes[row.gene_id];

    if (isHorseBreedFiltered(speciesKey, breed, gd?.breed)) continue;

    const isRecessive = row.gene_type === 'R';
    const attribute = isRecessive ? gd?.recessiveAttribute : gd?.dominantAttribute;
    const sign = isRecessive ? gd?.recessiveSign : gd?.dominantSign;

    const entry = attribute ? stats[capitalize(attribute)] : undefined;
    if (!entry || !sign) {
      neutralGenes++;
      continue;
    }

    if (sign === '+') entry.positive++;
    else entry.negative++;
    if (row.gene_type === 'D') entry.dominant++;
    else if (row.gene_type === 'R') entry.recessive++;
    else if (row.gene_type === 'x') entry.mixed++;
  }

  return { stats, totalGenes, neutralGenes };
}

/** Enrich a raw pet row from the database with computed fields. */
function enrichPet(pet: Record<string, unknown>, tags: string[]): Pet {
  const unknownGenes = Number(pet.unknown_genes ?? 0);
  return {
    ...pet,
    tags,
    starred: Boolean(pet.starred),
    stabled: Boolean(pet.stabled),
    is_pet_quality: Boolean(pet.is_pet_quality),
    // Absent on rows written before the column existed, and the study should
    // learn from them until told otherwise.
    use_for_studies: pet.use_for_studies === undefined ? true : Boolean(pet.use_for_studies),
    // Unset means "not a reading" — every writer sets it explicitly.
    attributes_measured: Boolean(pet.attributes_measured),
    wild: Boolean(pet.wild),
    captured_at: String(pet.captured_at ?? ''),
    positive_genes: Number(pet.positive_genes ?? 0),
    total_genes: Number(pet.total_genes ?? 0),
    known_genes: Number(pet.known_genes ?? 0),
    unknown_genes: unknownGenes,
    has_unknown_genes: unknownGenes > 0,
    readonly: false,
    is_demo: false,
  } as Pet;
}

async function loadTagsForPets(petIds: number[]): Promise<Map<number, string[]>> {
  if (petIds.length === 0) return new Map();
  const { placeholders, params } = buildInClauseParams(petIds, 'id');
  const rows = await getDb().select<{ pet_id: number; tag: string }[]>(
    `SELECT pet_id, tag FROM pet_tags WHERE pet_id IN (${placeholders}) ORDER BY tag`,
    params,
  );
  const map = new Map<number, string[]>();
  for (const row of rows) {
    const arr = map.get(row.pet_id);
    if (arr) arr.push(row.tag);
    else map.set(row.pet_id, [row.tag]);
  }
  return map;
}

async function loadTagsForPet(petId: number): Promise<string[]> {
  const db = getDb();
  const rows = await db.select<{ tag: string }[]>('SELECT tag FROM pet_tags WHERE pet_id = $pet_id ORDER BY tag', {
    pet_id: petId,
  });
  return rows.map((r) => r.tag);
}

/**
 * Every column in the `pets` table — the base schema (database.ts) plus all
 * `ALTER TABLE pets ADD COLUMN` migrations. Single source of truth for the
 * projections below. The test `list SELECT covers every pets column…` in
 * petService.test.js asserts this stays aligned with the live schema, so a
 * future `ADD COLUMN` that isn't reflected here fails a test instead of
 * silently vanishing from list pets in production.
 */
const ALL_PET_COLUMNS = [
  'id',
  'name',
  'species',
  'gender',
  'breed',
  'breeder',
  'content_hash',
  'genome_text',
  'notes',
  'tags',
  'created_at',
  'updated_at',
  'intelligence',
  'toughness',
  'friendliness',
  'ruggedness',
  'enthusiasm',
  'virility',
  'ferocity',
  'temperament',
  'sort_order',
  'starred',
  'stabled',
  'is_pet_quality',
  'positive_genes',
  'total_genes',
  'known_genes',
  'unknown_genes',
  'use_for_studies',
  'attributes_measured',
  'wild',
  'captured_at',
  'loci',
  'loci_layout',
];

/**
 * Columns the list path (`getAllPets`) does NOT select:
 *  - `genome_text`: the imported file (about 2.5 KB per horse), which the
 *    list/grid UIs never render — issue #254. Gene rendering re-reads
 *    `loci` by id (`loadPetGridFromDb`); the share path lazy-fetches
 *    `genome_text` (`getPetGenomeText`).
 *  - `loci` / `loci_layout`: about 1.5 KB per horse, read only by the gene
 *    readers through `readPetLoci`.
 *  - `tags`: vestigial — tags live in `pet_tags` and `enrichPet` overwrites
 *    the field from the junction.
 */
const NON_LIST_PET_COLUMNS = new Set(['genome_text', 'tags', 'loci', 'loci_layout']);

/** Explicit list-path projection: every pets column minus the heavy/vestigial ones. */
const LIST_PET_COLUMNS = ALL_PET_COLUMNS.filter((c) => !NON_LIST_PET_COLUMNS.has(c)).join(', ');

/**
 * Get all pets.
 */
export async function getAllPets(options?: {
  species?: string;
  limit?: number;
  offset?: number;
}): Promise<{ items: Pet[]; total: number }> {
  const db = getDb();
  const conditions: string[] = [];

  const bindParams: Record<string, unknown> = {};
  if (options?.species) {
    conditions.push('species = $species');
    bindParams.species = options.species;
  }

  const where = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';

  // Get total count
  const countRows = await db.select<{ cnt: number }[]>(`SELECT COUNT(*) as cnt FROM pets${where}`, bindParams);
  const total = countRows[0].cnt;

  // Get paginated results. Explicit column list (no genome blobs) — see
  // LIST_PET_COLUMNS / issue #254.
  let query = `SELECT ${LIST_PET_COLUMNS} FROM pets${where} ORDER BY sort_order, name`;
  const selectParams = { ...bindParams };
  if (options?.limit !== undefined) {
    query += ' LIMIT $limit OFFSET $offset';
    selectParams.limit = options.limit;
    selectParams.offset = options.offset ?? 0;
  }

  const rows = await db.select<Record<string, unknown>[]>(query, selectParams);
  const tagsMap = await loadTagsForPets(rows.map((r) => r.id as number));
  const items = rows.map((r) => enrichPet(r, tagsMap.get(r.id as number) ?? []));

  return { items, total };
}

/**
 * Get a single pet by ID.
 */
export async function getPet(petId: number): Promise<Pet | null> {
  const db = getDb();
  const rows = await db.select<Record<string, unknown>[]>('SELECT * FROM pets WHERE id = $id', { id: petId });
  if (rows.length === 0) return null;
  const tags = await loadTagsForPet(petId);
  return enrichPet(rows[0], tags);
}

/**
 * Record a content hash in imported_files so the auto-scanner won't
 * re-import the same file later (even if the pet is deleted). No-op
 * if the hash is already present.
 */
export async function recordImportedFile(contentHash: string, sourcePath?: string): Promise<void> {
  await getDb().execute(
    'INSERT OR IGNORE INTO imported_files (content_hash, source_path, imported_at) VALUES ($hash, $path, $ts)',
    { hash: contentHash, path: sourcePath ?? null, ts: now() },
  );
}

/**
 * True if this content_hash was imported before (the pet may since
 * have been deleted).
 */
export async function hasImportedFile(contentHash: string): Promise<boolean> {
  const rows = await getDb().select<{ one: number }[]>(
    'SELECT 1 AS one FROM imported_files WHERE content_hash = $hash LIMIT 1',
    { hash: contentHash },
  );
  return rows.length > 0;
}

/**
 * Of the given content hashes, return the subset already in the ledger, in a
 * single query — the batch counterpart to `hasImportedFile`, so callers
 * checking many hashes (e.g. the pending-import count) avoid N round-trips.
 */
export async function filterImportedHashes(contentHashes: readonly string[]): Promise<Set<string>> {
  if (contentHashes.length === 0) return new Set();
  const { placeholders, params } = buildInClauseParams(contentHashes, 'h');
  const rows = await getDb().select<{ content_hash: string }[]>(
    `SELECT content_hash FROM imported_files WHERE content_hash IN (${placeholders})`,
    params,
  );
  return new Set(rows.map((r) => r.content_hash));
}

export interface UploadPetOptions {
  /** Fallback when the genome file's Entity name is empty. */
  name?: string;
  /** Fallback when the structured-name parser doesn't extract a gender. */
  gender?: string;
  /** Fallback when the structured name gives no breed (the stable panel's Breed line). */
  breed?: string;
  /** Free-text note saved on the pet row. */
  notes?: string;
  /** Origin path stored in the imported_files ledger so the auto-scanner can attribute imports later. */
  sourcePath?: string;
  /**
   * Whether the animal goes into the player's stable. Defaults true, which
   * is right for a genome imported from the game's own reports folder.
   *
   * A community import passes false: the animal is in someone else's
   * stable, and `stabled` is also what the genetic study reads as
   * *checkable*. Set on the insert rather than patched afterwards so a
   * failed follow-up update cannot leave it wrongly claiming to be
   * verifiable against a game screen the player cannot open.
   */
  stabled?: boolean;
}

export interface UploadPetResult {
  status: 'success' | 'error';
  message: string;
  pet_id?: number;
  name?: string;
  /**
   * Discriminates fresh inserts from in-place writes to `genome_text`
   * on an existing row. `'backfilled'` covers two cases:
   *   1. legacy v13 rows that already had the matching `content_hash`
   *      but an empty `genome_text` column (filled from the re-imported
   *      file);
   *   2. corrupt rows whose stored `genome_text` doesn't hash to
   *      `content_hash` (replaced by the canonical text from the
   *      re-imported file — see the hash-drift branch in `uploadPet`).
   * Callers that track import counts should bucket `backfilled`
   * separately from `created` — see gameImport's AutoScanResult.
   */
  kind?: 'created' | 'backfilled' | 'captured';
}

/**
 * The breed a wild animal's selector genes name (see `breedFromSelectors`), read
 * against the species' gene template. `''` for a species without breeds.
 */
async function selectorBreed(entries: Array<[string, string]>, species: string): Promise<string> {
  const rows = await getDb().select<{ gene: string; breed: string | null }[]>(
    'SELECT gene, breed FROM genes WHERE animal_type = $animalType AND appearance = $appearance',
    { animalType: normalizeSpecies(species), appearance: 'Selector' },
  );
  const selectorBreeds = new Map(rows.filter((r) => r.breed).map((r) => [r.gene, r.breed as string]));
  return breedFromSelectors(entries, selectorBreeds);
}

/**
 * The captured animal's file replaces its wild entry (#367).
 *
 * Capture changes the file's `Entity` from the wild kind to the pet's name, so
 * its hash is new and it would import as a second animal. Its genes are the
 * same, which is how the wild row is found. The row keeps its id, notes, tags
 * and images, and takes the name, attributes and file of the captured animal.
 * Returns `null` when no wild row has these genes.
 */
async function captureWildPet(
  content: string,
  contentHash: string,
  genome: Genome,
  entries: Array<[string, string]>,
  options: Pick<UploadPetOptions, 'sourcePath' | 'name' | 'gender' | 'breed'>,
): Promise<UploadPetResult | null> {
  const db = getDb();
  const encoded = await encodeLoci(entries);
  const matches = await db.select<{ id: number; species: string; breed: string | null }[]>(
    'SELECT id, species, breed FROM pets WHERE wild = $wild AND loci = $loci AND loci_layout = $layout',
    { wild: 1, loci: encoded.loci, layout: encoded.layout },
  );
  const species = normalizeSpecies(genome.genome_type);
  const match = matches.find((row) => normalizeSpecies(row.species) === species);
  if (!match) return null;

  const petName = genome.name.trim() || options.name?.trim() || 'Unknown Pet';
  const parsed = parseStructuredPetName(petName, genome.genome_type);
  const attrValues = parsed?.attributes ?? getDefaultValues(genome.genome_type);
  // A name that does not give one keeps the breed the selectors gave the
  // wild row, else the one the caller read off the stable panel.
  const petBreed = parsed?.breed || match.breed || options.breed || '';
  const params: Record<string, unknown> = {
    id: Number(match.id),
    name: petName,
    breed: petBreed,
    breeder: genome.breeder,
    content_hash: contentHash,
    genome_text: content,
    wild: 0,
    stabled: 1,
    positive_genes: await countPositiveGenes(entries, genome.genome_type, petBreed),
    attributes_measured: parsed ? 1 : 0,
    updated_at: now(),
  };
  for (const key of ATTRIBUTE_KEYS) params[key] = attrValues[key] ?? 50;
  // The name's gender, else one the caller gave; with neither, the wild row's
  // stays — the sex set in the Capture tab, or the import default.
  const gender = parsed?.gender ?? options.gender;
  const genderClause = gender ? 'gender = $gender, ' : '';
  if (gender) params.gender = gender;

  const result = await db.execute(
    `UPDATE pets SET name = $name, ${genderClause}breed = $breed, breeder = $breeder,
       content_hash = $content_hash, genome_text = $genome_text, wild = $wild, stabled = $stabled, captured_at = $updated_at,
       positive_genes = $positive_genes, attributes_measured = $attributes_measured,
       ${ATTRIBUTE_KEYS.map((key) => `${key} = $${key}`).join(', ')}, updated_at = $updated_at
     WHERE id = $id`,
    params,
  );
  if ((result.rowsAffected ?? 0) === 0) return null;

  try {
    await recordImportedFile(contentHash, options.sourcePath);
  } catch (err) {
    console.warn('imported_files: failed to record after capture', err);
  }
  // The row is revised (name, attributes) and joins the stable under an id the
  // study and the baselines already knew as a wild animal.
  rosterRevision++;
  rosterAdditions++;
  return {
    status: 'success',
    kind: 'captured',
    message: `Captured: '${petName}' replaces its wild entry`,
    pet_id: Number(match.id),
    name: petName,
  };
}

/**
 * Upload and create a new pet from genome file content.
 */
export async function uploadPet(content: string, options: UploadPetOptions = {}): Promise<UploadPetResult> {
  // Default gender to 'Male' so an unstructured genome still gets a
  // sensible value — same convention as the manual upload UI.
  const { name = '', gender = 'Male', notes = '', sourcePath, stabled = true } = options;

  // Validate content
  if (!content.trim()) {
    return { status: 'error', message: 'File cannot be empty' };
  }

  if (!GENOME_FILE_MARKERS.some((marker) => content.includes(marker))) {
    return { status: 'error', message: 'Invalid genome file format' };
  }

  if (!isValidGenomeFile(content)) {
    return { status: 'error', message: 'Invalid genome file format' };
  }

  // Compute hash for duplicate detection
  const contentHash = await sha256Hex(content);

  // Check for duplicate. The genome_text column was added in migration v13;
  // a re-import of a legacy pet (which has the right content_hash but an
  // empty genome_text) is also the only way a user can fix their pet for
  // sharing, so we backfill from the file they just re-picked instead of
  // returning a flat "duplicate" error. Also covers the corrupt-row case:
  // if `existing.genome_text` is non-empty but doesn't hash to
  // `content_hash` (e.g. backup-restore mismatch, direct DB write), the
  // newly-uploaded file is the canonical copy and we backfill from it —
  // otherwise the user would be stuck on a `shareService.uploadPet`
  // "local row is corrupt" error with no path forward.
  const existing = await findPetByHash(contentHash);
  if (existing) {
    const existingHash = existing.genome_text ? await sha256Hex(existing.genome_text) : '';
    const needsBackfill = existingHash !== contentHash;
    if (needsBackfill) {
      const db = getDb();
      const updateResult = await db.execute('UPDATE pets SET genome_text = $text WHERE id = $id', {
        text: content,
        id: existing.id,
      });
      // TOCTOU: the row could have been deleted between `findPetByHash`
      // and this UPDATE. `rowsAffected === 0` is the signal.
      if ((updateResult.rowsAffected ?? 0) === 0) {
        return {
          status: 'error',
          message: `The matching pet was deleted before the backfill could complete — please try the import again.`,
        };
      }
      // A backfilled genome can make an animal studyable that was not, so
      // anything caching a study result has to re-solve.
      rosterRevision++;
      genomeRevision++;
      // Record the ledger entry so the auto-scanner skips this file on
      // future passes — without it the next scan would re-pick the same
      // file, hit the now-NOT-EMPTY genome_text branch below, and report
      // a duplicate failure.
      try {
        await recordImportedFile(contentHash, sourcePath);
      } catch (err) {
        console.warn('imported_files: failed to record after backfill', err);
      }
      return {
        status: 'success',
        kind: 'backfilled',
        message: existing.genome_text
          ? `Repaired the corrupt genome data for '${existing.name}'. It can now be shared to the community.`
          : `Filled the missing raw genome data for '${existing.name}'. It can now be shared to the community.`,
        pet_id: existing.id,
        name: existing.name,
      };
    }
    return {
      status: 'error',
      message: `This file has already been uploaded as '${existing.name}' on ${existing.created_at}`,
    };
  }

  // Parse the genome
  const genome = parseGenome(content);
  const entries = genomeEntries(genome);

  // Only the player's own import captures: a community animal with the same
  // genes is someone else's capture, and must not take over the wild row.
  const wild = wildEntity(content);
  if (!wild && stabled) {
    const captured = await captureWildPet(content, contentHash, genome, entries, {
      sourcePath,
      name: options.name,
      gender: options.gender,
      breed: options.breed,
    });
    if (captured) return captured;
  }

  // Determine pet name
  const petName = wild ? wildPetName(wild, new Date()) : genome.name.trim() || name.trim() || 'Unknown Pet';

  const parsed = parseStructuredPetName(petName, genome.genome_type);
  const defaults = getDefaultValues(genome.genome_type);

  const petGender = parsed?.gender ?? gender;
  const petBreed =
    parsed?.breed || (wild ? await selectorBreed(entries, genome.genome_type) : '') || options.breed || '';
  const attrValues = parsed?.attributes ?? defaults;

  const positiveGenes = await countPositiveGenes(entries, genome.genome_type, petBreed);
  const geneCounts = countLoci(entries);

  const db = getDb();
  const ts = now();

  const [{ next: nextOrder }] = await db.select<{ next: number }[]>(
    'SELECT IFNULL(MAX(sort_order), -1) + 1 AS next FROM pets',
  );

  // Atomic with the loci column: a half-written pet (row in `pets` but no
  // `loci`) would block retries via the
  // UNIQUE content_hash and skew gene-stats reads.
  const result = await withTransaction(async () => {
    const res = await db.execute(
      `INSERT INTO pets
       (name, species, gender, breed, breeder, content_hash, genome_text, notes,
        created_at, updated_at,
        intelligence, toughness, friendliness, ruggedness, enthusiasm, virility, ferocity, temperament, sort_order,
        starred, stabled, is_pet_quality, positive_genes, total_genes, known_genes, unknown_genes,
        attributes_measured, wild)
       VALUES ($name, $species, $gender, $breed, $breeder, $content_hash, $genome_text, $notes,
               $created_at, $updated_at,
               $intelligence, $toughness, $friendliness, $ruggedness, $enthusiasm, $virility, $ferocity, $temperament, $sort_order,
               $starred, $stabled, $is_pet_quality, $positive_genes, $total_genes, $known_genes, $unknown_genes,
               $attributes_measured, $wild)`,
      {
        name: petName,
        species: genome.genome_type,
        gender: petGender,
        breed: petBreed,
        breeder: genome.breeder,
        content_hash: contentHash,
        genome_text: content,
        notes: notes ?? '',
        created_at: ts,
        updated_at: ts,
        intelligence: attrValues.intelligence ?? 50,
        toughness: attrValues.toughness ?? 50,
        friendliness: attrValues.friendliness ?? 50,
        ruggedness: attrValues.ruggedness ?? 50,
        enthusiasm: attrValues.enthusiasm ?? 50,
        virility: attrValues.virility ?? 50,
        ferocity: attrValues.ferocity ?? 50,
        temperament: attrValues.temperament ?? 50,
        sort_order: nextOrder,
        starred: 0,
        // A wild animal is not in anyone's stable yet.
        stabled: stabled && !wild ? 1 : 0,
        is_pet_quality: 0,
        positive_genes: positiveGenes,
        total_genes: geneCounts.total,
        known_genes: geneCounts.known,
        unknown_genes: geneCounts.unknown,
        // `attrValues` came from the name above, or from `defaults` because
        // it did not parse — the answer is known here and nowhere later.
        attributes_measured: parsed ? 1 : 0,
        wild: wild ? 1 : 0,
      },
    );
    if (res.lastInsertId) {
      await writePetLoci(res.lastInsertId, entries);
    }
    return res;
  });

  // Recorded outside the upload tx — failure here mustn't roll back the
  // pet, and the table is only an auto-scanner skip-list. The try/catch
  // is load-bearing: an `await` here would propagate the ledger error to
  // the caller as a failed upload, even though the pet was already
  // committed. Worst case for a swallowed error is the next auto-scan
  // re-imports the file once and dedups via pets.content_hash.
  try {
    await recordImportedFile(contentHash, sourcePath);
  } catch (err) {
    console.warn('imported_files: failed to record after successful upload', err);
  }

  // No roster bump: a new animal only *adds* equations to the study, and a
  // memoised table that is merely short costs coverage rather than
  // correctness. See `rosterRevision` and `rosterAdditions`.
  rosterAdditions++;
  return {
    status: 'success',
    kind: 'created',
    message: 'Pet created successfully',
    pet_id: result.lastInsertId,
    name: petName,
  };
}

/** Columns that callers are allowed to update via updatePet(). */
const UPDATABLE_COLUMNS = new Set([
  'name',
  'gender',
  'breed',
  'notes',
  'sort_order',
  'intelligence',
  'toughness',
  'friendliness',
  'ruggedness',
  'enthusiasm',
  'virility',
  'ferocity',
  'temperament',
  'starred',
  'stabled',
  'is_pet_quality',
  'use_for_studies',
  // Settable by a caller that knows the provenance of the values it writes,
  // rather than leaving `updatePet` to infer it below.
  'attributes_measured',
]);

const BOOLEAN_COLUMNS = new Set(['starred', 'stabled', 'is_pet_quality', 'use_for_studies', 'attributes_measured']);

/**
 * Update a pet record.
 */
export async function updatePet(petId: number, updates: Record<string, unknown>): Promise<boolean> {
  const db = getDb();
  const setClauses: string[] = [];
  const params: Record<string, unknown> = {};

  // Extract tags for junction table handling
  const newTags = updates.tags as string[] | undefined;

  // Flatten nested `attributes` object into top-level fields
  const flat: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(updates)) {
    if (field === 'tags') continue;
    if (field === 'attributes' && typeof value === 'object' && value !== null) {
      Object.assign(flat, value);
    } else {
      flat[field] = value;
    }
  }

  // A wild animal is not in the stable until its captured file is imported.
  // Refused rather than dropped, so a marker toggle rolls back with this
  // reason instead of reporting the pet missing.
  if (flat.stabled && (await getPet(petId))?.wild) {
    throw new Error('A wild animal cannot be stabled. Capture it and import its file first.');
  }

  for (const [field, value] of Object.entries(flat)) {
    if (!UPDATABLE_COLUMNS.has(field)) continue;
    setClauses.push(`${field} = $${field}`);
    if (BOOLEAN_COLUMNS.has(field)) {
      params[field] = value ? 1 : 0;
    } else {
      params[field] = value;
    }
  }

  // A value the player typed in is a reading, whatever the name says (#526).
  //
  // Only inferred when the caller did not say: `importCommunityPet` writes
  // attributes it did not measure and passes its own verdict. And only ever
  // inferred true — clearing it would assert the values are the untouched
  // default, which after an edit they are not; `use_for_studies` is how a
  // record is withdrawn.
  if (flat.attributes_measured === undefined && ATTRIBUTE_KEYS.some((key) => flat[key] !== undefined)) {
    setClauses.push('attributes_measured = $attributes_measured');
    params.attributes_measured = 1;
  }

  // A breed change moves which breed-locked loci count, so the stored
  // positive_genes count is stale.
  if (flat.breed !== undefined) {
    const current = await getPet(petId);
    if (current) {
      const loci = (await loadPetLociFor(petId)) ?? new Map<string, string>();
      setClauses.push('positive_genes = $positive_genes');
      params.positive_genes = await countPositiveGenes(loci, current.species, (flat.breed as string) ?? '');
    }
  }

  let changed = false;
  // Tracks whether the target pet row actually exists at the time of
  // the UPDATE. The pets-table UPDATEs below all carry a `WHERE id = …`
  // clause that affects 0 rows for a deleted pet — capturing
  // `rowsAffected` is the only way to detect that, since `db.execute`
  // resolves successfully either way. Without this check `updatePet`
  // would return `true` for a vanished pet, and TOCTOU callers (e.g.
  // shareService's import flow) would surface a misleading "tagged"
  // success even though the tag write never landed.
  let petsRowsAffected = -1;

  if (setClauses.length > 0) {
    setClauses.push('updated_at = $updated_at');
    params.updated_at = now();
    params.w_id = petId;
    const result = await db.execute(`UPDATE pets SET ${setClauses.join(', ')} WHERE id = $w_id`, params);
    petsRowsAffected = result.rowsAffected ?? 0;
    changed = true;
  }

  if (newTags !== undefined) {
    // Probe the pet's existence via the updated_at bump BEFORE rewriting
    // tags. Production FK enforcement would catch an orphan-tags insert,
    // but the in-memory test adapter doesn't enforce FKs — a deleted
    // pet would otherwise get tag rows inserted with a dangling pet_id.
    if (petsRowsAffected === -1) {
      const result = await db.execute('UPDATE pets SET updated_at = $updated_at WHERE id = $w_id', {
        updated_at: now(),
        w_id: petId,
      });
      petsRowsAffected = result.rowsAffected ?? 0;
    }
    if (petsRowsAffected > 0) {
      await setTagsForPet(petId, newTags);
      changed = true;
    }
  }

  // 0 rows affected ⇒ no such pet ⇒ updatePet did not commit.
  if (petsRowsAffected === 0) return false;
  if (changed) rosterRevision++;
  return changed;
}

async function setTagsForPet(petId: number, tags: string[]): Promise<void> {
  const statements: TxStatement[] = [{ sql: 'DELETE FROM pet_tags WHERE pet_id = $pet_id', params: { pet_id: petId } }];
  for (const tag of tags) {
    const normalized = tag.trim().toLowerCase();
    if (normalized) {
      statements.push({
        sql: 'INSERT OR IGNORE INTO pet_tags (pet_id, tag) VALUES ($pet_id, $tag)',
        params: { pet_id: petId, tag: normalized },
      });
    }
  }
  await getDb().transaction(statements);
}

/**
 * Delete a pet.
 */
export async function deletePet(petId: number): Promise<boolean> {
  // Clean up image files before deleting the pet row
  const { deleteAllImagesForPet } = await import('./imageService.js');
  await deleteAllImagesForPet(petId);

  const db = getDb();
  // The in-memory test adapter doesn't honour the FK cascade — explicit
  // DELETE keeps test behaviour aligned with real SQLite.
  const result = await db.execute('DELETE FROM pets WHERE id = $id', { id: petId });
  const deleted = result.rowsAffected > 0;
  if (deleted) rosterRevision++;
  return deleted;
}

/**
 * Find a pet by content hash.
 */
export async function findPetByHash(contentHash: string): Promise<Pet | null> {
  const db = getDb();
  const rows = await db.select<Record<string, unknown>[]>('SELECT * FROM pets WHERE content_hash = $hash', {
    hash: contentHash,
  });
  if (rows.length === 0) return null;
  const tags = await loadTagsForPet(rows[0].id as number);
  return enrichPet(rows[0], tags);
}

/**
 * Slim variant of `findPetByHash` that only returns the `genome_text`
 * state of the matching row (or `null` if no pet has that hash). Used
 * by the auto-scan ledger-skip path to detect legacy v13 pets without
 * paying for `SELECT *` and the tag-junction join that `findPetByHash`
 * performs — that path runs once per already-imported file in a
 * scanned folder, so the cost difference is N×two-extra-queries vs
 * N×one-tiny-query.
 */
/**
 * Slim single-row `genome_text` lookup shared by the by-hash and by-id
 * fetchers. `whereColumn` and `bindName` are hardcoded identifiers from the
 * callers below (never user input). Defines the lookup contract once:
 * returns `''` for a legacy v13 row whose `genome_text` is NULL/empty, or
 * `null` when no row matches.
 */
async function selectGenomeText(whereColumn: string, bindName: string, value: string | number): Promise<string | null> {
  const db = getDb();
  const rows = await db.select<{ genome_text: string }[]>(
    `SELECT genome_text FROM pets WHERE ${whereColumn} = $${bindName} LIMIT 1`,
    { [bindName]: value },
  );
  return rows.length > 0 ? (rows[0].genome_text ?? '') : null;
}

export async function findPetGenomeTextByHash(contentHash: string): Promise<string | null> {
  return selectGenomeText('content_hash', 'hash', contentHash);
}

/**
 * Fetch just the `genome_text` for one pet by id. The list path
 * (`getAllPets`) omits the genome blobs (issue #254), so the share dialog
 * lazy-loads the raw text on demand from the `selectedPet`'s id rather than
 * paying for it on every list load. Returns `''` for legacy v13 rows that
 * never had raw text, or `null` if the id doesn't exist.
 */
export async function getPetGenomeText(petId: number): Promise<string | null> {
  return selectGenomeText('id', 'id', petId);
}

/**
 * Write a pet's `loci` column from its `gene id → genotype` entries, and
 * register the layout.
 * Atomic via `db.transaction`: the layout row and the pet row land together.
 */
async function writePetLoci(petId: number, entries: Iterable<readonly [string, string]>): Promise<void> {
  const encoded = await encodeLoci(entries);
  const statements: TxStatement[] = [
    {
      sql: 'INSERT OR REPLACE INTO locus_layouts (layout, ids) VALUES ($layout, $ids)',
      params: { layout: encoded.layout, ids: encoded.ids },
    },
    {
      sql: 'UPDATE pets SET loci = $loci, loci_layout = $layout WHERE id = $id',
      params: { loci: encoded.loci, layout: encoded.layout, id: petId },
    },
  ];
  await getDb().transaction(statements);
  layoutCache.set(encoded.layout, encoded.ids.split(','));
}

/**
 * Check if pets table has any data.
 */
export async function hasPets(): Promise<boolean> {
  const db = getDb();
  const rows = await db.select<{ cnt: number }[]>('SELECT COUNT(*) as cnt FROM pets');
  return rows[0].cnt > 0;
}

const POSITIVE_GENES_BACKFILL_KEY = 'pets.positive_genes_backfilled';

/**
 * Fill the `loci` column for any pet that does not have it yet. Runs at
 * startup off the critical path. Probe-style guard — a pet is in the work set
 * while its column is empty, so a backup restore (which does not carry the
 * column) self-heals.
 *
 * Returns `true` if any rows were written so the caller can decide
 * whether to refresh downstream stores.
 */
export async function backfillPetLociIfNeeded(): Promise<boolean> {
  type Pending = { id: number };
  const db = getDb();
  return runBatchBackfill<Pending, Pending>({
    label: 'loci backfill',
    batchSize: 8,
    // Ids only: each genome is read when its pet is filled, so a startup with
    // nothing to do reads no genome at all.
    loadWorkSet: async () => db.select<Pending[]>('SELECT id FROM pets WHERE loci = $empty', { empty: '' }),
    computeUpdate: (row) => row,
    applyBatch: async (updates) => {
      // One pet at a time, each failing on its own — one bad pet must not
      // abort the rest of the batch. The count is of pets actually written.
      let succeeded = 0;
      for (const u of updates) if (await ensurePetLociPopulated(u.id)) succeeded++;
      return succeeded;
    },
  });
}

/**
 * One-shot backfill that populates positive_genes for every pet using the
 * same logic applied at upload time. Flag-style guard — the work set is
 * *every* pet, too expensive to re-scan on every startup. Required because
 * the v9 migration only adds the column with a DEFAULT 0; the real count
 * depends on the JS-side gene-effects DB.
 */
export async function backfillPositiveGenesIfNeeded(): Promise<void> {
  type Row = { id: number; species: string; breed: string | null; loci?: Map<string, string> };
  type Update = { id: number; positive: number };
  const db = getDb();
  await runBatchBackfill<Row, Update>({
    label: 'positive_genes backfill',
    batchSize: 8,
    guard: async () => (await getSetting<boolean>(POSITIVE_GENES_BACKFILL_KEY)) ?? false,
    // Every pet's loci in one read, not one query per pet.
    loadWorkSet: async () => {
      const rows = await db.select<Row[]>('SELECT id, species, breed FROM pets');
      const loci = await loadPetLociMany(rows.map((row) => Number(row.id)));
      return rows.map((row) => ({ ...row, loci: loci.get(Number(row.id)) }));
    },
    computeUpdate: async (row) => {
      try {
        const positive = await countPositiveGenes(row.loci ?? new Map(), row.species, row.breed ?? '');
        return { id: row.id, positive };
      } catch (e) {
        console.warn(`positive_genes backfill: failed for pet ${row.id}`, e);
        return null;
      }
    },
    applyBatch: async (updates) => {
      await withTransaction(async () => {
        for (const u of updates) {
          await db.execute('UPDATE pets SET positive_genes = $pg WHERE id = $id', {
            pg: u.positive,
            id: u.id,
          });
        }
      });
      return updates.length;
    },
    markDone: () => setSetting(POSITIVE_GENES_BACKFILL_KEY, true),
  });
}

const IMPORTED_FILES_BACKFILL_KEY = 'pets.imported_files_backfilled';

/**
 * One-shot backfill: every existing pet's content_hash gets a row in
 * `imported_files` so the auto-scanner skips files that were already
 * imported manually before this feature existed. Without it, the very
 * first auto-scan after upgrade would treat all current pets as new
 * candidates and only spare them via the upload-time duplicate check.
 */
export async function backfillImportedFilesIfNeeded(): Promise<void> {
  const db = getDb();
  type Row = { content_hash: string };
  type Update = { hash: string };
  await runBatchBackfill<Row, Update>({
    label: 'imported_files backfill',
    batchSize: 64,
    guard: async () => (await getSetting<boolean>(IMPORTED_FILES_BACKFILL_KEY)) ?? false,
    loadWorkSet: () => db.select<Row[]>('SELECT content_hash FROM pets WHERE content_hash IS NOT NULL'),
    computeUpdate: (row) => ({ hash: row.content_hash }),
    applyBatch: async (updates) => {
      const ts = now();
      await withTransaction(async () => {
        for (const u of updates) {
          await db.execute(
            'INSERT OR IGNORE INTO imported_files (content_hash, source_path, imported_at) VALUES ($hash, $path, $ts)',
            { hash: u.hash, path: null, ts },
          );
        }
      });
      return updates.length;
    },
    markDone: () => setSetting(IMPORTED_FILES_BACKFILL_KEY, true),
  });
}

const GENE_COUNTS_BACKFILL_KEY = 'pets.gene_counts_backfilled';

/**
 * One-shot backfill that populates total_genes/known_genes/unknown_genes
 * for existing pets — the v11 migration only adds the columns with
 * DEFAULT 0. Flag-style guard — the work set is *every* pet, too expensive
 * to re-scan on every startup. Returns `true` if any rows were written so
 * the caller can refresh downstream stores.
 */
export async function backfillGeneCountsIfNeeded(): Promise<boolean> {
  type Row = {
    id: number;
    total_genes: number;
    known_genes: number;
    unknown_genes: number;
    loci?: Map<string, string>;
  };
  type Update = { id: number; counts: GeneCountSummary };
  const db = getDb();
  return runBatchBackfill<Row, Update>({
    label: 'gene_counts backfill',
    batchSize: 16,
    guard: async () => (await getSetting<boolean>(GENE_COUNTS_BACKFILL_KEY)) ?? false,
    // Every pet's loci in one read, not one query per pet.
    loadWorkSet: async () => {
      const rows = await db.select<Row[]>('SELECT id, total_genes, known_genes, unknown_genes FROM pets');
      const loci = await loadPetLociMany(rows.map((row) => Number(row.id)));
      return rows.map((row) => ({ ...row, loci: loci.get(Number(row.id)) }));
    },
    computeUpdate: (row) => {
      const counts = countLoci(row.loci ?? []);
      const cur = { total: row.total_genes ?? 0, known: row.known_genes ?? 0, unknown: row.unknown_genes ?? 0 };
      if (counts.total === cur.total && counts.known === cur.known && counts.unknown === cur.unknown) return null;
      return { id: row.id, counts };
    },
    applyBatch: async (updates) => {
      await withTransaction(async () => {
        for (const u of updates) {
          await db.execute('UPDATE pets SET total_genes = $t, known_genes = $k, unknown_genes = $u WHERE id = $id', {
            t: u.counts.total,
            k: u.counts.known,
            u: u.counts.unknown,
            id: u.id,
          });
        }
      });
      return updates.length;
    },
    markDone: () => setSetting(GENE_COUNTS_BACKFILL_KEY, true),
  });
}

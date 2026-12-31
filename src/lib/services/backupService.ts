/**
 * Backup service for Gorgonetics.
 * v2 format: zip archive with selective content (genes, pets, images).
 */

declare const __APP_VERSION__: string;

import JSZip from 'jszip';
import type {
  ExportOptions,
  ExportResult,
  GorgonExportMetadata,
  ImportOptions,
  ImportResult,
} from '#lib/types/index.js';
import { isTauri } from '#lib/utils/environment.js';
import { decodeLoci, encodeLoci, layoutId, storedGenomeEntries } from '#lib/utils/lociCodec.js';
import { decodeTargets, encodeTargets } from '#lib/utils/targetGenome.js';
import { now } from '#lib/utils/timestamp.js';
import { normalizeSpecies } from './configService.js';
import { getDb, type TxStatement } from './database.js';
import { refreshGeneTemplatesIfChanged } from './demoService.js';
import { pickExportSavePath, saveExportBinaryFile } from './fileService.js';
import { clearGeneEffectsCache } from './geneService.js';
import { CURRENT_SCHEMA_VERSION, derivedProvenance, getSchemaVersion } from './migrationService.js';
import { backfillPositiveGenesIfNeeded } from './petService.js';
import { resetSetting, TEMPLATE_BUNDLE_HASH_KEY } from './settingsService.js';
import { clearAttributeMagnitudesCache } from './studyService.js';

const EXPORT_FORMAT = 'gorgonetics-backup' as const;
const EXPORT_FORMAT_VERSION = 2;
const APP_VERSION = __APP_VERSION__;

function isSafeFilename(name: string): boolean {
  return !!name && !name.includes('/') && !name.includes('\\') && !name.includes('..') && name === name.trim();
}

const GENE_COLUMNS = [
  'animal_type',
  'chromosome',
  'gene',
  'effectDominant',
  'effectRecessive',
  'appearance',
  'breed',
  'notes',
  'created_at',
  'updated_at',
  // Template effects (migration v21), so a restore keeps track of which
  // effects are the user's edits. Older backups restore them as NULL.
  'template_dominant',
  'template_recessive',
];

const PET_COLUMNS = [
  'name',
  'species',
  'gender',
  'breed',
  'breeder',
  'content_hash',
  // Raw genome file text (migration v13) — restoring without this would
  // leave the imported pet stuck in legacy state and unable to share.
  'genome_text',
  // The genes (migration v19), with their layout in `locus_layouts.json`. The
  // only copy of the genome for a pet imported before v13, which has no text.
  'loci',
  'loci_layout',
  'notes',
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
  // Attribute provenance (migration v18). Without it every restored animal
  // reads as never measured and the study corpus comes back empty.
  'attributes_measured',
  // Study exclusion (migration v16). Without it a restore puts every animal
  // the player judged mis-recorded back into the study corpus.
  'use_for_studies',
  // Wild animals (migration v23). Without it a restored wild animal reads as
  // a stabled one and counts in every baseline.
  'wild',
  // Capture time (migration v24). Without it the Capture tab can show an
  // older wild row as the animal just analysed.
  'captured_at',
];

// --- Export ---

/** A text member of the archive, written inline (JSON files). */
interface ZipTextEntry {
  archive_path: string;
  contents: string;
}

/**
 * An image file streamed into the archive natively. `source_rel` is resolved
 * against the app data dir by the Rust `write_zip` command, which reads it
 * straight from disk — the bytes never enter the JS heap (issue #92).
 */
interface ZipFileEntry {
  archive_path: string;
  source_rel: string;
}

interface WriteZipResult {
  images_written: number;
  images_skipped: string[];
}

/**
 * Gather everything that goes into a backup archive.
 *
 * JSON members are collected as in-memory strings; image files are collected
 * as path pairs (source on disk -> path inside the archive) rather than bytes.
 * In Tauri, each referenced image is existence-checked (a cheap stat, not a
 * read) so the manifest only lists files that are actually present.
 */
async function gatherBackupContents(
  options: ExportOptions,
): Promise<{ textEntries: ZipTextEntry[]; fileEntries: ZipFileEntry[]; counts: ExportResult }> {
  const db = getDb();
  const schemaVersion = await getSchemaVersion();
  const textEntries: ZipTextEntry[] = [];
  const fileEntries: ZipFileEntry[] = [];
  let geneCount = 0;
  let petCount = 0;
  let imageCount = 0;

  if (options.includeGenes) {
    const genes = await db.select<Record<string, unknown>[]>(
      'SELECT * FROM genes ORDER BY animal_type, chromosome, gene',
    );
    textEntries.push({ archive_path: 'genes.json', contents: JSON.stringify(genes) });
    geneCount = genes.length;
  }

  if (options.includePets || options.includeImages) {
    const pets = await db.select<Record<string, unknown>[]>('SELECT * FROM pets ORDER BY name');
    const petsExport = pets.map((pet) => {
      const copy = { ...pet };
      delete copy.id;
      return copy;
    });
    if (options.includePets) {
      textEntries.push({ archive_path: 'pets.json', contents: JSON.stringify(petsExport) });
      const layouts = await db.select<{ layout: string; ids: string }[]>('SELECT layout, ids FROM locus_layouts');
      textEntries.push({ archive_path: 'locus_layouts.json', contents: JSON.stringify(layouts) });
      petCount = petsExport.length;

      // Export pet tags from junction table, keyed by content_hash for portability
      const tagRows = await db.select<{ content_hash: string; tag: string }[]>(
        'SELECT p.content_hash, pt.tag FROM pet_tags pt JOIN pets p ON pt.pet_id = p.id ORDER BY p.content_hash, pt.tag',
      );
      textEntries.push({ archive_path: 'pet_tags.json', contents: JSON.stringify(tagRows) });

      // What the game showed about each pet (looks, mutated genes, stable
      // panel), keyed by content_hash like the pets themselves.
      for (const t of PET_SIDE_TABLES) {
        const rows = await db.select<Record<string, unknown>[]>(`SELECT * FROM ${t.table}`);
        const picked = rows.map((r) => Object.fromEntries(t.columns.map((c) => [c, r[c] ?? null])));
        textEntries.push({ archive_path: `${t.table}.json`, contents: JSON.stringify(picked) });
      }

      const targets = await db.select<Record<string, unknown>[]>('SELECT * FROM target_genomes ORDER BY id');
      const pickedTargets = targets.map((r) => Object.fromEntries(TARGET_COLUMNS.map((c) => [c, r[c] ?? null])));
      textEntries.push({ archive_path: TARGETS_FILE, contents: JSON.stringify(pickedTargets) });
    }
  }

  if (options.includeImages) {
    const exportedImages: Record<string, unknown>[] = [];
    // Images can only be streamed from disk under Tauri; in the browser/test
    // fallback there is no filesystem to read, so the manifest stays empty
    // (matching the previous behaviour).
    if (isTauri()) {
      const imageRows = await db.select<Record<string, unknown>[]>(
        'SELECT pi.*, p.content_hash FROM pet_images pi JOIN pets p ON pi.pet_id = p.id ORDER BY pi.pet_id, pi.created_at',
      );
      const { exists, BaseDirectory } = await import('@tauri-apps/plugin-fs');
      const BATCH = 20;
      for (let i = 0; i < imageRows.length; i += BATCH) {
        const batch = imageRows.slice(i, i + BATCH);
        const checks = await Promise.all(
          batch.map(async (row) => ({
            row,
            present: await exists(`images/${row.pet_id}/${row.filename}`, { baseDir: BaseDirectory.AppData }),
          })),
        );
        for (const { row, present } of checks) {
          if (!present) continue;
          fileEntries.push({
            archive_path: `images/${row.content_hash}/${row.filename}`,
            source_rel: `images/${row.pet_id}/${row.filename}`,
          });
          exportedImages.push({
            content_hash: row.content_hash,
            filename: row.filename,
            original_name: row.original_name,
            caption: row.caption ?? '',
            tags: row.tags ?? '[]',
            created_at: row.created_at,
            sort_order: row.sort_order ?? 0,
          });
          imageCount++;
        }
      }
    }
    textEntries.push({ archive_path: 'images/pet_images.json', contents: JSON.stringify(exportedImages) });
  }

  const metadata: GorgonExportMetadata = {
    format: EXPORT_FORMAT,
    format_version: EXPORT_FORMAT_VERSION,
    schema_version: schemaVersion || CURRENT_SCHEMA_VERSION,
    app_version: APP_VERSION,
    exported_at: now(),
    contents: {
      genes: options.includeGenes,
      pets: options.includePets,
      images: options.includeImages,
    },
    record_counts: { genes: geneCount, pets: petCount, images: imageCount },
  };
  textEntries.push({ archive_path: 'metadata.json', contents: JSON.stringify(metadata, null, 2) });

  return {
    textEntries,
    fileEntries,
    counts: { saved: false, genes: geneCount, pets: petCount, images: imageCount },
  };
}

export async function exportDatabase(options: ExportOptions): Promise<ExportResult> {
  const { textEntries, fileEntries, counts } = await gatherBackupContents(options);
  const dateStr = now().split('T')[0];
  const filename = `gorgonetics-backup-${dateStr}.zip`;

  if (isTauri()) {
    // Native streaming path: Rust copies each image straight from disk into
    // the archive, so a large library never materialises in the JS heap.
    const outputPath = await pickExportSavePath(filename);
    if (!outputPath) return { ...counts, saved: false };
    const { invoke } = await import('@tauri-apps/api/core');
    const result = await invoke<WriteZipResult>('write_zip', { outputPath, textEntries, fileEntries });
    // Report what actually landed in the archive: a file that vanished between
    // the existence check and the write is dropped by Rust.
    return { ...counts, saved: true, images: result.images_written };
  }

  // Browser/test fallback: no native command, so build the (image-less)
  // archive in memory with JSZip.
  const zip = new JSZip();
  for (const entry of textEntries) zip.file(entry.archive_path, entry.contents);
  const zipData = await zip.generateAsync({ type: 'uint8array' });
  const saved = await saveExportBinaryFile(filename, zipData);
  return { ...counts, saved };
}

// --- Import ---

export interface LoadedBackup {
  zip: JSZip;
  metadata: GorgonExportMetadata;
}

function validateMetadata(metadata: GorgonExportMetadata): void {
  if (metadata.format !== EXPORT_FORMAT) throw new Error('Not a Gorgonetics backup file.');
  if (metadata.format_version > EXPORT_FORMAT_VERSION) {
    throw new Error(
      `This backup was created with a newer version of Gorgonetics (format v${metadata.format_version}). Please update the app.`,
    );
  }
  if (metadata.schema_version > CURRENT_SCHEMA_VERSION) {
    throw new Error(`This backup uses a newer database schema (v${metadata.schema_version}). Please update the app.`);
  }
}

export async function loadBackup(fileData: Uint8Array): Promise<LoadedBackup> {
  const zip = await JSZip.loadAsync(fileData);
  const metaFile = zip.file('metadata.json');
  if (!metaFile) throw new Error('Backup archive is missing metadata.json.');
  const metaJson = await metaFile.async('string');
  const metadata = JSON.parse(metaJson) as GorgonExportMetadata;
  validateMetadata(metadata);
  return { zip, metadata };
}

export async function inspectBackup(fileData: Uint8Array): Promise<GorgonExportMetadata> {
  return (await loadBackup(fileData)).metadata;
}

function isLoadedBackup(source: Uint8Array | LoadedBackup): source is LoadedBackup {
  return typeof source === 'object' && source !== null && 'zip' in source && 'metadata' in source;
}

export async function importDatabase(source: Uint8Array | LoadedBackup, options: ImportOptions): Promise<ImportResult> {
  const loaded = isLoadedBackup(source) ? source : await loadBackup(source);
  // Re-validate even for pre-loaded backups: the LoadedBackup shape is plain
  // data and a caller could construct one without going through loadBackup.
  validateMetadata(loaded.metadata);
  const result = await importFromZip(loaded.zip, options);
  // A backup from before schema v21 restores effects with no recorded
  // template, and one from an older release restores older template values.
  // Run the template refresh now, as on an upgrade: untouched effects take
  // the current bundled values and the user's edits are kept. Clearing the
  // stored bundle hash makes it run even though the bundle did not change.
  if (options.includeGenes) {
    await resetSetting(TEMPLATE_BUNDLE_HASH_KEY);
    await refreshGeneTemplatesIfChanged();
    // Each pet's stored "+ Genes" count depends on the effects. The startup
    // backfill that recomputes it has already run this session, so run it
    // now; the import dialog's reload then shows the corrected counts.
    await backfillPositiveGenesIfNeeded();
  }
  // The restore rewrote tables the session caches were derived from, without
  // going through the services that keep them in step. Without this the gene
  // effects, the study's magnitudes and its memoised run all keep describing
  // the database as it was before the import.
  if (options.includeGenes) clearGeneEffectsCache();
  if (options.includeGenes || options.includePets) clearAttributeMagnitudesCache();
  return result;
}

// SQLite's default SQLITE_MAX_VARIABLE_NUMBER is 999. Cap each multi-row
// INSERT under that, with a small safety margin so future column additions
// don't silently drift over the limit.
const MAX_SQL_VARS = 900;

type InsertConflictMode = 'fail' | 'replace' | 'ignore';

const INSERT_VERB: Record<InsertConflictMode, string> = {
  fail: 'INSERT INTO',
  replace: 'INSERT OR REPLACE INTO',
  ignore: 'INSERT OR IGNORE INTO',
};

/**
 * Build a list of multi-row INSERT statements for `rows`, chunked so that
 * each statement stays under SQLite's parameter limit. The caller submits
 * the resulting list via `db.transaction([...])` for real cross-statement
 * atomicity (the legacy BEGIN/COMMIT pair is a no-op on the Tauri adapter).
 */
function buildBatchInserts(
  table: string,
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
  conflict: InsertConflictMode = 'fail',
): TxStatement[] {
  if (rows.length === 0) return [];
  const verb = INSERT_VERB[conflict];
  const colList = columns.join(', ');
  const chunkSize = Math.max(1, Math.floor(MAX_SQL_VARS / Math.max(1, columns.length)));
  const out: TxStatement[] = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, j) => `(${columns.map((c) => `$${c}_${j}`).join(', ')})`).join(', ');
    const params: Record<string, unknown> = {};
    chunk.forEach((row, j) => {
      for (const col of columns) params[`${col}_${j}`] = row[col] ?? null;
    });
    out.push({ sql: `${verb} ${table} (${colList}) VALUES ${placeholders}`, params });
  }
  return out;
}

/**
 * The loci a restored pet gets. An archive written since v19 carries them with
 * their layout, and those are used as they are — once the layout's ids are
 * checked against its content address, since an archive is outside data and
 * a same-length but different id list would pin every allele on the wrong
 * gene. Otherwise, as for an older archive with only `genome_data` and
 * `genome_text`, the loci are encoded from those: the same result the v19
 * and v20 migrations would have produced.
 */
async function restoredLoci(
  pet: Record<string, unknown>,
  layouts: ReadonlyMap<string, string>,
): Promise<{ loci: string; layout: string; ids: string }> {
  const loci = typeof pet.loci === 'string' ? pet.loci : '';
  const layout = typeof pet.loci_layout === 'string' ? pet.loci_layout : '';
  const ids = layouts.get(layout);
  if (loci && ids && decodeLoci(ids.split(','), loci) && (await layoutId(ids)) === layout) return { loci, layout, ids };
  const entries = storedGenomeEntries(pet.genome_data, pet.genome_text);
  if (entries.length === 0) return { loci: '', layout: '', ids: '' };
  return encodeLoci(entries);
}

/**
 * Tables of what the game showed about a pet, keyed by content_hash, so they
 * restore onto the same genome whatever its new row id. Rows for a genome
 * the database does not hold are kept too: they attach when it is imported.
 */
const PET_SIDE_TABLES: ReadonlyArray<{ table: string; columns: readonly string[] }> = [
  {
    table: 'appearance_observations',
    columns: [
      'content_hash',
      'species',
      'breed_code',
      'params',
      'descriptor_key',
      'viewed_at',
      'status',
      'source',
      'gap_ms',
      'created_at',
    ],
  },
  { table: 'gene_mutations', columns: ['content_hash', 'genes', 'read_at'] },
  {
    table: 'stable_panel_reads',
    columns: ['content_hash', 'panel_name', 'father', 'mother', 'breeder', 'husbandry', 'attributes', 'read_at'],
  },
];

/**
 * Restore PET_SIDE_TABLES. A table missing from the archive (an older backup)
 * is left as it is, even on replace. Merge keeps what is already stored.
 */
async function importPetSideTables(zip: JSZip, options: ImportOptions): Promise<void> {
  const statements: TxStatement[] = [];
  for (const t of PET_SIDE_TABLES) {
    const file = zip.file(`${t.table}.json`);
    if (!file) continue;
    // A damaged table is skipped, like a malformed one: by now the pets and
    // tags are restored, and the images still have to be.
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.async('string'));
    } catch (err) {
      console.warn(`Backup import: skipped ${t.table}.json, which is not valid JSON:`, err);
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const rows = parsed.filter(
      (r): r is Record<string, unknown> => !!r && typeof r === 'object' && typeof r.content_hash === 'string',
    );
    if (options.mode === 'replace') statements.push({ sql: `DELETE FROM ${t.table}` });
    statements.push(...buildBatchInserts(t.table, t.columns, rows, 'ignore'));
  }
  if (statements.length > 0) await getDb().transaction(statements);
}

const TARGETS_FILE = 'target_genomes.json';
const TARGET_COLUMNS = ['species', 'name', 'breed', 'genes', 'is_active', 'created_at', 'updated_at'];

/**
 * Restore the saved target genomes, with the pets. As for PET_SIDE_TABLES, an
 * archive without the file (schema before v28) or with a damaged one leaves
 * the stored targets alone, and merge keeps what is already stored. A file
 * whose targets are all malformed counts as damaged.
 *
 * A target has no content hash, so merge knows it by its species and creation
 * time, which a rename or an edit does not change. A species keeps its active
 * target on merge; the archive's is active only where there is none.
 */
async function importTargetGenomes(zip: JSZip, options: ImportOptions): Promise<void> {
  const file = zip.file(TARGETS_FILE);
  if (!file) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.async('string'));
  } catch (err) {
    console.warn(`Backup import: skipped ${TARGETS_FILE}, which is not valid JSON:`, err);
    return;
  }
  if (!Array.isArray(parsed)) return;

  const db = getDb();
  const key = (r: Record<string, unknown>) => `${r.species}|${r.created_at}`;
  const stored =
    options.mode === 'merge'
      ? await db.select<Record<string, unknown>[]>('SELECT species, is_active, created_at FROM target_genomes')
      : [];
  const known = new Set(stored.map(key));
  const hasActive = new Set(stored.filter((r) => Number(r.is_active) === 1).map((r) => r.species));

  const rows: Record<string, unknown>[] = [];
  for (const r of parsed as unknown[]) {
    if (!r || typeof r !== 'object') continue;
    const raw = r as Record<string, unknown>;
    const species = typeof raw.species === 'string' ? normalizeSpecies(raw.species) : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const genes = decodeTargets(raw.genes);
    if (!species || !name || !genes) {
      console.warn('Backup import: skipped a malformed target genome');
      continue;
    }
    const createdAt = typeof raw.created_at === 'string' ? raw.created_at : now();
    const row: Record<string, unknown> = {
      species,
      name,
      breed: typeof raw.breed === 'string' && raw.breed ? raw.breed : null,
      genes: encodeTargets(genes),
      is_active: 0,
      created_at: createdAt,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : createdAt,
    };
    if (known.has(key(row))) continue;
    if (Number(raw.is_active) === 1 && !hasActive.has(species)) {
      row.is_active = 1;
      hasActive.add(species);
    }
    rows.push(row);
  }

  if (rows.length === 0 && parsed.length > 0) return;

  const statements: TxStatement[] = [];
  if (options.mode === 'replace') statements.push({ sql: 'DELETE FROM target_genomes' });
  statements.push(...buildBatchInserts('target_genomes', TARGET_COLUMNS, rows));
  if (statements.length > 0) await db.transaction(statements);
}

/** Shared gene/pet import logic used by both v1 and v2 paths. */
async function importGenesAndPets(
  genes: Record<string, unknown>[] | null,
  pets: Record<string, unknown>[] | null,
  layouts: ReadonlyMap<string, string>,
  options: ImportOptions,
): Promise<{ genes: number; pets: number; petsSkipped: number }> {
  const db = getDb();
  let genesImported = 0;
  let petsImported = 0;
  let petsSkipped = 0;

  let existingHashes: Set<string> | null = null;
  let sortOrderOffset = 0;
  if (options.mode === 'merge') {
    const rows = await db.select<{ content_hash: string }[]>('SELECT content_hash FROM pets');
    existingHashes = new Set(rows.map((r) => r.content_hash));
    const sortOrderRows = await db.select<{ sort_order: number }[]>('SELECT sort_order FROM pets');
    const maxSortOrder = sortOrderRows.reduce((max, row) => Math.max(max, row.sort_order ?? 0), -1);
    sortOrderOffset = maxSortOrder + 1;
  }

  // Build the entire write set ahead of time so it can run inside a single
  // db.transaction() — that's what gives real cross-statement atomicity on
  // the Tauri adapter (BEGIN/COMMIT through db.execute() are no-ops there).
  const statements: TxStatement[] = [];

  if (options.mode === 'replace') {
    if (options.includeGenes) statements.push({ sql: 'DELETE FROM genes' });
    if (options.includeImages) statements.push({ sql: 'DELETE FROM pet_images' });
    if (options.includePets) {
      statements.push({ sql: 'DELETE FROM pets' });
      // `imported_files` is keyed by content_hash and has no FK to
      // `pets` (migration v12 — it's a stand-alone auto-scan skip-list),
      // so cascading deletes don't touch it. Clearing it alongside
      // pets avoids resurrecting a stale ledger: a replace-restore from
      // an older backup that omits some previously-deleted pets would
      // otherwise leave their hashes in the ledger, and the next
      // auto-scan would silently skip those files without surfacing
      // why — the user loses the ability to re-import them.
      statements.push({ sql: 'DELETE FROM imported_files' });
    }
  }

  if (options.includeGenes && genes && genes.length > 0) {
    const geneRows = genes.map((g) => {
      const row: Record<string, unknown> = {};
      for (const col of GENE_COLUMNS) row[col] = g[col] ?? null;
      return row;
    });
    statements.push(...buildBatchInserts('genes', GENE_COLUMNS, geneRows, 'replace'));
    genesImported = genes.length;
  }

  if (options.includePets && pets) {
    const petRows: Record<string, unknown>[] = [];
    const restoredHashes: string[] = [];
    const usedLayouts = new Map<string, string>();
    for (const pet of pets) {
      if (existingHashes?.has(pet.content_hash as string)) {
        petsSkipped++;
        continue;
      }
      const loci = await restoredLoci(pet, layouts);
      if (loci.layout) usedLayouts.set(loci.layout, loci.ids);
      const row: Record<string, unknown> = {};
      for (const col of PET_COLUMNS) {
        if (col === 'loci') row[col] = loci.loci;
        else if (col === 'loci_layout') row[col] = loci.layout;
        else if (col === 'sort_order') row[col] = ((pet[col] as number) ?? 0) + sortOrderOffset;
        else if (col === 'stabled' || col === 'use_for_studies') row[col] = pet[col] ?? 1;
        else if (col === 'starred' || col === 'is_pet_quality' || col === 'wild') row[col] = pet[col] ?? 0;
        // Pre-v13 backups don't carry genome_text. The column is
        // NOT NULL DEFAULT '', and explicit-NULL inserts bypass the
        // default, so coerce a missing/null value to '' here. The pet
        // ends up in the same legacy-row state as a v12 import — the
        // user can backfill it later by re-picking the original file.
        else if (col === 'genome_text') row[col] = pet[col] ?? '';
        // Pre-v18 archives predate the column, and the v18 migration owns
        // what to do about that.
        else if (col === 'captured_at') row[col] = pet[col] ?? '';
        else if (col === 'attributes_measured') row[col] = pet[col] ?? (derivedProvenance(pet) ? 1 : 0);
        else row[col] = pet[col] ?? null;
      }
      petRows.push(row);
      if (typeof pet.content_hash === 'string') restoredHashes.push(pet.content_hash);
    }
    for (const [layout, ids] of usedLayouts) {
      statements.push({
        sql: 'INSERT OR REPLACE INTO locus_layouts (layout, ids) VALUES ($layout, $ids)',
        params: { layout, ids },
      });
    }
    statements.push(...buildBatchInserts('pets', PET_COLUMNS, petRows));
    petsImported = petRows.length;

    // Repopulate the `imported_files` ledger for each restored pet.
    // The one-shot `backfillImportedFilesIfNeeded` is guarded by a
    // `pets.imported_files_backfilled` setting and won't re-run after
    // a restore, so without this every restored genome file would look
    // unseen to the next auto-scan, hit petService's duplicate path,
    // and surface as a duplicate failure to the user. INSERT OR IGNORE
    // keeps merge mode safe (any pre-existing ledger entry is
    // preserved as-is — first-seen source_path is intentionally
    // immutable). The synthetic source_path 'backup-restore' flags
    // these rows for any future diagnostics that want to distinguish
    // restored-from-backup from genuine first-imports.
    const restoredAt = now();
    for (const hash of restoredHashes) {
      statements.push({
        sql: 'INSERT OR IGNORE INTO imported_files (content_hash, source_path, imported_at) VALUES ($hash, $path, $ts)',
        params: { hash, path: 'backup-restore', ts: restoredAt },
      });
    }
  }

  if (statements.length > 0) await db.transaction(statements);

  return { genes: genesImported, pets: petsImported, petsSkipped };
}

async function importFromZip(zip: JSZip, options: ImportOptions): Promise<ImportResult> {
  // Extract data from zip
  let genes: Record<string, unknown>[] | null = null;
  let pets: Record<string, unknown>[] | null = null;

  if (options.includeGenes) {
    const genesFile = zip.file('genes.json');
    if (genesFile) genes = JSON.parse(await genesFile.async('string'));
  }

  const layouts = new Map<string, string>();
  if (options.includePets) {
    const petsFile = zip.file('pets.json');
    if (petsFile) pets = JSON.parse(await petsFile.async('string'));
    // Written since v19; an archive without it has its genes in `genome_data`.
    const layoutsFile = zip.file('locus_layouts.json');
    if (layoutsFile) {
      for (const row of JSON.parse(await layoutsFile.async('string')) as Array<Record<string, unknown>>) {
        if (typeof row.layout === 'string' && typeof row.ids === 'string') layouts.set(row.layout, row.ids);
      }
    }
  }

  const result = await importGenesAndPets(genes, pets, layouts, options);

  // Build pet hash-to-id map (shared by tag and image import)
  const db = getDb();
  const allPets = await db.select<{ id: number; content_hash: string }[]>('SELECT id, content_hash FROM pets');
  const hashToId = new Map(allPets.map((p) => [p.content_hash, p.id]));

  // Import pet tags into junction table — same atomicity story: build the
  // statement list and submit via db.transaction() so a partial failure
  // doesn't leave half the tags written.
  if (options.includePets) {
    const tagStatements: TxStatement[] = [];
    if (options.mode === 'replace') {
      tagStatements.push({ sql: 'DELETE FROM pet_tags' });
    }

    const tagInserts: Record<string, unknown>[] = [];
    const petTagsFile = zip.file('pet_tags.json');
    if (petTagsFile) {
      // New format: pet_tags.json with { content_hash, tag } rows
      const tagRows = JSON.parse(await petTagsFile.async('string')) as unknown[];
      for (const row of tagRows) {
        if (!row || typeof row !== 'object') continue;
        const record = row as Record<string, unknown>;
        if (typeof record.content_hash !== 'string' || typeof record.tag !== 'string') continue;
        const normalized = record.tag.trim().toLowerCase();
        if (!normalized) continue;
        const petId = hashToId.get(record.content_hash);
        if (petId) tagInserts.push({ pet_id: petId, tag: normalized });
      }
    } else if (pets) {
      // Backward compat: v6 backups with tags as JSON array on each pet
      for (const pet of pets) {
        const petId = hashToId.get(pet.content_hash as string);
        if (!petId) continue;
        let tags: unknown[] = [];
        if (Array.isArray(pet.tags)) tags = pet.tags;
        else if (typeof pet.tags === 'string') {
          try {
            const parsed = JSON.parse(pet.tags);
            if (Array.isArray(parsed)) tags = parsed;
          } catch {
            /* skip */
          }
        }
        for (const tag of tags) {
          if (typeof tag === 'string' && tag.trim()) {
            tagInserts.push({ pet_id: petId, tag: tag.trim().toLowerCase() });
          }
        }
      }
    }
    if (tagInserts.length > 0) {
      tagStatements.push(...buildBatchInserts('pet_tags', ['pet_id', 'tag'], tagInserts, 'ignore'));
    }
    if (tagStatements.length > 0) await db.transaction(tagStatements);
    await importPetSideTables(zip, options);
    await importTargetGenomes(zip, options);
  }

  let imagesImported = 0;
  let imagesSkipped = 0;

  // Import images (after transaction so pet IDs are available)
  if (options.includeImages) {
    const petImagesFile = zip.file('images/pet_images.json');
    if (petImagesFile && isTauri()) {
      const { writeFile, mkdir, BaseDirectory } = await import('@tauri-apps/plugin-fs');

      const imageRecords = JSON.parse(await petImagesFile.async('string')) as Record<string, unknown>[];

      // Pre-fetch existing images for merge dedup
      let existingImageKeys: Set<string> | null = null;
      if (options.mode === 'merge') {
        const rows = await db.select<{ pet_id: number; filename: string }[]>('SELECT pet_id, filename FROM pet_images');
        existingImageKeys = new Set(rows.map((r) => `${r.pet_id}:${r.filename}`));
      }

      // Filter to importable records and pre-create directories
      const toImport: {
        record: Record<string, unknown>;
        petId: number;
        filename: string;
        zipEntry: JSZip.JSZipObject;
      }[] = [];
      const dirsCreated = new Set<number>();

      for (const record of imageRecords) {
        const contentHash = record.content_hash as string;
        const petId = hashToId.get(contentHash);
        if (!petId) {
          imagesSkipped++;
          continue;
        }

        const filename = record.filename as string;
        if (!isSafeFilename(filename)) {
          imagesSkipped++;
          continue;
        }

        const zipEntry = zip.file(`images/${contentHash}/${filename}`);
        if (!zipEntry) {
          imagesSkipped++;
          continue;
        }

        if (existingImageKeys?.has(`${petId}:${filename}`)) {
          imagesSkipped++;
          continue;
        }

        toImport.push({ record, petId, filename, zipEntry });
        dirsCreated.add(petId);
      }

      // Create all needed directories in parallel
      await Promise.all(
        [...dirsCreated].map((petId) => mkdir(`images/${petId}`, { baseDir: BaseDirectory.AppData, recursive: true })),
      );

      // Write files in parallel batches, then insert DB records sequentially
      const BATCH = 10;
      for (let i = 0; i < toImport.length; i += BATCH) {
        const batch = toImport.slice(i, i + BATCH);

        // Parallel: extract from zip + write to disk
        await Promise.all(
          batch.map(async ({ petId, filename, zipEntry }) => {
            const data = await zipEntry.async('uint8array');
            await writeFile(`images/${petId}/${filename}`, data, { baseDir: BaseDirectory.AppData });
          }),
        );

        // Sequential: DB inserts (lightweight, keeps data consistent)
        for (const { record, petId, filename } of batch) {
          await db.execute(
            `INSERT INTO pet_images (pet_id, filename, original_name, caption, tags, created_at, sort_order)
             VALUES ($pet_id, $filename, $original_name, $caption, $tags, $created_at, $sort_order)`,
            {
              pet_id: petId,
              filename,
              original_name: record.original_name ?? filename,
              caption: record.caption ?? '',
              tags: typeof record.tags === 'string' ? record.tags : JSON.stringify(record.tags ?? []),
              created_at: record.created_at ?? now(),
              sort_order: record.sort_order ?? 0,
            },
          );
          imagesImported++;
        }
      }
    }
  }

  return { ...result, images: imagesImported, imagesSkipped };
}

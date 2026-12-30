/**
 * Database migration service for Gorgonetics.
 * Tracks schema version via SQLite PRAGMA user_version.
 * Runs pending migrations on startup.
 */

import { encodeLoci, storedGenomeEntries } from '#lib/utils/lociCodec.js';
import { ATTRIBUTE_KEYS, carriesReadings } from '#lib/utils/sharedPet.js';
import { wildEntity, wildPetName } from '#lib/utils/wildPet.js';
import { buildInClauseParams, getDb, type TxStatement } from './database.js';
import { parseStructuredPetName } from './nameParser.js';

interface Migration {
  version: number;
  description: string;
  up: () => Promise<void>;
  /** Frees enough space that the file should be compacted once the run ends. */
  vacuumAfter?: boolean;
}

/**
 * `attributes_measured` for a pet row that predates the column.
 *
 * Either proof will do. A name that parses *and whose values the row holds*
 * is an animal whose values came from that name. Parsing alone is not enough:
 * a species can gain a name rule after its animals were imported (beewasps
 * did), and those rows kept the defaults under a name that now parses. A
 * value off the default is a measurement whatever the name says — including
 * the ones the old gate was wrong about, hand-corrected in the editor under a
 * name it could not read.
 *
 * Exported because a restore has to reach the same verdict as an upgrade: a
 * pre-v18 archive carries no column either, and the two paths disagreeing
 * would mean the same database had a different corpus depending on how it
 * got here.
 */
export function derivedProvenance(row: Record<string, unknown>): boolean {
  if (carriesReadings(row)) return true;
  const parsed = parseStructuredPetName(String(row.name ?? ''), String(row.species ?? ''));
  return parsed !== null && Object.entries(parsed.attributes).every(([key, value]) => row[key] === value);
}

/**
 * Ordered list of migrations.
 * v1 is the baseline (genes + pets tables created by initDatabase).
 */
const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: 'Baseline schema: genes + pets tables',
    up: async () => {
      // No-op: tables are created by initDatabase()
    },
  },
  {
    version: 2,
    description: 'Add settings table for user preferences',
    up: async () => {
      const db = getDb();
      await db.execute(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT
        )
      `);
    },
  },
  {
    version: 3,
    description: 'Add pet_images table for pet screenshots',
    up: async () => {
      const db = getDb();
      await db.execute(`
        CREATE TABLE IF NOT EXISTS pet_images (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pet_id INTEGER NOT NULL,
          filename TEXT NOT NULL,
          original_name TEXT NOT NULL,
          caption TEXT DEFAULT '',
          tags TEXT DEFAULT '[]',
          created_at TEXT NOT NULL,
          FOREIGN KEY (pet_id) REFERENCES pets(id) ON DELETE CASCADE
        )
      `);
    },
  },
  {
    version: 4,
    description: 'Add sort_order column to pets for drag-and-drop reordering',
    up: async () => {
      const db = getDb();
      await db.execute('ALTER TABLE pets ADD COLUMN sort_order INTEGER DEFAULT 0');
    },
  },
  {
    version: 5,
    description: 'Add sort_order column and pet_id index to pet_images',
    up: async () => {
      const db = getDb();
      await db.execute('ALTER TABLE pet_images ADD COLUMN sort_order INTEGER DEFAULT 0');
      await db.execute('CREATE INDEX IF NOT EXISTS idx_pet_images_pet_id ON pet_images(pet_id)');
    },
  },
  {
    version: 6,
    description: 'Add tags column to pets for user-defined labels',
    up: async () => {
      const db = getDb();
      await db.execute("ALTER TABLE pets ADD COLUMN tags TEXT DEFAULT '[]'");
    },
  },
  {
    version: 7,
    description: 'Migrate pet tags from JSON column to junction table',
    up: async () => {
      const db = getDb();
      await db.execute(`
        CREATE TABLE IF NOT EXISTS pet_tags (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          pet_id INTEGER NOT NULL,
          tag TEXT NOT NULL,
          UNIQUE(pet_id, tag),
          FOREIGN KEY (pet_id) REFERENCES pets(id) ON DELETE CASCADE
        )
      `);
      await db.execute('CREATE INDEX IF NOT EXISTS idx_pet_tags_tag ON pet_tags(tag)');
      await db.execute('CREATE INDEX IF NOT EXISTS idx_pet_tags_pet_id ON pet_tags(pet_id)');

      // Migrate existing JSON tags into junction table
      const rows = await db.select<{ id: number; tags: string }[]>(
        "SELECT id, tags FROM pets WHERE tags IS NOT NULL AND tags != '[]'",
      );
      for (const row of rows) {
        try {
          const tags = JSON.parse(row.tags);
          if (Array.isArray(tags)) {
            for (const tag of tags) {
              if (typeof tag === 'string' && tag.trim()) {
                await db.execute('INSERT OR IGNORE INTO pet_tags (pet_id, tag) VALUES ($pet_id, $tag)', {
                  pet_id: row.id,
                  tag: tag.trim().toLowerCase(),
                });
              }
            }
          }
        } catch {
          // Skip rows with invalid JSON
        }
      }
    },
  },
  {
    version: 8,
    description: 'Add starred, stabled, is_pet_quality flags to pets',
    up: async () => {
      const db = getDb();
      await db.execute('ALTER TABLE pets ADD COLUMN starred INTEGER NOT NULL DEFAULT 0');
      await db.execute('ALTER TABLE pets ADD COLUMN stabled INTEGER NOT NULL DEFAULT 1');
      await db.execute('ALTER TABLE pets ADD COLUMN is_pet_quality INTEGER NOT NULL DEFAULT 0');
      // Existing rows default to stabled=1 via column DEFAULT — the default view
      // would otherwise be empty for users upgrading with a populated database.
    },
  },
  {
    version: 9,
    description: 'Add positive_genes column to pets (backfilled in JS after migrations run)',
    up: async () => {
      const db = getDb();
      await db.execute('ALTER TABLE pets ADD COLUMN positive_genes INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 10,
    description: 'Add parsed-effect columns to genes + pet_genes table for fast SQL-side stats',
    up: async () => {
      const db = getDb();
      // Pre-parsed attribute + sign per effect direction. NULL means the
      // effect doesn't target a real attribute (appearance, potential,
      // no-effect sentinels).
      await db.execute('ALTER TABLE genes ADD COLUMN dominant_attribute TEXT');
      await db.execute('ALTER TABLE genes ADD COLUMN dominant_sign TEXT');
      await db.execute('ALTER TABLE genes ADD COLUMN recessive_attribute TEXT');
      await db.execute('ALTER TABLE genes ADD COLUMN recessive_sign TEXT');

      await db.execute(`
        CREATE TABLE IF NOT EXISTS pet_genes (
          pet_id    INTEGER NOT NULL,
          gene_id   TEXT    NOT NULL,
          gene_type TEXT    NOT NULL,
          PRIMARY KEY (pet_id, gene_id),
          FOREIGN KEY (pet_id) REFERENCES pets(id) ON DELETE CASCADE
        )
      `);
      await db.execute('CREATE INDEX IF NOT EXISTS idx_pet_genes_pet ON pet_genes(pet_id)');
      await db.execute('CREATE INDEX IF NOT EXISTS idx_pet_genes_lookup ON pet_genes(gene_id, gene_type)');
    },
  },
  {
    version: 11,
    description: 'Add total_genes/known_genes/unknown_genes columns to pets (backfilled in JS)',
    up: async () => {
      const db = getDb();
      await db.execute('ALTER TABLE pets ADD COLUMN total_genes INTEGER NOT NULL DEFAULT 0');
      await db.execute('ALTER TABLE pets ADD COLUMN known_genes INTEGER NOT NULL DEFAULT 0');
      await db.execute('ALTER TABLE pets ADD COLUMN unknown_genes INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 12,
    description: 'Add imported_files table to skip already-seen files on auto-scan',
    up: async () => {
      const db = getDb();
      // Tracks every genome file ever ingested by content_hash. Survives
      // pet deletion so the auto-scanner doesn't re-import a file the
      // user already chose to discard.
      await db.execute(`
        CREATE TABLE IF NOT EXISTS imported_files (
          content_hash TEXT PRIMARY KEY,
          source_path TEXT,
          imported_at TEXT NOT NULL
        )
      `);
    },
  },
  {
    version: 13,
    description: 'Add genome_text column to pets — raw genome file text needed for community sharing',
    up: async () => {
      // The pre-existing genome_data column stores the JSON-stringified
      // parsed Genome (lossy w.r.t. the original whitespace/line-endings),
      // so its SHA-256 does not equal pets.content_hash. The community
      // share path needs to upload the original raw text whose hash IS
      // content_hash. Going forward, petService.uploadPet writes the raw
      // text here; legacy rows have genome_text='' and their Share button
      // is disabled until the user re-imports the file.
      const db = getDb();
      await db.execute("ALTER TABLE pets ADD COLUMN genome_text TEXT NOT NULL DEFAULT ''");
    },
  },
  {
    version: 14,
    description: 'Add study_corpus — community genomes cached for the genetic study, kept out of pets',
    up: async () => {
      // The study learns from animals; the roster holds animals the player
      // owns. Community entries are evidence, not property, so they get
      // their own table rather than being imported: My Pets and the
      // breeding pool stay exactly as the player left them.
      //
      // The genome is stored as raw text, not projected into per-locus rows
      // the way `pet_genes` is. A few hundred community animals would be
      // most of a million rows, and the study parses the whole corpus in
      // one pass anyway — the projection would cost far more than it saves.
      //
      // `content_hash` is the primary key, so re-fetching an entry the
      // cache already holds replaces it rather than duplicating, and a
      // community entry the player also owns locally can be recognised and
      // dropped (counting one animal twice would invent a disagreement
      // between it and itself).
      const db = getDb();
      await db.execute(`
        CREATE TABLE IF NOT EXISTS study_corpus (
          content_hash TEXT PRIMARY KEY,
          species      TEXT NOT NULL,
          breed        TEXT NOT NULL,
          name         TEXT NOT NULL,
          attributes   TEXT NOT NULL,
          genome_text  TEXT NOT NULL,
          fetched_at   TEXT NOT NULL
        )
      `);
      await db.execute('CREATE INDEX IF NOT EXISTS idx_study_corpus_species ON study_corpus(species)');
    },
  },
  {
    version: 15,
    description: 'Add gene_confirmations — slots the player has checked in game and found correct',
    up: async () => {
      // The study can say a gene's declared effect is disputed, but not who
      // is wrong: the hand-entered table, or an animal's recorded
      // attributes. Only the player can settle that, by looking in the game.
      // Before this there was nowhere to put the answer, so the same handful
      // of genes were re-recommended after every trip — and the commoner
      // outcome, "the table was right", was the one the app could not record
      // at all.
      //
      // `attribute` and `sign` are stored, not just the slot, because a
      // confirmation is about a specific claim. If the gene is later edited
      // in Reference to declare something else, what was confirmed no longer
      // matches what is declared, and the confirmation is stale rather than
      // wrong — see `liveGeneConfirmations`.
      const db = getDb();
      await db.execute(`
        CREATE TABLE IF NOT EXISTS gene_confirmations (
          species      TEXT NOT NULL,
          gene         TEXT NOT NULL,
          expression   TEXT NOT NULL,
          attribute    TEXT NOT NULL,
          sign         INTEGER NOT NULL,
          confirmed_at TEXT NOT NULL,
          PRIMARY KEY (species, gene, expression)
        )
      `);
    },
  },
  {
    version: 16,
    description: 'Add use_for_studies to pets and study_corpus — exclude a mis-recorded animal from inference',
    up: async () => {
      // A failed prediction names two animals and the model forbids
      // disagreement, so one of them is wrong. On the live corpus twelve
      // animals out of 457 accounted for every failure, each producing a
      // constant offset across every equation it appeared in — the
      // fingerprint of one mis-typed attribute.
      //
      // A per-animal flag rather than a list of exclusions elsewhere: "do I
      // learn from this animal" is a property of the animal, it belongs
      // beside `stabled` and `starred`, and it stays visible and reversible
      // where the player already looks. Default on, so nothing changes for
      // an untouched database.
      //
      // Both tables, because the study learns from both, and 95% of the bad
      // records are community animals the player cannot re-read — excluding
      // is the only action available for them.
      const db = getDb();
      await db.execute('ALTER TABLE pets ADD COLUMN use_for_studies INTEGER NOT NULL DEFAULT 1');
      await db.execute('ALTER TABLE study_corpus ADD COLUMN use_for_studies INTEGER NOT NULL DEFAULT 1');
    },
  },
  {
    version: 17,
    description: 'Add study_magnitudes — the solved effect sizes, so a session need not re-derive them',
    up: async () => {
      // Solving is quadratic in corpus size and every session paid for it
      // again: the first open of the Breed tab ranked in counts while it ran.
      // The result is a pure function of the corpus, the gene declarations
      // and the player's confirmations, so it can be cached — `fingerprint`
      // is what makes that safe, and a mismatch re-solves rather than serving
      // a stale table.
      //
      // Only the magnitudes, not the whole study run. They are what every
      // breeding score reads, their shape is small and stable, and a cached
      // run would need invalidating every time a field is added to it.
      const db = getDb();
      await db.execute(`
        CREATE TABLE IF NOT EXISTS study_magnitudes (
          species     TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          points      TEXT NOT NULL,
          coverage    TEXT NOT NULL,
          computed_at TEXT NOT NULL
        )
      `);
    },
  },
  {
    version: 18,
    description: 'Add attributes_measured to pets — record attribute provenance instead of re-reading it off the name',
    up: async () => {
      // Eligibility used to re-derive at study time what was decided at
      // import, by parsing the animal's *current* name — see
      // `Pet.attributes_measured` for what the column holds and #526 for
      // what re-deriving it from an editable field cost.
      //
      // Backfilled by `derivedProvenance`, so every animal the old gate
      // admitted is still in the corpus and the ones it was wrong about —
      // hand-corrected under a name that never parsed — join it.
      const db = getDb();
      await db.execute('ALTER TABLE pets ADD COLUMN attributes_measured INTEGER NOT NULL DEFAULT 0');
      const rows = await db.select<Array<Record<string, unknown>>>(
        `SELECT id, name, species, ${ATTRIBUTE_KEYS.join(', ')} FROM pets`,
      );
      const measured = rows.filter(derivedProvenance);
      // Chunked: a roster can outgrow SQLite's 999-parameter ceiling, and one
      // statement per animal would be hundreds of round trips.
      const chunk = 500;
      for (let i = 0; i < measured.length; i += chunk) {
        const { placeholders, params } = buildInClauseParams(
          measured.slice(i, i + chunk).map((row) => Number(row.id)),
          'id',
        );
        await db.execute(`UPDATE pets SET attributes_measured = $measured WHERE id IN (${placeholders})`, {
          measured: 1,
          ...params,
        });
      }
    },
  },
  {
    version: 19,
    description: "Store each pet's loci in one column and drop pet_genes (#554)",
    vacuumAfter: true,
    up: async () => {
      // `pet_genes` held one row per locus — about 1,576 per horse, 757k on a
      // 492-pet stable, and 49 MB with its indexes. Every reader rebuilt a
      // per-pet map from those rows, so one encoded string per pet serves them
      // all; see `lociCodec`.
      //
      // All-or-nothing. Everything is read and encoded first, which changes
      // nothing; then one transaction adds the columns, fills them, drops the
      // table and advances `user_version`. SQLite applies DDL and the version
      // inside the transaction, so an interrupted run leaves a plain v18
      // database that the next launch migrates again, not a half-applied one
      // that fails on a duplicate `ADD COLUMN`.
      const db = getDb();

      // Converted from the rows themselves, not re-parsed from `genome_data`,
      // so every reader sees exactly the loci it saw before. A pet with no
      // rows keeps an empty column; the startup backfill fills it.
      const pets = await db.select<{ id: number }[]>('SELECT id FROM pets');
      const layouts = new Map<string, string>();
      const updates: TxStatement[] = [];
      const chunk = 50;
      for (let i = 0; i < pets.length; i += chunk) {
        const { placeholders, params } = buildInClauseParams(
          pets.slice(i, i + chunk).map((p) => Number(p.id)),
          'pet',
        );
        const rows = await db.select<{ pet_id: number; gene_id: string; gene_type: string }[]>(
          `SELECT pet_id, gene_id, gene_type FROM pet_genes WHERE pet_id IN (${placeholders})`,
          params,
        );
        const byPet = new Map<number, Array<[string, string]>>();
        for (const row of rows) {
          const id = Number(row.pet_id);
          const list = byPet.get(id);
          if (list) list.push([row.gene_id, row.gene_type]);
          else byPet.set(id, [[row.gene_id, row.gene_type]]);
        }
        for (const [id, entries] of byPet) {
          const encoded = await encodeLoci(entries);
          layouts.set(encoded.layout, encoded.ids);
          updates.push({
            sql: 'UPDATE pets SET loci = $loci, loci_layout = $layout WHERE id = $id',
            params: { loci: encoded.loci, layout: encoded.layout, id },
          });
        }
      }

      await db.transaction([
        { sql: "ALTER TABLE pets ADD COLUMN loci TEXT NOT NULL DEFAULT ''" },
        { sql: "ALTER TABLE pets ADD COLUMN loci_layout TEXT NOT NULL DEFAULT ''" },
        { sql: 'CREATE TABLE IF NOT EXISTS locus_layouts (layout TEXT PRIMARY KEY, ids TEXT NOT NULL)' },
        ...[...layouts].map(([layout, ids]) => ({
          sql: 'INSERT OR REPLACE INTO locus_layouts (layout, ids) VALUES ($layout, $ids)',
          params: { layout, ids },
        })),
        ...updates,
        { sql: 'DROP INDEX IF EXISTS idx_pet_genes_pet' },
        { sql: 'DROP INDEX IF EXISTS idx_pet_genes_lookup' },
        { sql: 'DROP TABLE IF EXISTS pet_genes' },
        { sql: 'PRAGMA user_version = 19' },
      ]);
    },
  },
  {
    version: 20,
    description: 'Drop pets.genome_data; genes live in loci, the file in genome_text (#556)',
    vacuumAfter: true,
    up: async () => {
      // `genome_data` was the parsed genome as JSON — about 178 KB per horse,
      // 87.5 MB of a 92 MB database. Its genes are in `loci` since v19 and the
      // file it was parsed from is in `genome_text`, so nothing is lost with
      // it — except for a pet whose `loci` is still empty and that has no
      // text: imported before v13 and never backfilled. Those are converted
      // here, from the column that is about to go.
      //
      // All-or-nothing, as v19: read and encode first, then one transaction
      // fills the stragglers, drops the column and advances `user_version`.
      const db = getDb();
      const empty = await db.select<{ id: number }[]>('SELECT id FROM pets WHERE loci = $empty', { empty: '' });
      const layouts = new Map<string, string>();
      const updates: TxStatement[] = [];
      for (const { id } of empty) {
        const [row] = await db.select<{ genome_data: string | null; genome_text: string | null }[]>(
          'SELECT genome_data, genome_text FROM pets WHERE id = $id',
          { id },
        );
        const entries = storedGenomeEntries(row?.genome_data, row?.genome_text);
        if (entries.length === 0) continue;
        const encoded = await encodeLoci(entries);
        layouts.set(encoded.layout, encoded.ids);
        updates.push({
          sql: 'UPDATE pets SET loci = $loci, loci_layout = $layout WHERE id = $id',
          params: { loci: encoded.loci, layout: encoded.layout, id: Number(id) },
        });
      }

      await db.transaction([
        ...[...layouts].map(([layout, ids]) => ({
          sql: 'INSERT OR REPLACE INTO locus_layouts (layout, ids) VALUES ($layout, $ids)',
          params: { layout, ids },
        })),
        ...updates,
        { sql: 'ALTER TABLE pets DROP COLUMN genome_data' },
        { sql: 'PRAGMA user_version = 20' },
      ]);
    },
  },
  {
    version: 21,
    description: 'Remember the template effects each gene row came from, so a refresh keeps user edits',
    up: async () => {
      // A template refresh overwrote every effect, so a user's corrections
      // were lost on any update that changed the bundled genes. With the
      // template value stored per row, the refresh can tell an edit (effect
      // differs from its template) from an untouched row. NULL means "not
      // recorded yet" (rows from before this version); the next refresh
      // decides those from the shipped-value history (demoService).
      await getDb().transaction([
        { sql: 'ALTER TABLE genes ADD COLUMN template_dominant TEXT' },
        { sql: 'ALTER TABLE genes ADD COLUMN template_recessive TEXT' },
        { sql: 'PRAGMA user_version = 21' },
      ]);
    },
  },
  {
    version: 22,
    description: 'Cache every verified community genome with its loci, flagging the ones the study can use (#463)',
    up: async () => {
      // The cache admitted only the animals the study can learn from, which
      // dropped valid genomes the rarity baseline needs: an animal with no
      // attribute readings, or a Mixed horse, still has a genome. The study's
      // gate moves to `study_usable`, so a refresh can keep every verified
      // genome without the study seeing more than before. Default on: every
      // row cached so far passed that gate.
      //
      // `loci` / `loci_layout` hold the genome encoded as `pets` holds it
      // (#554), so readers decode instead of parsing the file. Left empty on
      // existing rows rather than backfilled: an empty `loci` is how a reader
      // knows the row was cached under the old gate, and that a refresh would
      // add the animals that gate dropped. Readers parse `genome_text` until then.
      await getDb().transaction([
        { sql: 'ALTER TABLE study_corpus ADD COLUMN study_usable INTEGER NOT NULL DEFAULT 1' },
        { sql: "ALTER TABLE study_corpus ADD COLUMN loci TEXT NOT NULL DEFAULT ''" },
        { sql: "ALTER TABLE study_corpus ADD COLUMN loci_layout TEXT NOT NULL DEFAULT ''" },
        { sql: 'PRAGMA user_version = 22' },
      ]);
    },
  },
  {
    version: 23,
    description: 'Mark wild animals — genomes analysed before capture (#367)',
    up: async () => {
      // A wild animal's file names it `Entity=Wild Horse`, and it was imported
      // as a stabled pet of that name: counted in every baseline and offered
      // for breeding, though nothing in the stable can breed from it. Rows
      // already imported are found by that line in their file and given the
      // same state a fresh wild import gets. A renamed one keeps its name.
      //
      // One transaction with the ALTER, as v19–v22: an ALTER committed alone
      // would make a failed retry stop on a duplicate column for good.
      const db = getDb();
      const rows = await db.select<{ id: number; name: string; genome_text: string | null; created_at: string }[]>(
        'SELECT id, name, genome_text, created_at FROM pets',
      );
      const updates: TxStatement[] = [];
      for (const row of rows) {
        const entity = row.genome_text ? wildEntity(row.genome_text) : null;
        if (!entity) continue;
        updates.push({
          sql: 'UPDATE pets SET wild = $wild, stabled = $stabled, name = $name WHERE id = $id',
          params: {
            id: Number(row.id),
            wild: 1,
            stabled: 0,
            name: row.name === entity ? wildPetName(entity, new Date(row.created_at)) : row.name,
          },
        });
      }
      await db.transaction([
        { sql: 'ALTER TABLE pets ADD COLUMN wild INTEGER NOT NULL DEFAULT 0' },
        ...updates,
        { sql: 'PRAGMA user_version = 23' },
      ]);
    },
  },
  {
    version: 24,
    description: 'Record when a wild animal was captured (#367)',
    up: async () => {
      // Set when a captured file replaces a wild row. The row keeps the
      // created_at of its wild import, so the latest wild import stays known
      // after a capture — which is what tells the Capture tab an older wild
      // row is not the animal just analysed. Its own version, not part of
      // v23: development databases had already run v23 without it.
      await getDb().transaction([
        { sql: "ALTER TABLE pets ADD COLUMN captured_at TEXT NOT NULL DEFAULT ''" },
        { sql: 'PRAGMA user_version = 24' },
      ]);
    },
  },
  {
    version: 25,
    description: 'Store appearance observations paired to genomes (appearance study §1a, §1c)',
    up: async () => {
      // One row per look the game logged for an animal whose genome is known.
      // Keyed by the genome's content hash, like `imported_files`, not by pet
      // id: an observation stays study data when the pet is released or
      // deleted, and survives a backup restore that renumbers pets.
      // `status` is 'inferred' (paired by save time) or 'confirmed' (the
      // player said the animal was on screen). The same look seen again is
      // one more row: that is the determinism check.
      await getDb().transaction([
        {
          sql: `CREATE TABLE IF NOT EXISTS appearance_observations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            content_hash TEXT NOT NULL,
            species TEXT NOT NULL,
            breed_code TEXT NOT NULL DEFAULT '',
            params TEXT NOT NULL,
            descriptor_key TEXT NOT NULL,
            viewed_at TEXT NOT NULL,
            status TEXT NOT NULL,
            source TEXT NOT NULL,
            gap_ms INTEGER,
            created_at TEXT NOT NULL,
            UNIQUE (content_hash, descriptor_key, viewed_at)
          )`,
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS idx_appearance_observations_hash ON appearance_observations (content_hash)',
        },
        { sql: 'PRAGMA user_version = 25' },
      ]);
    },
  },
  {
    version: 26,
    description: 'Store what the stable panel showed for each genome (parents, breeder, attributes)',
    up: async () => {
      // The latest stable-panel read per genome (design §1c): parent names
      // for a family tree, and the attributes as the game printed them
      // (JSON of { value, capped }). Keyed by content hash like
      // appearance_observations; one row per hash, replaced on each read.
      await getDb().transaction([
        {
          sql: `CREATE TABLE IF NOT EXISTS stable_panel_reads (
            content_hash TEXT PRIMARY KEY,
            panel_name TEXT NOT NULL,
            father TEXT NOT NULL DEFAULT '',
            mother TEXT NOT NULL DEFAULT '',
            breeder TEXT NOT NULL DEFAULT '',
            husbandry TEXT NOT NULL DEFAULT '',
            attributes TEXT NOT NULL DEFAULT '{}',
            read_at TEXT NOT NULL
          )`,
        },
        { sql: 'PRAGMA user_version = 26' },
      ]);
    },
  },
  {
    version: 27,
    description: 'Store which genes the game draws as mutated for each genome',
    up: async () => {
      // Mutations show only in the game's Genetics window (red symbols); the
      // saved gene file does not mark them. `genes` is a JSON array of gene
      // ids (e.g. ["24G1","35B4"]); an empty array records a read that found
      // none. One row per hash, replaced on each read.
      await getDb().transaction([
        {
          sql: `CREATE TABLE IF NOT EXISTS gene_mutations (
            content_hash TEXT PRIMARY KEY,
            genes TEXT NOT NULL DEFAULT '[]',
            read_at TEXT NOT NULL
          )`,
        },
        { sql: 'PRAGMA user_version = 27' },
      ]);
    },
  },
  {
    version: 28,
    description: 'Store target genomes: the genes a breeding project wants (#674)',
    up: async () => {
      // `genes` is a JSON map of gene id to 'D' or 'R'; an absent gene means
      // "any". `breed` NULL means generic genes only. The partial index holds
      // the rule of one active target per species.
      await getDb().transaction([
        {
          sql: `CREATE TABLE IF NOT EXISTS target_genomes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            species TEXT NOT NULL,
            name TEXT NOT NULL,
            breed TEXT,
            genes TEXT NOT NULL DEFAULT '{}',
            is_active INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )`,
        },
        {
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS idx_target_genomes_active
                ON target_genomes (species) WHERE is_active = 1`,
        },
        { sql: 'PRAGMA user_version = 28' },
      ]);
    },
  },
];

/** Derived from the last migration — no manual bookkeeping needed. */
export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/**
 * Read the current schema version from the database.
 */
export async function getSchemaVersion(): Promise<number> {
  const db = getDb();
  const result = await db.select<{ user_version: number }[]>('PRAGMA user_version');
  return result[0]?.user_version ?? 0;
}

/**
 * Run all pending migrations and update the schema version.
 */
export async function runMigrations(upTo: number = CURRENT_SCHEMA_VERSION): Promise<void> {
  const db = getDb();
  const currentVersion = await getSchemaVersion();

  // `upTo` exists for tests that need a database as an older version left it.
  const pending = MIGRATIONS.filter((m) => m.version > currentVersion && m.version <= upTo);
  if (pending.length === 0) return;

  for (const migration of pending) {
    console.log(`Running migration v${migration.version}: ${migration.description}`);
    await migration.up();
    await db.execute(`PRAGMA user_version = ${migration.version}`);
  }

  // A dropped table only marks its pages free; the file keeps its size until
  // it is rebuilt. Best-effort: a failed VACUUM leaves a larger file, not a
  // wrong one, and must not fail the startup that just migrated.
  if (pending.some((m) => m.vacuumAfter)) {
    await db.execute('VACUUM').catch((error: unknown) => console.warn('VACUUM after migration failed', error));
    // In WAL mode VACUUM writes the rebuilt file through the log, and SQLite
    // keeps the log at its largest size until a truncating checkpoint.
    await db
      .execute('PRAGMA wal_checkpoint(TRUNCATE)')
      .catch((error: unknown) => console.warn('WAL checkpoint after migration failed', error));
  }

  console.log(`Database migrated to v${CURRENT_SCHEMA_VERSION}`);
}

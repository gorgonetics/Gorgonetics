import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The browser export path hands the archive to `saveExportBinaryFile`; keep
// the bytes so a test can read its own export back.
const exported = vi.hoisted(() => ({ bytes: null as Uint8Array | null }));
vi.mock('#lib/services/fileService.js', () => ({
  pickExportSavePath: vi.fn(),
  saveExportBinaryFile: vi.fn(async (_name: string, bytes: Uint8Array) => {
    exported.bytes = bytes;
    return true;
  }),
}));

import {
  exportDatabase,
  importDatabase,
  inspectBackup,
  type LoadedBackup,
  loadBackup,
} from '#lib/services/backupService.js';
import { closeDatabase, getDb, initDatabase } from '#lib/services/database.js';
import { CURRENT_SCHEMA_VERSION, runMigrations } from '#lib/services/migrationService.js';
import { clearAttributeMagnitudesCache, studyRunFor } from '#lib/services/studyService.js';
import {
  createTargetGenome,
  deleteTargetGenome,
  listTargetGenomes,
  renameTargetGenome,
  setActiveTargetGenome,
} from '#lib/services/targetGenomeService.js';
import type { ImportMode } from '#lib/types/index.js';
import { loadAllPetLoci } from '#lib/utils/petLoci.js';

async function exportToBytes(): Promise<Uint8Array> {
  await exportDatabase({ includeGenes: false, includePets: true, includeImages: false });
  if (!exported.bytes) throw new Error('export produced no archive');
  return exported.bytes;
}

interface BuildZipOptions {
  metaOverrides?: Record<string, unknown>;
  genes?: Record<string, unknown>[] | null;
  pets?: Record<string, unknown>[] | null;
}

/** Build a valid backup zip with the given metadata overrides and optional data files. */
async function buildZip({ metaOverrides = {}, genes = null, pets = null }: BuildZipOptions = {}) {
  const zip = new JSZip();
  const metadata = {
    format: 'gorgonetics-backup',
    format_version: 2,
    schema_version: CURRENT_SCHEMA_VERSION,
    app_version: '0.2.0',
    exported_at: '2026-01-01T00:00:00Z',
    contents: { genes: !!genes, pets: !!pets, images: false },
    record_counts: {
      genes: genes ? genes.length : 0,
      pets: pets ? pets.length : 0,
      images: 0,
    },
    ...metaOverrides,
  };
  zip.file('metadata.json', JSON.stringify(metadata));
  if (genes) zip.file('genes.json', JSON.stringify(genes));
  if (pets) zip.file('pets.json', JSON.stringify(pets));
  return zip.generateAsync({ type: 'uint8array' });
}

const sampleGene = {
  animal_type: 'BeeWasp',
  chromosome: 'chr01',
  gene: '01A1',
  effectDominant: 'Toughness+',
  effectRecessive: 'None',
  appearance: 'Body Color Hue',
  breed: '',
  notes: '',
  created_at: '2026-01-01',
  updated_at: '2026-01-01',
};

const samplePet = {
  name: 'TestBee',
  species: 'BeeWasp',
  gender: 'Female',
  breed: '',
  breeder: 'Tester',
  content_hash: 'hash_abc',
  genome_data: '{"genes":{}}',
  notes: '',
  created_at: '2026-01-01',
  updated_at: '2026-01-01',
  intelligence: 50,
  toughness: 50,
  friendliness: 50,
  ruggedness: 50,
  enthusiasm: 50,
  virility: 50,
  ferocity: 50,
  temperament: 50,
  sort_order: 0,
};

describe('Backup Service', () => {
  beforeEach(async () => {
    await closeDatabase();
    await initDatabase();
    await runMigrations();
  });

  describe('session caches', () => {
    beforeEach(() => clearAttributeMagnitudesCache());

    it('drops the memoised study run after a pets restore', async () => {
      const before = await studyRunFor('beewasp');
      expect(await studyRunFor('beewasp')).toBe(before);
      await importDatabase(await buildZip({ pets: [samplePet] }), {
        mode: 'replace',
        includeGenes: false,
        includePets: true,
        includeImages: false,
      });
      expect(await studyRunFor('beewasp')).not.toBe(before);
    });

    it('drops the memoised study run after a genes restore', async () => {
      const before = await studyRunFor('beewasp');
      await importDatabase(await buildZip({ genes: [sampleGene] }), {
        mode: 'replace',
        includeGenes: true,
        includePets: false,
        includeImages: false,
      });
      expect(await studyRunFor('beewasp')).not.toBe(before);
    });
  });

  // --- inspectBackup ---

  describe('inspectBackup', () => {
    it('parses valid backup metadata', async () => {
      const zipData = await buildZip();
      const meta = await inspectBackup(zipData);
      expect(meta.format).toBe('gorgonetics-backup');
      expect(meta.format_version).toBe(2);
      expect(meta.schema_version).toBe(CURRENT_SCHEMA_VERSION);
    });

    it('rejects archive missing metadata.json', async () => {
      const zip = new JSZip();
      zip.file('other.txt', 'hello');
      const data = await zip.generateAsync({ type: 'uint8array' });
      await expect(inspectBackup(data)).rejects.toThrow('missing metadata.json');
    });

    it('rejects non-Gorgonetics backup format', async () => {
      const zipData = await buildZip({ metaOverrides: { format: 'other-app' } });
      await expect(inspectBackup(zipData)).rejects.toThrow('Not a Gorgonetics backup');
    });

    it('rejects newer format version', async () => {
      const zipData = await buildZip({ metaOverrides: { format_version: 999 } });
      await expect(inspectBackup(zipData)).rejects.toThrow('newer version');
    });

    it('rejects newer schema version', async () => {
      const zipData = await buildZip({
        metaOverrides: { schema_version: CURRENT_SCHEMA_VERSION + 1 },
      });
      await expect(inspectBackup(zipData)).rejects.toThrow('newer database schema');
    });

    it('rejects invalid zip data', async () => {
      const garbage = new Uint8Array([1, 2, 3, 4]);
      await expect(inspectBackup(garbage)).rejects.toThrow();
    });
  });

  // --- loadBackup ---

  describe('loadBackup', () => {
    it('returns both the parsed zip and metadata', async () => {
      const zipData = await buildZip({ genes: [sampleGene] });
      const loaded = await loadBackup(zipData);
      expect(loaded.metadata.format).toBe('gorgonetics-backup');
      expect(loaded.zip.file('genes.json')).toBeTruthy();
    });

    it('parses the zip only once when reused via importDatabase', async () => {
      const zipData = await buildZip({ genes: [sampleGene] });
      const loadAsyncSpy = vi.spyOn(JSZip, 'loadAsync');
      try {
        const callsBefore = loadAsyncSpy.mock.calls.length;

        const loaded = await loadBackup(zipData);
        const result = await importDatabase(loaded, {
          mode: 'replace',
          includeGenes: true,
          includePets: false,
          includeImages: false,
        });
        const callsAfter = loadAsyncSpy.mock.calls.length;

        expect(result.genes).toBe(1);
        expect(callsAfter - callsBefore).toBe(1);
      } finally {
        loadAsyncSpy.mockRestore();
      }
    });

    it('importDatabase re-validates metadata even on a pre-loaded backup', async () => {
      const zipData = await buildZip({ genes: [sampleGene] });
      const loaded = await loadBackup(zipData);
      const tampered = {
        zip: loaded.zip,
        metadata: { ...loaded.metadata, format: 'other-app' },
      } as unknown as LoadedBackup;
      await expect(
        importDatabase(tampered, { mode: 'replace', includeGenes: true, includePets: false, includeImages: false }),
      ).rejects.toThrow('Not a Gorgonetics backup');
    });

    it('importDatabase still parses raw bytes when no pre-loaded backup is given', async () => {
      const zipData = await buildZip({ genes: [sampleGene] });
      const result = await importDatabase(zipData, {
        mode: 'replace',
        includeGenes: true,
        includePets: false,
        includeImages: false,
      });
      expect(result.genes).toBe(1);
    });
  });

  // --- importDatabase: genes ---

  describe('importDatabase — genes', () => {
    const importOpts = (mode: ImportMode) => ({
      mode,
      includeGenes: true,
      includePets: false,
      includeImages: false,
    });

    it('imports genes in replace mode', async () => {
      const zipData = await buildZip({ genes: [sampleGene] });
      const result = await importDatabase(zipData, importOpts('replace'));
      expect(result.genes).toBe(1);

      const db = getDb();
      const rows = await db.select<{ gene: string }[]>('SELECT * FROM genes');
      expect(rows).toHaveLength(1);
      expect(rows[0].gene).toBe('01A1');
    });

    it('replaces existing genes on re-import', async () => {
      const zipData = await buildZip({ genes: [sampleGene] });
      await importDatabase(zipData, importOpts('replace'));

      const modified = { ...sampleGene, effectDominant: 'Speed+' };
      const zipData2 = await buildZip({ genes: [modified] });
      await importDatabase(zipData2, importOpts('replace'));

      const db = getDb();
      const rows = await db.select<{ effectDominant: string }[]>('SELECT * FROM genes');
      expect(rows).toHaveLength(1);
      expect(rows[0].effectDominant).toBe('Speed+');
    });

    it('imports multiple genes', async () => {
      const gene2 = { ...sampleGene, gene: '01A2', chromosome: 'chr02' };
      const zipData = await buildZip({ genes: [sampleGene, gene2] });
      const result = await importDatabase(zipData, importOpts('replace'));
      expect(result.genes).toBe(2);
    });

    it('skips genes when includeGenes is false', async () => {
      const zipData = await buildZip({ genes: [sampleGene] });
      const opts = { ...importOpts('replace'), includeGenes: false };
      const result = await importDatabase(zipData, opts);
      expect(result.genes).toBe(0);

      const db = getDb();
      const rows = await db.select('SELECT * FROM genes');
      expect(rows).toHaveLength(0);
    });
  });

  // --- importDatabase: pets ---

  describe('importDatabase — pets', () => {
    const importOpts = (mode: ImportMode) => ({
      mode,
      includeGenes: false,
      includePets: true,
      includeImages: false,
    });

    it('imports pets in replace mode', async () => {
      const zipData = await buildZip({ pets: [samplePet] });
      const result = await importDatabase(zipData, importOpts('replace'));
      expect(result.pets).toBe(1);

      const db = getDb();
      const rows = await db.select<{ name: string }[]>('SELECT * FROM pets');
      expect(rows).toHaveLength(1);
      expect(rows[0].name).toBe('TestBee');
    });

    it('clears existing pets on replace import', async () => {
      const zipData = await buildZip({ pets: [samplePet] });
      await importDatabase(zipData, importOpts('replace'));

      const pet2 = { ...samplePet, name: 'NewBee', content_hash: 'hash_xyz' };
      const zipData2 = await buildZip({ pets: [pet2] });
      await importDatabase(zipData2, importOpts('replace'));

      const db = getDb();
      const rows = await db.select<{ name: string }[]>('SELECT * FROM pets');
      expect(rows).toHaveLength(1);
      expect(rows[0].name).toBe('NewBee');
    });

    it('merges pets without duplicating by content_hash', async () => {
      const zipData = await buildZip({ pets: [samplePet] });
      await importDatabase(zipData, importOpts('replace'));

      const pet2 = { ...samplePet, name: 'AnotherBee', content_hash: 'hash_new' };
      const zipData2 = await buildZip({ pets: [samplePet, pet2] });
      const result = await importDatabase(zipData2, importOpts('merge'));
      expect(result.pets).toBe(1);
      expect(result.petsSkipped).toBe(1);

      const db = getDb();
      const rows = await db.select('SELECT * FROM pets');
      expect(rows).toHaveLength(2);
    });

    it('offsets sort_order in merge mode', async () => {
      const pet1 = { ...samplePet, sort_order: 0 };
      const zipData1 = await buildZip({ pets: [pet1] });
      await importDatabase(zipData1, importOpts('replace'));

      const pet2 = { ...samplePet, name: 'Bee2', content_hash: 'hash_2', sort_order: 0 };
      const zipData2 = await buildZip({ pets: [pet2] });
      await importDatabase(zipData2, importOpts('merge'));

      const db = getDb();
      const rows = await db.select<{ name: string; sort_order: number }[]>(
        'SELECT name, sort_order FROM pets ORDER BY sort_order',
      );
      expect(rows[0].sort_order).toBe(0);
      expect(rows[1].sort_order).toBeGreaterThan(0);
    });

    it('restores the genes of an archive written before the loci column', async () => {
      // Such an archive carries `genome_data` (here already parsed to an
      // object) and no loci; the restore encodes them, as v19 would have.
      const pet = {
        ...samplePet,
        genome_data: {
          genes: {
            '01': [
              { chromosome: '01', block: 'A', position: 2, gene_type: 'R' },
              { chromosome: '01', block: 'A', position: 1, gene_type: 'D' },
            ],
          },
        },
      };
      await importDatabase(await buildZip({ pets: [pet] }), importOpts('replace'));

      const db = getDb();
      const [row] = await db.select<{ id: number; loci: string }[]>('SELECT id, loci FROM pets');
      expect(row.loci).toBe('DR');
      expect([...((await loadAllPetLoci([row.id])).get(row.id) ?? [])]).toEqual([
        ['01A1', 'D'],
        ['01A2', 'R'],
      ]);
    });

    it('does not trust an archive layout whose ids do not match its key', async () => {
      // Same length, different genes: accepted, it would silently pin every
      // allele on the wrong locus. The restore falls back to genome_data.
      const genes = { '01': [{ chromosome: '01', block: 'A', position: 1, gene_type: 'D' }] };
      const zip = new JSZip();
      zip.file(
        'metadata.json',
        JSON.stringify({
          format: 'gorgonetics-backup',
          format_version: 2,
          schema_version: CURRENT_SCHEMA_VERSION,
          app_version: '0.2.0',
          exported_at: '2026-01-01T00:00:00Z',
          contents: { genes: false, pets: true, images: false },
          record_counts: { genes: 0, pets: 1, images: 0 },
        }),
      );
      zip.file(
        'pets.json',
        JSON.stringify([{ ...samplePet, genome_data: { genes }, loci: 'R', loci_layout: 'forged' }]),
      );
      zip.file('locus_layouts.json', JSON.stringify([{ layout: 'forged', ids: '09Z9' }]));
      await importDatabase(await zip.generateAsync({ type: 'uint8array' }), importOpts('replace'));

      const [row] = await getDb().select<{ id: number; loci: string; loci_layout: string }[]>(
        'SELECT id, loci, loci_layout FROM pets',
      );
      expect(row.loci).toBe('D');
      expect(row.loci_layout).not.toBe('forged');
      expect([...((await loadAllPetLoci([row.id])).get(row.id) ?? [])]).toEqual([['01A1', 'D']]);
    });

    it('round-trips the loci of a pet that has no genome text', async () => {
      // Imported before v13: the loci are the only copy of its genes.
      await importDatabase(
        await buildZip({
          pets: [
            {
              ...samplePet,
              genome_data: { genes: { '01': [{ chromosome: '01', block: 'A', position: 1, gene_type: 'x' }] } },
            },
          ],
        }),
        importOpts('replace'),
      );
      const exported = await loadBackup(await exportToBytes());
      await importDatabase(exported, importOpts('replace'));
      const [row] = await getDb().select<{ loci: string }[]>('SELECT loci FROM pets');
      expect(row.loci).toBe('x');
    });

    it('skips pets when includePets is false', async () => {
      const zipData = await buildZip({ pets: [samplePet] });
      const opts = { ...importOpts('replace'), includePets: false };
      const result = await importDatabase(zipData, opts);
      expect(result.pets).toBe(0);
    });

    it('wipes the stale ledger and re-seeds it with restored pet hashes on replace', async () => {
      // imported_files has no FK to pets, so a replace-restore would
      // otherwise leave the OLD ledger intact: stale hashes (from pets
      // the user previously deleted) get resurrected, and brand-new
      // restored pets have NO ledger entry — so the next auto-scan
      // treats their genome files as unseen, hits petService's
      // duplicate path, and reports duplicate failures. The replace
      // flow now does both: clear the stale entries and INSERT OR
      // IGNORE one entry per restored pet's content_hash.
      const db = getDb();
      await db.execute('INSERT INTO imported_files (content_hash, source_path, imported_at) VALUES ($h, $p, $t)', {
        h: 'stale_hash',
        p: '/old/path.txt',
        t: '2026-01-01T00:00:00Z',
      });
      const ledgerBefore = await db.select<{ content_hash: string }[]>('SELECT content_hash FROM imported_files');
      expect(ledgerBefore).toHaveLength(1);
      expect(ledgerBefore[0].content_hash).toBe('stale_hash');

      const zipData = await buildZip({ pets: [samplePet] });
      await importDatabase(zipData, importOpts('replace'));

      const ledgerAfter = await db.select<{ content_hash: string; source_path: string }[]>(
        'SELECT content_hash, source_path FROM imported_files',
      );
      expect(ledgerAfter).toHaveLength(1);
      expect(ledgerAfter[0].content_hash).toBe('hash_abc');
      expect(ledgerAfter[0].source_path).toBe('backup-restore');
    });

    it('preserves existing ledger AND adds restored pet hashes on merge', async () => {
      // Merge mode must NOT wipe the existing ledger — the user's
      // auto-scan skip-list is local state, not a backup-resettable
      // cache. Restored pets still get their own ledger entries via
      // INSERT OR IGNORE so the next auto-scan doesn't reprocess them.
      const db = getDb();
      await db.execute('INSERT INTO imported_files (content_hash, source_path, imported_at) VALUES ($h, $p, $t)', {
        h: 'mine_hash',
        p: '/local/path.txt',
        t: '2026-01-01T00:00:00Z',
      });

      const zipData = await buildZip({ pets: [samplePet] });
      await importDatabase(zipData, importOpts('merge'));

      const ledger = await db.select<{ content_hash: string }[]>(
        'SELECT content_hash FROM imported_files ORDER BY content_hash',
      );
      expect(ledger).toHaveLength(2);
      expect(ledger.map((r) => r.content_hash).sort()).toEqual(['hash_abc', 'mine_hash']);
    });

    it('restores attribute provenance, and derives it for a pre-v18 backup', async () => {
      // The flag decides whether the study may learn from an animal. A
      // backup taken before the column existed still carries the answer, in
      // the name or in the values, so derive it rather than restoring a
      // roster that reads as never measured.
      const carried = { ...samplePet, content_hash: 'carried', attributes_measured: 1 };
      // Imported under a structured name, so it holds that name's values.
      const legacyHorse: Record<string, unknown> = {
        ...samplePet,
        content_hash: 'legacy_horse',
        species: 'Horse',
        name: 'Kb F 40 80 70 70 70 70 70',
        temperament: 40,
        toughness: 80,
        ruggedness: 70,
        enthusiasm: 70,
        friendliness: 70,
        intelligence: 70,
        virility: 70,
      };
      delete legacyHorse.attributes_measured;
      const legacyBee: Record<string, unknown> = { ...samplePet, content_hash: 'legacy_bee' };
      delete legacyBee.attributes_measured;
      // Ordinary name, edited values — measured, and the name cannot say so.
      const legacyEdited: Record<string, unknown> = {
        ...samplePet,
        content_hash: 'legacy_edited',
        toughness: 83,
      };
      delete legacyEdited.attributes_measured;
      // A beewasp from before its species had a name rule: the name parses
      // now, but the row still holds the defaults it was imported with.
      const legacyUnreadBee: Record<string, unknown> = {
        ...samplePet,
        content_hash: 'legacy_unread_bee',
        name: 'Bee F 60 70 65 80 90 100 55',
      };
      delete legacyUnreadBee.attributes_measured;

      const zipData = await buildZip({ pets: [carried, legacyHorse, legacyBee, legacyEdited, legacyUnreadBee] });
      await importDatabase(zipData, importOpts('replace'));

      const rows = await getDb().select<Array<{ content_hash: string; attributes_measured: number }>>(
        'SELECT content_hash, attributes_measured FROM pets',
      );
      const flagOf = (hash: string) => rows.find((row) => row.content_hash === hash)?.attributes_measured;
      expect(flagOf('carried')).toBe(1);
      expect(flagOf('legacy_horse')).toBe(1);
      expect(flagOf('legacy_edited')).toBe(1);
      expect(flagOf('legacy_bee')).toBe(0);
      expect(flagOf('legacy_unread_bee')).toBe(0);
    });

    it('restores the study exclusion, defaulting to included for older backups', async () => {
      const excluded = { ...samplePet, content_hash: 'excluded', use_for_studies: 0 };
      const legacy: Record<string, unknown> = { ...samplePet, content_hash: 'legacy' };
      delete legacy.use_for_studies;

      const zipData = await buildZip({ pets: [excluded, legacy] });
      await importDatabase(zipData, importOpts('replace'));

      const rows = await getDb().select<Array<{ content_hash: string; use_for_studies: number }>>(
        'SELECT content_hash, use_for_studies FROM pets',
      );
      const flagOf = (hash: string) => rows.find((row) => row.content_hash === hash)?.use_for_studies;
      expect(flagOf('excluded')).toBe(0);
      expect(flagOf('legacy')).toBe(1);
    });

    it('coerces missing genome_text to "" for pre-v13 backups', async () => {
      // v12-and-earlier exports didn't carry genome_text. The column is
      // NOT NULL DEFAULT '', and explicit-NULL inserts bypass the default,
      // so the import must substitute '' to satisfy the constraint —
      // restoring an older backup otherwise fails on the first row.
      const legacyPet: Record<string, unknown> = { ...samplePet };
      delete legacyPet.genome_text;
      const zipData = await buildZip({ pets: [legacyPet] });
      const result = await importDatabase(zipData, importOpts('replace'));
      expect(result.pets).toBe(1);

      const rows = await getDb().select<{ genome_text: string }[]>(
        'SELECT genome_text FROM pets WHERE content_hash = $h',
        { h: 'hash_abc' },
      );
      expect(rows[0].genome_text).toBe('');
    });
  });

  // --- importDatabase: combined ---

  describe('pet side tables (looks, mutations, stable panel)', () => {
    const opts = (mode: ImportMode) => ({ mode, includeGenes: false, includePets: true, includeImages: false });
    async function seed(): Promise<void> {
      await importDatabase(await buildZip({ pets: [samplePet] }), opts('replace'));
      const db = getDb();
      // The test adapter reads values from parameters only.
      await db.execute(
        `INSERT INTO appearance_observations (content_hash, species, breed_code, params, descriptor_key, viewed_at, status, source, gap_ms, created_at)
         VALUES ($h, $sp, $b, $p, $k, $v, $st, $src, $g, $c)`,
        {
          h: 'hash_abc',
          sp: 'beewasp',
          b: '',
          p: '{"bodycolorh":63}',
          k: 'k1',
          v: '2026-12-13T10:00:00Z',
          st: 'confirmed',
          src: 'manual',
          g: null,
          c: '2026-12-13T10:00:01Z',
        },
      );
      await db.execute('INSERT INTO gene_mutations (content_hash, genes, read_at) VALUES ($h, $g, $r)', {
        h: 'hash_abc',
        g: '["31H1"]',
        r: '2026-12-13',
      });
      await db.execute(
        'INSERT INTO stable_panel_reads (content_hash, panel_name, father, mother, read_at) VALUES ($h, $n, $f, $m, $r)',
        { h: 'hash_abc', n: 'TestBee', f: 'Dad', m: 'Mum', r: '2026-12-13' },
      );
    }
    const counts = async () => {
      const db = getDb();
      const n = async (t: string) => (await db.select<{ n: number }[]>(`SELECT COUNT(*) AS n FROM ${t}`))[0].n;
      return [await n('appearance_observations'), await n('gene_mutations'), await n('stable_panel_reads')];
    };

    it('round-trips through an export and a replace restore', async () => {
      await seed();
      const bytes = await exportToBytes();
      await getDb().execute('DELETE FROM appearance_observations');
      await getDb().execute('DELETE FROM gene_mutations');
      await getDb().execute('DELETE FROM stable_panel_reads');
      await importDatabase(bytes, opts('replace'));
      expect(await counts()).toEqual([1, 1, 1]);
      const m = await getDb().select<{ genes: string }[]>('SELECT genes FROM gene_mutations');
      expect(m[0].genes).toBe('["31H1"]');
    });

    it('merge does not duplicate rows already stored', async () => {
      await seed();
      const bytes = await exportToBytes();
      await importDatabase(bytes, opts('merge'));
      expect(await counts()).toEqual([1, 1, 1]);
    });

    it('skips a damaged table file and restores the others', async () => {
      await seed();
      const zip = await JSZip.loadAsync(await exportToBytes());
      zip.file('gene_mutations.json', '[{"content_hash": "hash_abc", "genes"');
      await getDb().execute('DELETE FROM appearance_observations');
      await getDb().execute('DELETE FROM stable_panel_reads');
      await importDatabase(await zip.generateAsync({ type: 'uint8array' }), opts('replace'));
      expect(await counts()).toEqual([1, 1, 1]);
    });

    it('an older backup without the tables leaves them alone', async () => {
      await seed();
      await importDatabase(await buildZip({ pets: [samplePet] }), opts('replace'));
      expect(await counts()).toEqual([1, 1, 1]);
    });
  });

  describe('target genomes', () => {
    const opts = (mode: ImportMode) => ({ mode, includeGenes: false, includePets: true, includeImages: false });
    const seed = async () => {
      const id = await createTargetGenome({
        species: 'horse',
        name: 'Base',
        breed: 'Kurbone',
        genes: new Map([['01A1', 'R']]),
      });
      await setActiveTargetGenome(id);
      return id;
    };

    it('round-trips through an export and a replace restore', async () => {
      await seed();
      const [before] = await listTargetGenomes('horse');
      const bytes = await exportToBytes();
      await deleteTargetGenome(before.id);
      await createTargetGenome({ species: 'horse', name: 'Later' });
      await importDatabase(bytes, opts('replace'));
      const after = await listTargetGenomes('horse');
      expect(after).toHaveLength(1);
      expect({ ...after[0], id: before.id }).toEqual(before);
    });

    it('merge keeps the stored version of a target and its edits', async () => {
      const id = await seed();
      const bytes = await exportToBytes();
      await renameTargetGenome(id, 'Renamed');
      await importDatabase(bytes, opts('merge'));
      expect((await listTargetGenomes('horse')).map((t) => t.name)).toEqual(['Renamed']);
    });

    it('merge adds a missing target without a second active one', async () => {
      await seed();
      const zip = await JSZip.loadAsync(await exportToBytes());
      const row = JSON.parse((await zip.file('target_genomes.json')?.async('string')) ?? '')[0];
      zip.file('target_genomes.json', JSON.stringify([{ ...row, name: 'Other', created_at: '2026-01-01' }]));
      await importDatabase(await zip.generateAsync({ type: 'uint8array' }), opts('merge'));
      const active = (await listTargetGenomes('horse')).map((t) => [t.name, t.active]);
      expect(active).toEqual([
        ['Other', false],
        ['Base', true],
      ]);
    });

    it('skips a malformed target and restores the rest', async () => {
      await seed();
      const zip = await JSZip.loadAsync(await exportToBytes());
      const row = JSON.parse((await zip.file('target_genomes.json')?.async('string')) ?? '')[0];
      zip.file('target_genomes.json', JSON.stringify([{ ...row, genes: '{"01A1":"x"}' }, null, row]));
      await importDatabase(await zip.generateAsync({ type: 'uint8array' }), opts('replace'));
      expect(await listTargetGenomes('horse')).toHaveLength(1);
    });

    it('a replace restore whose targets are all malformed deletes none', async () => {
      await seed();
      const zip = await JSZip.loadAsync(await exportToBytes());
      const row = JSON.parse((await zip.file('target_genomes.json')?.async('string')) ?? '')[0];
      const restore = async (rows: unknown[]) => {
        zip.file('target_genomes.json', JSON.stringify(rows));
        await importDatabase(await zip.generateAsync({ type: 'uint8array' }), opts('replace'));
        return (await listTargetGenomes('horse')).length;
      };
      expect(await restore([{ ...row, genes: '{"01A1":"x"}' }])).toBe(1);
      // An empty list is a backup of no targets.
      expect(await restore([])).toBe(0);
    });

    it('an older or damaged backup leaves the stored targets alone', async () => {
      await seed();
      const older = await buildZip({ pets: [samplePet], metaOverrides: { schema_version: 27 } });
      expect((await importDatabase(older, opts('replace'))).pets).toBe(1);
      const zip = await JSZip.loadAsync(older);
      zip.file('target_genomes.json', '[{"species"');
      await importDatabase(await zip.generateAsync({ type: 'uint8array' }), opts('replace'));
      expect(await listTargetGenomes('horse')).toHaveLength(1);
    });
  });

  describe('importDatabase — combined', () => {
    it('imports both genes and pets together', async () => {
      const zipData = await buildZip({ genes: [sampleGene], pets: [samplePet] });
      const result = await importDatabase(zipData, {
        mode: 'replace',
        includeGenes: true,
        includePets: true,
        includeImages: false,
      });
      expect(result.genes).toBe(1);
      expect(result.pets).toBe(1);
    });

    it('replace re-import keeps count stable', async () => {
      const zipData = await buildZip({ pets: [samplePet] });
      await importDatabase(zipData, {
        mode: 'replace',
        includeGenes: false,
        includePets: true,
        includeImages: false,
      });

      const db = getDb();
      const before = await db.select<{ count: number }[]>('SELECT COUNT(*) as count FROM pets');
      expect(before[0].count).toBe(1);

      // Re-importing in replace mode should clear and re-insert, ending at same count
      await importDatabase(zipData, {
        mode: 'replace',
        includeGenes: false,
        includePets: true,
        includeImages: false,
      });
      const after = await db.select<{ count: number }[]>('SELECT COUNT(*) as count FROM pets');
      expect(after[0].count).toBe(1);
    });

    it('handles empty genes and pets arrays', async () => {
      const zipData = await buildZip({ genes: [], pets: [] });
      const result = await importDatabase(zipData, {
        mode: 'replace',
        includeGenes: true,
        includePets: true,
        includeImages: false,
      });
      expect(result.genes).toBe(0);
      expect(result.pets).toBe(0);
    });

    it('imports more rows than the batch chunk size across chunk boundaries', async () => {
      // Cross both gene (~90/chunk) and pet (~40/chunk) chunk boundaries to
      // confirm chunking stitches results together correctly.
      const manyGenes = Array.from({ length: 150 }, (_, i) => ({
        ...sampleGene,
        gene: `01A${String(i).padStart(3, '0')}`,
      }));
      const manyPets = Array.from({ length: 95 }, (_, i) => ({
        ...samplePet,
        name: `Bee${i}`,
        content_hash: `hash_${i}`,
      }));
      const zipData = await buildZip({ genes: manyGenes, pets: manyPets });
      const result = await importDatabase(zipData, {
        mode: 'replace',
        includeGenes: true,
        includePets: true,
        includeImages: false,
      });
      expect(result.genes).toBe(150);
      expect(result.pets).toBe(95);

      const db = getDb();
      const geneRows = await db.select('SELECT gene FROM genes');
      const petRows = await db.select('SELECT name FROM pets');
      expect(geneRows).toHaveLength(150);
      expect(petRows).toHaveLength(95);
    });
  });
});

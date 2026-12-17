/**
 * Write `assets/impacts/excluded.json` from the maintainer's database.
 *
 * The "use for studies" switch lives only in the app's local SQLite, on
 * community rows (`study_corpus`) and on the player's own pets (`pets`, whose
 * content hash is the catalogue id once shared). The published run happens
 * elsewhere, so the flags are copied into a committed file it can read.
 * Rerun after flagging or unflagging an animal; the diff shows what moved.
 *
 *   pnpm impacts:exclusions
 *   GORGONETICS_DB=/path/to/gorgonetics.db pnpm impacts:exclusions
 *
 * Read-only: the database is opened read-only and nothing in it changes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'vitest';
import { normalizeSpecies } from '#lib/services/configService.js';
import {
  EXCLUSIONS_PATH,
  type ExcludedEntry,
  type ExclusionsFile,
  IMPACTS_DIR,
  serializeExclusions,
} from './exclusions.js';

/** Where the desktop app keeps its database on each OS (Tauri's app data dir). */
function defaultDbPath(): string {
  if (process.platform === 'win32') {
    return join(process.env.APPDATA ?? join(homedir(), 'AppData/Roaming'), 'com.gorgonetics.app/gorgonetics.db');
  }
  if (process.platform === 'darwin')
    return join(homedir(), 'Library/Application Support/com.gorgonetics.app/gorgonetics.db');
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'com.gorgonetics.app/gorgonetics.db');
}

it('exports the study exclusions', () => {
  const source = process.env.GORGONETICS_DB ?? defaultDbPath();
  if (!existsSync(source)) throw new Error(`No database at ${source}; set GORGONETICS_DB`);
  const db = new DatabaseSync(source, { readOnly: true });
  const rows = [
    ...(db.prepare('SELECT content_hash, species, name FROM study_corpus WHERE use_for_studies = 0').all() as Array<{
      content_hash: string;
      species: string;
      name: string;
    }>),
    ...(db
      .prepare("SELECT content_hash, species, name FROM pets WHERE use_for_studies = 0 AND content_hash != ''")
      .all() as Array<{ content_hash: string; species: string; name: string }>),
  ];
  db.close();

  const byHash = new Map<string, ExcludedEntry>();
  for (const row of rows) {
    if (!/^[a-f0-9]{64}$/.test(row.content_hash)) continue;
    byHash.set(row.content_hash, {
      contentHash: row.content_hash,
      species: normalizeSpecies(row.species),
      name: row.name,
    });
  }
  const file: ExclusionsFile = { schema: 1, entries: [...byHash.values()] };
  const text = serializeExclusions(file);
  const before = existsSync(EXCLUSIONS_PATH) ? readFileSync(EXCLUSIONS_PATH, 'utf-8') : null;
  if (before !== text) {
    mkdirSync(IMPACTS_DIR, { recursive: true });
    writeFileSync(EXCLUSIONS_PATH, text);
  }
  process.stdout.write(
    `${source}\n${file.entries.length} excluded animals ${before === text ? '(unchanged)' : `written to ${EXCLUSIONS_PATH}`}\n`,
  );
});

/**
 * `tests/impacts/excluded.json`: catalogue entries the published run must
 * not learn from, copied out of the maintainer's database by
 * `pnpm impacts:exclusions`. It is an input to the run, so it lives with the
 * tooling rather than in `assets/`: nothing that ships needs it.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const IMPACTS_DIR = resolve(fileURLToPath(new URL('../../assets/impacts', import.meta.url)));
export const EXCLUSIONS_PATH = resolve(fileURLToPath(new URL('./excluded.json', import.meta.url)));

export interface ExcludedEntry {
  /** The catalogue id: SHA-256 of the genome file. */
  contentHash: string;
  species: string;
  /** For people reading the file; never matched on. */
  name: string;
}

export interface ExclusionsFile {
  schema: 1;
  entries: ExcludedEntry[];
}

/** One line per entry, sorted, so adding a flag is a one-line diff. */
export function serializeExclusions(file: ExclusionsFile): string {
  const entries = [...file.entries].sort((a, b) =>
    a.species === b.species ? (a.contentHash < b.contentHash ? -1 : 1) : a.species < b.species ? -1 : 1,
  );
  const rows = entries.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
  return `{\n  "schema": 1,\n  "entries": ${rows ? `[\n${rows}\n  ]` : '[]'}\n}\n`;
}

/** Read and check the committed file. A malformed one stops the run. */
export function parseExclusions(text: string): ExclusionsFile {
  const data = JSON.parse(text) as Partial<ExclusionsFile>;
  if (data.schema !== 1 || !Array.isArray(data.entries)) throw new Error('excluded.json: unknown format');
  for (const entry of data.entries) {
    if (typeof entry?.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(entry.contentHash)) {
      throw new Error(`excluded.json: bad content hash ${JSON.stringify(entry)}`);
    }
  }
  return data as ExclusionsFile;
}

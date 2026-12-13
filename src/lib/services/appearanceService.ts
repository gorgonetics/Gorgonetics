/**
 * Appearance capture (design `appearance-study-v1.md` §1a, §1c): read the
 * game's logs, pair logged looks to imported genomes, and store them in
 * `appearance_observations`.
 *
 * Two ways in. After an import, `captureFromSaves` pairs each fresh gene
 * file with the look viewed just before it was saved (inferred). For an
 * animal imported earlier, which the game will not save again, the player
 * views it in the stable and `pairOnScreen` takes the look logged in the
 * last minute (confirmed).
 *
 * Only Windows is supported: `Player.log` and `ChatLogs/` sit next to the
 * `Reports` folder there, which is verified. Where they live on macOS and
 * Linux is not, so those platforms report the feature unavailable.
 */

import type { Pet } from '#lib/types/index.js';
import {
  type AppearanceObservation,
  appearanceSpecies,
  expectedBreedCode,
  MANUAL_WINDOW_MS,
  type ManualPick,
  observationKey,
  observationsFromPairs,
  pickManual,
  pickShownInStable,
  toObservation,
} from '#lib/utils/appearanceCapture.js';
import {
  type AnimalDescriptor,
  type AppearanceSpecies,
  type GeneFileTime,
  pairSaves,
  parseChatLog,
  parsePlayerLog,
  recentViews,
  withFileTimeSaves,
} from '#lib/utils/appearanceLog.js';
import { isTauri } from '#lib/utils/environment.js';
import { sha256Hex } from '#lib/utils/hash.js';
import { getDb, type TxStatement } from './database.js';
import { detectPlatform, getConfiguredGameFolder, isPlaceholderPath, toRelativeHome } from './gameImport.js';
import { findPetByHash } from './petService.js';

const ALL_SPECIES: readonly AppearanceSpecies[] = ['horse', 'beewasp'];

interface GameLogs {
  player: string;
  chat: string;
  geneFiles: GeneFileTime[];
  reportsDir: string;
}

export type LogsResult = { ok: true; logs: GameLogs } | { ok: false; reason: string };

function chatFileName(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `Chat-${p(d.getFullYear() % 100)}-${p(d.getMonth() + 1)}-${p(d.getDate())}.log`;
}

/** Looks can be recorded here: reading the game's logs is Windows-only for now. */
export function canRecordLooks(): boolean {
  return isTauri() && detectPlatform() === 'windows';
}

/** Read Player-prev.log and Player.log, the last four days of chat logs, and the gene files' times. */
export async function readGameLogs(): Promise<LogsResult> {
  if (!isTauri()) return { ok: false, reason: 'Only available in the desktop app.' };
  if (!canRecordLooks()) {
    return { ok: false, reason: 'Reading the game log is only supported on Windows for now.' };
  }
  const configured = await getConfiguredGameFolder();
  if (isPlaceholderPath(configured)) return { ok: false, reason: 'The game folder is not configured.' };

  const reportsDir = toRelativeHome(configured).replace(/[\\/]+$/, '');
  const gameDir = reportsDir.replace(/[\\/][^\\/]*$/, '');
  const fs = await import('@tauri-apps/plugin-fs');
  const { BaseDirectory } = await import('@tauri-apps/api/path');
  const opts = { baseDir: BaseDirectory.Home };

  let player: string;
  try {
    player = await fs.readTextFile(`${gameDir}/Player.log`, opts);
  } catch (err) {
    return { ok: false, reason: `Could not read Player.log next to the Reports folder (${String(err)}).` };
  }
  // The game keeps the previous launch's log as Player-prev.log. Read first,
  // so saves from before a restart still pair; each file starts with its own
  // login line, which re-anchors the clock.
  try {
    player = `${await fs.readTextFile(`${gameDir}/Player-prev.log`, opts)}\n${player}`;
  } catch {
    // No previous launch.
  }

  // The previous launch may be days old, and a session can cross midnight.
  const now = new Date();
  const chats: string[] = [];
  for (const back of [3, 2, 1, 0]) {
    const day = new Date(now.getTime() - back * 86_400_000);
    try {
      chats.push(await fs.readTextFile(`${gameDir}/ChatLogs/${chatFileName(day)}`, opts));
    } catch {
      // No chat log that day; the gene file times cover the saves.
    }
  }

  const geneFiles: GeneFileTime[] = [];
  try {
    for (const e of await fs.readDir(reportsDir, opts)) {
      if (!e.isFile || !/^Genes_.*\.txt$/.test(e.name)) continue;
      const info = await fs.stat(`${reportsDir}/${e.name}`, opts);
      if (info.mtime) geneFiles.push({ file: e.name, modifiedAt: info.mtime.getTime() });
    }
  } catch (err) {
    console.warn('appearance: could not list gene file times', err);
  }
  return { ok: true, logs: { player, chat: chats.join('\n'), geneFiles, reportsDir } };
}

// --- storage ---

interface ObservationRow {
  id: number;
  content_hash: string;
  species: string;
  breed_code: string;
  params: string;
  descriptor_key: string;
  viewed_at: string;
  status: string;
  source: string;
  gap_ms: number | null;
}

/** A stored observation, with its row id (to remove it). */
export type StoredObservation = AppearanceObservation & { id: number };

export async function listObservations(): Promise<StoredObservation[]> {
  const rows = await getDb().select<ObservationRow[]>('SELECT * FROM appearance_observations');
  return rows.map((r) => ({
    id: r.id,
    content_hash: r.content_hash,
    species: r.species as AppearanceSpecies,
    breed_code: r.breed_code,
    params: JSON.parse(r.params) as Record<string, number>,
    descriptor_key: r.descriptor_key,
    viewed_at: r.viewed_at,
    status: r.status as AppearanceObservation['status'],
    source: r.source as AppearanceObservation['source'],
    gap_ms: r.gap_ms,
  }));
}

/** The looks stored for one genome, newest view first. */
export async function observationsFor(contentHash: string): Promise<StoredObservation[]> {
  return (await listObservations())
    .filter((o) => o.content_hash === contentHash)
    .sort((a, b) => b.viewed_at.localeCompare(a.viewed_at));
}

/** Remove one stored look (a wrong pairing). */
export async function deleteObservation(id: number): Promise<void> {
  await getDb().execute('DELETE FROM appearance_observations WHERE id = $id', { id });
}

/** Store observations not stored yet, and confirm stored ones a confirmed copy names. Returns how many were new. */
export async function recordObservations(observations: readonly AppearanceObservation[]): Promise<number> {
  if (observations.length === 0) return 0;
  // Deduped here rather than by `INSERT OR IGNORE` alone: the in-memory
  // adapter used by tests does not enforce the table's UNIQUE key.
  const existing = new Set((await listObservations()).map(observationKey));
  const created = new Date().toISOString();
  const statements: TxStatement[] = [];
  let added = 0;
  for (const o of observations) {
    const key = observationKey(o);
    if (existing.has(key)) {
      // The player confirming a look stored as inferred (from a gene save).
      if (o.status === 'confirmed') {
        statements.push({
          sql: `UPDATE appearance_observations SET status = $status
            WHERE content_hash = $hash AND descriptor_key = $key AND viewed_at = $viewed`,
          params: { status: 'confirmed', hash: o.content_hash, key: o.descriptor_key, viewed: o.viewed_at },
        });
      }
      continue;
    }
    existing.add(key);
    added++;
    statements.push({
      sql: `INSERT OR IGNORE INTO appearance_observations
        (content_hash, species, breed_code, params, descriptor_key, viewed_at, status, source, gap_ms, created_at)
        VALUES ($hash, $species, $breed, $params, $key, $viewed, $status, $source, $gap, $created)`,
      params: {
        hash: o.content_hash,
        species: o.species,
        breed: o.breed_code,
        params: JSON.stringify(o.params),
        key: o.descriptor_key,
        viewed: o.viewed_at,
        status: o.status,
        source: o.source,
        gap: o.gap_ms,
        created,
      },
    });
  }
  if (statements.length > 0) await getDb().transaction(statements);
  return added;
}

// --- capture ---

/**
 * Pair the gene files saved while Player.log or Player-prev.log was written with
 * the look viewed before each save, and store the pairs as inferred. Runs
 * after an import; a file whose genome is not imported is left for later.
 */
export async function captureFromSaves(): Promise<{ stored: number } | { error: string }> {
  const read = await readGameLogs();
  if (!read.ok) return { error: read.reason };
  const { logs } = read;
  const descriptors = parsePlayerLog(logs.player, ALL_SPECIES);
  if (descriptors.length === 0) return { stored: 0 };

  const { saves } = withFileTimeSaves(parseChatLog(logs.chat), logs.geneFiles, {
    from: descriptors[0].at - 60_000,
    to: Number.POSITIVE_INFINITY,
  });

  const fs = await import('@tauri-apps/plugin-fs');
  const { BaseDirectory } = await import('@tauri-apps/api/path');
  const hashOf = new Map<string, string>();
  const genomeSpecies: Record<string, AppearanceSpecies> = {};
  const genomeBreeds: Record<string, string> = {};
  for (const save of saves) {
    if (hashOf.has(save.file)) continue;
    let pet: Pet | null = null;
    try {
      const text = await fs.readTextFile(`${logs.reportsDir}/${save.file}`, { baseDir: BaseDirectory.Home });
      const hash = await sha256Hex(text);
      pet = await findPetByHash(hash);
      if (pet) hashOf.set(save.file, hash);
    } catch {
      continue;
    }
    const species = pet ? appearanceSpecies(pet.species) : null;
    if (!pet || !species) continue;
    genomeSpecies[save.file] = species;
    const breed = expectedBreedCode(pet);
    if (breed) genomeBreeds[save.file] = breed;
  }

  // A file holds only its last save: an earlier save under the same name
  // (another animal with that name, overwritten since) is not the genome
  // now on disk, so only the newest save of each file is paired.
  const newest = new Map<string, number>();
  for (const save of saves) newest.set(save.file, Math.max(newest.get(save.file) ?? save.at, save.at));
  const pairs = pairSaves(descriptors, saves, { genomeSpecies, genomeBreeds }).filter(
    (p) => p.save.at === newest.get(p.save.file),
  );
  const stored = await recordObservations(observationsFromPairs(pairs, hashOf));
  return { stored };
}

export type OnScreenResult =
  | { kind: 'stored'; descriptor: AnimalDescriptor }
  | { kind: 'choose'; descriptors: AnimalDescriptor[] }
  | { kind: 'error'; reason: string };

/**
 * The player says `pet` is on screen in the stable: pair it with the look
 * logged in the last minute. With `chosenKey`, store that candidate (after
 * a `choose` answer). Stored as confirmed. With `mode` 'stable-panel' (Read stable)
 * the newest look is taken, as the animal open in the stable. With `replace`, the pet's other looks
 * are removed once the new one is stored (correcting a wrong pairing).
 */
export async function pairOnScreen(
  pet: Pet,
  chosenKey?: string,
  replace = false,
  mode: 'manual' | 'stable-panel' = 'manual',
): Promise<OnScreenResult> {
  const species = appearanceSpecies(pet.species);
  if (!species) return { kind: 'error', reason: 'Only horses, bees and wasps are studied.' };
  const read = await readGameLogs();
  if (!read.ok) return { kind: 'error', reason: read.reason };

  const descriptors = parsePlayerLog(read.logs.player, [species]);
  const candidates = recentViews(descriptors, species, Date.now(), MANUAL_WINDOW_MS);
  const ownerOfKey = new Map((await listObservations()).map((o) => [o.descriptor_key, o.content_hash]));
  // Read stable knows the animal is the one open in the stable, so the newest
  // look is its own; a manual pair only knows it loaded in the last minute.
  const pick: ManualPick =
    mode === 'stable-panel' ? pickShownInStable(pet, candidates, ownerOfKey) : pickManual(pet, candidates, ownerOfKey);

  let descriptor: AnimalDescriptor | undefined;
  if (pick.kind === 'none') return { kind: 'error', reason: pick.reason };
  if (pick.kind === 'one') descriptor = pick.descriptor;
  else {
    descriptor = chosenKey ? pick.descriptors.find((d) => d.key === chosenKey) : undefined;
    if (!descriptor) return { kind: 'choose', descriptors: pick.descriptors };
  }
  await recordObservations([toObservation(pet.content_hash, descriptor, 'confirmed', 'manual', null)]);
  if (replace) {
    // A correction: the look just confirmed supersedes this pet's others.
    for (const o of await observationsFor(pet.content_hash)) {
      if (o.descriptor_key !== descriptor.key) await deleteObservation(o.id);
    }
  }
  return { kind: 'stored', descriptor };
}

/** Content hashes with at least one stored look. */
export async function observedHashes(): Promise<Set<string>> {
  return new Set((await listObservations()).map((o) => o.content_hash));
}

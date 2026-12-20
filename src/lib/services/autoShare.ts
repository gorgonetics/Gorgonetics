/**
 * Auto-share-on-import: when the user opts in, freshly imported pets are
 * published to the public community catalogue automatically.
 *
 * Gated by the `community.autoShareOnImport` setting, which is OFF by default —
 * sharing is privacy-sensitive (it publishes a pet to the public Firestore
 * catalogue), so nothing is ever shared unless the user explicitly enables it.
 *
 * Reuses `shareService.uploadPets`, so it inherits the bulk path's guarantees:
 * sequential writes (Spark-quota friendly), per-pet error isolation, idempotent
 * dedupe on `content_hash` (`already-shared`), and skipping legacy rows that
 * have no shareable genome text. Failures never throw out of here — the caller's
 * import must succeed regardless of whether the share did.
 *
 * Attribute gate: a freshly-imported pet only has correct attributes when they
 * were parsed from a structured name (Horse or BeeWasp); otherwise `petService`
 * stores all-50 defaults that the user must hand-edit. Auto-sharing those would
 * publish wrong data with no review, so auto-share only publishes pets whose
 * name parses structurally. Everything else (pets with unstructured names)
 * is held back for a manual, reviewed share. The catalogue is add-only, so a
 * user who later corrects a manually-shared pet's attributes re-shares to
 * append a superseding entry.
 */
import { get } from 'svelte/store';
import { isPlaceholderConfig } from '#lib/firebase.js';
import { getDb } from '#lib/services/database.js';
import { pets } from '#lib/stores/pets.js';
import { settings, settingsActions } from '#lib/stores/settings.js';
import type { Pet } from '#lib/types/index.js';
import { appearanceSpecies } from '#lib/utils/appearanceCapture.js';
import { sha256Hex } from '#lib/utils/hash.js';
import { PANEL_ATTRIBUTES } from '#lib/utils/panelAttributes.js';
import { ATTRIBUTE_KEYS } from '#lib/utils/sharedPet.js';
import type { ShareExtras } from '#lib/utils/shareExtras.js';
import { parseStructuredPetName } from './nameParser.js';
import { loadShareExtras } from './shareExtrasService.js';
import {
  type BulkUploadSummary,
  COMMUNITY_TAG,
  sanitizeTags,
  type UploadPetOptions,
  uploadPet,
  uploadPets,
} from './shareService.js';

/** Settings key for the opt-in toggle. */
export const AUTO_SHARE_ON_IMPORT = 'community.autoShareOnImport';

/** True when the setting is on AND this build can actually reach the catalogue. */
export function autoShareEnabled(): boolean {
  return !isPlaceholderConfig && get(settings)[AUTO_SHARE_ON_IMPORT] === true;
}

/**
 * Share the just-imported pets identified by `petIds`, if auto-share is enabled.
 *
 * Resolves the ids against the live `pets` store, so callers must refresh it
 * (`loadPets()`) before calling — both import paths already do. Returns the
 * bulk summary, or `null` when sharing was skipped (disabled, not configured,
 * or nothing to share). Never rejects.
 */
export async function autoShareImportedPets(petIds: number[]): Promise<BulkUploadSummary | null> {
  if (petIds.length === 0 || !autoShareEnabled()) return null;

  const wanted = new Set(petIds);
  // Strip notes: auto-share has no per-pet review step, so — like the bulk-share
  // flow (BulkSharePetDialog) — it must never publish the private local notes
  // field. Opting notes in stays exclusive to per-pet sharing (SharePetDialog).
  const toShare = get(pets)
    .filter((p) => wanted.has(p.id))
    // Only pets with known-good (structured-name-parsed) attributes; skip the
    // rest so we never auto-publish default-50 placeholders.
    .filter((p) => parseStructuredPetName(p.name, p.species) !== null)
    .map((p) => ({ ...p, notes: '' }));
  if (toShare.length === 0) return null;

  try {
    // Throttle + retry like the other bulk callers (bulkShare / BulkSharePetDialog)
    // so a large auto-import batch stays within the Firestore Spark write quota
    // instead of tripping resource-exhausted and silently dropping later pets.
    return await uploadPets(toShare, { interRequestDelayMs: 150, maxQuotaRetries: 5 });
  } catch (err) {
    // uploadPets isolates per-pet errors internally, so reaching here means an
    // unexpected failure (e.g. genome-text loader throwing). Swallow it — a
    // failed auto-share must never break the import that triggered it.
    console.warn('auto-share on import failed:', err);
    return null;
  }
}

/** One-line, user-facing summary of an auto-share run, or null if nothing notable. */
export function summarizeAutoShare(summary: BulkUploadSummary | null): string | null {
  if (!summary) return null;
  const parts: string[] = [];
  if (summary.created > 0) parts.push(`${summary.created} shared to community`);
  if (summary.alreadyShared > 0) parts.push(`${summary.alreadyShared} already shared`);
  if (summary.failed > 0) parts.push(`${summary.failed} failed to share`);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * Settings key: content_hash -> fingerprint of what auto-share last checked
 * against the catalogue for that pet (see `sweepAutoShare`).
 */
export const AUTO_SHARE_SYNCED = 'community.autoShareSynced';

/**
 * Quiet shares (stable reads and sweep pets) run one after another, so two
 * writes for one pet can't both see the old entry and append the same
 * correction twice. The sweep queues one task per pet, so a read share
 * waits for one pet at most, not for the whole sweep.
 */
let shareTail: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = shareTail.then(task);
  shareTail = run.catch(() => undefined);
  return run;
}

/** Hashes the import ledger marks as from the community catalogue; only `hash` when given. */
export async function communityLedger(hash?: string): Promise<Set<string>> {
  const rows = await getDb().select<{ content_hash: string }[]>(
    hash === undefined
      ? "SELECT content_hash FROM imported_files WHERE source_path LIKE 'community:%'"
      : "SELECT content_hash FROM imported_files WHERE source_path LIKE 'community:%' AND content_hash = $hash",
    hash === undefined ? undefined : { hash },
  );
  return new Set(rows.map((r) => r.content_hash));
}

/**
 * True when the pet is another player's catalogue entry brought in from the
 * Community tab. The import ledger alone is not enough: a backup restore
 * and old backfills rewrite its source path, so the community tag counts
 * too. `stabled` does not: players unstable their own pets as well.
 */
export function fromCommunity(pet: Pet, ledger: Set<string>): boolean {
  return ledger.has(pet.content_hash) || (pet.tags ?? []).includes(COMMUNITY_TAG);
}

type PanelAttributes = Record<string, { value: number; capped?: boolean }>;

/** The attributes the last stable-panel read saw for this genome, if any. */
async function panelAttributes(hash: string): Promise<PanelAttributes> {
  const rows = await getDb().select<{ attributes: string }[]>(
    'SELECT attributes FROM stable_panel_reads WHERE content_hash = $hash',
    { hash },
  );
  try {
    return rows[0] ? JSON.parse(rows[0].attributes) : {};
  } catch {
    return {};
  }
}

/**
 * True when the pet's attributes came from the game, so a quiet share may
 * publish them: its name parses structurally, or the stable panel showed
 * every attribute of its species and each agrees with the stored value
 * ("100+" agrees with 100 or more). A panel read where some attributes were
 * not visible does not count. `attributes_measured` is not enough on its
 * own: one value typed in by hand sets it while the rest are still 50.
 */
async function attributesFromGame(pet: Pet): Promise<boolean> {
  if (parseStructuredPetName(pet.name, pet.species) !== null) return true;
  const species = appearanceSpecies(pet.species);
  const keys = species ? (PANEL_ATTRIBUTES[species] ?? []) : [];
  if (keys.length === 0) return false;
  const panel = await panelAttributes(pet.content_hash).catch((): PanelAttributes => ({}));
  if (!keys.every((k) => k in panel)) return false;
  const stored = pet as unknown as Record<string, number | null | undefined>;
  return keys.every((k) => {
    const app = stored[k] ?? null;
    const g = panel[k];
    return app !== null && (g.capped ? app >= g.value : app === g.value);
  });
}

const CORRECTION_ONLY: UploadPetOptions = { onlyIfShared: true, keepPublishedMetadata: true };

/**
 * Upload options for a share nobody reviewed: a pet whose attributes came
 * from the game is shared in full, first share included; any other pet only
 * gets a correction to an entry already in the catalogue, keeping its
 * attributes and tags.
 */
function quietShareOptions(fromGame: boolean): UploadPetOptions {
  return fromGame ? {} : CORRECTION_ONLY;
}

/**
 * After a stable read, publish this pet with what was read (look, mutations,
 * parents), if auto-share is on. A pet whose attributes came from the game
 * (`attributesFromGame`) is published like an import would be, first share
 * included: a read is often how a pet with a plain name gets its
 * attributes, and import auto-share held it back until then. Any other pet,
 * and any pet from the Community tab, is only corrected when it is in the
 * catalogue already, keeping the catalogue's attributes and tags, so
 * unreviewed values are never published; only the extras change. Never
 * rejects.
 */
export function autoShareReadPet(petId: number): Promise<BulkUploadSummary | null> {
  return enqueue(() => shareReadPet(petId));
}

async function shareReadPet(petId: number): Promise<BulkUploadSummary | null> {
  if (!autoShareEnabled()) return null;
  const pet = get(pets).find((p) => p.id === petId);
  if (!pet) return null;
  try {
    const community = fromCommunity(pet, await communityLedger(pet.content_hash));
    // Another player's pet: its name and breed are the owner's, so an
    // importer's local rename stays local.
    const options = community
      ? { ...CORRECTION_ONLY, keepPublishedNames: true }
      : quietShareOptions(await attributesFromGame(pet));
    return await uploadPets([{ ...pet, notes: '' }], {
      maxQuotaRetries: 5,
      upload: (p, db) => uploadPet(p, db, options),
    });
  } catch (err) {
    console.warn('auto-share after a stable read failed:', err);
    return null;
  }
}

/** Fingerprint of everything auto-share would publish for this pet. */
function shareFingerprint(pet: Pet, fromGame: boolean, extras: ShareExtras): Promise<string> {
  const record = pet as unknown as Record<string, unknown>;
  return sha256Hex(
    JSON.stringify({
      fromGame,
      attributes: ATTRIBUTE_KEYS.map((k) => record[k] ?? null),
      name: pet.name ?? '',
      breed: pet.breed ?? '',
      tags: [...sanitizeTags(pet.tags)].sort(),
      extras,
    }),
  );
}

function readSynced(): Record<string, string> {
  const stored = get(settings)[AUTO_SHARE_SYNCED];
  return stored && typeof stored === 'object' ? { ...(stored as Record<string, string>) } : {};
}

let sweeping: Promise<BulkUploadSummary | null> | null = null;

/**
 * Background catch-up for auto-share: publish every local pet whose
 * shareable data changed since auto-share last checked it, so players never
 * have to re-share by hand. A pet counts as changed when its fingerprint
 * (attributes, name, breed, tags, look, mutations, parents) differs from the one stored
 * under `AUTO_SHARE_SYNCED`; the first sweep checks every pet once. Each pet
 * is shared as a stable read shares it, from the store as it is when its
 * turn comes, and the catalogue dedupes, so a pet that is up to date costs
 * reads only. Failed pets keep their old fingerprint and are tried on the
 * next sweep. Wild pets and pets from the Community tab are never swept.
 * Turning auto-share off stops the sweep before its next pet. One sweep
 * runs at a time. Never rejects.
 */
export function sweepAutoShare(): Promise<BulkUploadSummary | null> {
  sweeping ??= runSweep().finally(() => {
    sweeping = null;
  });
  return sweeping;
}

/**
 * Sweep once the pet list has loaded. Startup loads can race, so the first
 * resolved `loadPets()` may leave the store empty for a moment; this waits
 * for the first non-empty list instead. A player with no pets is not swept.
 */
export function sweepAutoShareWhenPetsLoad(): void {
  let started = false;
  let unsubscribe: (() => void) | undefined;
  unsubscribe = pets.subscribe((list) => {
    if (started || list.length === 0) return;
    started = true;
    queueMicrotask(() => unsubscribe?.());
    void sweepAutoShare();
  });
  if (started) unsubscribe();
}

type SweepItem = BulkUploadSummary['items'][number];

/**
 * Upload options for a pet the player just edited by hand. The edit is the
 * review: the pet's own attributes and tags are published, but only as a
 * correction to an entry already shared, unless they came from the game, when
 * the first share goes ahead as it would for an import.
 */
function editedShareOptions(fromGame: boolean): UploadPetOptions {
  return fromGame ? {} : { onlyIfShared: true };
}

/**
 * Share one pet for the sweep, as it is in the store now. Null when skipped.
 * `edited`: the player just changed it by hand (see `autoShareChangedPets`).
 */
async function sweepPet(petId: number, synced: Record<string, string>, edited = false): Promise<SweepItem | null> {
  if (!autoShareEnabled()) return null;
  const pet = get(pets).find((p) => p.id === petId);
  if (!pet?.content_hash || pet.wild) return null;
  if (fromCommunity(pet, await communityLedger(pet.content_hash))) return null;
  const extras = await loadShareExtras(pet.content_hash).catch(() => ({}) as ShareExtras);
  const fromGame = await attributesFromGame(pet);
  const fingerprint = await shareFingerprint(pet, fromGame, extras);
  if (synced[pet.content_hash] === fingerprint) return null;
  const summary = await uploadPets([{ ...pet, notes: '' }], {
    maxQuotaRetries: 5,
    shouldCancel: () => !autoShareEnabled(),
    upload: (p, db) =>
      uploadPet(p, db, { ...(edited ? editedShareOptions(fromGame) : quietShareOptions(fromGame)), extras }),
  });
  const item = summary.items[0];
  // A result with a content hash reached the catalogue (shared, already
  // there, or held back by the options); a failure or a pet with no genome
  // text has none and is tried again next time.
  if (item && item.status !== 'failed' && item.contentHash) synced[pet.content_hash] = fingerprint;
  return item ?? null;
}

/**
 * Re-share pets the player just edited (attributes, name, breed, tags; "Use
 * game values" included), if auto-share is on, so a correction reaches the
 * catalogue now rather than at the next startup sweep. Each pet goes through
 * the sweep's own path, with its fingerprint gate and skips (wild,
 * community), but as a reviewed share: a hand edit publishes the pet's own
 * attributes and tags to an entry already shared (`editedShareOptions`),
 * where the sweep would keep the catalogue's. Only the fingerprints of these
 * pets are written back, over the latest stored map, so a sweep running at
 * the same time keeps its own. Never rejects.
 */
export async function autoShareChangedPets(petIds: readonly number[]): Promise<void> {
  if (petIds.length === 0 || !autoShareEnabled()) return;
  try {
    const synced = readSynced();
    const before = { ...synced };
    for (const id of petIds) {
      await enqueue(() => sweepPet(id, synced, true)).catch((err) => {
        console.warn('auto-share after an edit: a pet failed:', err);
      });
    }
    const changed = Object.keys(synced).filter((hash) => synced[hash] !== before[hash]);
    if (changed.length === 0) return;
    const latest = readSynced();
    for (const hash of changed) latest[hash] = synced[hash];
    await settingsActions.update(AUTO_SHARE_SYNCED, latest);
  } catch (err) {
    console.warn('auto-share after an edit failed:', err);
  }
}

async function runSweep(): Promise<BulkUploadSummary | null> {
  if (!autoShareEnabled()) return null;
  try {
    const synced = readSynced();
    const ledger = await communityLedger();
    // Cheap first pass on the current store; each pet is checked again,
    // fresh, when its turn comes.
    const ids = get(pets)
      .filter((p) => p.content_hash && !p.wild && !fromCommunity(p, ledger))
      .map((p) => p.id);
    const items: SweepItem[] = [];
    for (const id of ids) {
      if (!autoShareEnabled()) break;
      const item = await enqueue(() => sweepPet(id, synced)).catch((err) => {
        console.warn('auto-share sweep: a pet failed:', err);
        return null;
      });
      if (!item) continue;
      items.push(item);
      await new Promise((resolve) => setTimeout(resolve, sweepDelayMs));
    }
    const live = new Set(get(pets).map((p) => p.content_hash));
    for (const hash of Object.keys(synced)) if (!live.has(hash)) delete synced[hash];
    await settingsActions.update(AUTO_SHARE_SYNCED, synced);
    if (items.length === 0) return null;
    return {
      created: items.filter((i) => i.status === 'created').length,
      alreadyShared: items.filter((i) => i.status === 'already-shared').length,
      skipped: items.filter((i) => i.status === 'skipped').length,
      failed: items.filter((i) => i.status === 'failed').length,
      items,
    };
  } catch (err) {
    console.warn('auto-share sweep failed:', err);
    return null;
  }
}

/** Pause between swept pets, in ms, to ease the per-second write quota. */
let sweepDelayMs = 150;

/** Test seam: shorten the pause between swept pets. */
export function setSweepDelayForTests(ms: number): void {
  sweepDelayMs = ms;
}

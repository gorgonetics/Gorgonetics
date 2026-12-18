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
import { sha256Hex } from '#lib/utils/hash.js';
import { ATTRIBUTE_KEYS } from '#lib/utils/sharedPet.js';
import type { ShareExtras } from '#lib/utils/shareExtras.js';
import { parseStructuredPetName } from './nameParser.js';
import { loadShareExtras } from './shareExtrasService.js';
import { type BulkUploadSummary, sanitizeTags, type UploadPetOptions, uploadPet, uploadPets } from './shareService.js';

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
 * Shares started by stable reads and sweeps, run one after another, so two
 * runs can't both see the old entry and append the same correction twice.
 */
let readShareTail: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = readShareTail.then(task);
  readShareTail = run.catch(() => undefined);
  return run;
}

/** True when the pet's attributes are readings, not all-50 defaults. */
function attributesMeasured(pet: Pet): boolean {
  return pet.attributes_measured === true || parseStructuredPetName(pet.name, pet.species) !== null;
}

/**
 * Upload options for a share nobody reviewed: a pet with measured attributes
 * is shared in full, first share included; any other pet only gets a
 * correction to an entry already in the catalogue, keeping its attributes.
 */
function unreviewedShareOptions(pet: Pet): UploadPetOptions {
  return attributesMeasured(pet) ? {} : { onlyIfShared: true, keepPublishedMetadata: true };
}

/**
 * After a stable read, publish this pet with what was read (look, mutations,
 * parents), if auto-share is on. A pet whose attributes are readings (from a
 * structured name, the stable panel, or typed in by hand) is published like
 * an import would be, first share included: a read is often how a pet with
 * a plain name gets its attributes, and import auto-share held it back until
 * then. Any other pet is only corrected when it is in the catalogue already,
 * keeping the catalogue's attributes and tags, so unreviewed defaults are
 * never published; only the extras change. Reads queue behind each other,
 * so two quick reads of one pet can't both see the old entry and append the
 * same correction twice. Never rejects.
 */
export function autoShareReadPet(petId: number): Promise<BulkUploadSummary | null> {
  return enqueue(() => shareReadPet(petId));
}

async function shareReadPet(petId: number): Promise<BulkUploadSummary | null> {
  if (!autoShareEnabled()) return null;
  const pet = get(pets).find((p) => p.id === petId);
  if (!pet) return null;
  const options = unreviewedShareOptions(pet);
  try {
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
async function shareFingerprint(pet: Pet, extras: ShareExtras): Promise<string> {
  const record = pet as unknown as Record<string, unknown>;
  return sha256Hex(
    JSON.stringify({
      measured: attributesMeasured(pet),
      attributes: ATTRIBUTE_KEYS.map((k) => record[k] ?? null),
      tags: [...sanitizeTags(pet.tags)].sort(),
      extras,
    }),
  );
}

/**
 * Background catch-up for auto-share: publish every local pet whose
 * shareable data changed since auto-share last checked it, so players never
 * have to re-share by hand. A pet counts as changed when its fingerprint
 * (attributes, tags, look, mutations, parents) differs from the one stored
 * under `AUTO_SHARE_SYNCED`; the first sweep checks every pet once. Each pet
 * is shared like a stable read shares it (`unreviewedShareOptions`), and the
 * catalogue dedupes, so a pet that is already up to date costs reads only.
 * Failed pets keep their old fingerprint and are tried on the next sweep.
 * Wild, demo, read-only and community-imported pets are never swept.
 * Runs in the same queue as read shares. Never rejects.
 */
export function sweepAutoShare(): Promise<BulkUploadSummary | null> {
  return enqueue(runSweep);
}

/**
 * Hashes of pets imported from the community catalogue. They are another
 * player's entries: re-sharing them would append a correction to it.
 */
async function communityHashes(): Promise<Set<string>> {
  const rows = await getDb().select<{ content_hash: string }[]>(
    "SELECT content_hash FROM imported_files WHERE source_path LIKE 'community:%'",
  );
  return new Set(rows.map((r) => r.content_hash));
}

/** Wild, demo and read-only pets are never the player's to share. */
function sweepable(pet: Pet): boolean {
  return !pet.wild && !pet.is_demo && !pet.readonly;
}

async function runSweep(): Promise<BulkUploadSummary | null> {
  if (!autoShareEnabled()) return null;
  try {
    const stored = get(settings)[AUTO_SHARE_SYNCED];
    const synced: Record<string, string> =
      stored && typeof stored === 'object' ? { ...(stored as Record<string, string>) } : {};
    const due: Array<{ pet: Pet; extras: ShareExtras; fingerprint: string }> = [];
    const fromCommunity = await communityHashes();
    for (const pet of get(pets)) {
      if (!pet.content_hash || !sweepable(pet) || fromCommunity.has(pet.content_hash)) continue;
      const extras = await loadShareExtras(pet.content_hash).catch(() => ({}) as ShareExtras);
      const fingerprint = await shareFingerprint(pet, extras);
      if (synced[pet.content_hash] !== fingerprint) due.push({ pet, extras, fingerprint });
    }
    if (due.length === 0) return null;

    const byId = new Map(due.map((d) => [d.pet.id, d]));
    const summary = await uploadPets(
      due.map((d) => ({ ...d.pet, notes: '' })),
      {
        interRequestDelayMs: 150,
        maxQuotaRetries: 5,
        upload: (p, db) => {
          const entry = byId.get(p.id);
          return uploadPet(p, db, { ...unreviewedShareOptions(p), extras: entry?.extras });
        },
      },
    );
    // A result with a content hash reached the catalogue (shared, already
    // there, or held back by the options); a failure or a pet with no genome
    // text has none and is tried again next time.
    for (const item of summary.items) {
      const entry = byId.get(item.petId);
      if (entry && item.status !== 'failed' && item.contentHash) synced[entry.pet.content_hash] = entry.fingerprint;
    }
    const live = new Set(get(pets).map((p) => p.content_hash));
    for (const hash of Object.keys(synced)) if (!live.has(hash)) delete synced[hash];
    await settingsActions.update(AUTO_SHARE_SYNCED, synced);
    return summary;
  } catch (err) {
    console.warn('auto-share sweep failed:', err);
    return null;
  }
}

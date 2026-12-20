/**
 * Adapt a catalogue `SharedPet` into the `Pet` shape the gene visualizer
 * and stats table expect, so a community pet can be previewed with the
 * exact same components as a local one — without ever inserting it into
 * the local database.
 *
 * The visualizer keys off `species` / `breed` / `name` and reads the eight
 * attribute columns off the pet object; its grid comes from the
 * `gridOverride` prop (built via `genomeTextToGrid`), so the synthetic
 * `id` is never used to hit the DB. Attribute values come from the
 * uploader's published `attributes` map when present; legacy entries
 * without it fall back to the neutral default, matching what the importer
 * would re-derive.
 */

import { DEFAULT_ATTRIBUTE_VALUE, type Pet, type SharedPet } from '#lib/types/index.js';

/** Sentinel id for a not-in-DB preview pet. Never persisted or queried. */
export const PREVIEW_PET_ID = -1;

/**
 * The eight published attribute columns, in wire order. Single source of truth
 * shared by the upload payload (shareService), the read adapter (this module),
 * and the community table columns (CommunityPetTable) so they can't drift.
 */
export const ATTRIBUTE_KEYS = [
  'intelligence',
  'toughness',
  'friendliness',
  'ruggedness',
  'enthusiasm',
  'virility',
  'ferocity',
  'temperament',
] as const;

/**
 * Whether attribute values are readings rather than the untouched default.
 *
 * Nothing can write a non-default value without a measurement behind it:
 * `uploadPet` stores either the values a structured name carries or
 * `DEFAULT_ATTRIBUTE_VALUE` across the board, and the only other writer is
 * the editor. So one value off the default is proof.
 *
 * Stands in for `Pet.attributes_measured` wherever that flag is not
 * available — a community animal, whose provenance the catalogue does not
 * publish, or a row that predates the column.
 *
 * Errs towards excluding: an animal genuinely measured at the default on all
 * eight reads as unmeasured. That costs one subject, where the opposite error
 * feeds the solver defaults dressed as data.
 *
 * Takes a loose row so a raw database or archive row can be passed as it is;
 * a non-numeric value is no evidence either way.
 */
export function carriesReadings(attributes: Record<string, unknown> | undefined): boolean {
  if (!attributes) return false;
  return ATTRIBUTE_KEYS.some((key) => {
    const value = attributes[key];
    return typeof value === 'number' && value !== DEFAULT_ATTRIBUTE_VALUE;
  });
}

/**
 * Resolve a catalogue entry's identity from its FIRST-share doc. The
 * catalogue is add-only and reads collapse a hash to its latest entry —
 * but only attributes/tags/notes are latest-wins; the identity fields
 * (name/character/species/gender/breed/breeder) belong to the first share.
 * `firestore.rules` enforces that binding for new writes, except for name
 * and breed (identityMatchesFirstShare); this client-side merge is defence
 * in depth for corrections that predate the rule (issue #393 — a hostile
 * "correction" could rename/re-species someone else's published pet).
 * Name and breed are then resolved across all the entry's docs by
 * `resolveNameAndBreed`.
 *
 * Returns `latest` with the six identity fields overwritten from `base`.
 * When `latest` IS the base entry the merge is a no-op.
 */
export function mergeCorrectionIdentity(latest: SharedPet, base: SharedPet): SharedPet {
  return {
    ...latest,
    name: base.name,
    character: base.character,
    species: base.species,
    gender: base.gender,
    breed: base.breed,
    breeder: base.breeder,
  };
}

/**
 * First app version whose corrections publish the owner's name and breed.
 * Earlier versions copy the first share's values onto every correction.
 */
export const NAME_BREED_CORRECTIONS_SINCE = [0, 13, 3] as const;

function atLeast(version: string, min: readonly number[]): boolean {
  const parts = version.split(/[.+-]/).map((p) => Number.parseInt(p, 10));
  for (let i = 0; i < min.length; i++) {
    const v = Number.isFinite(parts[i]) ? parts[i] : 0;
    if (v !== min[i]) return v > min[i];
  }
  return true;
}

type NameBreedDoc = Pick<SharedPet, 'name' | 'breed' | 'isCorrection' | 'appVersion'>;

/**
 * The name and breed a catalogue entry resolves to, from its metadata docs
 * ordered newest first. Both are correction-eligible: an owner often fixes
 * them after the first share (an unstructured name parses to no breed; a
 * structured name can carry a typo).
 *
 * The newest doc with an opinion wins. A blank value has none. Nor does a
 * correction from an app older than `NAME_BREED_CORRECTIONS_SINCE` that
 * repeats the first share's value: those apps copy it onto every
 * correction, so counting it would let any later attribute or look
 * correction from an old app undo a rename. With no base doc in hand (a
 * page of the list without it), the newest non-blank value wins.
 */
export function resolveNameAndBreed(
  newestFirst: readonly NameBreedDoc[],
  base: NameBreedDoc | undefined,
): { name: string; breed: string } {
  const pick = (key: 'name' | 'breed'): string => {
    for (const doc of newestFirst) {
      const value = doc[key];
      if (!value) continue;
      if (!doc.isCorrection || !base) return value;
      if (value !== base[key] || atLeast(doc.appVersion ?? '', NAME_BREED_CORRECTIONS_SINCE)) return value;
    }
    return base?.[key] ?? '';
  };
  return { name: pick('name'), breed: pick('breed') };
}

/**
 * Collapse the add-only catalogue to one row per content hash, keeping the
 * latest. `listPets` pages newest-first, and a correction always has a later
 * `uploadedAt` than the base entry it supersedes, so the newest entry for a
 * hash is always encountered first — keep-first-seen therefore keeps the
 * latest and preserves the newest-first display order. Deduping the whole
 * accumulated list (not just each page) also catches the case where a base
 * entry and its correction straddle a page boundary.
 *
 * Identity binding (issue #393): character/species/gender/breeder belong to
 * the first-share entry. When the kept row is a correction and its base
 * (first-share) entry is in the accumulated list, the base's identity fields
 * overwrite the correction's. Name and breed are resolved across every doc
 * seen for the hash (`resolveNameAndBreed`), as `getSharedPet` resolves them,
 * so the list, the detail view and the study corpus agree.
 *
 * Accepted residual risk (review #3): a correction paged in before its base
 * shows the correction's own identity in the list. For rule-compliant docs
 * that identity equals the base's, so it's correct; only a legacy pre-rule
 * "poisoned" correction could briefly show spoofed text here, and opening it
 * re-fetches the base and corrects it. We don't fetch each orphan
 * correction's base to verify (extra reads per page against the Spark quota)
 * nor blank correction identity wholesale (it would blank legitimate
 * corrections whose base simply isn't paged in — the common case).
 */
export function dedupeLatest(pets: SharedPet[]): SharedPet[] {
  const docsByHash = new Map<string, SharedPet[]>();
  const out: SharedPet[] = [];
  for (const pet of pets) {
    const docs = docsByHash.get(pet.contentHash);
    if (docs) docs.push(pet);
    else {
      docsByHash.set(pet.contentHash, [pet]);
      out.push(pet);
    }
  }
  return out.map((kept) => {
    const docs = docsByHash.get(kept.contentHash) ?? [kept];
    const base = docs.find((d) => !d.isCorrection);
    const merged = base && kept.isCorrection ? mergeCorrectionIdentity(kept, base) : kept;
    return { ...merged, ...resolveNameAndBreed(docs, base) };
  });
}

export function sharedPetToPet(shared: SharedPet): Pet {
  const attrs = shared.attributes ?? {};
  const attributeFields = Object.fromEntries(
    ATTRIBUTE_KEYS.map((k) => [k, attrs[k] ?? DEFAULT_ATTRIBUTE_VALUE]),
  ) as Record<(typeof ATTRIBUTE_KEYS)[number], number>;

  return {
    id: PREVIEW_PET_ID,
    name: shared.name,
    species: shared.species,
    gender: shared.gender,
    breed: shared.breed,
    breeder: shared.breeder,
    content_hash: shared.contentHash,
    genome_text: shared.genomeData,
    notes: shared.notes,
    tags: shared.tags,
    created_at: '',
    updated_at: '',
    ...attributeFields,
    positive_genes: 0,
    starred: false,
    stabled: false,
    is_pet_quality: false,
    // A preview of someone else's animal; it is not in any corpus.
    use_for_studies: true,
    // Local-only, and a preview is not in the database. The study judges a
    // community animal by its values instead — see `carriesReadings`.
    attributes_measured: false,
    wild: false,
    captured_at: '',
  };
}

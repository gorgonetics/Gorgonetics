/**
 * Corpus loading for attribute-effect inference.
 *
 * Owns the DB reads, the species scoping and the eligibility rules; all
 * the arithmetic lives in `utils/attributeStudy.js`.
 *
 * ## Why eligibility turns on provenance
 *
 * An animal only teaches us something if its attributes are *measurements*.
 * They are not always: `importGenomeFile` sets
 * `attrValues = parsed?.attributes ?? defaults`, so when a name does not
 * parse every attribute silently becomes `DEFAULT_ATTRIBUTE_VALUE`. A
 * defaulted 50 is indistinguishable from a real 50 once it is in the
 * column, and it is not a reading — differencing against it manufactures
 * magnitudes out of nothing. In the live catalogue one such animal alone
 * produced 18 contradictory deductions.
 *
 * For a local animal that answer is stored, in `pets.attributes_measured`.
 * It used to be re-derived here by parsing the animal's *current* name,
 * which the player can edit: renaming a horse dropped it from the corpus,
 * and an attribute typed in by hand never counted — both reported as
 * "attributes never recorded" (#526). The flag is written where the answer
 * is actually known, at import and on any attribute edit.
 *
 * A community animal has no such flag — the catalogue publishes the
 * uploader's eight columns and nothing about where they came from — so that
 * path reads the values instead: `carriesReadings` asks whether any of them
 * has moved off the default. Nothing in the app can write a non-default
 * value without a measurement behind it, so one is proof, and the structured
 * name cannot stand in here: it is one player's labelling convention and
 * most of the catalogue does not follow it.
 *
 * ## Why community animals are cached, not imported
 *
 * The study learns from animals; the roster holds animals the player owns.
 * Importing the catalogue to widen the corpus would conflate the two and
 * drop hundreds of other people's horses into My Pets. So community
 * entries live in `study_corpus`, read by the study and by the rarity
 * baseline's Community tier, and by nothing else. The cache keeps every
 * verified genome of the species; `study_usable` marks the ones the study
 * can learn from, because rarity needs only the genome (#463).
 *
 * They are never checkable: `stabled` means the player can re-read the
 * animal in the game, and they cannot re-read someone else's.
 *
 * Refreshing is explicit. It costs one Firestore read per catalogue entry
 * against a Spark quota, so it happens when the player asks rather than on
 * mount, and the cache persists until they ask again.
 */

import { normalizeSpecies } from '#lib/services/configService.js';
import { buildInClauseParams, getDb, type TxStatement } from '#lib/services/database.js';
import {
  geneDeclarationsRevision,
  getGeneEffectsCached,
  getParsedGenesCached,
  type ParsedGeneRecord,
} from '#lib/services/geneService.js';
import { getAllPets, localPetsAdded, localPetsRevision } from '#lib/services/petService.js';
import {
  bumpPublishedImpactsRevision,
  bundledImpacts,
  publishedImpactsEnabled,
  publishedImpactsFor,
  publishedImpactsRevision,
} from '#lib/services/publishedImpactsService.js';
import { listGenomes, listPets } from '#lib/services/shareService.js';
import { corpusLoci } from '#lib/services/studyCorpus.js';
import { GeneType, type Pet, type SharedPet } from '#lib/types/index.js';
import {
  type AttributeMagnitudes,
  buildAttributeMagnitudes,
  EMPTY_MAGNITUDES,
  publishedMagnitudesOnly,
  withAssumedSplits,
  withPublishedMagnitudes,
} from '#lib/utils/attributePoints.js';
import {
  type AttributeStudy,
  buildEffectSlots,
  type EffectSlot,
  type Expression,
  type PinnedDispute,
  type StudyOptions,
  type StudySubject,
  slotKey,
  studyAll,
  type ValidationSuspect,
} from '#lib/utils/attributeStudy.js';
import { isSwingGene } from '#lib/utils/geneAnalysis.js';
import { sha256Hex } from '#lib/utils/hash.js';
import { encodeLoci, storedGenomeEntries } from '#lib/utils/lociCodec.js';
import { loadAllPetLoci, type PetLoci } from '#lib/utils/petLoci.js';
import { ATTRIBUTE_KEYS, carriesReadings, dedupeLatest } from '#lib/utils/sharedPet.js';
import { now } from '#lib/utils/timestamp.js';
import { parseStructuredPetName } from './nameParser.js';

/** The breed value for an animal of no single breed; see the exclusion in `loadStudyCorpus`. */
const MIXED_BREED = 'Mixed';

/**
 * Species the study can measure.
 *
 * Inference needs attributes it can trust. Since #527 that is a stored
 * provenance flag for a local animal — set by a structured name at import or
 * by any attribute edit — and non-default published values for a community
 * one, so it is no longer tied to the horse-only name parser. A species with
 * no structured-name rule is measured by hand or through the catalogue.
 */
export const STUDYABLE_SPECIES: readonly string[] = ['horse', 'beewasp'];

/**
 * Species whose gene table is scoped by breed.
 *
 * The engine cancels the unknown attribute base by subtracting two animals
 * that share it, and for horses that means the same breed. Breeds are paired
 * apart and compared only through an explicit base-gap unknown the solver
 * pins. A species outside this set pairs all its animals in one pool,
 * whatever their `breed` field says, which assumes the gap is zero.
 *
 * Unverified: pooling beewasps assumes Bee and Wasp share one attribute
 * base. The gene table only shows that no beewasp locus is breed-locked,
 * which says nothing about the base; the assumption rests on player
 * knowledge. If the bases differ, every Bee–Wasp equation carries the gap
 * into a magnitude. `StudyRun.sharedBase` is the direct test: baselines are
 * read per recorded breed even inside one pool, so a non-zero Bee–Wasp gap
 * falsifies the pooling. Adding `beewasp` here splits the pool, and then
 * also excludes beewasps with no breed.
 */
const BREED_SCOPED_SPECIES: ReadonlySet<string> = new Set(['horse']);

/** Whether a species' loci and attribute bases are scoped by breed (horses). */
export function isBreedScoped(species: string): boolean {
  return BREED_SCOPED_SPECIES.has(normalizeSpecies(species));
}

/** The breed an animal pairs within: its own for a breed-scoped species, else one shared pool. */
function pairingBreed(species: string, breed: string): string {
  return BREED_SCOPED_SPECIES.has(species) ? breed : '';
}

/**
 * The genome, as eligibility needs to see it.
 *
 * A local animal's loci arrive as a `Map` and a cached one's as a plain
 * object; both answer these three questions, so neither has to be copied
 * into the other's shape to be checked.
 */
interface GenomeView {
  readonly size: number;
  has(gene: string): boolean;
  values(): Iterable<string>;
}

/** Wrap a plain gene map so it can be checked without copying. */
function viewOf(genes: Record<string, string>): GenomeView {
  return {
    get size() {
      return Object.keys(genes).length;
    },
    has: (gene) => genes[gene] !== undefined,
    values: () => Object.values(genes),
  };
}

/**
 * A community animal's readings: the published values when they carry any,
 * else the ones its structured name spells out.
 *
 * Many entries were shared with a structured name but no attributes entered,
 * so the catalogue publishes defaults. The catalogue cannot be corrected by
 * anyone but its uploader, and the name is the uploader's own record of the
 * values, so it stands in when the published columns are empty. Published
 * readings always win: they are the later, deliberate entry.
 */
function communityReadings(attributes: Record<string, number>, name: string, species: string): Record<string, number> {
  if (carriesReadings(attributes)) return attributes;
  const parsed = parseStructuredPetName(name, species);
  return parsed ? { ...attributes, ...parsed.attributes } : attributes;
}

/** Why an animal was left out of the corpus. */
export type ExclusionReason =
  /** Attributes were never recorded, so they are defaults rather than readings. */
  | 'unmeasured'
  /** Carries at least one unrevealed locus. */
  | 'unrevealed'
  /** No usable loci — malformed or unparsed genome. */
  | 'no-genome'
  /** No breed, so it cannot be paired with anything. */
  | 'no-breed'
  /** Mixed breed: which breed-locked genes apply to it is unknowable. */
  | 'mixed-breed'
  /** Genome is missing loci the gene table declares an attribute effect for. */
  | 'incomplete'
  /** The player has turned `use_for_studies` off — a record judged mis-recorded. */
  | 'excluded';

export interface StudyCorpus {
  subjects: StudySubject[];
  /** Animals of this species examined, before any exclusion. */
  considered: number;
  /** Exclusion counts, highest first. Always reported — a corpus that
   *  quietly halves itself is worse than one that says why. */
  excluded: Array<{ reason: ExclusionReason; count: number }>;
}

export interface LoadCorpusOptions {
  /**
   * Gene ids the study needs present on every subject.
   *
   * A projection can be short — a truncated genome, a half-written
   * loci write, or a locus added in Reference that no stored genome
   * carries. `activeSlots` withdraws such a subject from the affected
   * attribute, which is correct but silent: it would still be counted among
   * the animals studied while contributing nothing. Passing the declared
   * loci lets the shortfall be reported instead of vanishing.
   */
  requiredGenes?: Iterable<string>;
  /**
   * Drop animals carrying any unrevealed locus.
   *
   * On by default. The engine is already safe without it — `activeSlots`
   * withdraws a subject from precisely the attributes a `?` could corrupt
   * and keeps the rest — so turning this off trades nothing for a larger
   * corpus. It defaults on because a mixed-reveal corpus makes the
   * per-attribute contributor counts hard to reason about.
   */
  requireFullGenome?: boolean;
}

export interface StudyRun {
  corpus: StudyCorpus;
  studies: AttributeStudy[];
  /** Unknowns across every attribute, and how many are now known. */
  /**
   * `found` is what this corpus entailed; `pinned` the slots taken from the
   * published values instead, which are known too but not found here.
   */
  totals: { slots: number; found: number; pinned: number; direct: number; derived: number; system: number };
  /**
   * Pooled out-of-sample score — the engine's health. `stabled*` is the
   * same score over pairs the player can re-read, and is the one to quote.
   */
  validation: { tested: number; exact: number; stabledTested: number; stabledExact: number };
  /**
   * Animals implicated in failed predictions, pooled across attributes and
   * worst first.
   *
   * The score alone says the corpus is imperfect; this says who, which is
   * the only part anyone can act on. One mis-typed attribute shifts an
   * animal by a constant, so a high `offsetShare` is the signature to look
   * for — and on the live corpus twelve animals of 457 carried every
   * failure.
   */
  suspects: ValidationSuspect[];
  /**
   * For a species paired as one pool, whether its breeds read one base.
   *
   * Attributes whose exact breed gaps are all zero go in `same`, any other
   * in `different`. `null` for a breed-scoped species: horse breeds are
   * paired apart, so a gap there is expected and tests nothing.
   */
  sharedBase: { same: string[]; different: string[] } | null;
}

function subjectFrom(pet: Pet, loci: PetLoci, species: string): StudySubject {
  const genes: Record<string, string> = {};
  for (const [geneId, geneType] of loci) genes[geneId] = geneType;
  const attributes: Record<string, number> = {};
  for (const key of ATTRIBUTE_KEYS) {
    const value = (pet as unknown as Record<string, unknown>)[key];
    if (typeof value === 'number') attributes[key] = value;
  }
  // `stabled` is what makes a reading checkable: only a stabled animal can
  // be looked up in the game and its attributes confirmed.
  return {
    id: String(pet.id),
    breed: pairingBreed(species, pet.breed),
    baselineGroup: pet.breed ?? '',
    genes,
    attributes,
    stabled: pet.stabled === true,
  };
}

/**
 * Build the corpus for one species.
 *
 * Reads every pet of the species and its projected loci in one bulk query
 * apiece, then applies the eligibility rules above.
 */
export async function loadStudyCorpus(species: string, options: LoadCorpusOptions = {}): Promise<StudyCorpus> {
  const requireFullGenome = options.requireFullGenome ?? true;
  const required = options.requiredGenes ? [...options.requiredGenes] : [];
  const normalized = normalizeSpecies(species);
  const breedScoped = BREED_SCOPED_SPECIES.has(normalized);
  // The `species` column holds the raw genome header (`Horse`), so a SQL
  // equality against the canonical key silently matches nothing. Scope in
  // JS through `normalizeSpecies`, as the rarity baseline does.
  const { items: all } = await getAllPets();
  const items = all.filter((pet) => normalizeSpecies(pet.species) === normalized);

  const tally = new Map<ExclusionReason, number>();
  const exclude = (reason: ExclusionReason): void => {
    tally.set(reason, (tally.get(reason) ?? 0) + 1);
  };

  // Name and breed are free to check, so settle those before paying for the
  // locus read; the genome gates run below once the loci are in hand.
  const candidates: Pet[] = [];
  for (const pet of items) {
    const reason = eligibility({ measured: pet.attributes_measured, breed: pet.breed, breedScoped }, null, [], false);
    if (reason) {
      exclude(reason);
      continue;
    }
    // The player has judged this animal's record untrustworthy. Checked
    // before the genome load, so an excluded pet costs nothing to skip.
    if (pet.use_for_studies === false) {
      exclude('excluded');
      continue;
    }
    candidates.push(pet);
  }

  const lociByPet = await loadAllPetLoci(candidates.map((p) => p.id));

  const subjects: StudySubject[] = [];
  for (const pet of candidates) {
    const loci = lociByPet.get(pet.id);
    if (!loci) {
      exclude('no-genome');
      continue;
    }
    const reason = eligibility(
      { measured: pet.attributes_measured, breed: pet.breed, breedScoped },
      loci,
      required,
      requireFullGenome,
    );
    if (reason) {
      exclude(reason);
      continue;
    }
    subjects.push(subjectFrom(pet, loci, normalized));
  }

  const community = await cachedSubjects(
    normalized,
    new Set(items.map((pet) => pet.content_hash)),
    required,
    requireFullGenome,
  );
  subjects.push(...community.subjects);
  for (const [reason, count] of community.excluded) tally.set(reason, (tally.get(reason) ?? 0) + count);

  return {
    subjects,
    considered: items.length + community.considered,
    excluded: [...tally.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  };
}

/**
 * Community animals from the local cache, as study subjects.
 *
 * `ownedHashes` drops any entry the player also owns: the same genome
 * appearing twice would pair with itself, and if the two records disagree
 * about an attribute it would read as a contradiction between an animal
 * and itself. The local copy wins, because it is the one that can be
 * stabled and therefore re-read.
 */
async function cachedSubjects(
  normalized: string,
  ownedHashes: ReadonlySet<string>,
  required: readonly string[],
  requireFullGenome: boolean,
): Promise<{ subjects: StudySubject[]; considered: number; excluded: Map<ExclusionReason, number> }> {
  const rows = await getDb().select<CachedRow[]>(
    `SELECT content_hash, breed, name, attributes, use_for_studies, loci, loci_layout
       FROM study_corpus WHERE species = $species AND study_usable = $usable`,
    { species: normalized, usable: 1 },
  );
  const lociByHash = await corpusLoci(rows.filter((row) => !ownedHashes.has(row.content_hash)));
  const subjects: StudySubject[] = [];
  const excluded = new Map<ExclusionReason, number>();
  const drop = (reason: ExclusionReason): void => {
    excluded.set(reason, (excluded.get(reason) ?? 0) + 1);
  };
  let considered = 0;
  for (const row of rows) {
    if (ownedHashes.has(row.content_hash)) continue;
    considered++;
    if (Number(row.use_for_studies ?? 1) === 0) {
      drop('excluded');
      continue;
    }
    // Gates re-run at read time even though `usableSharedPet` checked some
    // before caching: a row can outlive the gate that admitted it, written
    // by an older build or restored from a backup.
    const genes: Record<string, string> = Object.fromEntries(lociByHash.get(row.content_hash) ?? []);

    // Read before the gate, because here the values are the provenance.
    let attributes: Record<string, number>;
    try {
      const raw = JSON.parse(row.attributes) as Record<string, unknown>;
      const published: Record<string, number> = {};
      for (const [key, value] of Object.entries(raw)) if (typeof value === 'number') published[key] = value;
      attributes = communityReadings(published, row.name, normalized);
    } catch {
      drop('unmeasured');
      continue;
    }

    const reason = eligibility(
      { measured: carriesReadings(attributes), breed: row.breed, breedScoped: BREED_SCOPED_SPECIES.has(normalized) },
      viewOf(genes),
      required,
      requireFullGenome,
    );
    if (reason) {
      drop(reason);
      continue;
    }
    subjects.push({
      id: `${SHARED_ID_PREFIX}${row.content_hash}`,
      breed: pairingBreed(normalized, row.breed),
      baselineGroup: row.breed,
      genes,
      attributes,
      // Someone else's animal: it can raise a disagreement but never settle one.
      stabled: false,
    });
  }
  return { subjects, considered, excluded };
}

/**
 * Whether an animal can teach the study anything, and if not, why.
 *
 * Both corpus sources run this, in this order. The rules used to be written
 * out twice — once per source — and drifted: the cached path was admitting
 * Mixed-breed animals the local path excluded, and skipping its name and
 * breed gates entirely because they had been applied at write time. A rule
 * that lives in one place cannot disagree with itself.
 *
 * `measured` is the one input the two sources answer differently, so each
 * resolves it and this decides on it: a local animal reads its stored flag,
 * a community one parses the name it was published under.
 *
 * Pass `null` for the genome to check only what an animal's own fields can
 * answer — the local path does this to reject what it can before paying for
 * the locus read, then calls again with the loci.
 *
 * Returns null when the animal is usable.
 */
function eligibility(
  animal: { measured: boolean; breed: string; breedScoped: boolean },
  genome: GenomeView | null,
  required: readonly string[],
  requireFullGenome: boolean,
): ExclusionReason | null {
  // Provenance first: an animal whose attributes were never recorded usually
  // has no breed for the same reason — neither was parsed out of its name —
  // so checking breed first would report the symptom and hide the cause.
  if (!animal.measured) return 'unmeasured';
  // Breed only gates a species whose loci are breed-scoped; elsewhere every
  // animal pairs in one pool and its breed field is not consulted.
  if (animal.breedScoped) {
    if (!animal.breed) return 'no-breed';
    if (animal.breed === MIXED_BREED) return 'mixed-breed';
  }
  if (!genome) return null;
  // Empty rather than throwing: `parseGenome` yields no loci for a junk
  // blob, and a pet row can simply have no projection yet.
  if (genome.size === 0) return 'no-genome';
  if (requireFullGenome) {
    for (const geneType of genome.values()) if (geneType === GeneType.UNKNOWN) return 'unrevealed';
  }
  for (const gene of required) if (!genome.has(gene)) return 'incomplete';
  return null;
}

/** The published values for a species, as the solver's `pinned` option; `undefined` when off or absent. */
export async function pinnedFromPublished(species: string): Promise<StudyOptions['pinned']> {
  const published = await publishedImpactsFor(normalizeSpecies(species));
  if (!published) return undefined;
  // A base was measured against the declarations of its attribute as they
  // stood in the file. Once a gene edit has retired an entry, on the
  // attribute it was published for or the one it now moves, that
  // attribute's bases belong to another model: drop them with it.
  const retired = new Set(published.applicable.retired);
  const stale = new Set<string>();
  for (const entry of [...published.file.impacts, ...published.file.swings]) {
    const key = slotKey({ gene: entry.gene, expression: 'expression' in entry ? entry.expression : 'recessive' });
    if (retired.has(key)) stale.add(entry.attribute);
  }
  for (const slot of published.slots) if (retired.has(slotKey(slot))) stale.add(slot.attribute);
  const bases = new Map<string, { value: number; folded: readonly string[] }>();
  for (const base of published.file.bases) {
    if (stale.has(base.attribute)) continue;
    bases.set(`${base.attribute}\u0000${base.breed}`, { value: base.value, folded: base.folded ?? [] });
  }
  return { slots: published.applicable.values, bases };
}

/** Load the corpus and solve every attribute for one species. */
export async function runAttributeStudy(
  species: string,
  options: LoadCorpusOptions & StudyOptions = {},
): Promise<StudyRun> {
  // Timed in two halves, because they call for different fixes (#542): the
  // corpus load is database reads and genome parsing, the solve is the
  // equation work. Only a measurement in the packaged app says which one
  // dominates, so it is logged on every run.
  const started = performance.now();
  // Effects first: the declared loci are what makes a genome "complete"
  // for this study, so the corpus load needs them.
  const effects = await getGeneEffectsCached(species);
  const slots = buildEffectSlots(effects?.effects ?? {});
  const corpus = await loadStudyCorpus(species, {
    ...options,
    requiredGenes: options.requiredGenes ?? new Set(slots.map((slot) => slot.gene)),
  });
  const confirmedSlots = options.confirmedSlots ?? (await liveGeneConfirmations(species, slots));
  // The published values are taken as known, so the solve spends itself on
  // what they leave open. Those whose declaration has changed were already
  // retired by `publishedImpactsFor`.
  const pinned = options.pinned ?? (await pinnedFromPublished(species));
  const loaded = performance.now();
  const studies = studyAll(corpus.subjects, slots, { ...options, confirmedSlots, ...(pinned ? { pinned } : {}) });
  const solvedAt = performance.now();
  console.info(
    `study ${normalizeSpecies(species)}: load ${Math.round(loaded - started)} ms, solve ${Math.round(solvedAt - loaded)} ms, ${corpus.subjects.length} subjects`,
  );

  const totals = { slots: 0, found: 0, pinned: 0, direct: 0, derived: 0, system: 0 };
  const validation = { tested: 0, exact: 0, stabledTested: 0, stabledExact: 0 };
  /** Per subject, how often each error size was seen across every attribute. */
  const pooled = new Map<string, Map<number, number>>();
  for (const study of studies) {
    totals.slots += study.slots;
    totals.found += study.findings.length;
    totals.pinned += study.pinned;
    for (const finding of study.findings) {
      if (finding.tier === 'direct') totals.direct++;
      else if (finding.tier === 'system') totals.system++;
      else totals.derived++;
    }
    validation.tested += study.validation.tested;
    validation.exact += study.validation.exact;
    validation.stabledTested += study.validation.stabledTested;
    validation.stabledExact += study.validation.stabledExact;
    for (const suspect of study.validation.suspects) {
      const seen = pooled.get(suspect.subjectId) ?? new Map<number, number>();
      for (const [error, count] of suspect.offsets) seen.set(error, (seen.get(error) ?? 0) + count);
      pooled.set(suspect.subjectId, seen);
    }
  }
  // Recomputed from the pooled counts, not copied from one attribute: the
  // share has to be a share of the same total the row displays.
  const suspects: ValidationSuspect[] = [...pooled].map(([subjectId, byError]) => {
    let failures = 0;
    let offset = 0;
    let best = 0;
    for (const [error, count] of byError) {
      failures += count;
      if (count > best) {
        best = count;
        offset = error;
      }
    }
    return { subjectId, failures, offset, offsetShare: best / failures, offsets: [...byError] };
  });
  suspects.sort((a, b) => b.failures - a.failures || b.offsetShare - a.offsetShare);

  let sharedBase: StudyRun['sharedBase'] = null;
  if (!isBreedScoped(species)) {
    sharedBase = { same: [], different: [] };
    for (const study of studies) {
      const { offsets } = study.baselines;
      if (offsets.length === 0) continue;
      (offsets.every((o) => o.offset === 0) ? sharedBase.same : sharedBase.different).push(study.attribute);
    }
  }

  return { corpus, studies, totals, validation, suspects, sharedBase };
}

export interface RefreshResult {
  /** Catalogue entries examined. */
  considered: number;
  /** Entries now cached and usable by the study. */
  cached: number;
  /** Entries skipped because they would teach nothing. */
  skipped: number;
  /** Entries whose genome did not hash to the id it was filed under. */
  unverified: number;
}

/** Marks a subject id as a cached community animal rather than a `pets` row. */
const SHARED_ID_PREFIX = 'shared:';

/** Whether a subject id names a cached community animal, not one of the player's pets. */
export function isCommunitySubject(subjectId: string): boolean {
  return subjectId.startsWith(SHARED_ID_PREFIX);
}

/** A cached community animal, as the study consumes it. */
interface CachedRow {
  content_hash: string;
  breed: string;
  name: string;
  attributes: string;
  /** The genome encoded as `pets.loci` (#554); empty on rows cached before migration 22. */
  loci: string;
  loci_layout: string;
  /** Absent on the write path, which sets it explicitly; 1 when unset. */
  use_for_studies?: number;
  /** Whether the study's cache gate admitted it (`usableSharedPet`). */
  study_usable?: number;
}

/**
 * Whether a catalogue entry can teach the study anything.
 *
 * Runs the same `eligibility` rules the read path does, so the cache never
 * fills with rows that will always be rejected on the way out — a Mixed
 * horse has a truthy breed and used to be cached, then excluded on every
 * read, inflating the "N cached" figure with unusable evidence.
 *
 * Deliberately permissive on two of them: `requiredGenes` is empty and
 * `requireFullGenome` is off, because those depend on the gene table and on
 * caller options that can change between refreshes. Filtering those at read
 * time keeps the cache useful when they do.
 */
function usableSharedPet(pet: SharedPet, genes: Record<string, string>, species: string): boolean {
  const animal = {
    measured: carriesReadings(communityReadings(pet.attributes ?? {}, pet.name, species)),
    breed: pet.breed,
    breedScoped: BREED_SCOPED_SPECIES.has(species),
  };
  return eligibility(animal, viewOf(genes), [], false) === null;
}

/**
 * Pull the catalogue into the local study cache.
 *
 * Two collection scans rather than a fetch per animal: the metadata and
 * the genome blobs are paged separately and joined on the content hash.
 */
/**
 * Where a refresh has got to.
 *
 * The work is four phases over a few hundred entries, and the slow two are
 * paged network reads. Without this the button says "Fetching…" for as long
 * as it takes and the player cannot tell a working fetch from a hung one.
 *
 * `total` is 0 while it is still unknown: the catalogue's size is only
 * discovered by paging to the end of it, so the first phase can report how
 * much it has found but not how much is left.
 */
export interface RefreshProgress {
  phase: 'catalogue' | 'genomes' | 'checking' | 'saving';
  done: number;
  total: number;
}

/** Let the browser paint. `await` alone only drains microtasks. */
const yieldToRender = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export async function refreshStudyCorpus(
  species: string,
  onProgress?: (progress: RefreshProgress) => void,
): Promise<RefreshResult> {
  const normalized = normalizeSpecies(species);
  const report = async (progress: RefreshProgress): Promise<void> => {
    if (!onProgress) return;
    onProgress(progress);
    await yieldToRender();
  };

  // The catalogue is add-only: a correction is a second document for the
  // same hash. `listPets` pages newest-first, so keeping the last one seen
  // would keep the *oldest* — caching the very attributes an uploader
  // published a correction to fix. `dedupeLatest` keeps the newest and
  // rebinds identity fields to the first-share entry, which matters here
  // because `breed` drives pairing and `name` is the measurement gate.
  const pages: SharedPet[] = [];
  let cursor: unknown = null;
  await report({ phase: 'catalogue', done: 0, total: 0 });
  do {
    const page = await listPets(cursor ? { after: cursor } : {});
    pages.push(...page.pets);
    cursor = page.pets.length > 0 ? page.cursor : null;
    await report({ phase: 'catalogue', done: pages.length, total: 0 });
  } while (cursor);
  const metadata = new Map<string, SharedPet>(dedupeLatest(pages).map((pet) => [pet.contentHash, pet]));
  // The whole catalogue is in hand: bring imported Community pets in line
  // with it too, for free. Background; never rejects.
  void import('#lib/services/communitySync.js').then((m) => m.syncCommunityPets(metadata)).catch(() => {});

  const genomes = new Map<string, string>();
  cursor = null;
  // The catalogue is paged, so its size is known now and the genome fetch
  // can be counted against it.
  await report({ phase: 'genomes', done: 0, total: metadata.size });
  do {
    const page = await listGenomes(cursor ? { after: cursor } : {});
    for (const g of page.genomes) genomes.set(g.contentHash, g.genomeData);
    cursor = page.genomes.length > 0 ? page.cursor : null;
    await report({ phase: 'genomes', done: genomes.size, total: metadata.size });
  } while (cursor);

  const ts = now();
  let cached = 0;
  let unverified = 0;
  const rows: Array<CachedRow & { genome_text: string }> = [];
  const layouts = new Map<string, string>();
  let checked = 0;
  await report({ phase: 'checking', done: 0, total: metadata.size });
  for (const [hash, pet] of metadata) {
    checked++;
    // Hashing and parsing a few hundred genomes is the one phase that is
    // this app's own work rather than the network's, and it is the phase
    // that looks hung. Report in batches: every entry would cost more in
    // repaints than the work itself.
    // The last entry always reports, whatever the batch size: a corpus of
    // twelve would otherwise sit at zero throughout, and a partial final
    // batch would stop short of the total and read as a stall.
    if (checked % 25 === 0 || checked === metadata.size) {
      await report({ phase: 'checking', done: checked, total: metadata.size });
    }
    if (normalizeSpecies(pet.species) !== normalized) continue;
    const genome = genomes.get(hash) ?? '';
    if (genome.length === 0) continue;

    // The catalogue takes unauthenticated writes and `firestore.rules`
    // cannot compute a digest, so nothing server-side guarantees that a
    // `/genomes/{id}` blob actually hashes to the id it is filed under.
    // `importCommunityPet` verifies for exactly this reason; the study
    // must too, or a blob written under someone else's hash is joined to
    // their metadata and every deduction drawn from it is corrupt.
    if ((await sha256Hex(genome)) !== hash) {
      unverified++;
      continue;
    }

    // A blob that hashes correctly can still fail to parse; it has no genome
    // to offer either reader, and must not abort the rest of the refresh.
    const entries = storedGenomeEntries(null, genome);
    if (entries.length === 0) continue;
    const genes: Record<string, string> = Object.fromEntries(entries);
    const studyUsable = usableSharedPet(pet, genes, normalized);
    if (studyUsable) cached++;
    // Stored encoded, as `pets.loci`, so neither reader parses the file again.
    const encoded = await encodeLoci(entries);
    layouts.set(encoded.layout, encoded.ids);

    rows.push({
      content_hash: hash,
      breed: pet.breed,
      name: pet.name,
      attributes: JSON.stringify(pet.attributes ?? {}),
      genome_text: genome,
      loci: encoded.loci,
      loci_layout: encoded.layout,
      study_usable: studyUsable ? 1 : 0,
    });
  }

  // One real transaction, not `withTransaction`: that helper no-ops
  // BEGIN/COMMIT on the Tauri path (see its own doc), so a per-statement
  // loop would be several hundred round trips that leave a half-written
  // cache if one fails. Replacing the species' rows wholesale also drops
  // entries the catalogue no longer serves, and re-decides `study_usable`
  // for the rest — an add-only cache would keep feeding stale rows to the
  // study forever.
  // The refresh replaces this species' rows wholesale, so anything the
  // player has judged about them has to be carried across or a refresh would
  // silently re-admit every record they excluded.
  const previouslyExcluded = new Set(
    (
      await getDb().select<Array<{ content_hash: string }>>(
        'SELECT content_hash FROM study_corpus WHERE species = $species AND use_for_studies = $off',
        { species: normalized, off: 0 },
      )
    ).map((r) => r.content_hash),
  );

  await report({ phase: 'saving', done: 0, total: rows.length });
  const statements: TxStatement[] = [
    ...[...layouts].map(([layout, ids]) => ({
      sql: 'INSERT OR REPLACE INTO locus_layouts (layout, ids) VALUES ($layout, $ids)',
      params: { layout, ids },
    })),
    { sql: 'DELETE FROM study_corpus WHERE species = $species', params: { species: normalized } },
    ...rows.map((row) => ({
      sql: `INSERT OR REPLACE INTO study_corpus
            (content_hash, species, breed, name, attributes, genome_text, fetched_at, use_for_studies, study_usable,
             loci, loci_layout)
            VALUES ($hash, $species, $breed, $name, $attributes, $genome, $ts, $use_for_studies, $study_usable,
                    $loci, $layout)`,
      params: {
        hash: row.content_hash,
        species: normalized,
        breed: row.breed,
        name: row.name,
        attributes: row.attributes,
        genome: row.genome_text,
        ts,
        use_for_studies: previouslyExcluded.has(row.content_hash) ? 0 : 1,
        study_usable: row.study_usable,
        loci: row.loci,
        layout: row.loci_layout,
      },
    })),
  ];
  await getDb().transaction(statements);
  // The corpus just changed under the memoised magnitudes, and a refresh is
  // the one event that can *revise* a finding rather than only add one: an
  // uploader's correction replaces the reading a magnitude was deduced from.
  clearAttributeMagnitudesCache(normalized);

  const considered = [...metadata.values()].filter((p) => normalizeSpecies(p.species) === normalized).length;
  return { considered, cached, skipped: considered - cached, unverified };
}

/**
 * How much community evidence is cached, and when it was last pulled.
 *
 * `cached` is what the study can use; `stored` is every cached genome, which
 * is what the rarity baseline's Community tier counts. Both are reported so
 * the Study tab and the rarity legend can be matched up.
 */
export async function studyCorpusStatus(
  species: string,
): Promise<{ cached: number; stored: number; fetchedAt: string | null }> {
  const rows = await getDb().select<Array<{ fetched_at: string; study_usable: number }>>(
    'SELECT fetched_at, study_usable FROM study_corpus WHERE species = $species',
    { species: normalizeSpecies(species) },
  );
  let latest: string | null = null;
  for (const row of rows) if (latest === null || row.fetched_at > latest) latest = row.fetched_at;
  const cached = rows.filter((row) => Number(row.study_usable ?? 1) === 1).length;
  return { cached, stored: rows.length, fetchedAt: latest };
}

/**
 * Resolve subject ids back to display names.
 *
 * Findings and contradictions carry `pets.id` as a string, because that is
 * the only stable handle — names are neither unique nor immutable. The view
 * layer needs names, and asking for them by id keeps the engine free of
 * presentation concerns.
 */
export async function namesForSubjects(ids: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const db = getDb();

  const numeric = ids.map((id) => Number.parseInt(id, 10)).filter(Number.isInteger);
  if (numeric.length > 0) {
    const { placeholders, params } = buildInClauseParams(numeric, 'id');
    const rows = await db.select<Array<{ id: number; name: string }>>(
      `SELECT id, name FROM pets WHERE id IN (${placeholders})`,
      params,
    );
    for (const row of rows) names.set(String(row.id), row.name);
  }

  // Cached community animals are keyed `shared:<hash>` rather than by a
  // `pets` row id, since they are deliberately not in that table.
  const hashes = ids.filter((id) => id.startsWith(SHARED_ID_PREFIX)).map((id) => id.slice(SHARED_ID_PREFIX.length));
  if (hashes.length > 0) {
    const { placeholders, params } = buildInClauseParams(hashes, 'hash');
    const rows = await db.select<Array<{ content_hash: string; name: string }>>(
      `SELECT content_hash, name FROM study_corpus WHERE content_hash IN (${placeholders})`,
      params,
    );
    for (const row of rows) names.set(`${SHARED_ID_PREFIX}${row.content_hash}`, row.name);
  }

  return names;
}

/** Animals currently excluded from inference, so the choice can be undone. */
export async function listExcludedSubjects(species: string): Promise<Array<{ subjectId: string; name: string }>> {
  const normalized = normalizeSpecies(species);
  const db = getDb();
  const cached = await db.select<Array<{ content_hash: string; name: string }>>(
    'SELECT content_hash, name FROM study_corpus WHERE species = $species AND use_for_studies = $off AND study_usable = $usable',
    { species: normalized, off: 0, usable: 1 },
  );
  const local = (
    await db.select<Array<{ id: number; name: string; species: string }>>(
      'SELECT id, name, species FROM pets WHERE use_for_studies = $off',
      { off: 0 },
    )
  ).filter((r) => normalizeSpecies(r.species) === normalized);
  return [
    ...local.map((r) => ({ subjectId: String(r.id), name: r.name })),
    ...cached.map((r) => ({ subjectId: `${SHARED_ID_PREFIX}${r.content_hash}`, name: r.name })),
  ];
}

/**
 * Turn inference on or off for one animal.
 *
 * `subjectId` is what the study calls it: a pet id for a local animal,
 * `shared:<content_hash>` for a cached community one. Both are addressed
 * here because the study reads both and most bad records are community
 * animals, which have no other surface in the app.
 */
export async function setUseForStudies(species: string, subjectId: string, use: boolean): Promise<void> {
  const db = getDb();
  const flag = use ? 1 : 0;
  // Whatever happens below changes the corpus, and a memoised magnitude
  // table derived from the old one would keep feeding the breeding scores an
  // excluded animal's readings for the rest of the session — the Study tab
  // re-solves directly and would silently disagree with the Breed tab.
  clearAttributeMagnitudesCache(species);
  if (subjectId.startsWith(SHARED_ID_PREFIX)) {
    const result = await db.execute(
      'UPDATE study_corpus SET use_for_studies = $flag WHERE species = $species AND content_hash = $hash',
      { flag, species: normalizeSpecies(species), hash: subjectId.slice(SHARED_ID_PREFIX.length) },
    );
    // A hash this species does not hold updates nothing. Reporting success
    // would have the view re-solve and show no change, with nothing to say why.
    if ((result.rowsAffected ?? 0) === 0) {
      throw new Error(`setUseForStudies: no cached ${species} animal for ${subjectId}`);
    }
    return;
  }
  const id = Number(subjectId);
  // `Number('')` is 0, which is an integer and would update `id = 0` — a
  // no-op the caller cannot distinguish from success.
  if (!/^\d+$/.test(subjectId) || !Number.isInteger(id)) {
    throw new Error(`setUseForStudies: not a subject id: ${subjectId}`);
  }
  const result = await db.execute('UPDATE pets SET use_for_studies = $flag WHERE id = $id', { flag, id });
  if ((result.rowsAffected ?? 0) === 0) throw new Error(`setUseForStudies: no pet with id ${id}`);
}

/**
 * Record that the player checked this gene in the game and the declared
 * effect was right.
 *
 * A doubt names two suspects — the hand-entered gene table, or an animal's
 * record — and the engine cannot choose between them. This is the answer
 * coming back, and it is the *commoner* answer: most of the time the table
 * is fine and a pet's attributes were typed wrong.
 *
 * The declaration is stored alongside the slot, not just the slot id,
 * because what was confirmed is a specific claim. Re-declaring the gene in
 * Reference makes the confirmation describe something nobody checked.
 */
export async function confirmGeneDeclaration(
  species: string,
  gene: string,
  expression: Expression,
  attribute: string,
  sign: 1 | -1,
): Promise<void> {
  await getDb().execute(
    `INSERT OR REPLACE INTO gene_confirmations
       (species, gene, expression, attribute, sign, confirmed_at)
     VALUES ($species, $gene, $expression, $attribute, $sign, $confirmed_at)`,
    {
      species: normalizeSpecies(species),
      gene,
      expression,
      attribute,
      sign,
      confirmed_at: now(),
    },
  );
  // Magnitudes do not move — a confirmation publishes none — but the run's
  // doubts and suspects do.
  clearStudyRunCache(species);
}

/** Forget a confirmation, so the gene can be recommended for checking again. */
export async function withdrawGeneConfirmation(species: string, gene: string, expression: Expression): Promise<void> {
  await getDb().execute(
    'DELETE FROM gene_confirmations WHERE species = $species AND gene = $gene AND expression = $expression',
    { species: normalizeSpecies(species), gene, expression },
  );
  clearStudyRunCache(species);
}

/**
 * Confirmations that still describe what the gene table currently declares.
 *
 * A confirmation is about a claim, not a slot. If the gene has since been
 * re-declared — a different attribute, or the other direction — then what
 * the player verified is no longer what the app believes, and the slot goes
 * back to being an open question. Stale rows are left in place rather than
 * deleted: re-declaring a gene back to what it was should bring the old
 * confirmation back with it, since the player really did check that claim.
 *
 * A swing slot stands for two declarations, and a doubt about it may be the
 * fault of either, so it is confirmed only when both are: confirming a swing
 * doubt writes both rows. A row for one side alone, such as one saved before
 * these genes were solved as swings, stays in place and counts once the other
 * side is confirmed too.
 */
export async function liveGeneConfirmations(
  species: string,
  slots: readonly EffectSlot[],
): Promise<ReadonlySet<string>> {
  const normalized = normalizeSpecies(species);
  const rows = await getDb().select<Array<{ gene: string; expression: string; attribute: string; sign: number }>>(
    'SELECT gene, expression, attribute, sign FROM gene_confirmations WHERE species = $species',
    { species: normalized },
  );
  const confirmed = new Map(rows.map((r) => [`${r.gene}:${r.expression}`, r]));
  const live = new Set<string>();
  const holds = (key: string, attribute: string, sign: number): boolean => {
    const row = confirmed.get(key);
    return !!row && row.attribute === attribute && row.sign === sign;
  };
  for (const slot of slots) {
    const key = slotKey(slot);
    if (!holds(key, slot.attribute, slot.sign)) continue;
    if (slot.swing && !holds(`${slot.gene}:dominant`, slot.attribute, -slot.sign)) continue;
    live.add(key);
  }
  return live;
}

/**
 * Bump whenever the solve changes.
 *
 * `studyFingerprint` hashes the solver's *inputs*; this stands for the
 * solver itself. Persisted rows outlive an upgrade — migration 17 creates
 * `study_magnitudes` and nothing ever drops rows — so without this term an
 * install whose animals and genes had not changed would go on serving the
 * previous release's numbers, while the Study tab, which re-runs
 * `runAttributeStudy` on demand, showed the new ones.
 *
 * Changing `studyAll`, `buildAttributeMagnitudes`, `buildEffectSlots`, the
 * eligibility rules in `loadStudyCorpus`, or the shape `persistMagnitudes`
 * writes all count as changing the solve.
 */
const SOLVER_VERSION = 8;

/**
 * A durable fingerprint of everything the solve depends on.
 *
 * The in-memory revisions (`localPetsRevision`, `geneDeclarationsRevision`)
 * are counters that reset when the app restarts, so they cannot key a cache
 * that outlives the session. This reads the inputs themselves instead.
 *
 * Deliberately cheap: small per-row summaries, never the genomes themselves.
 * A cached animal's `content_hash` is its genome's digest, so that half is
 * exact. A local animal's is not — `content_hash` is set at upload and
 * `updatePet` never recomputes it — so local genomes are covered by their
 * `loci` column, which is what the solver reads anyway.
 *
 * The gene-count columns (`positive_genes` and the total/known/unknown trio)
 * are deliberately *not* used in their place. They are a proxy for the
 * projection, and a lossy one: two genomes with a different allele layout
 * but identical counts, name, breed and readings would fingerprint the same
 * and be served a stale table.
 *
 * Errs towards re-solving: any input this misses would be a stale table, so
 * everything the corpus load and the solver read is represented here.
 */
async function studyFingerprint(species: string): Promise<string> {
  const db = getDb();
  const normalized = normalizeSpecies(species);
  // Plain selects, summarised in JS. The in-memory adapter used by the tests
  // implements a small subset of SQL — no aggregates, no subqueries, and it
  // drops a `WHERE` it cannot parse rather than failing — so a fingerprint
  // built by the database would be constant there and silently serve a stale
  // table to every test.
  const [pets, cached, genes, confirmations, published] = await Promise.all([
    db.select<Array<Record<string, unknown>>>(
      `SELECT id, species, attributes_measured, breed, content_hash, use_for_studies, stabled, loci, loci_layout, ${ATTRIBUTE_KEYS.join(', ')} FROM pets`,
    ),
    db.select<Array<Record<string, unknown>>>(
      'SELECT content_hash, species, name, breed, attributes, use_for_studies, study_usable FROM study_corpus',
    ),
    db.select<Array<Record<string, unknown>>>(
      `SELECT animal_type, gene, dominant_attribute, dominant_sign, recessive_attribute, recessive_sign, breed
         FROM genes`,
    ),
    db.select<Array<Record<string, unknown>>>(
      'SELECT species, gene, expression, attribute, sign FROM gene_confirmations',
    ),
    // The published values are laid into the table, so the file and the
    // switch are inputs too. Which entries apply follows from the file and
    // the gene rows already summarised here.
    (async () => ((await publishedImpactsEnabled()) ? ((await bundledImpacts(normalized))?.hash ?? 'none') : 'off'))(),
  ]);

  const line = (row: Record<string, unknown>, keys: readonly string[]) =>
    keys.map((k) => String(row[k] ?? '')).join(':');
  const summarise = (rows: Array<Record<string, unknown>>, speciesKey: string, keys: readonly string[]) =>
    rows
      .filter((r) => normalizeSpecies(String(r[speciesKey] ?? '')) === normalized)
      .map((r) => line(r, keys))
      .sort()
      .join(',');

  return sha256Hex(
    [
      `solver:${SOLVER_VERSION}`,
      // The inputs themselves rather than `updated_at`: a correction and a
      // re-breed are both study inputs, and a timestamp is only as good as
      // its resolution — two edits inside one tick would collide.
      //
      // `name` is not among them: since #526 nothing the solver reads is
      // derived from a local animal's name, so a rename is not a study input
      // and must not throw away a solved table. `attributes_measured` is
      // what the name used to stand in for here.
      summarise(pets, 'species', [
        'id',
        'attributes_measured',
        'breed',
        'content_hash',
        'use_for_studies',
        'stabled',
        // The genome of every local animal, exactly as the solver reads it.
        'loci',
        'loci_layout',
        ...ATTRIBUTE_KEYS,
      ]),
      // Rows the study cannot use are cached for the rarity baseline only, so
      // they must not invalidate a solved table.
      summarise(
        cached.filter((r) => Number(r.study_usable ?? 1) === 1),
        'species',
        ['content_hash', 'name', 'breed', 'attributes', 'use_for_studies'],
      ),
      summarise(genes, 'animal_type', [
        'gene',
        'dominant_attribute',
        'dominant_sign',
        'recessive_attribute',
        'recessive_sign',
        'breed',
      ]),
      summarise(confirmations, 'species', ['gene', 'expression', 'attribute', 'sign']),
      `published:${published}`,
    ].join('|'),
  );
}

/** Read the persisted table, if it was solved from exactly these inputs. */
async function loadPersistedMagnitudes(species: string, fingerprint: string): Promise<AttributeMagnitudes | undefined> {
  const rows = await getDb().select<Array<{ fingerprint: string; points: string; coverage: string }>>(
    'SELECT fingerprint, points, coverage FROM study_magnitudes WHERE species = $species',
    { species: normalizeSpecies(species) },
  );
  const row = rows[0];
  if (!row || row.fingerprint !== fingerprint) return undefined;
  try {
    const points: unknown = JSON.parse(row.points);
    const coverage: unknown = JSON.parse(row.coverage);
    // `JSON.parse('null')` does not throw and `new Map(null)` is a legal
    // empty map, so without this a null column would read as "nothing is
    // known" and silently drop every scorer back to counting.
    if (!Array.isArray(points) || !Array.isArray(coverage)) return undefined;
    return {
      points: new Map(points as Array<[string, number]>),
      coverage: new Map(coverage as Array<[string, { known: number; total: number }]>),
    };
  } catch {
    // A row that will not parse is worse than no row: re-solve rather than
    // serve half a table.
    return undefined;
  }
}

async function persistMagnitudes(species: string, fingerprint: string, table: AttributeMagnitudes): Promise<void> {
  await getDb().execute(
    `INSERT OR REPLACE INTO study_magnitudes (species, fingerprint, points, coverage, computed_at)
     VALUES ($species, $fingerprint, $points, $coverage, $computed_at)`,
    {
      species: normalizeSpecies(species),
      fingerprint,
      points: JSON.stringify([...table.points]),
      coverage: JSON.stringify([...table.coverage]),
      computed_at: now(),
    },
  );
}

/**
 * Known effect sizes for a species, memoised for the session.
 *
 * The breeding scorers need the magnitudes, not the study around them, and
 * they need them on every re-rank — a species switch, a breed change, a pet
 * edit. Solving the corpus again each time would pay for the whole study to
 * answer a question whose answer has not changed, so the table is computed
 * once per species and kept.
 *
 * **Staleness is cheap in one direction and wrong in the other.** Adding
 * animals only adds findings, and a table that is merely short costs
 * coverage rather than correctness, because an unknown slot scores nothing
 * rather than an estimate — so an import does not invalidate. Two things
 * *revise* a finding, and both must. A community refresh replaces a reading
 * an uploader corrected, which `refreshStudyCorpus` clears explicitly. A
 * local edit does the same thing more quietly: correcting a stabled animal's
 * attributes revises every magnitude deduced from it, and deleting one
 * withdraws its equations. Editing the gene
 * table is the third case and the sharpest, because it revises the question
 * rather than the answer — see `stamp`. Those last two are what the cached
 * revision below is compared against; without it the Study tab and the
 * Breeding tab can disagree for a whole session.
 *
 * Species without a measurement path (`STUDYABLE_SPECIES`) return the empty
 * table without touching the DB, which is what makes every scorer fall back
 * to counting for them.
 */
interface MagnitudeEntry {
  /** `stamp()` when the study was started. */
  revision: string;
  value: Promise<AttributeMagnitudes>;
  /** The resolved table, once it is in. Read by `peekAttributeMagnitudes`. */
  settled?: AttributeMagnitudes;
}

/**
 * What the memoised table was solved against: the roster it read, and the
 * gene declarations it read them through.
 *
 * Both matter, for different reasons. A roster edit revises a *reading*, so
 * the same slot gets a new magnitude. A gene-table edit revises the
 * *question*: findings are keyed by `gene:expression`, and the attribute a
 * slot belongs to is re-derived from the declarations at scoring time, so a
 * magnitude solved before a slot was re-pointed would be applied to whatever
 * attribute that slot names now — a wrong number, not a missing one.
 */
const stamp = () => `${localPetsRevision()}:${geneDeclarationsRevision()}:${publishedImpactsRevision()}`;

const magnitudeCache = new Map<string, MagnitudeEntry>();

/**
 * The last full study run per species, kept for the session.
 *
 * The persisted table holds only magnitudes, which is all the scorers need.
 * The Study tab needs the whole run — findings, witnesses, doubts, suspects,
 * validation — so without this it re-solved on every open. Not persisted:
 * the run is large and its shape changes with the solver, and a stale copy
 * on disk would need its own invalidation for every field.
 *
 * Keyed wider than the magnitude table. A fresh upload is included, because
 * the tab lists the corpus and a just-imported animal must show. The other
 * inputs that move the run without moving the stamp — exclusions, a
 * catalogue refresh, gene confirmations — clear it where they are written.
 */
interface RunEntry {
  key: string;
  /** `stamp()` when the run started: its inputs apart from fresh uploads. */
  stamp: string;
  value: Promise<StudyRun>;
}

const runCache = new Map<string, RunEntry>();
const runKey = () => `${stamp()}:${localPetsAdded()}`;

/** `runAttributeStudy` with default options, memoised for the session. */
export function studyRunFor(species: string): Promise<StudyRun> {
  const normalized = normalizeSpecies(species);
  const key = runKey();
  const existing = runCache.get(normalized);
  if (existing && existing.key === key) return existing.value;
  let entry: RunEntry;
  const value = runAttributeStudy(normalized).catch((error: unknown) => {
    // Only this entry: a newer one may already stand in its place.
    if (runCache.get(normalized) === entry) runCache.delete(normalized);
    throw error;
  });
  entry = { key, stamp: stamp(), value };
  runCache.set(normalized, entry);
  return value;
}

/**
 * `studyRunFor`, but a run that only lacks fresh uploads still serves.
 *
 * For a caller that reads the baselines, not the corpus list: an upload
 * only adds equations, as for the magnitude table, and a wild import adds
 * none, since it has no readings. Without this, every wild horse the
 * Capture tab shows would cost a full solve on the main thread.
 */
export function studyRunIgnoringUploads(species: string): Promise<StudyRun> {
  const existing = runCache.get(normalizeSpecies(species));
  if (existing && existing.stamp === stamp()) return existing.value;
  return studyRunFor(species);
}

/** Drop the memoised run for a species, or all of them. */
export function clearStudyRunCache(species?: string): void {
  if (species) runCache.delete(normalizeSpecies(species));
  else runCache.clear();
}

/**
 * Species whose latest study attempt failed. `attributeMagnitudesFor`
 * answers a failure with the empty table so scorers fall back to counting,
 * which a view cannot tell apart from "nothing measured yet"; this can.
 */
const failedStudies = new Set<string>();

export async function attributeMagnitudesFor(species: string): Promise<AttributeMagnitudes> {
  const normalized = normalizeSpecies(species);
  if (!STUDYABLE_SPECIES.includes(normalized)) return EMPTY_MAGNITUDES;
  const revision = stamp();
  const existing = magnitudeCache.get(normalized);
  if (existing && existing.revision === revision) return existing.value;

  // Declared before it is built because both callbacks close over it: they
  // run after `entry` is assigned below, never before. Folding the assignment
  // into the initialiser would leave no way to identify this entry from
  // inside its own handlers, which is what the catch turns on.
  let entry: MagnitudeEntry;
  const value = (async () => {
    // The persisted table first: solving is quadratic in corpus size, and
    // nothing about it changes between sessions unless an input does.
    //
    // Every read here is best-effort. The whole table is an accelerator, so
    // a fault anywhere in it must cost a solve and nothing more; allowed to
    // reach the outer catch it would drop every scorer back to counting for
    // the rest of the session, which is the opposite of what it is for. A
    // missing `study_magnitudes` after a part-applied migration and a locked
    // database both arrive this way.
    const fingerprint = await studyFingerprint(normalized).catch((error: unknown) => {
      console.warn('study_magnitudes: could not fingerprint the inputs', error);
      return undefined;
    });
    if (fingerprint !== undefined) {
      const stored = await loadPersistedMagnitudes(normalized, fingerprint).catch((error: unknown) => {
        console.warn('study_magnitudes: could not read', error);
        return undefined;
      });
      if (stored) return { table: stored, partial: false };
    }
    // Through the run cache, so the Study tab reuses a solve Breed paid for.
    // The published values do not depend on the solve, so a failed solve
    // still leaves their sizes in force: it is caught on its own and only
    // rethrown when there is nothing published to fall back on.
    const [outcome, published] = await Promise.all([
      studyRunFor(normalized).then(
        (run) => ({ run }),
        (error: unknown) => ({ error }),
      ),
      publishedImpactsFor(normalized).catch((error: unknown) => {
        console.warn('published impacts: could not read', error);
        return null;
      }),
    ]);
    if ('error' in outcome) {
      if (!published || published.applicable.points.size === 0) throw outcome.error;
      console.error('attributeMagnitudesFor: study failed, using the published values alone', outcome.error);
      // Not persisted, and not kept as settled: a table built without the
      // study must not be served as its answer, so the next read retries.
      return { table: publishedMagnitudesOnly(published.applicable, published.slots), partial: true };
    }
    const { run } = outcome;
    // Published values first, the player's own study for the rest.
    const built = published
      ? withPublishedMagnitudes(run.studies, published.applicable)
      : buildAttributeMagnitudes(run.studies);
    // The solve is deliberately slow, and an input can move while it runs —
    // an exclusion toggled and toggled back, say. Storing it under the
    // fingerprint taken beforehand would tag this table with inputs it was
    // not solved from, and every later session would trust the match.
    //
    // `undefined` on either side means the comparison cannot be made, so
    // nothing is written: an unverifiable row is worse than no row.
    const after = fingerprint === undefined ? undefined : await studyFingerprint(normalized).catch(() => undefined);
    if (after !== undefined && after === fingerprint) {
      // Best-effort: a table that could not be written is a slow next
      // session, not a wrong one, and must not fail the ranking that just
      // succeeded.
      await persistMagnitudes(normalized, fingerprint, built).catch((error: unknown) =>
        console.warn('study_magnitudes: could not persist', error),
      );
    }
    return { table: built, partial: false };
  })()
    .then(({ table, partial }) => {
      if (partial) {
        // As a failure below, but the published sizes stay in force.
        if (magnitudeCache.get(normalized) === entry) magnitudeCache.delete(normalized);
        failedStudies.add(normalized);
        return table;
      }
      entry.settled = table;
      failedStudies.delete(normalized);
      return table;
    })
    .catch((error: unknown) => {
      // A failed study must not poison the session: drop the entry so the
      // next re-rank retries, and rank by counts meanwhile. Only if it is
      // still *this* entry — an unconditional delete would discard a newer
      // one that a rename or an explicit clear had already put in its place.
      if (magnitudeCache.get(normalized) === entry) magnitudeCache.delete(normalized);
      console.error('attributeMagnitudesFor failed', error);
      failedStudies.add(normalized);
      return EMPTY_MAGNITUDES;
    });
  entry = { revision, value };
  magnitudeCache.set(normalized, entry);
  return value;
}

/**
 * The memoised table, but only if it is already solved and still current.
 *
 * The study is the expensive half of a ranking and its cost is quadratic in
 * corpus size, so a view that awaits it unconditionally holds itself shut on
 * the first open of a session. With this, a caller can render immediately
 * from counts and upgrade to points when the solve lands, and pay nothing
 * extra on every later open — by then the table is in hand.
 *
 * `undefined` means "not ready", never "nothing known": a species with no
 * measurement path returns the empty table, which *is* its final answer.
 */
export function peekAttributeMagnitudes(species: string): AttributeMagnitudes | undefined {
  const normalized = normalizeSpecies(species);
  if (!STUDYABLE_SPECIES.includes(normalized)) return EMPTY_MAGNITUDES;
  const entry = magnitudeCache.get(normalized);
  if (!entry || entry.revision !== stamp()) return undefined;
  return entry.settled;
}

/** Drop the memoised magnitudes for a species, or all of them. */
export function clearAttributeMagnitudesCache(species?: string): void {
  if (species) magnitudeCache.delete(normalizeSpecies(species));
  else magnitudeCache.clear();
  // Every caller clears because a study input moved, and the run read it too.
  clearStudyRunCache(species);
}

/** What the impact lens paints from: the gene declarations and the study's magnitudes. */
export interface GeneImpactData {
  species: string;
  parsed: Record<string, ParsedGeneRecord>;
  /** A display table: swings show their assumed split (`withAssumedSplits`). Not for scoring. */
  magnitudes: AttributeMagnitudes;
  /**
   * The study failed, so `magnitudes` is a fallback, not a result: empty, or
   * the published values alone when they are in force (`magnitudes.published`).
   */
  studyFailed: boolean;
}

/**
 * A key that changes whenever the study's inputs may have: the species plus
 * the roster and gene-table revisions. A view keyed on it reloads after an
 * edit instead of painting the table solved before it.
 */
export function studyInputsKey(species: string): string {
  return `${normalizeSpecies(species)}|${stamp()}`;
}

/** Load everything the impact lens needs for one species (or a `studyInputsKey`). */
export async function loadGeneImpact(speciesOrKey: string): Promise<GeneImpactData> {
  const species = normalizeSpecies(speciesOrKey.split('|')[0]);
  const [parsed, scoring, published] = await Promise.all([
    getParsedGenesCached(species),
    attributeMagnitudesFor(species),
    publishedImpactsFor(species),
  ]);
  const swingGenes = new Set(
    Object.entries(parsed)
      .filter(([, gd]) =>
        isSwingGene(
          { attribute: gd.dominantAttribute, sign: gd.dominantSign },
          { attribute: gd.recessiveAttribute, sign: gd.recessiveSign },
        ),
      )
      .map(([geneId]) => geneId),
  );
  const display = withAssumedSplits(scoring, swingGenes);
  const magnitudes =
    published && published.applicable.points.size > 0
      ? { ...display, published: new Set(published.applicable.points.keys()) }
      : display;
  return { species, parsed, magnitudes, studyFailed: failedStudies.has(species) };
}

/**
 * The player switched the published values on or off. Every table built
 * with the old answer is dropped, and views keyed on `studyInputsKey`
 * reload.
 */
export function publishedImpactsToggled(): void {
  bumpPublishedImpactsRevision();
  clearAttributeMagnitudesCache();
}

/** What the Study tab shows about the published values next to a run. */
export interface PublishedImpactsSummary {
  /** When the bundled file was produced. */
  generatedAt: string;
  /** Values in force, as `slotKey` to the published value (a swing's gap on its recessive key). */
  values: ReadonlyMap<string, number>;
  /** Entries whose gene declaration has changed since, so not applied. */
  retired: number;
  /** Published values (effects and bases) the player's own animals read differently. */
  disputes: PinnedDispute[];
  /**
   * The values in force in the scoring shape, and the swing genes among
   * them: the pinned slots are not in the run's findings, so `swingSplits`
   * needs them to see every known effect on a chromosome.
   */
  pinned: { points: ReadonlyMap<string, number>; swingGenes: ReadonlySet<string> };
}

/** `null` when the published values are switched off or this build has none. */
export async function publishedImpactsSummary(species: string, run: StudyRun): Promise<PublishedImpactsSummary | null> {
  const published = await publishedImpactsFor(normalizeSpecies(species));
  if (!published) return null;
  return {
    generatedAt: published.file.generatedAt,
    values: published.applicable.values,
    retired: published.applicable.retired.length,
    disputes: run.studies.flatMap((study) => study.pinnedDisputes),
    pinned: {
      points: published.applicable.points,
      swingGenes: new Set(
        published.file.swings
          .map((swing) => swing.gene)
          .filter((gene) => published.applicable.values.has(slotKey({ gene, expression: 'recessive' }))),
      ),
    },
  };
}

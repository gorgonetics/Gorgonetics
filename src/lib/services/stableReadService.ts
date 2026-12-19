/**
 * "Read stable" (design `appearance-study-v1.md` §1c): with an animal open in
 * the game's stable, capture the panel and do in one step what used to take
 * several. Identify the pet by the name shown, record its look from
 * Player.log, save its portrait, fill its attributes when it has none (or
 * report where they differ), and keep its parents' names. With the Genetics
 * window open too (or alone), note which genes the game draws as mutated.
 *
 * Desktop app only: the screen is read in Rust (ocrs OCR, pixel shapes for
 * the gene grid), on every desktop platform.
 */

import { appState } from '#lib/stores/pets.js';
import type { Pet } from '#lib/types/index.js';
import { appearanceSpecies } from '#lib/utils/appearanceCapture.js';
import { lastLoginCharacter } from '#lib/utils/appearanceLog.js';
import { isTauri } from '#lib/utils/environment.js';
import {
  buildGenomeFile,
  characterOf,
  GENOME_ROWS,
  genomeProblems,
  genomeRows,
  isCompleteGenome,
  type ScreenSpecies,
  speciesForRows,
} from '#lib/utils/genomeFromScreen.js';
import { sha256Hex } from '#lib/utils/hash.js';
import type { OcrStep } from '#lib/utils/ocrScore.js';
import { PANEL_ATTRIBUTES } from '#lib/utils/panelAttributes.js';
import { BREEDS_BY_SPECIES } from '#lib/utils/species.js';
import {
  allowedSlips,
  breedFromPanel,
  fixBreedPrefix,
  type Identification,
  identifyPet,
  matchPetName,
  type NameRead,
  nameCandidates,
  nameDistance,
  type PanelAttribute,
  type PanelLine,
  type PetFacts,
  parseStablePanel,
  type ReadEvidence,
  SAME_GENOME,
  type StablePanelFields,
} from '#lib/utils/stablePanel.js';
import { type OnScreenResult, pairOnScreen, readGameLogs } from './appearanceService.js';
import { normalizeSpecies } from './configService.js';
import { getDb } from './database.js';
import { addCapturedImage } from './imageService.js';
import { findPetGenomeTextByHash, uploadPet } from './petService.js';

export interface AttributeDifference {
  attribute: string;
  game: PanelAttribute;
  app: number | null;
}

export type AttributeOutcome =
  /** `capped`: attributes the panel shows as 100+, stored as 100 (a lower bound). */
  | { kind: 'filled'; capped: string[] }
  | { kind: 'match' }
  | { kind: 'differ'; differences: AttributeDifference[] }
  | { kind: 'none' };

export interface StableRead {
  fields: StablePanelFields;
  pet: Pet | null;
  look: OnScreenResult | null;
  portrait: { ok: boolean; text: string } | null;
  attributes: AttributeOutcome;
  /** The breed this read set from the panel's Breed line, for a pet that had none. */
  breedFilled: string | null;
  /**
   * The panel shows a different breed from the one the pet has in the app
   * (`app` is '' for a pet with none, when the match was not sure enough to
   * fill it in on its own).
   */
  breedDiffers: { app: string; game: string } | null;
  /**
   * Pets named like the panel that only its Breed line rules out: the same
   * animal with a wrong breed saved, or another animal with the same name.
   * The user says which (picking one finishes the read, `applyChoice`) or
   * adds it as a new animal.
   */
  breedConflict: Pet[];
  father: Pet | null;
  mother: Pet | null;
  /** The Genetics window, when it was on screen. */
  genetics: GeneticsOutcome | null;
  /** Parts of the stable panel that could not be read (cut off, covered). */
  panelProblems: string[];
  /**
   * Pets the panel fits equally well (same name, nothing on screen to tell
   * them apart): the user picks one, then `applyChoice` finishes the read.
   * Empty otherwise.
   */
  choices: Pet[];
  /** Gender shown on the panel (its Husbandry symbol), when it could be told. */
  gender: 'Male' | 'Female' | null;
  /** What the read saw, kept so a choice can be applied later. */
  capture: PanelCapture;
  /** The Genetics window shows the same animal as the panel. */
  sameAnimal: boolean;
}

function panelProblems(pet: Pet, fields: StablePanelFields): string[] {
  const species = appearanceSpecies(pet.species);
  const expected = species ? PANEL_ATTRIBUTES[species] : [];
  const missing = expected.filter((a) => !(a in fields.attributes));
  if (missing.length === 0) return [];
  if (missing.length === expected.length) return ['no attributes visible on the stable panel'];
  return [`attributes not visible: ${missing.join(', ')}`];
}

/**
 * Species whose stable panel has a Breed line. A bee or wasp's panel has
 * none (it shows a Behavior line instead, which is something else).
 */
const PANEL_BREED_SPECIES = new Set(['horse']);

/** The app's breed for the panel's Breed line, for a pet of `species`. */
export function panelBreed(text: string | null | undefined, species: string): string | null {
  const s = normalizeSpecies(species);
  const breeds = PANEL_BREED_SPECIES.has(s) ? BREEDS_BY_SPECIES[s] : undefined;
  return breeds ? breedFromPanel(text, breeds) : null;
}

/** A complete grid read off screen, ready to add as a pet. */
export interface ScreenGenome {
  species: ScreenSpecies;
  rows: string[];
  mutated: string[];
}

export type GeneticsOutcome =
  /** `sameAsFile`: the grid agrees with the pet's imported genome (null: no genome text to compare). */
  | { kind: 'stored'; pet: Pet; mutated: string[]; sameAsFile: boolean | null }
  /** `importable` when the grid was read in full, so the pet can be added from the screen. */
  | { kind: 'unmatched'; name: string; importable: ScreenGenome | null; problems: string[] }
  /** The window was there but not all of the grid could be read. */
  | { kind: 'partial'; pet: Pet; problems: string[] }
  /** Several pets fit the window's name and nothing on screen tells them apart: the user picks. */
  | { kind: 'choose'; name: string; pets: Pet[] };

interface GeneticsCapture {
  name: string;
  /** The OCR model's steps for the name in the title (see `NameRead`). */
  name_steps?: OcrStep[] | null;
  mutated: string[];
  rows: number;
  columns: number;
  symbols: number;
  genome: string[];
}

export interface MutationRecord {
  content_hash: string;
  genes: string[];
  read_at: string;
}

export type StableReadResult = { ok: true; read: StableRead } | { ok: false; reason: string };

export interface PanelCapture {
  lines: PanelLine[];
  portrait: string | null;
  genetics: GeneticsCapture | null;
  /** The Husbandry row's gender symbol, when the app could tell it: 'male' or 'female'. */
  gender?: string | null;
}

/** Stored panel row, for the family tree. */
export interface PanelRecord {
  content_hash: string;
  panel_name: string;
  father: string;
  mother: string;
  breeder: string;
  husbandry: string;
  attributes: Record<string, PanelAttribute>;
  read_at: string;
}

function compareAttributes(pet: Pet, game: Record<string, PanelAttribute>): AttributeOutcome {
  const keys = Object.keys(game);
  if (keys.length === 0) return { kind: 'none' };
  const stored = pet as unknown as Record<string, number | null | undefined>;
  const differences: AttributeDifference[] = [];
  for (const key of keys) {
    const app = stored[key] ?? null;
    const g = game[key];
    // "100+" agrees with any stored value of 100 or more.
    const same = g.capped ? app !== null && app >= g.value : app === g.value;
    if (!same) differences.push({ attribute: key, game: g, app });
  }
  return differences.length === 0 ? { kind: 'match' } : { kind: 'differ', differences };
}

async function storePanel(hash: string, f: StablePanelFields): Promise<void> {
  const params = {
    hash,
    name: f.name ?? '',
    father: f.father ?? '',
    mother: f.mother ?? '',
    breeder: f.breeder ?? '',
    // Pregnancy and similar status change too often for an occasional read
    // to be worth keeping (Javier, 2026-12-13): the column stays empty.
    husbandry: '',
    attributes: JSON.stringify(f.attributes),
    read_at: new Date().toISOString(),
  };
  await getDb().transaction([
    { sql: 'DELETE FROM stable_panel_reads WHERE content_hash = $hash', params: { hash } },
    {
      sql: `INSERT INTO stable_panel_reads (content_hash, panel_name, father, mother, breeder, husbandry, attributes, read_at)
        VALUES ($hash, $name, $father, $mother, $breeder, $husbandry, $attributes, $read_at)`,
      params,
    },
  ]);
}

async function storeMutations(hash: string, genes: string[]): Promise<void> {
  await getDb().transaction([
    { sql: 'DELETE FROM gene_mutations WHERE content_hash = $hash', params: { hash } },
    {
      sql: 'INSERT INTO gene_mutations (content_hash, genes, read_at) VALUES ($hash, $genes, $read_at)',
      params: { hash, genes: JSON.stringify(genes), read_at: new Date().toISOString() },
    },
  ]);
}

/** Every stored mutation read, keyed by content hash. */
export async function loadMutations(): Promise<Map<string, MutationRecord>> {
  const rows = await getDb().select<{ content_hash: string; genes: string; read_at: string }[]>(
    'SELECT content_hash, genes, read_at FROM gene_mutations',
  );
  return new Map(rows.map((r) => [r.content_hash, { ...r, genes: JSON.parse(r.genes) as string[] }]));
}

/** Genes that differ between two grids, counting a missing or extra gene as one. */
function countDifferences(a: readonly string[], b: readonly string[]): number {
  let n = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? '';
    const y = b[i] ?? '';
    for (let j = 0; j < Math.max(x.length, y.length); j++) if (x[j] !== y[j]) n++;
  }
  return n;
}

/**
 * Genes on screen that contradict a gene file: a symbol the grid shows
 * clearly (D, R or x) where the file has another. Cells read as unknown or
 * unreadable (? and _) say nothing, and rows not on screen are skipped, so
 * a partly covered grid still tells its own pet from another animal.
 */
export function genomeContradictions(file: readonly string[], screen: readonly string[]): number {
  let n = 0;
  for (let i = 0; i < screen.length; i++) {
    const f = file[i] ?? '';
    const r = screen[i];
    for (let j = 0; j < r.length; j++) if ('DRx'.includes(r[j]) && f[j] !== undefined && f[j] !== r[j]) n++;
  }
  return n;
}

/** Fewer clear genes than this on screen, the grid says nothing about which pet it is. */
const GENOME_EVIDENCE = 100;

function clearGenes(rows: readonly string[]): number {
  return rows.reduce((n, r) => n + (r.match(/[DRx]/g)?.length ?? 0), 0);
}

/** How the grid on screen compares with each pet's gene file (null: no file, or too little on screen). */
async function genomeFacts(g: GeneticsCapture | null, pets: readonly Pet[]): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>();
  if (!g || clearGenes(g.genome) < GENOME_EVIDENCE) return out;
  for (const pet of pets) {
    const text = await findPetGenomeTextByHash(pet.content_hash);
    out.set(pet.id, text ? genomeContradictions(genomeRows(text), g.genome) : null);
  }
  return out;
}

/**
 * The one owned pet whose gene file the grid on screen is, whatever its
 * name: a pet renamed in game, or a name OCR could not make out. Null when
 * none or several are.
 */
async function petByGenome(g: GeneticsCapture | null, owned: readonly Pet[]): Promise<Pet | null> {
  if (!g || clearGenes(g.genome) < GENOME_EVIDENCE) return null;
  const rows = await getDb().select<{ content_hash: string; genome_text: string }[]>(
    "SELECT content_hash, genome_text FROM pets WHERE genome_text IS NOT NULL AND genome_text != ''",
  );
  const byHash = new Map(owned.map((p) => [p.content_hash, p]));
  const hits = rows.filter(
    (r) => byHash.has(r.content_hash) && genomeContradictions(genomeRows(r.genome_text), g.genome) <= SAME_GENOME,
  );
  return hits.length === 1 ? (byHash.get(hits[0].content_hash) ?? null) : null;
}

/** Parents kept from an earlier read of each pet. */
async function parentFacts(pets: readonly Pet[]): Promise<Map<number, { father: string; mother: string }>> {
  const out = new Map<number, { father: string; mother: string }>();
  for (const pet of pets) {
    const r = await panelRecordFor(pet.content_hash);
    if (r) out.set(pet.id, { father: r.father, mother: r.mother });
  }
  return out;
}

/**
 * Identify the animal from what was read: its names (the panel's, the
 * Genetics window's, or both when they show the same animal), then the
 * rest of the read (see `identifyPet`). With nothing by name, a grid that
 * is exactly one pet's genes still names it.
 */
async function identify(
  names: (string | NameRead)[],
  owned: readonly Pet[],
  evidence: ReadEvidence,
  g: GeneticsCapture | null,
): Promise<Identification<Pet>> {
  const near = nameCandidates(names, owned).map((c) => c.pet);
  const [genomes, parents] = await Promise.all([genomeFacts(g, near), parentFacts(near)]);
  const facts = (pet: Pet): PetFacts => ({
    genomeDiff: genomes.get(pet.id) ?? null,
    father: parents.get(pet.id)?.father || null,
    mother: parents.get(pet.id)?.mother || null,
  });
  const id = identifyPet(names, owned, evidence, facts);
  if (id.kind !== 'none') return id;
  const pet = await petByGenome(g, owned);
  return pet ? { kind: 'match', pet, byGenome: true } : id;
}

/** The Genetics window's name, with the model's steps for it when sent. */
function geneticsName(g: GeneticsCapture): NameRead {
  return { text: g.name, steps: g.name_steps };
}

function unmatchedGenetics(g: GeneticsCapture): GeneticsOutcome {
  // Too few rows to tell the species: only horses have more than 10.
  const species = speciesForRows(g.genome.length) ?? (g.genome.length > GENOME_ROWS.beewasp ? 'horse' : null);
  const problems = species ? genomeProblems(g.genome, species) : genomeProblems(g.genome, 'beewasp');
  const importable =
    species && problems.length === 0 && isCompleteGenome(g.genome, species)
      ? { species, rows: g.genome, mutated: g.mutated }
      : null;
  return { kind: 'unmatched', name: g.name, importable, problems };
}

/** Store the grid's mutations for `pet`, unless the grid was cut off or disagrees with its gene file. */
export async function applyGenetics(g: GeneticsCapture, pet: Pet): Promise<GeneticsOutcome> {
  const species = appearanceSpecies(pet.species);
  // A grid cut off or covered would miss mutations: store nothing rather
  // than a wrong "none".
  const problems = species ? genomeProblems(g.genome, species) : [];
  if (problems.length > 0) return { kind: 'partial', pet, problems };
  // A grid that disagrees with the pet's own gene file was misread somewhere
  // (a covered symbol reads as '?'), so its red symbols can't be trusted
  // either: a wrong "no mutations" would let the animal be released.
  const text = await findPetGenomeTextByHash(pet.content_hash);
  const sameAsFile = text ? genomeRows(text).join('|') === g.genome.join('|') : null;
  if (sameAsFile === false && text) {
    const differ = countDifferences(genomeRows(text), g.genome);
    return {
      kind: 'partial',
      pet,
      problems: [
        `${differ} gene${differ === 1 ? '' : 's'} on screen differ from the gene file (something covering the grid?)`,
      ],
    };
  }
  await storeMutations(pet.content_hash, g.mutated);
  return { kind: 'stored', pet, mutated: g.mutated, sameAsFile };
}

async function geneticsFor(g: GeneticsCapture, id: Identification<Pet>): Promise<GeneticsOutcome> {
  if (id.kind === 'match') return applyGenetics(g, id.pet);
  if (id.kind === 'choose') return { kind: 'choose', name: g.name, pets: id.pets };
  return unmatchedGenetics(g);
}

/**
 * The character name for a gene file built from the screen, so it hashes as
 * the game's own file would. The character logged in last (Player.log) owns
 * the stable on screen; without the log, the one on the most recent import.
 * Empty when neither is known: the player is asked to fill it in.
 */
export async function screenCharacter(): Promise<string> {
  try {
    const logs = await readGameLogs();
    const fromLog = logs.ok ? lastLoginCharacter(logs.logs.player) : null;
    if (fromLog) return fromLog;
  } catch {
    // No log to read: fall back to the imports.
  }
  const rows = await getDb().select<{ genome_text: string }[]>(
    `SELECT genome_text FROM pets WHERE genome_text LIKE '%Character=%' ORDER BY id DESC LIMIT 1`,
  );
  return (rows[0] && characterOf(rows[0].genome_text)) ?? '';
}

/**
 * Add a pet from a Genetics window read: the alternative to the gene file
 * for players who cannot save it (VIP-only in game, per the project owner). `name` is the animal's
 * name as shown in game and `character` its owner; both go into the file,
 * so they must match the game exactly for a later real file to be
 * recognised as the same animal.
 */
export async function importFromScreen(
  genome: ScreenGenome,
  name: string,
  character: string,
  gender: 'Male' | 'Female' | null = null,
  breedText: string | null = null,
): Promise<{ ok: boolean; text: string }> {
  const entity = name.trim();
  if (!entity) return { ok: false, text: 'Give the animal its in-game name first.' };
  const owner = character.trim();
  if (!owner) return { ok: false, text: 'Give the name of the character that owns it first.' };
  const content = buildGenomeFile({
    character: owner,
    entity,
    species: genome.species,
    rows: genome.rows,
  });
  // The gender and breed the panel showed, for a name that gives none (else
  // Male by default, and no breed).
  const breed = panelBreed(breedText, genome.species);
  const result = await uploadPet(content, {
    name: entity,
    sourcePath: 'Read from the Genetics window',
    ...(gender ? { gender } : {}),
    ...(breed ? { breed } : {}),
  });
  if (result.status !== 'success') return { ok: false, text: result.message };
  await storeMutations(await sha256Hex(content), genome.mutated);
  await appState.loadPets();
  const unknown = genome.rows.reduce((n, r) => n + (r.match(/\?/g)?.length ?? 0), 0);
  const note =
    unknown > 0
      ? ` ${unknown} gene${unknown === 1 ? ' was' : 's were'} read as unknown (?): if the game shows ${unknown === 1 ? 'it' : 'them'} as known, a covered symbol was misread.`
      : '';
  return { ok: true, text: `Added ${result.name ?? entity}.${note}` };
}

export async function panelRecordFor(contentHash: string): Promise<PanelRecord | null> {
  const rows = await getDb().select<(Omit<PanelRecord, 'attributes'> & { attributes: string })[]>(
    'SELECT * FROM stable_panel_reads WHERE content_hash = $hash',
    { hash: contentHash },
  );
  const r = rows[0];
  return r ? { ...r, attributes: JSON.parse(r.attributes) as Record<string, PanelAttribute> } : null;
}

function panelGender(capture: PanelCapture, fields: StablePanelFields): 'Male' | 'Female' | null {
  if (capture.gender === 'female') return 'Female';
  if (capture.gender === 'male') return 'Male';
  // Only a female can be pregnant.
  return fields.husbandry && /pregnant/i.test(fields.husbandry) ? 'Female' : null;
}

/**
 * Read the panel now and apply it. `pets` is the current list; `portrait`
 * says whether to save the animal's picture into its gallery.
 */
export async function readStable(pets: readonly Pet[], options: { portrait: boolean }): Promise<StableReadResult> {
  if (!isTauri()) return { ok: false, reason: 'Reading the stable needs the desktop app.' };
  const { invoke } = await import('@tauri-apps/api/core');
  let capture: PanelCapture;
  try {
    capture = await invoke<PanelCapture>('read_stable_panel');
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
  if (capture.genetics)
    capture = { ...capture, genetics: { ...capture.genetics, name: fixBreedPrefix(capture.genetics.name) } };
  const fields = parseStablePanel(capture.lines);
  const owned = pets.filter((p) => !p.wild);
  const g = capture.genetics;
  const gender = panelGender(capture, fields);
  const evidence: ReadEvidence = {
    gender,
    breed: fields.breed,
    father: fields.father,
    mother: fields.mother,
    attributes: fields.attributes,
  };
  // The Genetics window beside the panel usually shows the same animal:
  // then both names and the grid identify it together.
  const sameAnimal = !!(g && fields.name && nameDistance(g.name, fields.name) <= allowedSlips(fields.name));
  const read: StableRead = {
    fields,
    pet: null,
    look: null,
    portrait: null,
    attributes: { kind: 'none' },
    breedFilled: null,
    breedDiffers: null,
    breedConflict: [],
    father: fields.father ? matchPetName({ text: fields.father, steps: fields.steps?.father }, owned) : null,
    mother: fields.mother ? matchPetName({ text: fields.mother, steps: fields.steps?.mother }, owned) : null,
    genetics: null,
    panelProblems: [],
    choices: [],
    gender,
    capture,
    sameAnimal,
  };

  if (!fields.name) {
    if (!g) return { ok: false, reason: 'Found the stable panel but could not read the name on it.' };
    read.genetics = await geneticsFor(g, await identify([geneticsName(g)], owned, {}, g));
    read.pet = read.genetics.kind === 'stored' || read.genetics.kind === 'partial' ? read.genetics.pet : null;
    return { ok: true, read };
  }

  if (g && !sameAnimal) read.genetics = await geneticsFor(g, await identify([geneticsName(g)], owned, {}, g));
  const panelName: NameRead = { text: fields.name, steps: fields.steps?.name };
  const names = sameAnimal && g ? [panelName, geneticsName(g)] : [panelName];
  let id = await identify(names, owned, evidence, sameAnimal ? g : null);
  // A breed that disagrees rules a pet out, to tell apart animals named
  // alike. When that leaves none, either the pet's saved breed is wrong or
  // this is another animal with the same name. Only the gene grid settles
  // that on its own; otherwise the user says which (or adds it as new).
  if (id.kind === 'none' && evidence.breed) {
    const loose = await identify(names, owned, { ...evidence, breed: null }, sameAnimal ? g : null);
    if (loose.kind === 'match' && loose.byGenome) id = loose;
    else if (loose.kind === 'match') read.breedConflict = [loose.pet];
    else if (loose.kind === 'choose') read.breedConflict = loose.pets;
  }
  if (id.kind === 'choose') {
    read.choices = id.pets;
    if (g && sameAnimal) read.genetics = { kind: 'choose', name: g.name, pets: id.pets };
    return { ok: true, read };
  }
  if (id.kind === 'none') {
    if (g && sameAnimal) read.genetics = unmatchedGenetics(g);
    return { ok: true, read };
  }
  // The panel's breed is only saved on its own when the match is sure: the
  // gene grid on screen is the pet's, or the panel's name is the pet's
  // exactly. A breed changes which genes count for the pet, and how later
  // reads tell it apart, so a wrong one would keep doing harm.
  const sure = !!id.byGenome || sameText(fields.name, id.pet.name);
  return { ok: true, read: await applyToPet(read, id.pet, options, sure) };
}

function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return norm(a) !== '' && norm(a) === norm(b);
}

/** The user picked which pet a read is: finish it for that pet. */
export async function applyChoice(read: StableRead, pet: Pet, options: { portrait: boolean }): Promise<StableRead> {
  return applyToPet({ ...read, choices: [], breedConflict: [] }, pet, options, true);
}

/** The user picked which pet a Genetics window (beside another animal's panel) shows. */
export async function applyGeneticsChoice(read: StableRead, pet: Pet): Promise<StableRead> {
  const g = read.capture.genetics;
  return g ? { ...read, genetics: await applyGenetics(g, pet) } : read;
}

/** Record everything the read shows for `pet`: look, portrait, attributes, parents and, for the same animal, its genes. */
async function applyToPet(
  base: StableRead,
  pet: Pet,
  options: { portrait: boolean },
  sure: boolean,
): Promise<StableRead> {
  const { capture, fields } = base;
  const read: StableRead = { ...base, pet };
  if (capture.genetics && read.sameAnimal) read.genetics = await applyGenetics(capture.genetics, pet);

  if (appearanceSpecies(pet.species)) {
    try {
      // Opening the animal in the stable logs its look, so the newest one is
      // its own (see pickShownInStable for when it is not).
      read.look = await pairOnScreen(pet, undefined, false, 'stable-panel');
    } catch (err) {
      read.look = { kind: 'error', reason: String(err) };
    }
  }

  if (options.portrait && capture.portrait) {
    const { invoke } = await import('@tauri-apps/api/core');
    try {
      const attached = await invoke<{ filename: string | null; same_as: string | null }>('attach_capture', {
        petId: pet.id,
        name: capture.portrait,
      });
      if (attached.filename) {
        await addCapturedImage(pet.id, attached.filename, `Stable portrait ${new Date().toLocaleString()}`);
        read.portrait = { ok: true, text: 'Portrait added to the gallery.' };
      } else {
        // Same view as a portrait already saved: rotate the camera in game
        // for a new one.
        read.portrait = { ok: true, text: 'Portrait not added: the gallery already has this view.' };
      }
    } catch (err) {
      read.portrait = { ok: false, text: `Portrait not saved: ${String(err)}` };
    }
  } else if (options.portrait) {
    read.portrait = { ok: false, text: 'Could not find the portrait box on the panel.' };
  }

  if (!fields.name) return read;
  read.panelProblems = panelProblems(pet, fields);
  // Fill only from a complete set: filling marks the pet as measured, which
  // would hide the missing ones. A partial set is still compared.
  const update: Record<string, unknown> = {};
  // The breed, for a pet whose name did not give one: the panel's Breed line
  // is the game's own word for it. It is filled in only when the match is
  // sure (see readStable). A breed already set is left alone; one that
  // disagrees, or one not filled in, is reported for the user to apply.
  const gameBreed = panelBreed(fields.breed, pet.species);
  const breed = !pet.breed && sure ? gameBreed : null;
  if (breed) update.breed = breed;
  else if (gameBreed && gameBreed !== (pet.breed ?? '')) read.breedDiffers = { app: pet.breed ?? '', game: gameBreed };
  if (!pet.attributes_measured && Object.keys(fields.attributes).length > 0 && read.panelProblems.length === 0) {
    update.attributes = Object.fromEntries(Object.entries(fields.attributes).map(([k, a]) => [k, a.value]));
    const capped = Object.entries(fields.attributes)
      .filter(([, a]) => a.capped)
      .map(([k]) => k);
    read.attributes = { kind: 'filled', capped };
  } else if (pet.attributes_measured) {
    read.attributes = compareAttributes(pet, fields.attributes);
  }
  if (Object.keys(update).length > 0) await appState.updatePet(pet.id, update);
  read.breedFilled = breed;

  await storePanel(pet.content_hash, fields);
  return read;
}

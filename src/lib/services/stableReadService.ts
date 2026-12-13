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
import {
  fixBreedPrefix,
  matchPetName,
  type PanelAttribute,
  type PanelLine,
  parseStablePanel,
  type StablePanelFields,
} from '#lib/utils/stablePanel.js';
import { type OnScreenResult, pairOnScreen, readGameLogs } from './appearanceService.js';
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
  father: Pet | null;
  mother: Pet | null;
  /** The Genetics window, when it was on screen. */
  genetics: GeneticsOutcome | null;
  /** Parts of the stable panel that could not be read (cut off, covered). */
  panelProblems: string[];
}

/** The attributes the stable panel lists per species (horse "Fertility" is virility). */
const PANEL_ATTRIBUTES: Record<string, readonly string[]> = {
  horse: ['temperament', 'toughness', 'ruggedness', 'enthusiasm', 'friendliness', 'intelligence', 'virility'],
  beewasp: ['ferocity', 'toughness', 'ruggedness', 'enthusiasm', 'friendliness', 'intelligence', 'virility'],
};

function panelProblems(pet: Pet, fields: StablePanelFields): string[] {
  const species = appearanceSpecies(pet.species);
  const expected = species ? PANEL_ATTRIBUTES[species] : [];
  const missing = expected.filter((a) => !(a in fields.attributes));
  if (missing.length === 0) return [];
  if (missing.length === expected.length) return ['no attributes visible on the stable panel'];
  return [`attributes not visible: ${missing.join(', ')}`];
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
  | { kind: 'partial'; pet: Pet; problems: string[] };

interface GeneticsCapture {
  name: string;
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

interface PanelCapture {
  lines: PanelLine[];
  portrait: string | null;
  genetics: GeneticsCapture | null;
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

async function applyGenetics(
  g: GeneticsCapture,
  owned: readonly Pet[],
  stabled: readonly Pet[],
): Promise<GeneticsOutcome> {
  g = { ...g, name: fixBreedPrefix(g.name) };
  const pet = matchPetName(g.name, stabled) ?? matchPetName(g.name, owned);
  if (!pet) {
    // Too few rows to tell the species: only horses have more than 10.
    const species = speciesForRows(g.genome.length) ?? (g.genome.length > GENOME_ROWS.beewasp ? 'horse' : null);
    const problems = species ? genomeProblems(g.genome, species) : genomeProblems(g.genome, 'beewasp');
    const importable =
      species && problems.length === 0 && isCompleteGenome(g.genome, species)
        ? { species, rows: g.genome, mutated: g.mutated }
        : null;
    return { kind: 'unmatched', name: g.name, importable, problems };
  }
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
 * for players who cannot save it (VIP-only in game). `name` is the animal's
 * name as shown in game and `character` its owner; both go into the file,
 * so they must match the game exactly for a later real file to be
 * recognised as the same animal.
 */
export async function importFromScreen(
  genome: ScreenGenome,
  name: string,
  character: string,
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
  const result = await uploadPet(content, { name: entity, sourcePath: 'Read from the Genetics window' });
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
  const fields = parseStablePanel(capture.lines);
  const owned = pets.filter((p) => !p.wild);
  const stabled = owned.filter((p) => p.stabled);
  const genetics = capture.genetics ? await applyGenetics(capture.genetics, owned, stabled) : null;
  if (!fields.name) {
    if (genetics) {
      const read: StableRead = {
        fields,
        pet: genetics.kind === 'unmatched' ? null : genetics.pet,
        look: null,
        portrait: null,
        attributes: { kind: 'none' },
        father: null,
        mother: null,
        genetics,
        panelProblems: [],
      };
      return { ok: true, read };
    }
    return { ok: false, reason: 'Found the stable panel but could not read the name on it.' };
  }

  const pet = matchPetName(fields.name, stabled) ?? matchPetName(fields.name, owned);
  const parent = (name: string | null) => (name ? matchPetName(name, owned) : null);
  const read: StableRead = {
    fields,
    pet,
    look: null,
    portrait: null,
    attributes: { kind: 'none' },
    father: parent(fields.father),
    mother: parent(fields.mother),
    genetics,
    panelProblems: [],
  };
  if (!pet) return { ok: true, read };

  if (appearanceSpecies(pet.species)) {
    try {
      // Inferred, not confirmed: the player never sees which look was taken,
      // and a quick press after selecting the next animal can come before
      // the game has logged its look, leaving only the previous one.
      read.look = await pairOnScreen(pet, undefined, false, 'inferred');
    } catch (err) {
      read.look = { kind: 'error', reason: String(err) };
    }
  }

  if (options.portrait && capture.portrait) {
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

  read.panelProblems = panelProblems(pet, fields);
  // Fill only from a complete set: filling marks the pet as measured, which
  // would hide the missing ones. A partial set is still compared.
  if (!pet.attributes_measured && Object.keys(fields.attributes).length > 0 && read.panelProblems.length === 0) {
    const values = Object.fromEntries(Object.entries(fields.attributes).map(([k, a]) => [k, a.value]));
    await appState.updatePet(pet.id, { attributes: values });
    const capped = Object.entries(fields.attributes)
      .filter(([, a]) => a.capped)
      .map(([k]) => k);
    read.attributes = { kind: 'filled', capped };
  } else if (pet.attributes_measured) {
    read.attributes = compareAttributes(pet, fields.attributes);
  }

  await storePanel(pet.content_hash, fields);
  return { ok: true, read };
}

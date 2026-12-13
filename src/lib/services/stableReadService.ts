/**
 * "Read stable" (design `appearance-study-v1.md` §1c): with an animal open in
 * the game's stable, capture the panel and do in one step what used to take
 * several. Identify the pet by the name shown, record its look from
 * Player.log, save its portrait, fill its attributes when it has none (or
 * report where they differ), and keep its parents' names.
 *
 * Windows only: the panel is read with Windows' built-in OCR.
 */

import { appState } from '#lib/stores/pets.js';
import type { Pet } from '#lib/types/index.js';
import { appearanceSpecies } from '#lib/utils/appearanceCapture.js';
import { isTauri } from '#lib/utils/environment.js';
import {
  matchPetName,
  type PanelAttribute,
  type PanelLine,
  parseStablePanel,
  type StablePanelFields,
} from '#lib/utils/stablePanel.js';
import { type OnScreenResult, pairOnScreen } from './appearanceService.js';
import { getDb } from './database.js';
import { addCapturedImage } from './imageService.js';

export interface AttributeDifference {
  attribute: string;
  game: PanelAttribute;
  app: number | null;
}

export type AttributeOutcome =
  | { kind: 'filled' }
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
}

export type StableReadResult = { ok: true; read: StableRead } | { ok: false; reason: string };

interface PanelCapture {
  lines: PanelLine[];
  portrait: string | null;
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
  if (!fields.name) return { ok: false, reason: 'Found the stable panel but could not read the name on it.' };

  const owned = pets.filter((p) => !p.wild);
  const stabled = owned.filter((p) => p.stabled);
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
  };
  if (!pet) return { ok: true, read };

  if (appearanceSpecies(pet.species)) {
    try {
      read.look = await pairOnScreen(pet);
    } catch (err) {
      read.look = { kind: 'error', reason: String(err) };
    }
  }

  if (options.portrait && capture.portrait) {
    try {
      const filename = await invoke<string>('attach_capture', { petId: pet.id, name: capture.portrait });
      await addCapturedImage(pet.id, filename, `Stable portrait ${new Date().toLocaleString()}`);
      read.portrait = { ok: true, text: 'Portrait added to the gallery.' };
    } catch (err) {
      read.portrait = { ok: false, text: `Portrait not saved: ${String(err)}` };
    }
  } else if (options.portrait) {
    read.portrait = { ok: false, text: 'Could not find the portrait box on the panel.' };
  }

  if (!pet.attributes_measured && Object.keys(fields.attributes).length > 0) {
    const values = Object.fromEntries(Object.entries(fields.attributes).map(([k, a]) => [k, a.value]));
    await appState.updatePet(pet.id, { attributes: values });
    read.attributes = { kind: 'filled' };
  } else {
    read.attributes = compareAttributes(pet, fields.attributes);
  }

  await storePanel(pet.content_hash, fields);
  return { ok: true, read };
}

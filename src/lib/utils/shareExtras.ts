/**
 * What the game showed about a pet, published on its community catalogue
 * entry next to the metadata (design `appearance-study-v1.md` §4a): its
 * recorded look, the genes drawn as mutated, and the parents named on the
 * stable panel. All optional; an entry from an older app has none.
 *
 * Pure helpers: wire validation (mirrors firestore.rules, which can check
 * only shapes and sizes), and how a correction carries these forward.
 */
import type { ObservationStatus } from '#lib/utils/appearanceCapture.js';
import type { AppearanceSpecies } from '#lib/utils/appearanceLog.js';

export interface SharedLook {
  /** The canonical descriptor string, as stored locally in `descriptor_key`. */
  look: string;
  status: ObservationStatus;
}

export interface ShareExtras {
  appearance?: SharedLook;
  /** Gene ids drawn as mutated in the game's Genetics window, e.g. `35B4`. */
  mutations?: string[];
  father?: string;
  mother?: string;
}

export const LOOK_MAX_LENGTH = 4096;
export const MUTATIONS_CAP = 64;
export const PARENT_MAX_LENGTH = 100;
/** Same pattern as firestore.rules' `isValidLook`. */
export const LOOK_PATTERN = /^(breed=[A-Za-z]{0,4}|species=beewasp)(;[a-z0-9_]{1,40}=-?[0-9][0-9.eE+-]{0,31})+$/;
const GENE_ID = /^\d{2}[A-Z]\d{1,2}$/;

/** A descriptor string read back into its parts, or null when it is not one. */
export function parseDescriptorKey(
  key: string,
): { species: AppearanceSpecies; breed: string; params: Record<string, number> } | null {
  if (key.length > LOOK_MAX_LENGTH || !LOOK_PATTERN.test(key)) return null;
  const [head, ...fields] = key.split(';');
  const species: AppearanceSpecies = head.startsWith('breed=') ? 'horse' : 'beewasp';
  const breed = species === 'horse' ? head.slice('breed='.length) : '';
  const params: Record<string, number> = {};
  for (const f of fields) {
    const eq = f.indexOf('=');
    const value = Number(f.slice(eq + 1));
    if (!Number.isFinite(value)) return null;
    params[f.slice(0, eq)] = value;
  }
  return { species, breed, params };
}

function readLook(raw: unknown): SharedLook | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { look, status } = raw as Record<string, unknown>;
  if (typeof look !== 'string' || !parseDescriptorKey(look)) return undefined;
  if (status !== 'confirmed' && status !== 'inferred') return undefined;
  return { look, status };
}

function readMutations(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const genes = [...new Set(raw.filter((g): g is string => typeof g === 'string' && GENE_ID.test(g)))];
  return genes.slice(0, MUTATIONS_CAP).sort();
}

function readParent(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const name = raw.trim();
  return name && name.length <= PARENT_MAX_LENGTH ? name : undefined;
}

/** The extras on a catalogue doc, each dropped when malformed. */
export function readShareExtras(data: Record<string, unknown>): ShareExtras {
  const out: ShareExtras = {};
  const appearance = readLook(data.appearance);
  if (appearance) out.appearance = appearance;
  const mutations = readMutations(data.mutations);
  if (mutations) out.mutations = mutations;
  const father = readParent(data.father);
  if (father) out.father = father;
  const mother = readParent(data.mother);
  if (mother) out.mother = mother;
  return out;
}

/** The wire fields for `extras`: only the ones present, cleaned as on read. */
export function extrasPayload(extras: ShareExtras): Record<string, unknown> {
  return readShareExtras(extras as Record<string, unknown>) as Record<string, unknown>;
}

/**
 * What a new entry publishes, given what this app knows locally and what
 * the catalogue already holds for the genome. Corrections are append-only
 * and readers take the latest entry, so anything not known locally is
 * carried forward rather than dropped. A confirmed look is never replaced
 * by an inferred one.
 */
export function mergeShareExtras(local: ShareExtras, published: ShareExtras): ShareExtras {
  const out: ShareExtras = {};
  const look =
    local.appearance && !(published.appearance?.status === 'confirmed' && local.appearance.status === 'inferred')
      ? local.appearance
      : published.appearance;
  if (look) out.appearance = look;
  const mutations = local.mutations ?? published.mutations;
  if (mutations) out.mutations = mutations;
  const father = local.father ?? published.father;
  if (father) out.father = father;
  const mother = local.mother ?? published.mother;
  if (mother) out.mother = mother;
  return out;
}

export function sameShareExtras(a: ShareExtras, b: ShareExtras): boolean {
  const list = (x?: string[]) => (x ?? []).join(',');
  return (
    a.appearance?.look === b.appearance?.look &&
    a.appearance?.status === b.appearance?.status &&
    list(a.mutations) === list(b.mutations) &&
    a.father === b.father &&
    a.mother === b.mother
  );
}

/**
 * Per field, the newest of `entries` that carries it (entries newest
 * first). An entry from an app that predates a field must not hide what an
 * earlier entry published.
 */
export function latestShareExtras(entriesNewestFirst: readonly ShareExtras[]): ShareExtras {
  const out: ShareExtras = {};
  for (const e of entriesNewestFirst) {
    out.appearance ??= e.appearance;
    out.mutations ??= e.mutations;
    out.father ??= e.father;
    out.mother ??= e.mother;
  }
  for (const k of Object.keys(out) as (keyof ShareExtras)[]) if (out[k] === undefined) delete out[k];
  return out;
}

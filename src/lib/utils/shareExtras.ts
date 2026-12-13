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

/** A recorded look as the game logged it: one number per parameter. */
export interface SharedLook {
  species: AppearanceSpecies;
  /** Horse breed code as logged (`Kb`); absent for bees and wasps. */
  breed?: string;
  status: ObservationStatus;
  params: Record<string, number>;
}

export interface ShareExtras {
  appearance?: SharedLook;
  /** Gene ids drawn as mutated in the game's Genetics window, e.g. `35B4`. */
  mutations?: string[];
  father?: string;
  mother?: string;
}

export const MUTATIONS_CAP = 64;
export const PARENT_MAX_LENGTH = 100;
const GENE_ID = /^\d{2}[A-Z]\d{1,2}$/;

/**
 * The parameters a look publishes, per species: every one the game logs
 * (each logged look carries all of them). firestore.rules checks each by
 * name, requires all of them, and must list the same keys; a key the game adds later is dropped
 * on upload until both lists gain it.
 */
export const HORSE_LOOK_KEYS: readonly string[] = [
  'bay',
  'coatcolorh',
  'coatcolors',
  'coatcolorv',
  'coatsheen',
  'dapple',
  'deformityears',
  'deformitylegs',
  'facemarking',
  'flaxen',
  'glowcolorb',
  'glowcolorh',
  'glowcolors',
  'hasdeformityear',
  'hasdeformityleg',
  'hasfeathering',
  'hashorn',
  'hasluscioushair',
  'hasnomane',
  'hasparticles',
  'haspattern',
  'hassabino',
  'hasunnaturalcoat',
  'horncolorh',
  'horncolors',
  'horncolorv',
  'horntype',
  'ismagical',
  'legmarkinglocs',
  'legmarkings',
  'particleslocation',
  'particlestype',
  'rand_calico',
  'rand_face',
  'rand_glow',
  'rand_leg1',
  'rand_leg2',
  'rand_leg3',
  'rand_leg4',
  'rand_pat_blanket',
  'rand_pat_calico',
  'rand_pat_dapple',
  'rand_pat_leopard',
  'rand_pat_pinto',
  'rand_sabino',
  'scalebody',
  'scaleears',
  'scaleheadlength',
  'scaleheadwidth',
  'scalehorn',
  'scalelegs',
  'scalelegslength',
  'scaleneck',
  'scaletail',
];
export const BEE_LOOK_KEYS: readonly string[] = [
  'bodycolorh',
  'bodycolors',
  'bodycolorv',
  'colorlookup_glow',
  'deformitylookup_leftantenna',
  'deformitylookup_leftleg',
  'deformitylookup_rightantenna',
  'deformitylookup_rightleg',
  'particlelookup_mount',
  'particlelookup_name',
  'scalelookup',
  'scalelookup_antenna',
  'scalelookup_head',
  'scalelookup_tail',
  'scalelookup_wing',
  'wingcolorh',
  'wingcolors',
  'wingcolorv',
];
const LOOK_KEYS: Record<AppearanceSpecies, ReadonlySet<string>> = {
  horse: new Set(HORSE_LOOK_KEYS),
  beewasp: new Set(BEE_LOOK_KEYS),
};

/**
 * A look ready for the wire: known parameters only, numbers only. Null
 * unless every known parameter is there, or for another species.
 */
export function cleanLook(raw: unknown): SharedLook | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { species, breed, status, params } = raw as Record<string, unknown>;
  if (species !== 'horse' && species !== 'beewasp') return null;
  if (status !== 'confirmed' && status !== 'inferred') return null;
  if (typeof params !== 'object' || params === null) return null;
  const known = LOOK_KEYS[species];
  const kept: Record<string, number> = {};
  for (const [k, v] of Object.entries(params)) {
    if (known.has(k) && typeof v === 'number' && Number.isFinite(v)) kept[k] = v;
  }
  // The rules take only complete looks: every look the game logs is.
  if (Object.keys(kept).length !== known.size) return null;
  if (species === 'beewasp') return { species, status, params: kept };
  if (typeof breed !== 'string' || breed.length > 4) return null;
  return { species, breed, status, params: kept };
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

/**
 * The extras on a /pets doc, each dropped when malformed. The look is not
 * among them: it lives in /looks (see firestore.rules).
 */
export function readShareExtras(data: Record<string, unknown>): ShareExtras {
  const out: ShareExtras = {};
  const mutations = readMutations(data.mutations);
  if (mutations) out.mutations = mutations;
  const father = readParent(data.father);
  if (father) out.father = father;
  const mother = readParent(data.mother);
  if (mother) out.mother = mother;
  return out;
}

/** The /pets wire fields for `extras`: only the ones present, cleaned as on read; no look. */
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

/** One string per look, for comparing two of them. */
function lookKey(l?: SharedLook): string {
  if (!l) return '';
  const params = Object.keys(l.params)
    .sort()
    .map((k) => `${k}=${l.params[k]}`);
  return [l.species, l.breed ?? '', l.status, ...params].join(';');
}

export function sameShareExtras(a: ShareExtras, b: ShareExtras): boolean {
  const list = (x?: string[]) => (x ?? []).join(',');
  return (
    lookKey(a.appearance) === lookKey(b.appearance) &&
    list(a.mutations) === list(b.mutations) &&
    a.father === b.father &&
    a.mother === b.mother
  );
}

/**
 * The look to publish, or null when the catalogue's is as good: no local
 * look, the same look, or a confirmed one published that `local` (only
 * inferred) must not replace.
 */
export function lookToPublish(local: SharedLook | undefined, published: SharedLook | undefined): SharedLook | null {
  if (!local) return null;
  const next = mergeShareExtras({ appearance: local }, published ? { appearance: published } : {}).appearance;
  return next && lookKey(next) !== lookKey(published) ? next : null;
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

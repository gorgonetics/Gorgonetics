import { HORSE_BREEDS } from '#lib/types/index.js';
import { type OcrStep, ocrSlips, stepsAfter } from './ocrScore.js';
/**
 * Turn OCR lines from the game's stable panel into fields (design
 * `appearance-study-v1.md` §1c). The panel is a column of labels ("Name:",
 * "Father:", "Toughness", …) with values to their right, sometimes read as
 * one line ("Temperament 28"). OCR slips on some letters ("Bom" for
 * "Born", "Bræder"), so labels match approximately.
 *
 * Fields are taken as the game shows them. The one mapping is the horse's
 * "Fertility", stored as `virility`: the app's structured horse names put
 * it in virility's place, and the panel order matches those names.
 */

export interface PanelLine {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** What the OCR model saw along the line (see `ocrScore.ts`), on lines that can hold a name. */
  steps?: OcrStep[];
}

/**
 * A name as read off screen: the text OCR settled on and, when the desktop
 * app sent them, the model's steps, to score each pet's name against.
 */
export interface NameRead {
  text: string;
  steps?: OcrStep[] | null;
}

export interface PanelAttribute {
  value: number;
  /** Shown as "100+": the true value is above what the panel prints. */
  capped: boolean;
}

export interface StablePanelFields {
  name: string | null;
  breed: string | null;
  father: string | null;
  mother: string | null;
  breeder: string | null;
  husbandry: string | null;
  /** Keyed by the app's attribute names (lower case). */
  attributes: Record<string, PanelAttribute>;
  /** The OCR model's steps for the name and the parents, when sent (see `NameRead`). */
  steps?: { name: OcrStep[] | null; father: OcrStep[] | null; mother: OcrStep[] | null };
}

const FIELD_LABELS = [
  'name',
  'breed',
  'behavior',
  'level',
  'bondlevel',
  'husbandry',
  'father',
  'mother',
  'breeder',
  'born',
  'stabled',
] as const;

/** Panel attribute label → app attribute name. */
const ATTRIBUTE_LABELS: Record<string, string> = {
  temperament: 'temperament',
  ferocity: 'ferocity',
  toughness: 'toughness',
  ruggedness: 'ruggedness',
  enthusiasm: 'enthusiasm',
  friendliness: 'friendliness',
  intelligence: 'intelligence',
  virility: 'virility',
  fertility: 'virility',
};

const ALL_LABELS = [...FIELD_LABELS, ...Object.keys(ATTRIBUTE_LABELS)];

function letters(s: string): string {
  return s
    .toLowerCase()
    .replace(/æ/g, 'ae')
    .replace(/[^a-z]/g, '');
}

function distance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

/** The label a piece of text is, allowing a slip or two in longer words. */
function matchLabel(text: string): string | null {
  const t = letters(text);
  if (t.length < 3) return null;
  let best: string | null = null;
  let bestD = Number.POSITIVE_INFINITY;
  for (const label of ALL_LABELS) {
    const d = distance(t, label);
    if (d < bestD) {
      best = label;
      bestD = d;
    }
  }
  const allowed = t.length <= 5 ? 1 : Math.floor(t.length / 4);
  return bestD <= allowed ? best : null;
}

/**
 * Split a line into a label and an inline value: "Name:" → label only;
 * "Temperament 28" → label and "28". Null when the line is not a label.
 */
function asLabel(line: PanelLine): { label: string; rest: string } | null {
  const colon = line.text.indexOf(':');
  if (colon >= 0) {
    const label = matchLabel(line.text.slice(0, colon));
    return label ? { label, rest: line.text.slice(colon + 1).trim() } : null;
  }
  // A value OCR read as letters ("Temperament O" for 0): split off a last
  // word that looks like a number, if what precedes it is a label.
  const lettered = line.text.match(/^([A-Za-zæ ]+?)\s+([0-9OoIl|]{1,3}\+*)$/);
  const lab = lettered ? matchLabel(lettered[1]) : null;
  if (lettered && lab) return { label: lab, rest: lettered[2] };
  const m = line.text.match(/^([A-Za-zæ ]+?)\s*(\d.*)?$/);
  if (!m) return null;
  const label = matchLabel(m[1]);
  return label ? { label, rest: (m[2] ?? '').trim() } : null;
}

function parseAttribute(text: string): PanelAttribute | null {
  // OCR can double the plus ("100++").
  // Letters OCR reads for digits in this font: O for 0, I or l for 1.
  const digits = text.replace(/\s/g, '').replace(/[Oo]/g, '0').replace(/[Il|]/g, '1');
  const m = digits.match(/^(\d{1,3})(\+*)$/);
  if (!m) return null;
  return { value: Number(m[1]), capped: m[2].length > 0 };
}

const BREED_CODES = Object.values(HORSE_BREEDS);
/** Letters OCR confuses in this font: capital I, small l, digit 1. */
const fold = (s: string) => s.replace(/[Il1|]/g, 'l');

/**
 * Structured horse names start with the breed code ("Bl M 14 ..."). OCR
 * reads "Bl" as "BI" (and "Il" as "II"); put back the one breed code that
 * folds to the same letters, so the name matches what the game holds.
 */
export function fixBreedPrefix(name: string): string {
  const m = name.match(/^(\S{2})(\s.*)$/);
  if (!m || BREED_CODES.includes(m[1])) return name;
  const hits = BREED_CODES.filter((c) => fold(c) === fold(m[1]));
  return hits.length === 1 ? hits[0] + m[2] : name;
}

export function parseStablePanel(lines: readonly PanelLine[]): StablePanelFields {
  const labels: { label: string; rest: string; line: PanelLine }[] = [];
  const values: PanelLine[] = [];
  for (const line of lines) {
    const l = asLabel(line);
    if (l) labels.push({ ...l, line });
    else values.push(line);
  }

  const raw = new Map<string, string>();
  const rawSteps = new Map<string, OcrStep[] | null>();
  for (const { label, rest, line } of labels) {
    let text = rest;
    // A value read on the label's own line: its steps start after the colon.
    let steps = text && line.steps ? stepsAfter(line.steps, ':') : null;
    if (!text) {
      const mid = line.y + line.h / 2;
      const value = values
        .filter((v) => v.x > line.x + line.w && Math.abs(v.y + v.h / 2 - mid) < Math.max(line.h, v.h) * 0.6)
        .sort((a, b) => a.x - b.x)[0];
      text = value?.text.trim() ?? '';
      steps = value?.steps ?? null;
    }
    if (text && !raw.has(label)) {
      raw.set(label, text);
      rawSteps.set(label, steps);
    }
  }

  const attributes: Record<string, PanelAttribute> = {};
  for (const [label, key] of Object.entries(ATTRIBUTE_LABELS)) {
    const text = raw.get(label);
    const parsed = text ? parseAttribute(text) : null;
    if (parsed) attributes[key] = parsed;
  }
  const field = (k: string) => raw.get(k) ?? null;
  const named = (k: string) => {
    const v = field(k);
    return v === null ? null : fixBreedPrefix(v);
  };
  return {
    name: named('name'),
    breed: field('breed'),
    father: named('father'),
    mother: named('mother'),
    breeder: field('breeder'),
    husbandry: field('husbandry'),
    attributes,
    steps: {
      name: rawSteps.get('name') ?? null,
      father: rawSteps.get('father') ?? null,
      mother: rawSteps.get('mother') ?? null,
    },
  };
}

/** Names compare with spaces removed (as gene file names do), case kept. */
export function nameKey(name: string): string {
  return name.replace(/\s+/g, '');
}

/**
 * Characters OCR mixes up in the game's font, each folded to one letter:
 * 5 and S ("5int" read as "Sint"), 1, I and l ("44I3" read as "4413"), 0
 * and O, 8 and B, 2 and Z. Case is dropped too.
 */
const LOOKALIKES: Record<string, string> = {
  '5': 's',
  '1': 'l',
  i: 'l',
  '|': 'l',
  '!': 'l',
  '0': 'o',
  '8': 'b',
  '2': 'z',
};

/** A name as OCR could have read it: spaces, case and look-alike characters folded away. */
export function ocrKey(name: string): string {
  return Array.from(name.toLowerCase().replace(/\s+/g, ''), (c) => LOOKALIKES[c] ?? c).join('');
}

/** How far two names are apart once OCR's look-alikes are folded. */
export function nameDistance(a: string, b: string): number {
  return distance(ocrKey(a), ocrKey(b));
}

/** Slips allowed between a name read and a pet's: one, and one more per 7 characters past that. */
export function allowedSlips(name: string): number {
  return Math.max(1, Math.round(ocrKey(name).length / 7));
}

type PanelGender = 'Male' | 'Female';

/**
 * The gender a pet's name gives, if it gives one: a structured name
 * ("Kb F 28 98 …": breed code, M or F, values) or a name that starts with
 * M or F as a word ("F 8B2 44I3 folder"), a naming habit players use. The
 * stored `gender` is no help here: a pet whose name gives none is stored as
 * Male by default.
 */
export function genderInName(name: string): PanelGender | null {
  const t = name.trim().split(/\s+/);
  const of = (s: string | undefined): PanelGender | null =>
    s === 'M' || s === 'm' ? 'Male' : s === 'F' || s === 'f' ? 'Female' : null;
  if (t.length >= 3 && /^\d+$/.test(t[2]) && of(t[1])) return of(t[1]);
  return t[0] === 'M' || t[0] === 'F' ? of(t[0]) : null;
}

/** "Paint (Pt)" → "Paint". */
export function panelBreedName(breed: string | null | undefined): string | null {
  const b = breed?.replace(/\(.*$/, '').trim();
  return b ? b : null;
}

/**
 * The app's breed for the panel's Breed line ("Kurbone (Kb)" → "Kurbone"),
 * out of `breeds` (the species' breed names, e.g. `BREEDS_BY_SPECIES.horse`).
 * Allows one OCR slip in the name, or takes the code in brackets when it is
 * one of the breeds' codes. Null when the line names none of them.
 */
export function breedFromPanel(text: string | null | undefined, breeds: Record<string, string>): string | null {
  const name = panelBreedName(text);
  if (!name) return null;
  const names = Object.keys(breeds);
  const close = names.filter((b) => nameDistance(name, b) <= 1);
  if (close.length === 1) return close[0];
  const exact = close.find((b) => b.toLowerCase() === name.toLowerCase());
  if (exact) return exact;
  const code = text
    ?.match(/\(([^)]+)\)/)?.[1]
    ?.trim()
    .toLowerCase();
  const byCode = code ? names.filter((b) => breeds[b].toLowerCase() === code) : [];
  return byCode.length === 1 ? byCode[0] : null;
}

/** What else the read shows about the animal, besides its name. */
export interface ReadEvidence {
  gender?: PanelGender | null;
  /** As the panel shows it ("Paint (Pt)"). */
  breed?: string | null;
  father?: string | null;
  mother?: string | null;
  attributes?: Record<string, PanelAttribute>;
}

/** What the app knows about a candidate beyond its row: parents from an earlier read, how its genes compare with the grid on screen. */
export interface PetFacts {
  father?: string | null;
  mother?: string | null;
  /** Genes on the Genetics window that differ from this pet's gene file (null: nothing to compare). */
  genomeDiff?: number | null;
}

/** At most this many genes apart, the grid on screen is this pet's (a covered symbol or two misread). */
export const SAME_GENOME = 3;
/** More genes apart than this, the grid is another animal's. */
export const OTHER_GENOME = 20;

export interface MatchablePet {
  name: string;
  breed?: string | null;
  stabled?: boolean;
  attributes_measured?: boolean | number;
}

/** `byGenome`: the gene grid on screen settled the match, whatever the name and panel say. */
export type Identification<T> =
  | { kind: 'match'; pet: T; byGenome?: boolean }
  | { kind: 'choose'; pets: T[] }
  | { kind: 'none' };

/**
 * Slips between a name read and a pet's name. With the model's steps, how
 * likely the pixels make the pet's name (`ocrSlips`): this tells "5int"
 * from "Sint" and "F …" from "M …" by what is on screen. Without them,
 * the edit distance with look-alikes folded. Infinity past the slips allowed.
 */
function readSlips(read: NameRead, petName: string): number {
  const allowed = allowedSlips(read.text);
  const d = nameDistance(read.text, petName);
  if (!read.steps?.length) return d <= allowed ? d : Number.POSITIVE_INFINITY;
  // Only names near the text are scored (scoring is the slow part): a few
  // slips more than allowed, as the steps can rescue what the text missed.
  if (d > allowed + 3) return Number.POSITIVE_INFINITY;
  const s = ocrSlips(petName, read.steps);
  return s <= allowed ? s : Number.POSITIVE_INFINITY;
}

const asRead = (n: string | NameRead): NameRead => (typeof n === 'string' ? { text: n } : n);

/** Pets whose names are within OCR's slips of any of `names`, with how close (the closest name counts). */
export function nameCandidates<T extends MatchablePet>(
  names: readonly (string | NameRead)[],
  pets: readonly T[],
): { pet: T; d: number }[] {
  const reads = names.map(asRead).filter((n) => n.text.trim());
  if (reads.length === 0) return [];
  return pets
    .map((pet) => ({ pet, d: Math.min(...reads.map((r) => readSlips(r, pet.name ?? ''))) }))
    .filter((c) => Number.isFinite(c.d));
}

/**
 * Names closer than this many slips (with the rest of the read equal)
 * count as level, and the user picks. Name slips scored from the model's
 * steps are fractional; two names it cannot tell apart (spaces placed
 * differently, "24 6 5" and "24 65") score the same, and a close call
 * (S at 0.55 against 5 at 0.44) lands within it.
 */
const LEVEL_SLIPS = 0.3;

function sameName(a: string, b: string): boolean {
  return nameDistance(a, b) <= 1;
}

/**
 * Which pet a read is. Names first, OCR's look-alikes folded (5/S, 1/I/l,
 * 0/O) and a slip or two allowed, or, when the read carries the OCR
 * model's steps, each name scored against what the model saw (`readSlips`);
 * then what else the read shows:
 *
 * - ruled out: a gender, breed or gene grid that is not the pet's;
 * - for: the gene grid on screen (decides on its own), parents and
 *   attributes that agree with what the app has;
 * - one slip more in the name weighs as much as three agreeing
 *   facts.
 *
 * When two or more stay level, the user picks (`choose`) rather than the
 * app guessing; a pet marked stabled wins a tie first, as the panel shows a
 * stabled animal.
 */
export function identifyPet<T extends MatchablePet>(
  names: readonly (string | NameRead)[],
  pets: readonly T[],
  evidence: ReadEvidence = {},
  facts: (pet: T) => PetFacts = () => ({}),
): Identification<T> {
  const breed = panelBreedName(evidence.breed);
  const scored = nameCandidates(names, pets)
    .map(({ pet, d }) => {
      const f = facts(pet);
      let support = 0;
      let ruledOut = false;
      const g = genderInName(pet.name ?? '');
      if (evidence.gender && g && g !== evidence.gender) ruledOut = true;
      if (breed && pet.breed && nameDistance(breed, pet.breed) > 1) ruledOut = true;
      const genome = f.genomeDiff ?? null;
      if (genome !== null && genome > OTHER_GENOME) ruledOut = true;
      const sameGenome = genome !== null && genome <= SAME_GENOME;
      for (const parent of ['father', 'mother'] as const) {
        const read = evidence[parent];
        const known = f[parent];
        if (read && known) support += sameName(read, known) ? 1 : -1;
      }
      const shown = Object.entries(evidence.attributes ?? {});
      if (pet.attributes_measured && shown.length > 0) {
        const stored = pet as unknown as Record<string, number | null | undefined>;
        const agree = shown.filter(([k, a]) => {
          const v = stored[k];
          return v != null && (a.capped ? v >= a.value : v === a.value);
        }).length;
        support += agree === shown.length ? 2 : agree >= shown.length - 1 ? 1 : agree < shown.length / 2 ? -1 : 0;
      }
      return { pet, score: 3 * d - support, ruledOut, sameGenome };
    })
    .filter((c) => !c.ruledOut);
  // The grid on screen is one pet's genes: that settles it.
  const byGenome = scored.filter((c) => c.sameGenome);
  if (byGenome.length === 1) return { kind: 'match', pet: byGenome[0].pet, byGenome: true };
  if (scored.length === 0) return { kind: 'none' };
  const best = Math.min(...scored.map((c) => c.score));
  // A slip weighs 3 in the score (see `score` above).
  const level = scored.filter((c) => c.score <= best + 3 * LEVEL_SLIPS).map((c) => c.pet);
  if (level.length === 1) return { kind: 'match', pet: level[0] };
  const stabled = level.filter((p) => p.stabled);
  if (stabled.length === 1) return { kind: 'match', pet: stabled[0] };
  return { kind: 'choose', pets: stabled.length > 1 ? stabled : level };
}

/** The one pet `ocrName` names, or null when none or several do (a parent named on the panel). */
export function matchPetName<T extends MatchablePet>(ocrName: string | NameRead, candidates: readonly T[]): T | null {
  const id = identifyPet([ocrName], candidates);
  return id.kind === 'match' ? id.pet : null;
}

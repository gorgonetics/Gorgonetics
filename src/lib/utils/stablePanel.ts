import { HORSE_BREEDS } from '#lib/types/index.js';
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
  for (const { label, rest, line } of labels) {
    let text = rest;
    if (!text) {
      const mid = line.y + line.h / 2;
      const value = values
        .filter((v) => v.x > line.x + line.w && Math.abs(v.y + v.h / 2 - mid) < Math.max(line.h, v.h) * 0.6)
        .sort((a, b) => a.x - b.x)[0];
      text = value?.text.trim() ?? '';
    }
    if (text && !raw.has(label)) raw.set(label, text);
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
  };
}

/** Names compare with spaces removed (as gene file names do), case kept. */
export function nameKey(name: string): string {
  return name.replace(/\s+/g, '');
}

/**
 * The pet among `candidates` the panel's name is. Exact (spaces ignored)
 * wins; else one name within a slip or two of OCR noise, if it is the only
 * one that close. Null when none or several.
 */
export function matchPetName<T extends { name: string }>(ocrName: string, candidates: readonly T[]): T | null {
  const key = nameKey(ocrName);
  const exact = candidates.filter((p) => nameKey(p.name ?? '') === key);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const allowed = Math.max(1, Math.floor(key.length / 10));
  const scored = candidates
    .map((p) => ({ p, d: distance(nameKey(p.name ?? ''), key) }))
    .filter((s) => s.d <= allowed)
    .sort((a, b) => a.d - b.d);
  if (scored.length === 0) return null;
  if (scored.length > 1 && scored[1].d === scored[0].d) return null;
  return scored[0].p;
}

/**
 * The pet a name read in the stable is: an exact name among stabled pets,
 * then among all owned pets, and only then a near match (stabled first).
 * A near stabled match must not beat an exact match elsewhere: the stabled
 * flag can be stale.
 */
export function matchStablePet<T extends { name: string }>(
  ocrName: string,
  stabled: readonly T[],
  owned: readonly T[],
): T | null {
  const key = nameKey(ocrName);
  const exact = (list: readonly T[]) => list.filter((p) => nameKey(p.name ?? '') === key);
  const inStable = exact(stabled);
  if (inStable.length === 1) return inStable[0];
  const inOwned = exact(owned);
  if (inOwned.length === 1) return inOwned[0];
  if (inStable.length > 1 || inOwned.length > 1) return null;
  return matchPetName(ocrName, stabled) ?? matchPetName(ocrName, owned);
}

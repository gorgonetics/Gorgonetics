/**
 * Score a known name against what the OCR model saw, rather than against the
 * one string it settled on. The recognition model outputs, for each time
 * step along a text line, a probability for every character (CTC). Reading
 * "5int" as "Sint" means S won a close call at one step; the name "5int"
 * is still nearly as likely given the pixels, while "8int" is not. Scoring
 * each pet's name this way tells look-alikes apart by what is on screen
 * ("F" against "M" in otherwise equal names) and says how sure the match is.
 *
 * Steps come from the desktop app (`stable_capture.rs`, `line_steps`): the
 * model's top few labels per step with their log-probabilities, most likely
 * first, "" being CTC's blank.
 */

export type OcrStep = [string, number][];

/**
 * The characters the model knows (ocrs's alphabet, as `stable_capture.rs`
 * labels them, the euro sign as "€"). Labels: these and the blank.
 */
const ALPHABET = new Set(
  Array.from(' 0123456789!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~€ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'),
);
const LABELS = ALPHABET.size + 1;
/** A character read in the other case costs this much (log-probability). */
const CASE_COST = 2;
/** The log-probability given to a character the model did not rank at all. */
const FLOOR = -30;

interface Scored {
  blank: number;
  of(c: string): number;
}

function logAdd(a: number, b: number): number {
  if (a === Number.NEGATIVE_INFINITY) return b;
  if (b === Number.NEGATIVE_INFINITY) return a;
  const m = Math.max(a, b);
  return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
}

function swapCase(c: string): string {
  const u = c.toUpperCase();
  return u === c ? c.toLowerCase() : u;
}

/**
 * One step as a lookup. Spaces are optional in names (OCR drops and adds
 * them, gene file names have none), so a space counts as blank.
 */
function scoreStep(step: OcrStep): Scored {
  // A label listed twice (it should not be) keeps its likelier entry.
  const lp = new Map<string, number>();
  for (const [c, p] of step) lp.set(c, Math.max(p, lp.get(c) ?? Number.NEGATIVE_INFINITY));
  const listed = step.reduce((sum, [, p]) => sum + Math.exp(p), 0);
  const rest = Math.max(FLOOR, Math.log(Math.max(1e-13, 1 - listed) / Math.max(1, LABELS - step.length)));
  const raw = (c: string) => lp.get(c) ?? rest;
  const known = (c: string) => Math.max(raw(c), raw(swapCase(c)) - CASE_COST);
  const top = step[0]?.[1] ?? rest;
  return {
    blank: logAdd(raw(''), raw(' ')),
    of: (c: string) => {
      if (ALPHABET.has(c)) return known(c);
      // A character the model cannot output ("ë"): as its plain letter, at a
      // case slip's cost, or else as whatever the model saw, at one slip.
      const base = c.normalize('NFD').replace(/\p{M}/gu, '');
      if (base.length === 1 && ALPHABET.has(base)) return known(base) - CASE_COST;
      return top - NATS_PER_SLIP;
    },
  };
}

/** Two characters CTC must keep apart with a blank: the same letter in either case is one label run. */
function sameLabel(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

interface Prepared {
  scored: Scored[];
  /** Log-probability of the likeliest labels from step t + 1 to the end. */
  bestTail: number[];
  /** Characters (not spaces) the likeliest labels spell from step t + 1 to the end. */
  tailChars: number[];
  /** Log-likelihood of the model's own reading, once worked out (see `ocrSlips`). */
  best?: number;
}

const prepared = new WeakMap<readonly OcrStep[], Prepared>();

function prepare(steps: readonly OcrStep[]): Prepared {
  const hit = prepared.get(steps);
  if (hit) return hit;
  const scored = steps.map(scoreStep);
  const T = steps.length;
  const bestTail = new Array<number>(T).fill(0);
  const tailChars = new Array<number>(T).fill(0);
  const top = (t: number) => steps[t]?.[0]?.[0] ?? '';
  for (let t = T - 2; t >= 0; t--) {
    const u = t + 1;
    bestTail[t] = bestTail[u] + (steps[u]?.[0]?.[1] ?? 0);
    const spells = top(u) !== top(u - 1) && top(u).trim() !== '';
    tailChars[t] = tailChars[u] + (spells ? 1 : 0);
  }
  const p: Prepared = { scored, bestTail, tailChars };
  prepared.set(steps, p);
  return p;
}

/**
 * Characters the steps may spell after a name, at one slip each: the title
 * bar's crop can take in a stray letter past the name ("folder S"). More
 * than this and the name is only the start of a longer one.
 */
const STRAY_TAIL = 2;

/**
 * log P(text | steps) under CTC, spaces in `text` ignored. A name followed
 * by up to `STRAY_TAIL` stray characters scores as the name with those
 * characters' cost (a slip each) instead of as a mismatch.
 */
export function ctcLogLikelihood(text: string, steps: readonly OcrStep[]): number {
  const target = Array.from(text.replace(/\s+/g, ''));
  if (steps.length === 0) return target.length === 0 ? 0 : Number.NEGATIVE_INFINITY;
  const { scored, bestTail, tailChars } = prepare(steps);
  // States: blank, c0, blank, c1, ... blank (2n + 1).
  const n = target.length * 2 + 1;
  const NEG = Number.NEGATIVE_INFINITY;
  let alpha = new Array<number>(n).fill(NEG);
  const emit = (s: number, t: number) => (s % 2 === 0 ? scored[t].blank : scored[t].of(target[(s - 1) / 2]));
  const done = () => (n > 1 ? logAdd(alpha[n - 1], alpha[n - 2]) : alpha[0]);
  alpha[0] = emit(0, 0);
  if (n > 1) alpha[1] = emit(1, 0);
  let stray = NEG;
  const ending = (t: number) => {
    const k = tailChars[t];
    if (k > 0 && k <= STRAY_TAIL) stray = Math.max(stray, done() + bestTail[t] - k * NATS_PER_SLIP);
  };
  ending(0);
  for (let t = 1; t < steps.length; t++) {
    const next = new Array<number>(n).fill(NEG);
    for (let s = 0; s < n; s++) {
      let a = alpha[s];
      if (s >= 1) a = logAdd(a, alpha[s - 1]);
      // Skip the blank between two different characters.
      if (s >= 2 && s % 2 === 1 && !sameLabel(target[(s - 1) / 2], target[(s - 3) / 2])) a = logAdd(a, alpha[s - 2]);
      if (a !== NEG) next[s] = a + emit(s, t);
    }
    alpha = next;
    ending(t);
  }
  return Math.max(done(), stray);
}

/** What the steps spell, taking the likeliest label at each step (as OCR does). */
export function greedyText(steps: readonly OcrStep[]): string {
  let out = '';
  let prev = '';
  for (const s of steps) {
    const top = s[0]?.[0] ?? '';
    if (top !== prev) out += top;
    prev = top;
  }
  return out;
}

/**
 * The steps after the first letter or digit that follows `marker` in what
 * they spell (case ignored): the value alone, from a line read with its
 * label ("Name: Kb F 12 …"). Null when the marker is not there.
 */
export function stepsAfter(steps: readonly OcrStep[], marker: string): OcrStep[] | null {
  const spelt: { c: string; t: number }[] = [];
  let prev = '';
  steps.forEach((s, t) => {
    const top = s[0]?.[0] ?? '';
    if (top !== prev && top) spelt.push({ c: top.toLowerCase(), t });
    prev = top;
  });
  const text = spelt.map((x) => x.c).join('');
  const at = text.indexOf(marker.toLowerCase());
  if (at < 0) return null;
  const j = spelt.findIndex((x, i) => i >= at + marker.length && /[\p{L}\p{N}]/u.test(x.c));
  if (j < 0) return null;
  if (j === 0) return steps.slice(0);
  // Start just after the character before the value, all its steps (a wide
  // ":" can span two or three), keeping the blanks that lead into the value.
  const top = (t: number) => steps[t]?.[0]?.[0] ?? '';
  const prevAt = spelt[j - 1].t;
  let start = prevAt + 1;
  while (start < spelt[j].t && top(start) === top(prevAt)) start++;
  return steps.slice(start);
}

/**
 * Log-likelihood one slip in a name costs: about what one character the
 * model was sure of costs when the name has another there. Measured on 7
 * real captures against 650 pets: the right name cost 0 to 5 (5 for "Bl",
 * which the model reads "BI" with confidence); the nearest other name 72
 * or more; "5" where the model read a clear "5" as "S", 14.
 */
export const NATS_PER_SLIP = 10;

/**
 * How many slips `name` is from what the model saw: 0 when it is what the
 * model read or likelier, more the less likely the pixels make it. Measured
 * against the model's own reading, so lines of any length compare alike.
 */
export function ocrSlips(name: string, steps: readonly OcrStep[]): number {
  const p = prepare(steps);
  // The model's own reading scores the same for every name: once per read.
  p.best ??= ctcLogLikelihood(greedyText(steps), steps);
  const best = p.best;
  const ll = ctcLogLikelihood(name, steps);
  if (!Number.isFinite(ll)) return Number.POSITIVE_INFINITY;
  return Math.max(0, best - ll) / NATS_PER_SLIP;
}

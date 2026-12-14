/**
 * Horse appearance from the game's logs, paired to saved genomes by time.
 *
 * The client's Unity log (`Player.log`) prints a horse's full appearance
 * descriptor whenever it loads the model — on mount, and when the player
 * views the horse in the stable:
 *
 *     [15:43:28] Download appearance loop @Horse2(breed=Kb, coatcolorh=44, …)
 *
 * The line names no horse. The usual export flow is view → Genes → Save, and
 * the chat log records each save with the file name, so the descriptor for a
 * saved genome is the last one loaded before the save. That is a guess from
 * timing, so every pair carries its gap and a status, and the caller stores
 * it as inferred. See `docs/design/appearance-study-v1.md` §1a.
 *
 * ## Clocks
 *
 * `Player.log` lines carry a time of day only. Each login line gives the
 * full UTC instant of that same moment:
 *
 *     [15:42:58] Logged in as character X. Time UTC=11/29/2026 15:42:58. …
 *
 * so the bracket clock is anchored to UTC at every login, whatever zone it
 * runs in, and a backwards jump of more than half a day is a midnight
 * rollover. Lines before the first login cannot be dated and are dropped.
 *
 * The chat log stamps `YY-MM-DD HH:MM:SS` and states a `Timezone Offset` on
 * its login line. Unverified: that the stamps are local time and the offset
 * is local minus UTC. The sample logs were all written at offset zero.
 */

/** Species whose descriptors are read, keyed as `normalizeSpecies` names them. */
export type AppearanceSpecies = 'horse' | 'beewasp';

/**
 * Descriptor template of each species. Bees and wasps share one genome and,
 * per the player, one template; only `@FaeBee` has been seen in a log.
 */
export const DESCRIPTOR_TEMPLATES: Readonly<Record<AppearanceSpecies, string>> = {
  horse: 'Horse2',
  beewasp: 'FaeBee',
};

/** One animal appearance as the client loaded it. */
export interface AnimalDescriptor {
  species: AppearanceSpecies;
  /**
   * Horse: two-letter breed code, e.g. `Kb` (see `HORSE_BREED_ABBREVIATIONS`).
   * Bee/wasp: `''`, the descriptor carries no breed field.
   */
  breed: string;
  /** Lowercased parameter name to value. Numeric parameters only. */
  params: Record<string, number>;
  /** Canonical form of `breed` + `params`: equal keys mean the same look. */
  key: string;
  /** UTC milliseconds. */
  at: number;
  /** 1-based line in the log. */
  line: number;
}

/** The horse-only name it had before bees were read. */
export type HorseDescriptor = AnimalDescriptor;

/** A genome the player saved, from the chat log. */
export interface GenomeSave {
  /** File name only, e.g. `Genes_KbM0234935908.txt`. */
  file: string;
  /** UTC milliseconds. */
  at: number;
  /** Character logged in when the file was saved, if known. */
  character: string | null;
}

export type PairStatus =
  /** Paired with the last descriptor before the save. */
  | 'paired'
  /** No descriptor was loaded before the save. */
  | 'no-view'
  /** The last descriptor is older than `maxGapMs`. */
  | 'too-old'
  /** The last descriptor already belongs to an earlier save. */
  | 'reused'
  /** The descriptor's breed differs from the genome's. */
  | 'breed-mismatch';

export interface AppearancePair {
  save: GenomeSave;
  /** The candidate descriptor; set for every status except `no-view`. */
  descriptor: AnimalDescriptor | null;
  /** `save.at − descriptor.at`, or `null` without a descriptor. */
  gapMs: number | null;
  status: PairStatus;
}

export interface PairOptions {
  /** Longest accepted time from view to save. */
  maxGapMs?: number;
  /** Allowed clock skew between the two logs, in either direction. */
  skewMs?: number;
  /** Breed code of each saved genome, keyed by file name. */
  genomeBreeds?: Record<string, string>;
  /** Species of each saved genome, keyed by file name: a save pairs only with views of its species. */
  genomeSpecies?: Record<string, AppearanceSpecies>;
}

const DEFAULT_MAX_GAP_MS = 15 * 60_000;
const DEFAULT_SKEW_MS = 2_000;
const BURST_MS = 5_000;
const DAY_S = 86_400;
const HALF_DAY_S = DAY_S / 2;

const BRACKET_TIME = /^\[(\d{2}):(\d{2}):(\d{2})\]/;
const PLAYER_LOGIN = /Logged in as character .*?Time UTC=(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})/;
const CHAT_STAMP = /^(\d{2})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\t/;
const CHAT_LOGIN = /Logged In As ([^.]+)\..*?Timezone Offset (-)?(\d{2}):(\d{2}):(\d{2})/;
const CHAT_SAVE = /\[Status\] Saved genome to (.+?)\s*$/;
const NUMBER = /^-?\d+(?:\.\d+)?$/;

/**
 * Parse the body of one `@Horse2(...)` descriptor, the text between the
 * parentheses. Accepts both forms the client writes: `key=value, …` for the
 * player's own horse and `Key=Value;…` inside another player's appearance.
 * Nested tack (`saddle=@eq-…(…)`) and non-numeric values (a bee's
 * `skin=^Mat-Bee3`) are skipped. Bee values are floats and may be negative.
 * Returns `null` for a horse without a breed; a bee never has one.
 */
export function parseDescriptorBody(
  body: string,
  species: AppearanceSpecies = 'horse',
): { breed: string; params: Record<string, number> } | null {
  let breed = '';
  const params: Record<string, number> = {};
  for (const field of splitTopLevel(body)) {
    const eq = field.indexOf('=');
    if (eq <= 0) continue;
    const name = field.slice(0, eq).trim().toLowerCase();
    const value = field.slice(eq + 1).trim();
    if (name === 'breed') breed = value;
    else if (!name.startsWith('@') && NUMBER.test(value)) params[name] = Number(value);
  }
  if (species === 'horse' && !breed) return null;
  return { breed, params };
}

/**
 * Every descriptor of the player's own animals in a `Player.log`, in order:
 * horses only unless `species` says otherwise. A descriptor embedded in
 * another appearance (`Mount=@Horse2(`) is another character's and is
 * skipped, as is anything before the first login line.
 */
export function parsePlayerLog(text: string, species: readonly AppearanceSpecies[] = ['horse']): AnimalDescriptor[] {
  const out: AnimalDescriptor[] = [];
  const clock = new BracketClock();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const time = BRACKET_TIME.exec(line);
    if (!time) continue;
    const seconds = Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]);
    const login = PLAYER_LOGIN.exec(line);
    if (login) {
      const [, mo, d, y, h, mi, s] = login.map(Number);
      clock.anchor(seconds, Date.UTC(y, mo - 1, d, h, mi, s));
    }
    const at = clock.toUtc(seconds);
    if (at === null) continue;
    for (const s of species) {
      for (const body of ownDescriptorBodies(line, `@${DESCRIPTOR_TEMPLATES[s]}(`)) {
        const parsed = parseDescriptorBody(body, s);
        if (parsed) out.push({ species: s, ...parsed, key: descriptorKey(s, parsed), at, line: i + 1 });
      }
    }
  }
  return out;
}

const LOGIN_CHARACTER = /Logged in as character (.+?)\. Time UTC=/;

/**
 * The character of the last login in a `Player.log`, or null without one.
 * The animals in the stable on screen are that character's, and the game
 * writes its name into their gene files as `Character=`.
 */
export function lastLoginCharacter(text: string): string | null {
  let last: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = LOGIN_CHARACTER.exec(line);
    if (m) last = m[1].trim() || last;
  }
  return last;
}

/** Every `Saved genome` line in a chat log, in order. */
export function parseChatLog(text: string): GenomeSave[] {
  const out: GenomeSave[] = [];
  let character: string | null = null;
  let offsetMs = 0;
  for (const line of text.split(/\r?\n/)) {
    const stamp = CHAT_STAMP.exec(line);
    if (!stamp) continue;
    const login = CHAT_LOGIN.exec(line);
    if (login) {
      character = login[1].trim();
      const sign = login[2] ? -1 : 1;
      offsetMs = sign * (Number(login[3]) * 3600 + Number(login[4]) * 60 + Number(login[5])) * 1000;
      continue;
    }
    const save = CHAT_SAVE.exec(line);
    if (!save) continue;
    const [, yy, mo, d, h, mi, s] = stamp.map(Number);
    const local = Date.UTC(2000 + yy, mo - 1, d, h, mi, s);
    out.push({ file: basename(save[1]), at: local - offsetMs, character });
  }
  return out;
}

/** A gene file on disk and its modification time. */
export interface GeneFileTime {
  /** File name only. */
  file: string;
  /** Modification time, UTC milliseconds. */
  modifiedAt: number;
}

/**
 * Add a save dated by file modification time for each gene file the chat log
 * has no line for. The chat log reaches disk late and records nothing while
 * chat logging is off (seen live: a save at 12:41 never appeared), so it
 * cannot be the only source. Only files modified inside the logged window
 * (`from`…`to`, from the descriptors) are added: an older file was saved
 * outside any Player.log there is, and would only pair wrongly.
 */
export function withFileTimeSaves(
  saves: readonly GenomeSave[],
  files: readonly GeneFileTime[],
  window: { from: number; to: number },
): { saves: GenomeSave[]; fromFileTime: Set<string> } {
  const inChat = new Set(saves.map((s) => s.file));
  const fromFileTime = new Set<string>();
  const out = [...saves];
  for (const f of files) {
    if (inChat.has(f.file) || f.modifiedAt < window.from || f.modifiedAt > window.to) continue;
    out.push({ file: f.file, at: f.modifiedAt, character: null });
    fromFileTime.add(f.file);
  }
  return { saves: out, fromFileTime };
}

/**
 * Pair each save with the last descriptor loaded before it. Consecutive
 * copies of one descriptor (the client logs one per asset it loads) count
 * as a single view. Every save gets a result; only `paired` ones should be
 * stored without the user confirming them.
 */
export function pairSaves(
  descriptors: readonly AnimalDescriptor[],
  saves: readonly GenomeSave[],
  options: PairOptions = {},
): AppearancePair[] {
  const maxGapMs = options.maxGapMs ?? DEFAULT_MAX_GAP_MS;
  const skewMs = options.skewMs ?? DEFAULT_SKEW_MS;
  const views = collapseRepeats([...descriptors].sort((a, b) => a.at - b.at));
  const viewsOf = new Map<AppearanceSpecies, AnimalDescriptor[]>();
  for (const v of views) {
    const list = viewsOf.get(v.species);
    if (list) list.push(v);
    else viewsOf.set(v.species, [v]);
  }
  const claimed = new Set<AnimalDescriptor>();
  const ordered = [...saves].sort((a, b) => a.at - b.at);

  return ordered.map((save) => {
    const species = options.genomeSpecies?.[save.file];
    const pool = species ? (viewsOf.get(species) ?? []) : views;
    const descriptor = lastAtOrBefore(pool, save.at + skewMs);
    if (!descriptor) return { save, descriptor: null, gapMs: null, status: 'no-view' };
    const gapMs = save.at - descriptor.at;
    const breed = options.genomeBreeds?.[save.file];
    let status: PairStatus = 'paired';
    if (gapMs > maxGapMs) status = 'too-old';
    else if (claimed.has(descriptor)) status = 'reused';
    else if (breed && breed !== descriptor.breed) status = 'breed-mismatch';
    if (status === 'paired') claimed.add(descriptor);
    return { save, descriptor, gapMs, status };
  });
}

/** Maps a log's time-of-day stamps to UTC, re-anchored at every login. */
class BracketClock {
  private anchorSeconds = 0;
  private anchorUtc: number | null = null;
  private lastSeconds = 0;
  private days = 0;

  anchor(seconds: number, utc: number): void {
    this.anchorSeconds = seconds;
    this.anchorUtc = utc;
    this.lastSeconds = seconds;
    this.days = 0;
  }

  toUtc(seconds: number): number | null {
    if (this.anchorUtc === null) return null;
    if (seconds < this.lastSeconds - HALF_DAY_S) this.days++;
    this.lastSeconds = seconds;
    return this.anchorUtc + (seconds + this.days * DAY_S - this.anchorSeconds) * 1000;
  }
}

/** Bodies of the `opener` descriptors on a line that are not part of another appearance. */
function ownDescriptorBodies(line: string, opener: string): string[] {
  const bodies: string[] = [];
  let from = 0;
  for (;;) {
    const start = line.indexOf(opener, from);
    if (start < 0) return bodies;
    const open = start + opener.length;
    const close = matchingParen(line, open);
    if (close < 0) return bodies;
    // `Mount=@Horse2(` and the like belong to another character's appearance.
    if (!line.slice(0, start).endsWith('=')) bodies.push(line.slice(open, close));
    from = close + 1;
  }
}

/** Index of the `)` closing a group whose content starts at `open`, or -1. */
function matchingParen(text: string, open: number): number {
  let depth = 1;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Split on `,` or `;` outside any nested parentheses. */
function splitTopLevel(body: string): string[] {
  const fields: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if ((c === ',' || c === ';') && depth === 0) {
      fields.push(body.slice(start, i));
      start = i + 1;
    }
  }
  fields.push(body.slice(start));
  return fields;
}

export function descriptorKey(
  species: AppearanceSpecies,
  d: { breed: string; params: Record<string, number> },
): string {
  const fields = Object.keys(d.params)
    .sort()
    .map((k) => `${k}=${d.params[k]}`);
  // Horse keys keep the form they had before other species were read.
  const head = species === 'horse' ? [`breed=${d.breed}`] : [`species=${species}`];
  return [...head, ...fields].join(';');
}

/**
 * Drop each descriptor that repeats the one before it within `BURST_MS`:
 * one model load logs a copy per asset. A later reload of the same horse is
 * a new view and is kept, so its time is the one a save is measured from.
 */
function collapseRepeats(sorted: AnimalDescriptor[]): AnimalDescriptor[] {
  return sorted.filter((d, i) => {
    const prev = sorted[i - 1];
    return !prev || d.key !== prev.key || d.at - prev.at > BURST_MS;
  });
}

/** Last element with `at <= t`, by binary search over a time-sorted list. */
function lastAtOrBefore(sorted: readonly AnimalDescriptor[], t: number): AnimalDescriptor | null {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].at <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? sorted[lo - 1] : null;
}

function basename(path: string): string {
  return path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
}

/**
 * The distinct looks of one species loaded in the last `windowMs` before
 * `now`, newest first: the candidates for a manual pair (design §1c). More
 * than one means another animal (another player's, or a second one of the
 * player's) loaded too, and the player must say which is theirs.
 */
export function recentViews(
  descriptors: readonly AnimalDescriptor[],
  species: AppearanceSpecies,
  now: number,
  windowMs: number,
): AnimalDescriptor[] {
  const latest = new Map<string, AnimalDescriptor>();
  for (const d of descriptors) {
    if (d.species !== species || d.at > now + DEFAULT_SKEW_MS || d.at < now - windowMs) continue;
    const seen = latest.get(d.key);
    if (!seen || d.at > seen.at) latest.set(d.key, d);
  }
  return [...latest.values()].sort((a, b) => b.at - a.at);
}

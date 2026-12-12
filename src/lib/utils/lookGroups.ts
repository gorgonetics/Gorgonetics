/**
 * Groups a logged look's values for display, by the shape of their names
 * only (`coatcolorh`, `scalebody`, `hashorn`, `rand_face`, …). What each
 * value does in game is not known yet — that is what the appearance study
 * is for — so labels are the names with their shared prefix trimmed, never
 * a guessed meaning.
 */

export interface LookValue {
  /** The name as logged. */
  key: string;
  /** The name without its group's prefix. */
  label: string;
  value: number;
}

export interface ColourValue {
  /** The colour's name stem, e.g. `coatcolor`. */
  key: string;
  label: string;
  /** Channel letter (h, s, v, b) → value, in logged order. */
  channels: [string, number][];
}

export interface LookGroups {
  colours: ColourValue[];
  flags: LookValue[];
  scales: LookValue[];
  deformities: LookValue[];
  random: LookValue[];
  other: LookValue[];
}

const COLOUR = /^(.*color)([hsvb])$/;

function trim(key: string, prefix: RegExp): string {
  const label = key.replace(prefix, '').replace(/^_/, '');
  return label === '' ? key : label;
}

export function groupLook(params: Record<string, number>): LookGroups {
  const groups: LookGroups = { colours: [], flags: [], scales: [], deformities: [], random: [], other: [] };
  const colours = new Map<string, ColourValue>();
  for (const [key, value] of Object.entries(params)) {
    const colour = key.match(COLOUR);
    if (colour) {
      const stem = colour[1];
      let entry = colours.get(stem);
      if (!entry) {
        entry = { key: stem, label: trim(stem, /color$/), channels: [] };
        colours.set(stem, entry);
        groups.colours.push(entry);
      }
      entry.channels.push([colour[2], value]);
    } else if (/^(has|is)/.test(key)) {
      groups.flags.push({ key, label: trim(key, /^(has|is)/), value });
    } else if (/^scale/.test(key)) {
      groups.scales.push({ key, label: trim(key, /^scale(lookup)?/), value });
    } else if (/^deformity/.test(key)) {
      groups.deformities.push({ key, label: trim(key, /^deformity(lookup)?/), value });
    } else if (key.startsWith('rand_')) {
      groups.random.push({ key, label: trim(key, /^rand_/), value });
    } else {
      groups.other.push({ key, label: key, value });
    }
  }
  return groups;
}

/** Compact number: logged floats can carry many digits. */
export function formatLookValue(v: number): string {
  return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(3)));
}

/**
 * How to read logged colour channels as HSV, for a preview swatch. The
 * game's ranges are NOT known: these are guesses to check against animals
 * in game. Horse channels recorded so far never exceed 100 (`'100'`); the
 * one bee seen has hue 241 and saturation/value near 1 (`'deg'`: hue in
 * degrees, the others as fractions). `'255'` is the byte range.
 */
export type ColourScale = '100' | '255' | 'deg';

export const COLOUR_SCALES: { id: ColourScale; label: string }[] = [
  { id: '100', label: '0–100' },
  { id: '255', label: '0–255' },
  { id: 'deg', label: '360° / 0–1' },
];

export function defaultColourScale(species: string): ColourScale {
  return species === 'beewasp' ? 'deg' : '100';
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/**
 * CSS colour for a channel set read on `scale`, or null without a hue.
 * Channel `b` (brightness) is read as `v`; a missing s or v counts as full.
 */
export function colourSwatch(channels: [string, number][], scale: ColourScale): string | null {
  const ch = Object.fromEntries(channels);
  if (!('h' in ch)) return null;
  const max = scale === '255' ? 255 : 100;
  const hue = scale === 'deg' ? ch.h : (ch.h / max) * 360;
  const frac = (x: number | undefined) => (x === undefined ? 1 : clamp01(scale === 'deg' ? x : x / max));
  const s = frac(ch.s);
  const v = frac(ch.v ?? ch.b);
  const h = (((hue % 360) + 360) % 360) / 60;
  const c = v * s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const [r, g, b] =
    h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  const m = v - c;
  const byte = (n: number) => Math.round((n + m) * 255);
  return `rgb(${byte(r)}, ${byte(g)}, ${byte(b)})`;
}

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

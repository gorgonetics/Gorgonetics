import type { Pet } from '#lib/types/index.js';

/** The setting with the number of pets the player's stable holds. Null until the player sets it. */
export const STABLE_SIZE_KEY = 'stable.size';

export interface StableSpace {
  size: number;
  /** Pets stabled now. */
  used: number;
  /** Empty spaces: never below 0. */
  free: number;
  /** Stabled pets that do not fit in the size. */
  over: number;
}

/** A stable size as stored or typed; null when it is not a whole number above 0. */
export function parseStableSize(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const size = Number(value);
  return Number.isInteger(size) && size > 0 ? size : null;
}

/** The room in the stable. Pets of all species share it. */
export function stableSpace(size: number | null, pets: readonly Pick<Pet, 'stabled'>[]): StableSpace | null {
  if (size === null) return null;
  const used = pets.filter((p) => p.stabled).length;
  return { size, used, free: Math.max(0, size - used), over: Math.max(0, used - size) };
}

/** How many pets must go before a number of new ones fits. */
export function releasesNeeded(space: StableSpace, arrivals: number): number {
  return Math.max(0, space.used + arrivals - space.size);
}

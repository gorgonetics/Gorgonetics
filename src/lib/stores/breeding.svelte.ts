/**
 * Reactive state for the Breeding Assistant view.
 *
 * Lives at module scope so the offspring-breed pick and the sort column
 * survive tab switches — the tab's components are unmounted when the
 * user navigates away, but this state persists for the session.
 */

import type { BreedingPairResult, Pet } from '#lib/types/index.js';
import type { GuideOptions } from '#lib/utils/breedingGuide.js';
import { DEFAULT_BREEDING_OBJECTIVE } from '#lib/utils/breedingObjectives.js';

/**
 * The pair currently open in the trio detail view — the whole ranked row,
 * not just its two animals.
 *
 * The trio explains where the pair's scores came from, and `Ceiling`,
 * `Floor` and `Cleanup` are not recoverable from the parents alone: each is
 * an integral over the offspring distribution against a parent baseline. So
 * the row travels with the selection rather than being recomputed, which
 * also guarantees the trio explains the same numbers the table showed.
 */
export type SelectedBreedingPair = BreedingPairResult;

/**
 * Sort columns the breeding pair table will support in PR 4. The
 * `(string & {})` tail is load-bearing — per-attribute columns
 * (Toughness, Intelligence, …) are surfaced dynamically per species,
 * so the union can't be closed. The branded-string trick stops TS from
 * collapsing the literals into a bare `string` so autocomplete still
 * surfaces the well-known column names.
 */
export type BreedingSortColumn =
  | 'evCapabilityGain'
  | 'evPositiveImprovement'
  | 'evPairUpgrade'
  | 'evLiabilityReduction'
  | 'evMixed'
  | 'evPositiveTotal'
  | 'evUnknown'
  | (string & {});

export const breedingView = $state({
  /**
   * Normalized species key the player is breeding within. '' means "not
   * chosen yet" — BreedView then derives a default (the most-populated
   * stabled species) instead of the alphabetical first. Set on an explicit
   * species click so the choice survives destination switches (e.g. a
   * parent-name excursion to My Pets and back).
   */
  species: '' as string,
  /** Rank pairs, or edit the target genome they are bred towards (#674). */
  mode: 'pairs' as 'pairs' | 'target',
  /** In target mode: edit the target, or see what to breed next to get closer to it. */
  targetView: 'edit' as 'edit' | 'progress',
  /** Pairs the player breeds at the same time, for the guide towards a target. */
  parallelPairs: 6,
  /** Line animals the player picked over the suggested ones, by species. */
  guideLine: {} as Record<string, { sire?: number; dam?: number } | undefined>,
  /** Genes the player wants to bring in first, by species. */
  guideFirst: {} as Record<string, string[] | undefined>,
  /** Player-selected offspring breed (horse-only; '' = no filter / mixed). */
  offspringBreed: '' as string,
  /**
   * The breeding strategy in play — an id from `breedingObjectives`, or
   * `attribute:<Name>` for the per-attribute one. Drives both the table sort
   * and the planner's objective.
   *
   * Persisted across destination switches because a breeder working toward
   * one goal should not have it silently reset by a trip to My Pets. It is a
   * per-round choice, not a preference: nothing here is "correct", and the
   * app deliberately does not pick for the player (design doc §10a).
   */
  objective: DEFAULT_BREEDING_OBJECTIVE as string,
  /** Active sort column for the pair table. */
  // Genetic quality leads: an absolute positive count ranks the two best
  // animals together and their foals regress to the mean (design doc §10a).
  sortCol: 'evCapabilityGain' as BreedingSortColumn,
  /** Sort direction. Most useful columns are descending by default. */
  sortDir: 'desc' as 'asc' | 'desc',
  /** Pair open in the trio detail view; null when the view is closed. */
  selectedPair: null as SelectedBreedingPair | null,
  /**
   * Animals benched from the candidate pool — typically because they are
   * already breeding elsewhere. Benched pets are dropped before ranking, so
   * every pair involving them disappears. Session-scoped by design: real
   * breeding spans days, but the tool re-derives the pool from your stable
   * each launch rather than persisting a flag that would drift out of sync
   * with the game. Keyed by pet id so it survives species switches.
   */
  benchedIds: new Set<number>() as Set<number>,
  /**
   * Available simultaneous breeding spots. 0 = planning off (the flat
   * ranking). N > 0 shows suggested N-pair plans, each reusing no animal
   * within a plan (see `suggestPlans`). Global, not per-species — it
   * describes your stable, not the current breed.
   */
  spots: 0,
  /**
   * Pair-table scroll offsets, saved by BreedingPairTable so the ranking
   * position survives destination switches (the component unmounts).
   * Reset on a species change — an offset from one species' table is
   * meaningless in another's.
   */
  scrollTop: 0,
  scrollLeft: 0,
});

/** Show the target editor of a species the next time the Breed tab opens. */
export function showTargetEditor(species: string): void {
  if (breedingView.species !== species) {
    breedingView.species = species;
    breedingView.offspringBreed = '';
    breedingView.scrollTop = 0;
    breedingView.scrollLeft = 0;
  }
  breedingView.mode = 'target';
  breedingView.targetView = 'edit';
}

/**
 * What the player set for the guide towards a target. `room` is the stable
 * slots for the target; the size of the stable is not known, so without them
 * there is no limit.
 */
export function guideOptions(species: string, pets: readonly Pet[], room: number | undefined): GuideOptions {
  return {
    room: room ?? Number.POSITIVE_INFINITY,
    // A benched pet is breeding already: it keeps its place, but is in no new pair.
    busy: breedingView.benchedIds,
    pinned: new Set(pets.filter((p) => p.starred).map((p) => p.id)),
    picked: breedingView.guideLine[species],
    first: breedingView.guideFirst[species],
    slots: breedingView.parallelPairs,
  };
}

/**
 * Toggle an animal's benched state. Reassigns the Set so `$state` tracks the
 * change (mutating in place wouldn't re-run derived candidate filters), matching
 * `toggleMyPetsSelection`.
 */
export function toggleBench(id: number): void {
  const next = new Set(breedingView.benchedIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  breedingView.benchedIds = next;
}

/**
 * Un-bench animals. With `ids`, only those return to the pool — callers pass the
 * current species' pool so a "Return all" in one species' panel can't silently
 * un-bench animals of another (benchedIds spans every species). Without `ids`,
 * clears the whole set.
 */
export function clearBench(ids?: Iterable<number>): void {
  if (breedingView.benchedIds.size === 0) return;
  if (ids === undefined) {
    breedingView.benchedIds = new Set();
    return;
  }
  const next = new Set(breedingView.benchedIds);
  let changed = false;
  for (const id of ids) {
    if (next.delete(id)) changed = true;
  }
  if (changed) breedingView.benchedIds = next;
}

<script lang="ts">
/**
 * Free up slots — which animals to release, and what it costs.
 *
 * The game caps concurrent breeding, so a full stable has to give up a fixed
 * number of animals to start a round. That makes the question "which six, and
 * what do I lose?" rather than "what is expendable?".
 *
 * Two things this must not do, both learned the hard way (design doc §4a):
 *
 *  - **Never present the list as an unordered set.** Leave-one-out scores are
 *    not additive: where two animals are the only carriers of an allele, each
 *    reads as free because the other covers it, yet releasing both loses it.
 *    The order is the guarantee, so the UI numbers the steps.
 *  - **Never breed-*filter* the decision.** Releasing is irreversible against
 *    every breed you might later target. A breed preference reaches the walk
 *    only as a weight with a floor above zero, so another breed's sole carrier
 *    ranks low but never prices as free. The control below sets a focus, not
 *    a filter, and the copy has to keep saying so.
 *
 * With an active target genome (#674), what a release costs that target comes
 * first, then how useful the animal is to it as a donor, then Quality. That is
 * the order of Next steps, from the same `suggestReleases`; the walk here only
 * prices it. The main line, and benched animals, are never suggested.
 * With a stable size, the number starts at what the pairs to breed now need. It
 * stays the player's: when more spaces are asked for than the plan can spare, the next cheapest animals
 * follow, each with what the target loses.
 *
 * And three things the score cannot see, which the dialog adds around it
 * (design doc §4c): enough of each sex for the pairs the slots are for, the
 * stable's best animal by phenotype, and — as a mode the player picks — the
 * negatives an animal takes with it.
 *
 * Releasing here means un-stabling, not deleting: the pet and its genome stay
 * in the library, it simply leaves the breeding pool. That is the reversible
 * reading of "make room", and it is what the copy promises.
 */
import { get } from 'svelte/store';
import BreedSelector from '#lib/components/shared/BreedSelector.svelte';
import StableOverWarning from '#lib/components/shared/StableOverWarning.svelte';
import StableSpaceLine from '#lib/components/shared/StableSpaceLine.svelte';
import { protectedBestOf, type SafeCullSet, safeCullSet } from '#lib/services/geneticQualityService.js';
import {
  loadTargetPlan,
  qualityOf,
  type TargetCost,
  type TargetPlan,
  type TargetRole,
} from '#lib/services/petTargetService.js';
import { mutations } from '#lib/stores/appearance.js';
import { breedingView, guideOptions } from '#lib/stores/breeding.svelte.js';
import { settings } from '#lib/stores/settings.js';
import { stableSpace } from '#lib/stores/stableSpace.js';
import { targetEditor } from '#lib/stores/targetEditor.svelte.js';
import { Gender, type Pet } from '#lib/types/index.js';
import { costWords, ROLE_NAME } from '#lib/utils/breedingGuide.js';
import { focusTrap } from '#lib/utils/focusTrap.js';
import { MIN_POPULATION, parseBreedLockWeight } from '#lib/utils/geneticQuality.js';
import { hiddenGeneCount, petsWithHiddenGenes } from '#lib/utils/hiddenGenes.js';
import { BREEDS_BY_SPECIES } from '#lib/utils/species.js';
import { releasesNeeded } from '#lib/utils/stableSpace.js';
import { pluralise } from '#lib/utils/string.js';

interface Props {
  /** Canonical species key — capability is only comparable within one. */
  species: string;
  /** The stabled animals of that species; the population releases are judged against. */
  pets: Pet[];
  /** Release the listed animals (un-stable them). Resolves when done. */
  onRelease: (ids: number[]) => Promise<void>;
  onClose: () => void;
}

const { species, pets, onRelease, onClose }: Props = $props();

/** The game's concurrent-breeding cap, and so the usual number of slots wanted. */
const DEFAULT_SLOTS = 6;

/** The number the player typed; null until they do, as a cleared field is a number too. */
let typed = $state.raw<{ value: number | null } | null>(null);
/** Pets that must go before the active target's pairs have their spaces; null without a target or a stable size. */
let needed = $state<number | null>(null);
/**
 * The most that can be released: the walk stops strictly above the floor.
 * `min`/`max` on the input are advisory only — `bind:value` will happily
 * hand over `0`, or `null` for a cleared field, and a target of `0` makes
 * the walk return an empty list that the UI would then misreport as "nothing
 * is releasable".
 */
const maxSlots = $derived(Math.max(1, pets.length - MIN_POPULATION));
const wantedSlots = (need: number | null) =>
  Math.min(
    maxSlots,
    Math.max(need === null ? 1 : 0, Math.floor(Number(typed ? typed.value : (need ?? DEFAULT_SLOTS)) || 0)),
  );
const target = $derived(wantedSlots(needed));
/** What the species' active target says about the stable; null without one. */
let aim = $state.raw<(TargetPlan & { name: string }) | null>(null);
/** Keep the best animal by + Genes and by stats out of the list. */
let ownProtect = $state<boolean | null>(null);
/** With a target this is off until the player asks, so that the list is the one of Next steps. */
const protectBest = $derived(ownProtect ?? aim === null);
/** What the release optimises: potential kept, or negatives shed. */
let mode = $state<'potential' | 'clean'>('potential');
/**
 * The breed whose loci are valued at full weight, seeded from the setting the
 * roster's Quality column uses so the two columns rank by the same notion of
 * value. Local to the dialog: a cull is a one-off decision and trying a
 * different focus for it should not silently re-rank the roster behind it.
 */
let focusBreed = $state(String(get(settings)['quality.focusBreed'] ?? ''));
const breedLockWeight = $derived(parseBreedLockWeight($settings['quality.breedLockWeight']));
/**
 * Breeds to offer. Gated on horses because they are the only species whose
 * gene set locks loci to a breed — the same hardcode `isHorseBreedFiltered`
 * makes, kept identical so the two cannot disagree about who has breeds.
 */
const breeds = $derived(species === 'horse' ? BREEDS_BY_SPECIES[species] : undefined);
let plan = $state<SafeCullSet | null>(null);
/** What each listed release costs the target, given those before it, and what one more would. */
let targetCosts = $state.raw(new Map<number, TargetCost>());
let loading = $state(true);
let failed = $state(false);
let releasing = $state(false);
let releaseFailed = $state(false);

/**
 * Identity of the request: the target, the options and the population it is
 * judged against. Same shape as BreedView's `candidateKey` — it makes the
 * effect's dependencies explicit instead of relying on which fields the body
 * happens to read.
 */
const requestKey = $derived(
  `${species}|${typed ? wantedSlots(0) : 'auto'}|${$stableSpace?.size}|${$stableSpace?.used}|${ownProtect}|${mode}|${focusBreed}|${breedLockWeight ?? 'auto'}|${pets.map((p) => p.id).join(',')}`,
);

// The walk re-scores after every removal, so a different target is a
// different answer, not a prefix of one — any key change means a refetch.
$effect(() => {
  void requestKey;
  let live = true;
  loading = true;
  failed = false;
  // Drop the previous answer rather than leaving it on screen behind the
  // loading message. It was computed for different settings, and the footer
  // button reads its list — so keeping it lets a click release the old set.
  plan = null;
  const space = $stableSpace;
  const request = { species, pets, protectBest: ownProtect ?? true, mode, focusBreed, breedLockWeight };
  const options = guideOptions(species, pets);
  const settingsNow = get(settings);
  const keepBest = ownProtect ?? false;
  targetEditor
    .settled()
    .then(() => loadTargetPlan(species, pets, options))
    .then(async (found) => {
      const need = found && space ? releasesNeeded(space, found.pairs) : null;
      const slots = wantedSlots(need);
      // Without the target's plan nothing is suggested: the list could name an animal it needs.
      const result = found
        ? await targetSet(found, { ...request, slots, protectBest: keepBest }, settingsNow)
        : { plan: await safeCullSet({ ...request, slots }), costs: new Map() };
      if (!live) return;
      aim = found;
      needed = need;
      targetCosts = result.costs;
      plan = result.plan;
    })
    .catch(() => {
      if (live) failed = true;
    })
    .finally(() => {
      if (live) loading = false;
    });
  return () => {
    live = false;
  };
});

/** The list of Next steps for the target, priced by the scores. */
async function targetSet(
  found: TargetPlan,
  request: Parameters<typeof safeCullSet>[0],
  settingsNow: Record<string, unknown>,
): Promise<{ plan: SafeCullSet; costs: Map<number, TargetCost> }> {
  const [quality, best] = await Promise.all([
    qualityOf(species, request.pets, settingsNow),
    request.protectBest ? protectedBestOf(species, request.pets) : [],
  ]);
  const list = found.suggest(request.slots ?? 0, { quality, except: new Set(best.map((p) => p.id)) });
  const rows = list.next ? [...list.releases, list.next] : list.releases;
  const result = await safeCullSet({ ...request, slots: list.releases.length, order: rows.map((r) => r.id) });
  const never = request.pets.filter(
    (p) => p.starred || (!found.roles.get(p.id)?.cost && !result.unscored.some((u) => u.id === p.id)),
  );
  return {
    plan: {
      ...result,
      next: list.next && result.next,
      pinned: never,
      protectedBest: best.filter((p) => !never.includes(p)),
      atFloor: list.short,
    },
    costs: new Map(rows.map(({ id, cost }) => [id, cost])),
  };
}

const releases = $derived(plan?.releases ?? []);
const starred = $derived((plan?.pinned ?? []).filter((p) => p.starred));
/** The animals kept for the target. One that is only starred has its own line. */
const keptForTarget = $derived(
  (plan?.pinned ?? []).flatMap((pet) => {
    const role = aim?.roles.get(pet.id);
    if (!role) return aim && !pet.starred ? [{ pet, label: 'No gender' }] : [];
    if (role.cost || (role.place === 'out' && pet.starred)) return [];
    return [{ pet, label: keptLabel(pet, role) }];
  }),
);
const costOf = (pet: Pet) => targetCosts.get(pet.id) ?? { lost: [], restarts: [], pair: false };
const targetLost = $derived(releases.flatMap((r) => costOf(r.pet).lost));
const targetFree = $derived(releases.filter((r) => costWords(costOf(r.pet)).length === 0).length);
function targetTitle(cost: TargetCost): string {
  return [
    cost.lost.length > 0 ? `No animal that stays has these genes of ${aim?.name}: ${cost.lost.join(', ')}.` : '',
    cost.restarts.length > 0
      ? `No other carrier stays, so these start again from a donor: ${cost.restarts.join(', ')}.`
      : '',
    cost.pair ? 'It is in a pair that Next steps says to breed now.' : '',
  ]
    .filter(Boolean)
    .join(' ');
}
function keptLabel(pet: Pet, role: TargetRole): string {
  if (role.place === 'better') return 'Better than your line';
  if (role.place === 'used') return ROLE_NAME[role.role];
  return breedingView.benchedIds.has(pet.id) ? 'Benched' : 'Hidden genes';
}

/**
 * Hidden genes score as carrying nothing, which cuts both ways here: an animal
 * can look free to release while being the only carrier of something its
 * genome hides, and a kept animal's hidden loci can make another look like the
 * last carrier when it is not. The list cannot see either, so it says so, and
 * releasing an animal whose own genome is incomplete takes an explicit yes.
 */
const hiddenInStable = $derived(petsWithHiddenGenes(pets));
/**
 * Hidden counts come from the current `pets`, not the plan's copies: the
 * startup gene-count backfill can reload the same animals with their counts
 * filled in after the plan was computed, and the warning, the tags and the
 * gate must all read that one snapshot.
 */
const petById = $derived(new Map(pets.map((p) => [p.id, p])));
const hiddenOf = (pet: Pet) => hiddenGeneCount(petById.get(pet.id) ?? pet);
const hiddenReleases = $derived(releases.filter((r) => hiddenOf(r.pet) > 0));
let hiddenAcknowledged = $state(false);
// A new list is a new decision, and so is a change in which listed animals
// hide genes: an earlier acknowledgement covered something else.
const hiddenKey = $derived(`${requestKey}|${hiddenReleases.map((r) => `${r.pet.id}:${hiddenOf(r.pet)}`).join(',')}`);
$effect(() => {
  void hiddenKey;
  hiddenAcknowledged = false;
});
const releaseBlocked = $derived(hiddenReleases.length > 0 && !hiddenAcknowledged);
const shortfall = $derived(Math.max(0, target - releases.length));
/**
 * Animals the walk was never allowed to touch. A union, not a sum of the three
 * lists: a starred pet with no genome appears in two of them, and summing
 * lengths can reach the herd size while releasable animals remain — which
 * would tell the player everything is excluded and hide the real reason.
 */
const keptOut = $derived(
  new Set([
    ...(plan?.pinned ?? []).map((p) => p.id),
    ...(plan?.protectedBest ?? []).map((p) => p.id),
    ...(plan?.unscored ?? []).map((p) => p.id),
  ]).size,
);
const fmt = (n: number) => (n === 0 ? '0' : n.toFixed(1));
const names = (ps: Pet[]) => ps.map((p) => p.name || 'unnamed').join(', ');
const sexLabel = (g: Gender) => (g === Gender.MALE ? 'males' : 'females');
/** The sexes the floor is holding back, as the dialog names them. */
const heldSexes = $derived((plan?.atFloor ?? []).map(sexLabel).join(' or '));
const allFree = $derived(plan !== null && plan.totalCost === 0);

async function release() {
  if (releases.length === 0 || releasing || releaseBlocked) return;
  releasing = true;
  releaseFailed = false;
  try {
    await onRelease(releases.map((r) => r.pet.id));
    onClose();
  } catch {
    // Some animals may already have been released; the caller reloads either
    // way, so keep the dialog open and say so rather than closing on a lie.
    releaseFailed = true;
  } finally {
    releasing = false;
  }
}
</script>

<div
  class="modal-backdrop"
  onclick={onClose}
  onkeydown={(e) => {
    if (e.key === 'Escape') onClose();
  }}
  role="presentation"
>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="dialog free-slots-dialog"
    role="dialog"
    aria-label="Free up breeding slots"
    aria-modal="true"
    tabindex="-1"
    use:focusTrap
    data-testid="free-slots-dialog"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => {
      if (e.key === 'Escape') onClose();
    }}
  >
    <div class="dialog-header">
      <h3>Free up slots</h3>
      <button type="button" class="close-btn" aria-label="Close" onclick={onClose}>✕</button>
    </div>

    <div class="dialog-body">
      {#if hiddenInStable.length > 0}
        <div class="banner banner-warn hidden-warning" role="status" data-testid="free-slots-hidden-warning">
          <strong>⚠ {hiddenInStable.length} of {pets.length} {pets.length === 1 ? 'animal has' : 'animals have'} hidden genes.</strong>
          They were studied at a Genetics level too low to reveal every gene, and this list counts a hidden gene as
          carrying nothing. An animal can look free to release while being the only carrier of something you cannot
          see yet. Re-study them at a higher Genetics level before trusting this list.
        </div>
      {/if}
      <div class="slots-row">
        <label for="free-slots-count">Slots to free</label>
        <input
          id="free-slots-count"
          type="number"
          min={needed === null ? 1 : 0}
          max={maxSlots}
          bind:value={() => (typed ? typed.value : (needed ?? DEFAULT_SLOTS)), (value) => { typed = { value }; }}
          data-testid="free-slots-count"
        />
        <span class="slots-note">from {pets.length} stabled</span>
      </div>
      {#if aim}
        <div class="space-row">
          <StableSpaceLine onShow={onClose} />
          {#if needed !== null}
            <p class="msg subtle" data-testid="free-slots-need">
              {aim.pairs === 0 ? 'There is no pair to breed now' : `The ${pluralise(aim.pairs, 'pair')} to breed now ${aim.pairs === 1 ? 'needs' : 'need'} ${pluralise(aim.pairs, 'space')}`}, so {needed === 0 ? 'no release is needed' : `${pluralise(needed, 'pet')} must go first`}.
            </p>
          {/if}
        </div>
      {:else}
        <StableOverWarning onShow={onClose} />
      {/if}
      <div class="options-row">
        {#if !aim}
        <label class="mode">
          <span>Release by</span>
          <select bind:value={mode} data-testid="free-slots-mode" title="Least potential lost: release whatever costs the least breeding capability. Negatives net of cost: rank each animal by what it clears minus what it costs, so a liability-heavy animal can go ahead of a free one.">
            <option value="potential">least potential lost</option>
            <option value="clean">negatives cleared, net of cost</option>
          </select>
        </label>
        {/if}
        <label class="protect">
          <input type="checkbox" checked={protectBest} onchange={(e) => { ownProtect = e.currentTarget.checked; }} data-testid="free-slots-protect" />
          <span>Keep my best by + Genes and by stats</span>
        </label>
      </div>
      {#if breeds}
        <!-- A focus, never a filter. Other breeds' loci keep a floor weight,
             so the sole carrier of an Ilmarian positive still prices above
             free in a stable focused on Kurbones. -->
        <div class="options-row focus-row">
          <BreedSelector
            value={focusBreed}
            {breeds}
            label="Breeding toward"
            allLabel="Any breed"
            onChange={(v) => {
              focusBreed = v;
            }}
          />
          <span class="focus-note" data-testid="free-slots-focus-note">
            {#if focusBreed}
              Breed-generic and {focusBreed} genes count in full; other breeds' still count, weighted down — never
              zeroed, so their only carrier is never priced as free.
            {:else}
              Breed-generic genes count in full; breed-locked ones count for the one breed they serve.
            {/if}
          </span>
        </div>
      {/if}

      {#if keptForTarget.length > 0 && !loading}
        <details class="kept-target" data-testid="free-slots-target">
          <summary>
            {keptForTarget.length} {keptForTarget.length === 1 ? 'animal is' : 'animals are'} never suggested because of your
            active target "{aim?.name}"
          </summary>
          <ul>
            {#each keptForTarget as { pet, label } (pet.id)}
              <li><span class="who">{pet.name || 'Unnamed'}</span> <span class="tag">{label}</span></li>
            {/each}
          </ul>
        </details>
      {/if}

      {#if failed}
        <p class="msg error" data-testid="free-slots-error">
          Couldn't work out a release order. Close and try again.
        </p>
      {:else if loading}
        <p class="msg" data-testid="free-slots-loading">Working out what you can afford to lose…</p>
      {:else if target === 0}
        <p class="msg" data-testid="free-slots-enough">Nobody to release. To make more spaces, change the number.</p>
      {:else if releases.length === 0}
        <!-- With a target set the walk always prices something if it can, so
             an empty list means every animal is excluded or the sex floor
             holds — never that the genetics forbid it. Say which. -->
        <p class="msg" data-testid="free-slots-none">
          {#if plan && keptOut >= pets.length}
            Every stabled animal is starred, {keptForTarget.length > 0 ? 'kept for your target, ' : ''}protected as your best, or has no genome to score, so nothing can be suggested.
          {:else if plan && plan.atFloor.length > 0}
            Releasing any more {heldSexes} would leave too few to breed the pairs these slots are for.
          {:else}
            Nothing can be released without dropping below the minimum stable the score needs.
          {/if}
        </p>
      {:else}
        <p class="verdict" data-testid="free-slots-verdict">
          {#if allFree}
            Releasing these {releases.length} costs <strong>nothing</strong> — every beneficial allele they carry
            is also held by an animal you keep.
          {:else if mode === 'clean'}
            Releasing these {releases.length} costs <strong>{fmt(plan?.totalCost ?? 0)}</strong> slot-units of
            breeding capability, ordered by what each clears against what it costs.
          {:else}
            Releasing these {releases.length} costs <strong>{fmt(plan?.totalCost ?? 0)}</strong> slot-units of
            breeding capability{aim ? '' : ', the cheapest order found'}.
          {/if}
          {#if (plan?.totalCleared ?? 0) > 0}
            They take <strong>{fmt(plan?.totalCleared ?? 0)}</strong> slot-units of negative-allele capability
            with them.
          {/if}
        </p>

        {#if aim}
          <p class="verdict" data-testid="free-slots-target-verdict">
            For your target "{aim.name}",
            {#if targetFree === releases.length}
              {releases.length === 1 ? 'this one costs' : `all ${releases.length} cost`} <strong>nothing</strong>.
            {:else}
              {targetFree} of these {releases.length} {targetFree === 1 ? 'costs' : 'cost'} nothing.
              {targetLost.length > 0
                ? `Releasing all of them loses ${pluralise(targetLost.length, 'target gene')}.`
                : 'No target gene is lost, but the marked ones set you back.'}
            {/if}
            The order is that of Next steps.
          </p>
        {/if}

        <!-- Numbered, because the order is load-bearing: each step's cost is
             measured against what remained, so releasing a subset out of
             sequence can cost more than the total shown. -->
        <ol class="release-list" data-testid="free-slots-list">
          {#each releases as r, i (r.pet.id)}
            <li class:costly={r.cost > 0}>
              <span class="step">{i + 1}</span>
              <span class="who">{r.pet.name || 'Unnamed'}</span>
              <span class="tags">
                {#if r.cost > 0}
                  <span class="tag cost" title="Breeding capability lost at this point in the order, in slot-units: 0.5 is the only carrier of a beneficial allele, 1 the only animal that breeds it true">
                    costs {fmt(r.cost)}
                  </span>
                  <!-- The part of the cost no change of breeding plan can make
                       irrelevant. Flagged rather than folded into the number:
                       two releases at the same price are not the same call. -->
                  {#if r.genericCost > 0}
                    <span
                      class="tag generic"
                      data-testid="free-slots-generic"
                      title="Of that cost, this much is at breed-generic loci — material that stays useful whatever breed you switch to, so it cannot be recovered by changing plans"
                    >
                      {fmt(r.genericCost)} generic
                    </span>
                  {/if}
                {:else}
                  <span class="tag free" title="Every beneficial allele it carries is held by an animal you keep">free</span>
                {/if}
                {#if ($mutations.get(r.pet.content_hash)?.genes.length ?? 0) > 0}
                  {@const genes = $mutations.get(r.pet.content_hash)?.genes ?? []}
                  <!-- The plan only sees alleles; it cannot know a mutated gene
                       may be one no breeding reproduces. -->
                  <span
                    class="tag mutated"
                    data-testid="free-slots-mutated-tag"
                    title={`The game shows mutated genes on this animal: ${genes.join(', ')}. Some alleles only arise by mutation, so check before releasing it.`}
                  >
                    mutated {genes.join(', ')}
                  </span>
                {/if}
                {#if hiddenOf(r.pet) > 0}
                  <span
                    class="tag hidden"
                    data-testid="free-slots-hidden-tag"
                    title="This animal's genome has {hiddenOf(r.pet)} hidden {hiddenOf(r.pet) === 1 ? 'gene' : 'genes'}. Its cost only covers the genes you can see."
                  >
                    ⚠ {hiddenOf(r.pet)} hidden
                  </span>
                {/if}
                {#if aim}
                  {@const cost = costOf(r.pet)}
                  {#each costWords(cost) as words (words)}
                    <span class="tag cost" data-testid="free-slots-target-cost" title={targetTitle(cost)}>{words}</span>
                  {/each}
                {/if}
                {#if r.liabilityRemoved > 0}
                  <span class="tag good" title="Negative-allele capability that leaves with it, in the same slot-units: 0.5 is the only carrier of a negative, 1 the only animal that breeds it true">
                    clears {fmt(r.liabilityRemoved)}
                  </span>
                {/if}
              </span>
            </li>
          {/each}
        </ol>

        {#if plan}
          <p class="msg subtle" data-testid="free-slots-after">
            Left afterwards: {plan.after.males} {plan.after.males === 1 ? 'male' : 'males'}, {plan.after.females}
            {plan.after.females === 1 ? 'female' : 'females'} — up to {plan.after.pairs} {plan.after.pairs === 1 ? 'pair' : 'pairs'}.
            {#if plan.atFloor.length > 0}
              No more {heldSexes} are suggested, so the pairs stay possible.
            {/if}
          </p>
        {/if}

        {#if shortfall > 0}
          <p class="msg" data-testid="free-slots-shortfall">
            Only {releases.length} can be released.
            {#if plan && plan.atFloor.length > 0}
              Releasing more would leave too few {heldSexes} to breed the pairs these slots are for.
            {:else if plan && keptOut > 0}
              Starred, {keptForTarget.length > 0 ? 'target, ' : ''}protected and unscored animals are excluded, which leaves too few to reach {target}.
            {:else}
              The rest of the stable is at the minimum needed to keep the score meaningful.
            {/if}
          </p>
        {/if}

        {#if plan?.next}
          <p class="msg subtle" data-testid="free-slots-next">
            One more would cost {fmt(plan.next.cost)}{costWords(costOf(plan.next.pet)).map((w) => `, and it ${w}`).join('')}
            ({plan.next.pet.name || 'unnamed'}).
          </p>
        {/if}

        {#if plan && plan.protectedBest.length > 0}
          <p class="msg subtle" data-testid="free-slots-best">
            Kept as your best: {names(plan.protectedBest)}. The score only sees what an animal can pass on, not
            what it is.
          </p>
        {/if}

        {#if plan && plan.unscored.length > 0}
          <p class="msg subtle" data-testid="free-slots-unscored">
            Not scored, so never suggested: {names(plan.unscored)} — no usable genome rows for them.
          </p>
        {/if}

        {#if starred.length > 0}
          <p class="msg subtle" data-testid="free-slots-pinned">
            Kept regardless: {names(starred)} — starred pets are never suggested.
          </p>
        {:else}
          <p class="msg subtle" data-testid="free-slots-nopins">
            Nothing is starred. Star the animal you ride and it will never be suggested here — the
            score only sees breeding value.
          </p>
        {/if}

        <p class="msg subtle" data-testid="free-slots-scope">
          Only alleles with an attribute effect are priced. Coat, marking and breed-selector genes are not,
          so a "free" release can still be the last of a look.
        </p>
      {/if}
    </div>

    {#if hiddenReleases.length > 0 && !loading}
      <label class="hidden-ack" data-testid="free-slots-hidden-ack">
        <input type="checkbox" bind:checked={hiddenAcknowledged} />
        <span>
          I understand {hiddenReleases.length === 1 ? 'one of these animals has' : `${hiddenReleases.length} of these animals have`}
          hidden genes, and releasing may lose something this list cannot see.
        </span>
      </label>
    {/if}
    <div class="dialog-footer">
      {#if releaseFailed}
        <span class="foot-note error" data-testid="free-slots-release-error">
          Release failed part way. The roster shows what did go through.
        </span>
      {:else}
        <span class="foot-note">Releasing un-stables them. Nothing is deleted.</span>
      {/if}
      <button type="button" class="btn ghost" onclick={onClose}>Cancel</button>
      <button
        type="button"
        class="btn primary"
        data-testid="free-slots-confirm"
        disabled={loading || releases.length === 0 || releasing || releaseBlocked}
        title={releaseBlocked ? 'Confirm you understand the hidden genes first' : undefined}
        onclick={release}
      >
        {releasing ? 'Releasing…' : releases.length > 0 ? `Release these ${releases.length}` : 'Release'}
      </button>
    </div>
  </div>
</div>

<style>
  .free-slots-dialog { max-width: 540px; }
  .hidden-warning { font-size: 12px; line-height: 1.45; margin-bottom: var(--space-md); }
  .tag.hidden { color: var(--warning-text); background: var(--warning-bg); font-weight: 600; }
  .tag.mutated { color: var(--error-text); background: var(--error-bg); font-weight: 600; }
  .hidden-ack {
    display: flex; gap: var(--space-xs); align-items: flex-start;
    padding: var(--space-sm) var(--space-2xl); font-size: 12px; color: var(--text-secondary);
    border-top: 1px solid var(--border-primary);
  }
  .slots-row { display: flex; align-items: center; gap: var(--space-sm); margin-bottom: var(--space-sm); }
  .slots-row label { font-size: 13px; font-weight: 600; color: var(--text-secondary); }
  .slots-row input { width: 5ch; font: inherit; padding: var(--space-3xs) var(--space-xs); border: 1px solid var(--border-primary); border-radius: 6px; background: var(--bg-primary); color: var(--text-primary); }
  .space-row { margin-bottom: var(--space-sm); }
  .slots-note { font-size: 12px; color: var(--text-muted); }
  .options-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-md); margin-bottom: var(--space-md); font-size: 12px; color: var(--text-secondary); }
  .options-row label { display: flex; align-items: center; gap: var(--space-xs); }
  .options-row select { font: inherit; font-size: 12px; padding: var(--space-3xs) var(--space-xs); border: 1px solid var(--border-primary); border-radius: 6px; background: var(--bg-primary); color: var(--text-primary); }
  .verdict { font-size: 13px; color: var(--text-secondary); margin-bottom: var(--space-md); }
  .msg { font-size: 13px; color: var(--text-tertiary); }
  .msg.subtle { font-size: 12px; color: var(--text-muted); margin-top: var(--space-sm); }
  .msg.error { color: var(--danger-text, var(--text-primary)); }
  .release-list { list-style: none; margin: 0; padding: 0; }
  .release-list li { display: flex; align-items: center; gap: var(--space-sm); padding: var(--space-xs) 0; border-bottom: 1px solid var(--bg-tertiary); }
  .release-list li:last-child { border-bottom: none; }
  /* The step number is not decoration: the order is what makes the total
     honest, so it reads as a sequence rather than a checklist. */
  .step { display: grid; place-items: center; width: 1.6em; height: 1.6em; border-radius: 50%; background: var(--bg-tertiary); color: var(--text-secondary); font-size: 11px; font-weight: 600; flex: none; }
  .who { flex: 1; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tags { display: flex; gap: var(--space-xs); flex: none; }
  .tag { font-size: 11px; padding: 0 var(--space-xs); border-radius: 4px; background: var(--bg-tertiary); color: var(--text-muted); cursor: help; }
  .tag.free { color: var(--text-tertiary); }
  .tag.good { color: var(--success-text, var(--text-secondary)); }
  .tag.cost { color: var(--warning-text, var(--text-primary)); font-weight: 600; }
  /* Sits beside the cost and qualifies it, so it reads as part of the price
     rather than as a second, competing number. */
  .tag.generic { color: var(--accent-text, var(--accent)); }
  .focus-row { align-items: flex-start; }
  .focus-note { flex: 1 1 220px; min-width: 0; font-size: 11px; color: var(--text-muted); line-height: 1.4; white-space: normal; }
  .kept-target { margin-bottom: var(--space-md); font-size: 13px; color: var(--text-secondary); }
  .kept-target summary { cursor: pointer; }
  .kept-target ul { list-style: none; margin: var(--space-xs) 0 0; padding: 0; }
  .kept-target li { display: flex; align-items: center; gap: var(--space-sm); padding: var(--space-3xs) 0; }
  .foot-note { flex: 1; font-size: 11px; color: var(--text-muted); }
  .foot-note.error { color: var(--danger-text, var(--text-primary)); font-weight: 600; }
</style>

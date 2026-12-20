<script lang="ts">
/**
 * The Breed destination — a first-class, search-first breeding helper. Pick a
 * species and it ranks male × female pairs across your whole stabled collection
 * of that species, then opens the offspring Trio on inspect. Unlike the old
 * selection-driven lens, breeding starts here without pre-selecting pets — the
 * tool finds the best pairs for you. Reuses the breeding service + pair table +
 * TrioView. See docs/design/redesign-library-workspace-v1.md (§2, IA v2).
 */
import { onDestroy } from 'svelte';
import BreedingPairTable from '#lib/components/breeding/BreedingPairTable.svelte';
import BreedingPoolPanel from '#lib/components/breeding/BreedingPoolPanel.svelte';
import ClearChromosome from '#lib/components/breeding/ClearChromosome.svelte';
import ImproveHorse from '#lib/components/breeding/ImproveHorse.svelte';
import TrioView from '#lib/components/breeding/TrioView.svelte';
import BreedSelector from '#lib/components/shared/BreedSelector.svelte';
import EmptyState from '#lib/components/shared/EmptyState.svelte';
import PageHeader from '#lib/components/shared/PageHeader.svelte';
import StatusPane from '#lib/components/shared/StatusPane.svelte';
import { magnitudesForBreed, rankBreedingPairs } from '#lib/services/breedingService.js';
import { getAllAttributeNames, getSupportedSpecies, normalizeSpecies } from '#lib/services/configService.js';
import { capabilitySummary } from '#lib/services/geneticQualityService.js';
import { localPetsRevision } from '#lib/services/petService.js';
import { publishedImpactsChanges } from '#lib/services/publishedImpactsService.js';
import { attributeMagnitudesFor, peekAttributeMagnitudes } from '#lib/services/studyService.js';
import { breedingView, clearBench, toggleBench } from '#lib/stores/breeding.svelte.js';
// `loading` aliased: this component has its own ranking `loading` flag.
import { pets, loading as petsLoading } from '#lib/stores/pets.js';
import { settings } from '#lib/stores/settings.js';
import { type BreedingPairResult, HORSE_BREEDS } from '#lib/types/index.js';
import { type AttributeMagnitudes, EMPTY_MAGNITUDES, hasMagnitudes } from '#lib/utils/attributePoints.js';
import {
  attributeObjective,
  BREEDING_OBJECTIVES,
  type BreedingObjective,
  resolveObjective,
} from '#lib/utils/breedingObjectives.js';
import { suggestPlans } from '#lib/utils/breedingPlan.js';
import { parseBreedLockWeight } from '#lib/utils/geneticQuality.js';
import { petsWithHiddenGenes } from '#lib/utils/hiddenGenes.js';
import { keyedResource } from '#lib/utils/keyedResource.svelte.js';
import { getSpeciesEmoji, mostPopulatedSpecies } from '#lib/utils/species.js';
import { capitalize } from '#lib/utils/string.js';

// Species options, normalized for matching but shown with their display name.
const speciesOptions = getSupportedSpecies().map((s) => ({
  raw: s,
  key: normalizeSpecies(s),
  label: capitalize(normalizeSpecies(s)),
}));

// Until the player picks a species, default to the most-populated *stabled*
// one. Ties go to supported-species order.
const defaultSpecies = $derived(
  mostPopulatedSpecies(
    $pets.filter((p) => p.stabled),
    speciesOptions.map((o) => o.key),
  ),
);

// An explicit pick persists in breedingView.species across destination
// switches (this component unmounts); '' falls through to the default.
const species = $derived(breedingView.species || defaultSpecies);

// Breeding spots. 0 = planning off (flat ranking). Clamped to a sane range;
// the exact ceiling is arbitrary — you never plan dozens of simultaneous pairs.
function setSpots(n: number) {
  breedingView.spots = Math.max(0, Math.min(99, Math.floor(n)));
}

function selectSpecies(key: string) {
  const changed = key !== species;
  // Pin the choice even when it matches the current default, so a later
  // change in stable composition can't silently move the player elsewhere.
  breedingView.species = key;
  if (changed) {
    breedingView.offspringBreed = '';
    breedingView.scrollTop = 0;
    breedingView.scrollLeft = 0;
  }
}

// Offspring breed only shapes the ranking for species that have breeds (horses:
// breed-locked loci are dropped, and it feeds the pool-gap pairing weight).
const breedsForSpecies = $derived(species === 'horse' ? HORSE_BREEDS : null);

const attrNames = $derived(species ? getAllAttributeNames(species).map(capitalize) : []);

// Breed across the stable: every stabled pet of the chosen species. `pool` is
// the full set (shown in the bench panel so benched animals can be returned);
// `candidates` drops the benched ones and feeds the ranking.
const pool = $derived($pets.filter((p) => p.stabled && normalizeSpecies(p.species) === species));
const candidates = $derived(pool.filter((p) => !breedingView.benchedIds.has(p.id)));
/** Candidates whose genomes hide genes the scores cannot count. */
const hiddenCandidates = $derived(petsWithHiddenGenes(candidates));
// Identity of the candidate set (which stabled pets of this species exist).
// Lets us skip a re-rank when a `$pets` re-emit returns the same set with a new
// array reference (a background loadPets, an unrelated marker toggle, …).
const candidateKey = $derived(`${species}|${candidates.map((p) => p.id).join(',')}`);

let pairs = $state<BreedingPairResult[]>([]);
let loading = $state(false);
let errored = $state(false);
// Effect sizes behind the per-attribute columns. Held here rather than read
// per row: the table needs the *coverage* beside the number, and coverage is
// a property of the study, not of a pair.
let magnitudes = $state<AttributeMagnitudes>(EMPTY_MAGNITUDES);

/**
 * The strategies on offer: the five general ones plus one per attribute.
 *
 * Breeding has no single objective — each of these surfaces pairings the
 * others hide, and which is right changes from round to round (design doc
 * §10a). So the player picks, and the picked selector drives both the table
 * sort and the planner. No blend is offered: the weights would encode a
 * breeding strategy the app has no basis to choose.
 */
const objectives = $derived<BreedingObjective[]>([
  ...BREEDING_OBJECTIVES,
  ...attrNames.map((a) => attributeObjective(a)),
]);
// `attrNames` invalidates a persisted `attribute:<Name>` pick that the current
// species has no attribute for (switch from horses to beewasps and back). Left
// unfiltered, the <select> would hold a value matching no option — the browser
// shows the first option while the planner and the sort column still use the
// stale attribute strategy. The store keeps the id, so the pick returns when
// the player switches back.
const objective = $derived(
  resolveObjective(breedingView.objective, attrNames) ?? (BREEDING_OBJECTIVES[0] as BreedingObjective),
);

function selectObjective(id: string) {
  breedingView.objective = id;
  // The table sorts by the strategy's own column so the ranking it shows and
  // the ranking it planned with cannot disagree. An attribute strategy keeps
  // its own id as the column: the table renders a Δ column for it, because
  // the plain per-attribute column holds the *absolute* expected value, not
  // the improvement the strategy ranks by.
  const column = id.startsWith('attribute:') ? id : OBJECTIVE_COLUMN[id];
  if (column) {
    breedingView.sortCol = column;
    breedingView.sortDir = 'desc';
  }
}

/** Which table column each general strategy sorts. */
const OBJECTIVE_COLUMN: Record<string, string> = {
  reach: 'evCapabilityGain',
  ceiling: 'evPositiveImprovement',
  floor: 'evPairUpgrade',
  clean: 'evLiabilityReduction',
  clarify: 'evClarifyImprovement',
  positives: 'evPositiveTotal',
};

// Suggested plans (spots > 0): several distinct N-pair options, ranked by the
// chosen strategy. undefined when planning is off — the table then shows the
// flat ranking.
const plans = $derived(
  breedingView.spots > 0
    ? suggestPlans({ ranked: pairs, slots: breedingView.spots, score: objective.score })
    : undefined,
);

/**
 * Where the candidate pool stands against what it could ever lock, and how
 * much the best "Reach new ground" plan would still add.
 *
 * Reach runs out of ground fast. Simulated over forty rounds on the reference
 * stable its expected gain **per pair** fell below `REACH_EXHAUSTED` within a
 * dozen or so rounds, after which each round's cull cost cancels the breeding
 * gain and the stable churns — while every other objective still had work to
 * do. Below the threshold the view says so and points at them.
 *
 * Per pair, not per plan: the plan total sums over however many spots are set,
 * so an absolute threshold against the total would call one spot exhausted at
 * a gain that reads as healthy across six. The total also overcounts shared
 * gains by a few percent (breedingPlan.ts); as a "has it run dry" signal that
 * error does not matter.
 */
const REACH_EXHAUSTED = 1;
/**
 * Breed reach for the pair ranking. Only does anything while no offspring
 * breed is committed — with one, the hard filter has already dropped the
 * other breeds. See design doc §5a.
 */
const breedLockWeight = $derived(parseBreedLockWeight($settings['quality.breedLockWeight']));
// Only fetched while planning: the readout is shown there, and the summary is
// a second loci read over the same animals the ranking just read.
const summaryKey = $derived(breedingView.spots > 0 && candidates.length > 0 ? candidateKey : null);
const summary = keyedResource(
  () => summaryKey,
  () => capabilitySummary({ species, pets: candidates }),
);
const reachObjective = BREEDING_OBJECTIVES.find((o) => o.id === 'reach') as BreedingObjective;
// Reuse the plan already built when the player is breeding for reach, rather
// than running the (O(pairs log pairs) × leads) planner a second time.
const reachPlan = $derived.by(() => {
  if (breedingView.spots === 0 || pairs.length === 0) return null;
  if (objective.id === 'reach') return plans?.[0] ?? null;
  return suggestPlans({ ranked: pairs, slots: breedingView.spots, score: reachObjective.score })[0] ?? null;
});
const reachGain = $derived(reachPlan ? reachPlan.total / Math.max(1, reachPlan.pairs.length) : null);
// Gated on a settled ranking: mid-refetch `pairs` still holds the previous
// offspring breed's numbers, and a stale "run dry" verdict is worse than none.
const reachExhausted = $derived(
  !loading && objective.id === 'reach' && reachGain !== null && reachGain < REACH_EXHAUSTED,
);
let seq = 0;
let prevKey: string | undefined;
let prevSpecies: string | undefined;

$effect(() => {
  // Re-rank when the species, its candidate set, or the offspring breed
  // actually changes — NOT on every `$pets` emission. A sequence guard
  // discards stale async results.
  const sp = species;
  const breed = breedingView.offspringBreed;
  const ps = candidates;
  // The roster revision is in the key because `candidateKey` is only the set
  // of *ids*: correcting an attribute or renaming an animal leaves it
  // identical, so a mounted table would keep showing scores and point
  // baselines built from the reading that was just replaced. Reading the
  // counter does not subscribe to it — the `$pets` emission that follows the
  // edit is what re-runs this effect; the revision only stops it returning
  // early once it does.
  // The published-values switch changes the sizes without touching the
  // roster, so its revision is read as a store: switching it re-ranks.
  const key = `${candidateKey}|${breed}|${breedLockWeight ?? 'auto'}|${localPetsRevision()}|${$publishedImpactsChanges}`;

  // Only close an open Trio on a genuine species change. An unrelated store
  // refresh (or an offspring-breed change) must not yank the projection shut.
  if (prevSpecies !== undefined && prevSpecies !== sp) {
    breedingView.selectedPair = null;
    // Drop the previous species' pairs so the loading pane shows instead of
    // ranking/plans built from the old species during the async re-rank. Only
    // on a species change — same-species refreshes keep `pairs` to avoid
    // flicker.
    pairs = [];
  }
  const unchanged = prevKey === key;
  prevKey = key;
  prevSpecies = sp;
  if (unchanged) return;

  if (!sp || ps.length === 0) {
    pairs = [];
    loading = false;
    errored = false;
    return;
  }

  const mine = ++seq;
  loading = true;
  errored = false;
  // Whether a ranking for *this* run has reached the screen; read by the
  // failure handler below.
  let delivered = false;
  /**
   * One ranking pass at a given level of knowledge.
   *
   * The coverage is scoped to the committed offspring breed before it is
   * shown, because that is the set the ranking scored over: a points column
   * whose only measured slots belong to a breed this foal will not be would
   * otherwise read zero for every pair under a header claiming the study
   * had measured it.
   */
  const rankWith = async (known: AttributeMagnitudes) => {
    const scoped = await magnitudesForBreed(known, sp, breed);
    const ranked = await rankBreedingPairs({
      species: sp,
      pets: ps,
      offspringBreed: breed,
      breedLockWeight,
      magnitudes: scoped,
    });
    if (mine !== seq) return;
    // Together, never in two steps: the table reads the coverage from
    // `magnitudes` and the numbers from `pairs`, so a render between the
    // two assignments would label a count column in points.
    magnitudes = scoped;
    pairs = ranked;
    repointTrio(ranked);
    delivered = true;
    loading = false;
  };

  // The study costs quadratic time in the corpus and only the first open of
  // a session pays it, but that open used to hold the entire table shut
  // while it ran. Rank in counts straight away instead and re-rank in
  // points when the solve lands; every later open finds the table already
  // memoised, takes the single pass, and never shows counts at all. A
  // species with no measurement path peeks as the empty table — its final
  // answer — so it also ranks once.
  const ready = peekAttributeMagnitudes(sp);
  rankWith(ready ?? EMPTY_MAGNITUDES)
    .then(() => {
      if (ready !== undefined || mine !== seq) return;
      return attributeMagnitudesFor(sp).then((known) => {
        // Nothing measured means the count ranking already standing is the
        // best answer there is; re-ranking would only redo it.
        if (mine !== seq || !hasMagnitudes(known)) return;
        return rankWith(known);
      });
    })
    .catch((err: unknown) => {
      if (mine !== seq) return;
      console.error('rankBreedingPairs failed', err);
      // A points re-rank that fails over a ranking already on screen leaves
      // that ranking alone: it is in counts rather than points, which is a
      // narrower answer, not a wrong one. Tearing the table down would cost
      // the player the result they can already act on.
      if (delivered) {
        loading = false;
        return;
      }
      pairs = [];
      // The Trio explains a ranked row. With no ranking left to explain, its
      // score panel would keep showing the superseded one beside a projection
      // the new pool rebuilt — two surfaces disagreeing with no way to tell.
      breedingView.selectedPair = null;
      errored = true;
      loading = false;
    });
});

// An open Trio holds Pet objects frozen at click time; nothing above ties its
// lifetime to the candidate set, so a parent that is deleted or unstabled
// would keep rendering stale data indefinitely. Drop back to the pair table
// when either parent leaves the candidates — but only on a *settled* load
// (!$petsLoading): during an in-flight reload the list can briefly lack the
// pet, and that window always closes with `loading` true, so it can't be
// mistaken for a deletion (same guard as MyPets' detail overlay).
$effect(() => {
  const pair = breedingView.selectedPair;
  if (!pair || $petsLoading) return;
  const inCandidates = (id: number) => candidates.some((p) => p.id === id);
  if (!inCandidates(pair.male.id) || !inCandidates(pair.female.id)) {
    breedingView.selectedPair = null;
  }
});

/**
 * Keep an open Trio pointed at the *current* scored row.
 *
 * The selection carries the whole `BreedingPairResult`, and a re-rank replaces
 * every row with one scored against the new pool. Left alone, the Trio's score
 * panel would go on showing figures from the superseded ranking while its
 * contribution lens — rebuilt from that same new pool — showed the current
 * one, so the two halves of one panel would quietly disagree.
 *
 * Matched on the two ids: the re-rank always breaks object identity, and the
 * store's state proxy means even the row just written back is not `===` the
 * one handed to it. Called once where a ranking lands rather than from a
 * standing effect, which would re-trigger on its own write.
 *
 * A pairing a *non-empty* ranking no longer contains closes the Trio rather
 * than keeping the superseded row: both animals can still be candidates yet no
 * longer form a pair (one of them edited to the other's gender), which the
 * id-membership effect above cannot see.
 */
function repointTrio(ranked: BreedingPairResult[]) {
  const pair = breedingView.selectedPair;
  // An empty ranking is not evidence the pairing is gone: it is also what a
  // pool with no male or no female produces, and closing on it would undo the
  // deliberate guarantee that a Trio survives a reload.
  if (!pair || ranked.length === 0) return;
  breedingView.selectedPair = ranked.find((r) => r.male.id === pair.male.id && r.female.id === pair.female.id) ?? null;
}

onDestroy(() => {
  breedingView.selectedPair = null;
});
</script>

<div class="breed-view" data-testid="breed-view">
  <!-- Heading landmark for screen readers / heading-order checks. The visible
       title is dropped (it just repeats the nav tab), but the page still needs a
       heading — see commit d090655. -->
  <h2 class="sr-only">Breeding helper</h2>
  <PageHeader>
    {#snippet actions()}
      <div class="seg bv-species" role="group" aria-label="Species" data-testid="breed-species">
        {#each speciesOptions as opt (opt.key)}
          <button
            type="button"
            class="seg-btn species-btn"
            class:active={species === opt.key}
            aria-pressed={species === opt.key}
            data-species={opt.key}
            onclick={() => selectSpecies(opt.key)}
          >
            {getSpeciesEmoji(opt.raw)} {opt.label}
          </button>
        {/each}
      </div>

      <div class="seg" role="group" aria-label="Breeding mode" data-testid="breed-mode">
        <button
          type="button"
          class="seg-btn"
          class:active={breedingView.mode === 'pairs'}
          aria-pressed={breedingView.mode === 'pairs'}
          data-testid="breed-mode-pairs"
          onclick={() => { breedingView.mode = 'pairs'; }}
        >All pairs</button>
        <button
          type="button"
          class="seg-btn"
          class:active={breedingView.mode === 'improve'}
          aria-pressed={breedingView.mode === 'improve'}
          data-testid="breed-mode-improve"
          onclick={() => { breedingView.mode = 'improve'; }}
        >Improve one</button>
        <button
          type="button"
          class="seg-btn"
          class:active={breedingView.mode === 'clear'}
          aria-pressed={breedingView.mode === 'clear'}
          data-testid="breed-mode-clear"
          title="Breed toward animals at the best genotype on every generic locus of chromosome 1"
          onclick={() => { breedingView.mode = 'clear'; }}
        >Clear chromosome 1</button>
      </div>

      {#if breedsForSpecies && breedingView.mode === 'pairs'}
        <div data-testid="breed-offspring">
          <BreedSelector
            value={breedingView.offspringBreed}
            breeds={breedsForSpecies}
            label="Offspring breed"
            onChange={(v) => { breedingView.offspringBreed = v; }}
          />
        </div>
      {/if}

      {#if pool.length > 0 && breedingView.mode === 'pairs'}
        <div class="tb-objective" data-testid="breed-objective">
          <label class="plan-label" for="breed-objective-select">Breed for</label>
          <select
            id="breed-objective-select"
            class="objective-select"
            title={objective.description}
            value={objective.id}
            onchange={(e) => selectObjective((e.currentTarget as HTMLSelectElement).value)}
          >
            {#each objectives as opt (opt.id)}
              <option value={opt.id} title={opt.description}>{opt.label}</option>
            {/each}
          </select>
        </div>

        <div class="tb-spots" data-testid="breed-plan-controls">
          <span class="plan-label">Breed at once</span>
          <div class="stepper" role="group" aria-label="Breeding spots">
            <button
              type="button"
              class="step-btn"
              aria-label="Fewer breeding spots"
              disabled={breedingView.spots <= 0}
              onclick={() => setSpots(breedingView.spots - 1)}
            >−</button>
            <span class="spots-val" data-testid="spots-value">{breedingView.spots > 0 ? breedingView.spots : 'Off'}</span>
            <button
              type="button"
              class="step-btn"
              aria-label="More breeding spots"
              onclick={() => setSpots(breedingView.spots + 1)}
            >+</button>
          </div>
        </div>
      {/if}
    {/snippet}
  </PageHeader>

  {#if pool.length > 0}
    <div class="bv-pool">
      <BreedingPoolPanel
        {pool}
        benchedIds={breedingView.benchedIds}
        onToggle={toggleBench}
        onClearBench={() => clearBench(pool.map((p) => p.id))}
      />
    </div>
  {/if}

  <div class="bv-body">
    {#if !errored && hiddenCandidates.length > 0}
      <div class="banner banner-warn bv-hidden" role="status" data-testid="breed-hidden-warning">
        ⚠ {hiddenCandidates.length} of {candidates.length} animals here {hiddenCandidates.length === 1 ? 'has' : 'have'} hidden genes (studied at a lower
        Genetics level). Hidden genes score as nothing, so pairs with them can rank lower — or higher — than their
        real genes deserve. Re-study them to rank them fully.
      </div>
    {/if}
    {#if breedingView.mode === 'improve' && pool.length > 0}
      <ImproveHorse {pool} {candidates} {attrNames} />
    {:else if breedingView.mode === 'clear' && pool.length > 0}
      <ClearChromosome {candidates} {species} />
    {:else if errored}
      <StatusPane variant="error" title="Couldn't rank these pairs." body="Something went wrong computing scores. Switch species to retry." />
    {:else if loading && pairs.length === 0}
      <StatusPane variant="loading" body="Computing pair scores…" />
    {:else if pool.length === 0}
      <EmptyState
        icon="🐾"
        title="No stabled {capitalize(species)} pets"
        body="Breeding ranks pairs from your stabled pets. Stable some {capitalize(species)} pets in My Pets, then come back."
      />
    {:else if candidates.length === 0}
      <EmptyState
        icon="⏸️"
        title="Every {capitalize(species)} is benched"
        body="All your stabled {capitalize(species)} pets are benched. Return some from the Pool above to rank pairs."
      />
    {:else if pairs.length === 0}
      <EmptyState
        icon="💞"
        title="No pairs to rank"
        body="Breeding pairs a male with a female. You need at least one stabled male and one stabled female of this species."
      />
    {:else}
      <div class="bv-meta">
        {#if breedingView.spots > 0}
          {@const planSize = plans?.[0]?.pairs.length ?? 0}
          {planSize} {planSize === 1 ? 'pair' : 'pairs'} at once{planSize < breedingView.spots ? ' · most your pool allows' : ''} · suggested plans, best first · sort any column
          {#if summary.value}
            <div class="bv-capability" data-testid="breed-capability">
              Pool holds <strong>{summary.value.capability.toFixed(1)}</strong> of
              <strong>{summary.value.reachable}</strong> reachable slot-units ({summary.value.ceiling} in the genome)
              <!-- Split out because the unsplit figure is dominated by the ten
                   breeds' locked loci, and a breeder working one breed is only
                   ever chasing the generic block plus their own. -->
              {#if summary.value.generic.ceiling > 0 && summary.value.generic.ceiling < summary.value.ceiling}
                <!-- The genome figure is shown here too: without it "of 179" read as
                     the whole generic block, hiding slots no animal carries. -->
                · <span
                  class="bv-generic"
                  data-testid="breed-capability-generic"
                  title="A slot no animal in the breeding pool carries cannot be bred in from it, so it is outside the reachable count. Benched animals are not in the pool."
                  >{summary.value.generic.capability.toFixed(1)} of {summary.value.generic.reachable} reachable breed-generic
                  ({summary.value.generic.ceiling} in the genome)</span
                >
              {/if}
              {#if reachGain !== null}
                · best reach plan adds ≈ {reachGain.toFixed(1)} per pair
              {/if}
            </div>
          {/if}
          {#if reachExhausted}
            <div class="bv-hint" data-testid="breed-reach-exhausted">
              Reach new ground has little left to gain here. Worth comparing Raise the ceiling or Clean the line
              before this round.
            </div>
          {/if}
        {:else}
          {pairs.length} {pairs.length === 1 ? 'pair' : 'pairs'} · ranked to
          <span class="objective-name" data-testid="breed-objective-hint">{objective.label.toLowerCase()}</span>
          <span class="objective-why">— {objective.description}</span>
        {/if}
      </div>
      <!-- Row-level bench is a ranking-mode convenience; hidden while planning
           so a stray click can't silently collapse several shown options. -->
      <BreedingPairTable
        results={pairs}
        {attrNames}
        {plans}
        {magnitudes}
        onBench={breedingView.spots > 0 ? undefined : toggleBench}
      />
    {/if}
  </div>
</div>

{#if breedingView.selectedPair}
  <TrioView
    pair={breedingView.selectedPair}
    offspringBreed={breedingView.offspringBreed}
    pool={candidates}
    {breedLockWeight}
    onClose={() => { breedingView.selectedPair = null; }}
  />
{/if}

<style>
  .breed-view { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  /* Header controls (in PageHeader's actions slot). Chrome for .seg/.seg-btn
     comes from app.css. */
  .bv-species { flex-shrink: 0; }
  .species-btn { padding: var(--space-2xs) var(--space-lg); }
  .tb-objective { display: flex; align-items: center; gap: var(--space-xs); min-width: 0; }
  .objective-select {
    font: inherit; font-size: 12px; padding: var(--space-3xs) var(--space-xs);
    border: 1px solid var(--border-primary); border-radius: 6px;
    background: var(--bg-primary); color: var(--text-primary); cursor: pointer;
  }
  /* The strategy's trade-off belongs where there is room to read it — the
     labels alone ("Raise the floor") do not say what they cost. In the
     toolbar it truncated mid-word, so it lives on the results line instead
     and on the select as a tooltip. */
  .objective-name { font-weight: 600; color: var(--text-secondary); }
  .objective-why { color: var(--text-muted); }
  .tb-spots { display: flex; align-items: center; gap: var(--space-xs); }
  .plan-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); white-space: nowrap; }
  .stepper { display: inline-flex; align-items: center; border: 1px solid var(--border-primary); border-radius: 6px; overflow: hidden; }
  .step-btn { width: 26px; height: 24px; background: var(--bg-secondary); border: none; color: var(--text-primary); font-size: 15px; line-height: 1; cursor: pointer; }
  .step-btn:hover:not(:disabled) { background: var(--bg-tertiary); }
  .step-btn:disabled { color: var(--text-tertiary); cursor: default; }
  .spots-val { min-width: 32px; text-align: center; font-size: 13px; font-variant-numeric: tabular-nums; padding: 0 var(--space-2xs); }
  .bv-pool { margin: var(--space-sm) var(--space-2xl) 0; flex-shrink: 0; }
  .bv-hidden { font-size: 12px; margin: 0; }
  .bv-body { flex: 1; min-height: 0; overflow: auto; padding: var(--space-sm) var(--space-2xl) var(--space-xl); display: flex; flex-direction: column; gap: var(--space-sm); }
  .bv-meta { font-size: 12px; color: var(--text-tertiary); }
  .bv-capability { margin-top: var(--space-2xs); color: var(--text-muted); }
  .bv-capability strong { color: var(--text-secondary); font-weight: 600; }
  .bv-generic { color: var(--accent-text, var(--accent)); }
  .bv-hint { margin-top: var(--space-2xs); color: var(--warning-text, var(--text-secondary)); font-weight: 600; }
</style>

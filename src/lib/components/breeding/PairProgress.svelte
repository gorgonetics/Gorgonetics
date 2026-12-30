<script lang="ts">
/**
 * How a stabled pair stands against the target genome (#674), and what to
 * breed next: the state of each gene, the genes most worth working on, the
 * pairs to try, and whether an offspring is worth keeping.
 */
import TargetGrid, { type TargetCell } from '#lib/components/breeding/TargetGrid.svelte';
import EmptyState from '#lib/components/shared/EmptyState.svelte';
import StatusPane from '#lib/components/shared/StatusPane.svelte';
import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { localPetsRevision } from '#lib/services/petService.js';
import { breedingView } from '#lib/stores/breeding.svelte.js';
import { Gender, type Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import { keyedResource } from '#lib/utils/keyedResource.svelte.js';
import {
  lowerValues,
  offspringVerdict,
  type PairGeneState,
  type PairScore,
  pairAdvice,
  pairProgress,
  rankPairs,
  type WorthOf,
} from '#lib/utils/pairProgress.js';
import { loadAllPetLoci, type PetLoci } from '#lib/utils/petLoci.js';
import { capitalize, pluralise } from '#lib/utils/string.js';
import { chromosomeProgress, geneWorth, type Targets } from '#lib/utils/targetGenome.js';

interface Props {
  species: string;
  genes: Readonly<Record<string, ParsedGeneRecord>>;
  /** Genes shown in the grid. */
  scope: readonly string[];
  targets: Targets;
  /** A scoring table, as for `geneWorth`. */
  magnitudes: AttributeMagnitudes;
  /** Lowercased attribute names of the species. */
  attributes: readonly string[];
  /** The stabled pets of the species. */
  pets: readonly Pet[];
}

const { species, genes, scope, targets, magnitudes, attributes, pets }: Props = $props();

/** Rows drawn in the pair ranking and in each gene list. */
const PAIR_ROWS = 50;
const GENE_ROWS = 12;

const STATES: [PairGeneState, string, string][] = [
  ['done', '✓', 'both breed true'],
  ['both-can-pass', '2', 'both can pass it'],
  ['one-can-pass', '1', 'one can pass it'],
  ['in-stable', 'S', 'another stabled pet has it'],
  ['nobody', '✕', 'no stabled pet has it'],
  ['unknown', '?', 'hidden'],
];
const stateInfo = new Map(STATES.map(([state, mark, text]) => [state, { mark, text }]));

const offspringWord = $derived(species === 'horse' ? 'foal' : 'offspring');

const lociRes = keyedResource(
  () => (pets.length > 0 ? `${localPetsRevision()}|${pets.map((p) => p.id).join(',')}` : null),
  (key) => loadAllPetLoci(key.split('|')[1].split(',').map(Number)),
);
const lociById = $derived<ReadonlyMap<number, PetLoci>>(lociRes.value ?? new Map());
const petById = $derived(new Map(pets.map((p) => [p.id, p])));
const readable = $derived(pets.filter((p) => lociById.has(p.id)));
const males = $derived(readable.filter((p) => p.gender === Gender.MALE));
const females = $derived(readable.filter((p) => p.gender === Gender.FEMALE));
const nameOf = (id: number) => petById.get(id)?.name ?? '';

// A gene the table no longer has cannot be weighed or shown.
const wanted = $derived(new Map([...targets].filter(([gene]) => genes[gene])));

/** The worth of each gene to a pair, never below zero: a wanted gene is not a cost. */
function worthFor(sireId: number, damId: number): WorthOf {
  const parents = [petById.get(sireId), petById.get(damId)].filter((p): p is Pet => p !== undefined);
  const values = lowerValues(attributes, parents);
  return (gene: string, target: Allele) => Math.max(0, geneWorth(genes[gene], gene, target, values, magnitudes));
}

// --- Pair ranking ---

/** Benched pets are bred elsewhere, so the ranking leaves them out as the Pairs side does. */
const free = (list: readonly Pet[]) => list.filter((p) => !breedingView.benchedIds.has(p.id)).map((p) => p.id);
const benched = $derived(readable.filter((p) => breedingView.benchedIds.has(p.id)).length);
const ranking = $derived(rankPairs(wanted, free(males), free(females), lociById, worthFor));
let hideUndoing = $state(false);
let sortBy = $state<'gain' | 'undone' | 'done'>('gain');
const SORTS = [
  ['gain', 'Expected gain', 'Expected points of unfinished genes that one offspring breeds true'],
  ['undone', 'Undoes', 'Genes one parent breeds true and the other has no copy of'],
  ['done', 'Done', 'Genes both parents breed true'],
] as const;
// The ranking is by gain, and the sort is stable, so equal pairs stay in that order.
const listed = $derived(
  ranking
    .filter((p) => !hideUndoing || p.undone === 0)
    .sort((a, b) => (sortBy === 'undone' ? a.undone - b.undone : b[sortBy] - a[sortBy])),
);
/** The pair nearest the target. The most gain is no measure of that: a finished pair has none left. */
const nearest = $derived(ranking.reduce<PairScore | null>((best, p) => (best && best.done >= p.done ? best : p), null));

// --- The pair ---

const chosen = $derived(breedingView.targetPairs[species]);
const sireId = $derived(males.some((p) => p.id === chosen?.sire) ? chosen?.sire : (nearest?.sire ?? males[0]?.id));
const damId = $derived(females.some((p) => p.id === chosen?.dam) ? chosen?.dam : (nearest?.dam ?? females[0]?.id));

function choose(sire: number | undefined, dam: number | undefined): void {
  if (sire !== undefined && dam !== undefined) breedingView.targetPairs[species] = { sire, dam };
}

const pair = $derived.by(() => {
  if (sireId === undefined || damId === undefined) return null;
  const sire = lociById.get(sireId);
  const dam = lociById.get(damId);
  if (!sire || !dam) return null;
  const worth = worthFor(sireId, damId);
  const others = new Map([...lociById].filter(([id]) => id !== sireId && id !== damId));
  return {
    sire,
    dam,
    worth,
    progress: pairProgress(wanted, sire, dam, others, worth),
    chromosomes: chromosomeProgress(wanted, sire, dam, worth).sort((a, b) => b.worthLeft - a.worthLeft),
  };
});

// --- Grid ---

let showPoints = $state(false);
let selected = $state<string | null>(null);
const selectedGene = $derived(selected ? (pair?.progress.genes.get(selected) ?? null) : null);

const points = (worth: number) => String(Math.round(worth * 10) / 10);
/** A worth short enough for a cell. */
const cellPoints = (worth: number) => (worth > 0 && worth < 0.5 ? '<1' : String(Math.round(worth)));

function cellOf(id: string): TargetCell {
  const g = pair?.progress.genes.get(id);
  if (!g) return { cls: null, label: `${id}: not in the target`, data: { 'data-state': 'none' } };
  const info = stateInfo.get(g.state);
  return {
    cls: `gene-cell pp-cell pp-${g.state}`,
    label: `${id}: ${info?.text}, worth ${points(g.worth)}`,
    mark: showPoints && g.state !== 'done' ? cellPoints(g.worth) : info?.mark,
    data: { 'data-state': g.state },
  };
}

const COPIES = ['no copy', 'one copy', 'breeds true'];
const copiesText = (copies: 0 | 1 | 2 | null) => (copies === null ? 'hidden' : COPIES[copies]);

// --- Offspring ---

let offspringId = $state<number | null>(null);
let againstPick = $state<'sire' | 'dam'>('sire');
const candidates = $derived(readable.filter((p) => p.id !== sireId && p.id !== damId));
const offspring = $derived(candidates.find((p) => p.id === offspringId) ?? null);
/** Null when the record has no usable gender, so the player says which parent to compare. */
const sameSex = $derived(
  offspring?.gender === Gender.MALE ? 'sire' : offspring?.gender === Gender.FEMALE ? 'dam' : null,
);
const against = $derived(sameSex ?? againstPick);
const verdict = $derived.by(() => {
  const loci = offspring && lociById.get(offspring.id);
  if (!pair || !loci) return null;
  const [parent, mate] = against === 'sire' ? [pair.sire, pair.dam] : [pair.dam, pair.sire];
  return offspringVerdict(wanted, loci, parent, mate, pair.worth);
});
const parentName = $derived(nameOf((against === 'sire' ? sireId : damId) ?? -1));

function chanceText(p: number): string {
  if (p === 0) return 'blocked';
  if (p >= 0.1) return `${Math.round(p * 100)}%`;
  const foals = Math.round(1 / p);
  return foals > 1_000_000 ? 'under 1 in a million' : `1 in ${foals.toLocaleString('en')}`;
}
</script>

{#snippet geneList(list: NonNullable<typeof pair>['progress']['breedNext'], source: boolean)}
  <ol class="pp-list">
    {#each list.slice(0, GENE_ROWS) as g (g.gene)}
      <li>
        <button type="button" class="pp-gene" onclick={() => { selected = g.gene; }}>{g.gene}</button>
        <span class="pp-worth">{points(g.worth)}</span>
        {#if source}
          <span class="pp-note">
            {#if g.holders.length > 0}
              {nameOf(g.holders[0].id)} ({copiesText(g.holders[0].copies)}){g.holders.length > 1 ? `, ${g.holders.length - 1} more` : ''}
            {:else}
              no stabled pet has it
            {/if}
          </span>
        {/if}
      </li>
    {/each}
  </ol>
  {#if list.length > GENE_ROWS}<p class="pp-note">and {pluralise(list.length - GENE_ROWS, 'more gene')}</p>{/if}
{/snippet}

<div class="pp" data-testid="pair-progress">
  {#if pets.length === 0}
    <EmptyState
      icon="🐾"
      title="No stabled {capitalize(species)} pets"
      body="Pair progress compares two of your stabled pets with the target. Stable some {capitalize(species)} pets in My Pets, then come back."
    />
  {:else if lociRes.error}
    <StatusPane variant="error" title="Could not read the genomes of your stabled pets." />
  {:else if lociRes.loading || !lociRes.value}
    <StatusPane variant="loading" body="Reading genomes…" />
  {:else if !pair}
    <EmptyState
      icon="💞"
      title="No pair to compare"
      body="A pair needs one stabled male and one stabled female with a saved genome. You have {pluralise(males.length, 'male')} and {pluralise(females.length, 'female')}."
    />
  {:else}
    <div class="pp-pick">
      <label>
        Male
        <select class="pp-select" data-testid="progress-sire" value={sireId} onchange={(e) => choose(Number(e.currentTarget.value), damId)}>
          {#each males as pet (pet.id)}<option value={pet.id}>{pet.name}</option>{/each}
        </select>
      </label>
      <label>
        Female
        <select class="pp-select" data-testid="progress-dam" value={damId} onchange={(e) => choose(sireId, Number(e.currentTarget.value))}>
          {#each females as pet (pet.id)}<option value={pet.id}>{pet.name}</option>{/each}
        </select>
      </label>
      <label><input type="checkbox" data-testid="progress-points" bind:checked={showPoints} /> Show points</label>
    </div>

    <p class="pp-advice" role="status" data-testid="progress-advice">{pairAdvice(pair.progress.counts, offspringWord)}</p>

    <div class="pp-legend" data-testid="progress-legend">
      {#each STATES as [state, mark, text] (state)}
        <span class="pp-key">
          <span class="gene-cell pp-cell pp-{state} pp-swatch">{mark}</span>
          {pair.progress.counts[state]} {text}
        </span>
      {/each}
    </div>

    <div class="pp-main">
      <div class="pp-left">
        <div class="pp-grid">
          <TargetGrid
            geneIds={scope}
            {cellOf}
            selected={selectedGene?.gene ?? null}
            onActivate={(gene) => { selected = gene; }}
            onSelect={(gene) => { selected = gene; }}
            testid="progress-grid"
          />
        </div>

        <div class="pp-lists">
          <section class="pp-card" data-testid="progress-breed-next">
            <h3>Breed for next</h3>
            {#if pair.progress.breedNext.length > 0}
              {@render geneList(pair.progress.breedNext, false)}
            {:else}
              <p class="pp-note">One {offspringWord} of this pair cannot finish any more genes.</p>
            {/if}
          </section>
          <section class="pp-card" data-testid="progress-bring-in">
            <h3>Bring in from outside the pair</h3>
            {#if pair.progress.bringIn.length > 0}
              {@render geneList(pair.progress.bringIn, true)}
            {:else}
              <p class="pp-note">No target gene is known to be missing from the pair.</p>
            {/if}
          </section>
        </div>

        <section class="pp-card" data-testid="progress-ranking">
          <div class="pp-head">
            <h3>Pairs to breed</h3>
            <label><input type="checkbox" data-testid="progress-hide-undoing" bind:checked={hideUndoing} /> Hide pairs that undo finished genes</label>
          </div>
          {#if listed.length === 0}
            <p class="pp-note">
              {ranking.length === 0 ? 'No pair to rank: every male or every female is benched.' : 'Every pair undoes at least one finished gene.'}
            </p>
          {:else}
            <table class="pp-table">
              <thead>
                <tr>
                  <th>Male</th>
                  <th>Female</th>
                  {#each SORTS as [key, label, hint] (key)}
                    <th class="num" title={hint} aria-sort={sortBy === key ? (key === 'undone' ? 'ascending' : 'descending') : 'none'}>
                      <button type="button" class="pp-sort" class:active={sortBy === key} onclick={() => { sortBy = key; }}>{label}</button>
                    </th>
                  {/each}
                  <th><span class="sr-only">Use</span></th>
                </tr>
              </thead>
              <tbody>
                {#each listed.slice(0, PAIR_ROWS) as row (`${row.sire}-${row.dam}`)}
                  {@const current = row.sire === sireId && row.dam === damId}
                  <tr class:pp-current={current} data-undoes={row.undone}>
                    <td>{nameOf(row.sire)}</td>
                    <td>{nameOf(row.dam)}</td>
                    <td class="num">{points(row.gain)}</td>
                    <td class="num" class:pp-warn={row.undone > 0}>{row.undone > 0 ? `⚠ ${row.undone}` : '0'}</td>
                    <td class="num">{row.done}</td>
                    <td>
                      <button type="button" class="pp-btn" disabled={current} onclick={() => choose(row.sire, row.dam)}>
                        {current ? 'Shown' : 'Show'}
                      </button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          {/if}
          <p class="pp-note">
            Expected gain is the points of unfinished genes that one {offspringWord} breeds true, on average.
            A pair undoes a gene when one parent breeds true and the other has no copy.
            {#if listed.length > PAIR_ROWS}The first {PAIR_ROWS} of {listed.length} pairs are shown.{/if}
            {#if benched > 0}{pluralise(benched, 'benched pet')} left out.{/if}
          </p>
        </section>
      </div>

      <aside class="pp-side">
        <section class="pp-card" data-testid="progress-gene">
          {#if selectedGene}
            <h3>Gene {selectedGene.gene}</h3>
            <p>
              Wanted: {selectedGene.target === 'D' ? 'dominant' : 'recessive'}, worth {points(selectedGene.worth)}.
              {capitalize(stateInfo.get(selectedGene.state)?.text ?? '')}.
            </p>
            <dl class="pp-carry">
              <dt>{nameOf(sireId ?? -1)}</dt>
              <dd>{copiesText(selectedGene.sire)}</dd>
              <dt>{nameOf(damId ?? -1)}</dt>
              <dd>{copiesText(selectedGene.dam)}</dd>
              {#each selectedGene.holders.slice(0, 6) as holder (holder.id)}
                <dt class="pp-other">{nameOf(holder.id)}</dt>
                <dd>{copiesText(holder.copies)}</dd>
              {/each}
            </dl>
            {#if selectedGene.holders.length > 6}
              <p class="pp-note">and {selectedGene.holders.length - 6} more stabled</p>
            {:else if selectedGene.holders.length === 0}
              <p class="pp-note">No other stabled pet is known to have it.</p>
            {/if}
          {:else}
            <h3>Gene</h3>
            <p class="pp-note">Click a gene to see who carries it.</p>
          {/if}
        </section>

        <section class="pp-card" data-testid="progress-offspring">
          <h3>Keep this {offspringWord}?</h3>
          <select
            class="pp-select pp-wide"
            aria-label="{capitalize(offspringWord)} to check"
            data-testid="progress-offspring-pick"
            value={offspring?.id ?? ''}
            onchange={(e) => { offspringId = Number(e.currentTarget.value) || null; }}
          >
            <option value="">{candidates.length > 0 ? 'Choose a stabled pet…' : 'No other stabled pet'}</option>
            {#each candidates as pet (pet.id)}<option value={pet.id}>{pet.name}</option>{/each}
          </select>
          {#if offspring && !sameSex}
            <label>
              Its gender is not recorded. Compare with
              <select class="pp-select" bind:value={againstPick}>
                <option value="sire">{nameOf(sireId ?? -1)}</option>
                <option value="dam">{nameOf(damId ?? -1)}</option>
              </select>
            </label>
          {/if}
          {#if verdict}
            <p class="pp-verdict" data-testid="progress-verdict">
              {#if verdict.keep === null}
                Cannot tell: no target gene is shown in both.
              {:else if verdict.keep}
                Keep: better than {parentName}.
              {:else}
                Don't keep: not better than {parentName}.
              {/if}
            </p>
            {#if verdict.keep !== null}
              <dl class="pp-carry">
                <dt>Genes finished</dt>
                <dd>{verdict.finished.length}</dd>
                <dt>Genes lost</dt>
                <dd>{verdict.lost.length}</dd>
                <dt>Worth gained</dt>
                <dd>{points(verdict.gain)}</dd>
              </dl>
              {#if verdict.gone.length > 0}
                <p class="pp-warn">
                  {pluralise(verdict.gone.length, 'gene')} would leave the pair: {verdict.gone.slice(0, 6).join(', ')}{verdict.gone.length > 6 ? '…' : ''}
                </p>
              {/if}
              <p class="pp-note">
                In place of {parentName} in this pair. One copy counts for half.
                {#if verdict.hidden > 0}{pluralise(verdict.hidden, 'hidden gene')} not compared.{/if}
              </p>
            {/if}
          {/if}
        </section>

        <section class="pp-card" data-testid="progress-chromosomes">
          <h3>Chromosomes</h3>
          <table class="pp-table">
            <thead>
              <tr>
                <th>Chr</th>
                <th class="num">Left</th>
                <th class="num">Done</th>
                <th class="num" title="Genes a parent has no copy of">Blocked</th>
                <th class="num" title="Chance that one {offspringWord} finishes the row">Finish</th>
              </tr>
            </thead>
            <tbody>
              {#each pair.chromosomes as row (row.chromosome)}
                {@const finished = row.done === row.targets}
                <tr data-chromosome={row.chromosome}>
                  <td>{row.chromosome}</td>
                  <td class="num">{points(row.worthLeft)}</td>
                  <td class="num">{row.done}/{row.targets}</td>
                  <td class="num">{row.blocked}</td>
                  <td class="num">{finished ? '✓' : row.blocked > 0 ? '—' : row.unknown > 0 ? `${chanceText(row.chance)}?` : chanceText(row.chance)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
          <p class="pp-note">
            Left is the points still to finish. Finish is the chance that one {offspringWord} breeds true for the whole row,
            with each gene inherited on its own. Hidden genes are left out and marked with a question mark.
          </p>
        </section>
      </aside>
    </div>
    <p class="pp-note">
      Points count the gap between the two versions of a gene. An effect with no measured size counts as 1, and points
      past 100 for the lower parent count for a quarter.
    </p>
  {/if}
</div>

<style>
  .pp { display: flex; flex-direction: column; gap: var(--space-sm); flex: 1; min-height: 0; overflow: auto; font-size: 12px; }
  .pp h3 { font-size: 13px; }
  .pp-pick,
  .pp-legend,
  .pp-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2xs) var(--space-xl); }
  .pp-head { justify-content: space-between; width: 100%; }
  .pp label { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2xs); color: var(--text-secondary); }
  .pp-select,
  .pp-btn {
    font-size: 12px;
    padding: var(--space-3xs) var(--space-sm);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background: var(--bg-primary);
    color: var(--text-primary);
    cursor: pointer;
  }
  .pp-select { max-width: 240px; }
  .pp-wide { width: 100%; }
  .pp-btn { padding-block: 0; }
  .pp-btn:disabled { color: var(--text-muted); cursor: default; }
  .pp-advice {
    padding: var(--space-sm) var(--space-lg);
    border-radius: var(--radius-md);
    background: var(--accent-soft);
    color: var(--text-primary);
  }
  .pp-key { display: inline-flex; align-items: center; gap: var(--space-2xs); color: var(--text-secondary); }
  .pp-swatch { width: 16px; height: 16px; cursor: default; }
  .pp-main { display: flex; align-items: flex-start; gap: var(--space-lg); }
  .pp-left { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--space-sm); }
  .pp-grid { display: flex; }
  .pp-side { flex: 0 0 250px; display: flex; flex-direction: column; gap: var(--space-sm); }
  .pp-lists { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-sm); }
  .pp-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-xs);
    min-width: 0;
    padding: var(--space-md) var(--space-lg);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background: var(--bg-secondary);
  }
  .pp-list { display: flex; flex-direction: column; gap: var(--space-3xs); padding: 0; list-style: none; }
  .pp-list li { display: flex; align-items: baseline; gap: var(--space-sm); }
  .pp-gene { min-width: 36px; padding: 0; text-align: left; border: none; background: none; color: var(--accent-text); font: inherit; cursor: pointer; }
  .pp-worth { min-width: 28px; font-variant-numeric: tabular-nums; text-align: right; }
  .pp-carry { display: grid; grid-template-columns: 1fr auto; gap: var(--space-3xs) var(--space-md); width: 100%; }
  .pp-carry dt { overflow-wrap: anywhere; }
  .pp-other { color: var(--text-tertiary); }
  .pp-verdict { font-weight: 600; }
  .pp-warn { color: var(--warning-text); }
  .pp-note { color: var(--text-tertiary); font-size: 11px; }
  .pp-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .pp-table th { font-weight: 500; text-align: left; color: var(--text-tertiary); }
  .pp-table th,
  .pp-table td { padding: var(--space-3xs) var(--space-2xs); }
  .pp-table .num { text-align: right; }
  .pp-sort { padding: 0; border: none; background: none; color: inherit; font: inherit; cursor: pointer; }
  .pp-sort.active { color: var(--text-primary); font-weight: 600; }
  .pp-current { background: var(--bg-selected); }

  /* The mark tells the states apart; the colour only groups them. */
  .pp :global(.pp-cell) {
    font-size: max(8px, calc(var(--cell-size, 16px) * 0.55));
    font-weight: 700;
    line-height: 1;
    border-width: 1px;
  }
  .pp :global(.pp-done) { background: var(--gene-positive); border-color: var(--gene-positive); color: #111827; }
  .pp :global(.pp-both-can-pass) { background: var(--accent-hover); border-color: var(--accent-hover); color: #fff; }
  .pp :global(.pp-one-can-pass) { background: var(--accent-soft); border-color: var(--accent); color: var(--text-primary); }
  .pp :global(.pp-in-stable) { background: var(--warning-bg); border-color: var(--warning-text); color: var(--warning-text); }
  .pp :global(.pp-nobody) { background: var(--error-bg); border-color: var(--error); color: var(--error-text); }
  .pp :global(.pp-unknown) { background: transparent; border: 1px dotted var(--text-muted); color: var(--text-tertiary); }
</style>

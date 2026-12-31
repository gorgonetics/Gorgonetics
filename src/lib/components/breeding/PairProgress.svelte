<script lang="ts">
/**
 * One pair of the breeding guide (#674): the target genes a foal breeds true
 * for next to its parents', what it can gain and lose, and what its attributes
 * would show.
 */
import TargetGrid, { type TargetCell } from '#lib/components/breeding/TargetGrid.svelte';
import { getAllAttributes } from '#lib/services/configService.js';
import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import type { Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import {
  attributeChanges,
  changeAgainst,
  EIGHT_IN_TEN,
  effectText,
  forecastGenes,
  type GeneChange,
  type GeneEffect,
  type GeneList,
  geneList,
  holdersOf,
  lowerValues,
  missingGenes,
  percent,
  rounded,
  type Side,
  signed,
  summarise,
  targetEffect,
} from '#lib/utils/foalOutlook.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';
import { capitalize, pluralise } from '#lib/utils/string.js';
import { geneWorth, type Targets } from '#lib/utils/targetGenome.js';

interface Props {
  species: string;
  targetName: string;
  genes: Readonly<Record<string, ParsedGeneRecord>>;
  /** Genes shown in the grid and counted in the attributes. */
  scope: readonly string[];
  targets: Targets;
  /** A scoring table, as for `geneWorth`. */
  magnitudes: AttributeMagnitudes;
  /** The effect sizes are still being read, so points are not known yet. */
  sizesLoading: boolean;
  /** The effect sizes could not be read. */
  sizesFailed?: boolean;
  /** The stabled pets of the species, and their genomes. */
  pets: readonly Pet[];
  lociById: ReadonlyMap<number, PetLoci>;
  sireId: number;
  damId: number;
  /** The parent to compare with at first: the one a kept foal takes the place of. */
  compareWith: Side;
  /** Why the guide suggests this pair. */
  purpose: string;
  /** Genes the pair brings into the line, marked in the grid. */
  newGenes: ReadonlySet<string>;
  onBack: () => void;
}

const {
  species,
  targetName,
  genes,
  scope,
  targets,
  magnitudes,
  sizesLoading,
  sizesFailed = false,
  pets,
  lociById,
  sireId,
  damId,
  compareWith,
  purpose,
  newGenes,
  onBack,
}: Props = $props();

/** Rows drawn in a gene list until it is opened. */
const GENE_ROWS = 10;

const foalWord = $derived(species === 'horse' ? 'foal' : 'offspring');
const aFoal = $derived(species === 'horse' ? 'a foal' : 'an offspring');
const foals = $derived(species === 'horse' ? 'foals' : 'offspring');
const attributes = $derived(getAllAttributes(species));

const petById = $derived(new Map(pets.map((p) => [p.id, p])));
const nameOf = (id: number | undefined) => (id === undefined ? '' : (petById.get(id)?.name ?? ''));

// A gene the table no longer has cannot be weighed or shown.
const wanted = $derived(new Map([...targets].filter(([gene]) => genes[gene])));
const effectsOf = (gene: string, target: Allele) => targetEffect(genes[gene], gene, target, magnitudes);

// --- The pair ---

const pair = $derived.by(() => {
  const sire = lociById.get(sireId);
  const dam = lociById.get(damId);
  if (!sire || !dam) return null;
  const forecasts = forecastGenes(wanted, sire, dam);
  return {
    sire,
    dam,
    forecasts,
    byGene: new Map(forecasts.map((g) => [g.gene, g])),
    summary: summarise(forecasts),
    changes: attributeChanges(scope, genes, wanted, sire, dam, magnitudes),
    others: new Map([...lociById].filter(([id]) => id !== sireId && id !== damId)),
  };
});
const names = $derived({ sire: nameOf(sireId), dam: nameOf(damId) });

/** The parent the grid and the lists compare with: a foal takes the place of the parent of its gender. */
// The view is mounted anew for each pair, so the first value is the right one.
// svelte-ignore state_referenced_locally
let side = $state<Side>(compareWith);
const SIDES = [
  ['sire', 'male'],
  ['dam', 'female'],
] as const;

/** Genes near the top of an attribute come later: points past 100 for the lower parent count for a quarter. */
const worthOf = $derived.by(() => {
  const parents = [sireId, damId].map((id) => petById.get(id)).filter((p): p is Pet => p !== undefined);
  const values = lowerValues(Object.keys(attributes), parents);
  return (gene: string, target: Allele) => geneWorth(genes[gene], gene, target, values, magnitudes);
});
const gain = $derived(pair ? geneList(pair.forecasts, side, 'gain', genes, worthOf, magnitudes) : null);
const lose = $derived(pair ? geneList(pair.forecasts, side, 'lose', genes, worthOf, magnitudes) : null);
const missing = $derived(pair ? missingGenes(pair.forecasts, pair.others, genes, worthOf, magnitudes) : []);
/** One parent has a copy and the other has none, so no foal can breed true. */
const oneSided = $derived(
  pair?.forecasts.filter((g) => g.foal && g.foal[2] === 0 && (g.sire ?? 0) + (g.dam ?? 0) > 0).length ?? 0,
);
/** The stabled pet that has the most of the missing genes. */
const bestSource = $derived.by(() => {
  const counts = new Map<number, number>();
  for (const g of missing) for (const { id } of g.holders) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts].reduce<[number, number] | null>(
    (best, entry) => (best && best[1] >= entry[1] ? best : entry),
    null,
  );
});
let opened = $state<Record<string, boolean>>({});

// --- Grid ---

let selected = $state<string | null>(null);
const selectedGene = $derived(selected ? (pair?.byGene.get(selected) ?? null) : null);

const CHANGE_TEXT: Record<GeneChange, string> = {
  gain: 'can be gained',
  lose: 'can be lost',
  same: 'no change',
  hidden: 'hidden in a parent',
};

function cellOf(id: string): TargetCell {
  const g = pair?.byGene.get(id);
  if (!g) return { cls: null, label: `${id}: not in the target`, data: { 'data-change': 'none' } };
  const change = changeAgainst(g, side);
  const chance = g.foal?.[2] ?? null;
  if (newGenes.has(id) && g.foal) {
    const carried = 1 - g.foal[0];
    return {
      cls: 'gene-cell pp-cell pp-new',
      label: `${id}: new to your line, ${percent(carried)} of ${foals} have a copy`,
      mark: String(Math.round(carried * 100)),
      data: { 'data-change': 'new' },
    };
  }
  const always = chance === 1;
  return {
    cls: `gene-cell pp-cell pp-${change}${always ? ' pp-always' : ''}`,
    label:
      chance === null
        ? `${id}: ${CHANGE_TEXT.hidden}`
        : `${id}: ${percent(chance)} of ${foals} breed true, ${CHANGE_TEXT[change]}`,
    mark: chance === null ? '?' : always ? '✓' : String(Math.round(chance * 100)),
    data: { 'data-change': change },
  };
}

const COPIES = ['no copy', 'one copy', 'breeds true'];
const copiesText = (copies: 0 | 1 | 2 | null) => (copies === null ? 'hidden' : COPIES[copies]);

const describe = (effects: readonly GeneEffect[]) =>
  effectText(effects, (key) => attributes[key]?.name ?? capitalize(key));

const arrow = (value: number) => (signed(value) === '0' ? '=' : value > 0 ? '▲' : '▼');
</script>

{#snippet change(value: number)}
  <span class:pp-up={arrow(value) === '▲'} class:pp-down={arrow(value) === '▼'}>{arrow(value)} {signed(value)}</span>
{/snippet}

{#snippet more(key: string, count: number)}
  {#if count > GENE_ROWS}
    <button type="button" class="pp-link" onclick={() => { opened[key] = !opened[key]; }}>
      {opened[key] ? 'Show fewer' : `Show all ${count}`}
    </button>
  {/if}
{/snippet}

{#snippet oddsList(key: string, list: GeneList, head: string)}
  {#if list.genes.length > 0}
    <table class="pp-table">
      <thead><tr><th>Gene</th><th>Wanted version</th><th class="num">{head}</th></tr></thead>
      <tbody>
        {#each opened[key] ? list.genes : list.genes.slice(0, GENE_ROWS) as g (g.gene)}
          <tr>
            <td><button type="button" class="pp-link" onclick={() => { selected = g.gene; }}>{g.gene}</button></td>
            <td>{describe(g.effects)}</td>
            <td class="num">{percent(g.chance)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
    {@render more(key, list.genes.length)}
  {/if}
{/snippet}

<div class="pp" data-testid="pair-progress">
  <div><button type="button" class="pp-btn" data-testid="progress-back" onclick={onBack}>← Back to next steps</button></div>
  {#if pair}
    {@const s = pair.summary}
    <h3 class="pp-title">What {aFoal} of {names.sire} and {names.dam} would be, measured against {targetName}</h3>
    <p>{purpose}</p>
    <div class="pp-top">
      <section class="pp-card" data-testid="progress-summary">
        <h3>Target genes, out of {s.compared}</h3>
        <table class="pp-table">
          <thead>
            <tr><th></th><th class="num">{names.sire}</th><th class="num">{names.dam}</th><th class="num">Average {foalWord}</th></tr>
          </thead>
          <tbody>
            <tr data-row="true">
              <th scope="row">Breeds true <span class="pp-note">both copies are the wanted version, so it always passes it on</span></th>
              <td class="num">{s.sire.breedsTrue}</td>
              <td class="num">{s.dam.breedsTrue}</td>
              <td class="num"><strong>{rounded(s.foal.breedsTrue)}</strong></td>
            </tr>
            <tr data-row="one">
              <th scope="row">One copy <span class="pp-note">passes it on half of the time</span></th>
              <td class="num">{s.sire.oneCopy}</td>
              <td class="num">{s.dam.oneCopy}</td>
              <td class="num">{rounded(s.foal.oneCopy)}</td>
            </tr>
            <tr data-row="none">
              <th scope="row">No copy <span class="pp-note">cannot pass it on</span></th>
              <td class="num">{s.sire.noCopy}</td>
              <td class="num">{s.dam.noCopy}</td>
              <td class="num">{rounded(s.foal.noCopy)}</td>
            </tr>
          </tbody>
        </table>
        <p class="pp-note" data-testid="progress-range">
          About 8 in 10 {foals} breed true for {s.low} to {s.high} target genes.
          {#if s.hidden > 0}{pluralise(s.hidden, 'more target gene')} left out, because a parent's genome hides {s.hidden === 1 ? 'it' : 'them'}.{/if}
        </p>
      </section>

      <section class="pp-card" data-testid="progress-attributes">
        <h3>Attributes of an average {foalWord}, in points</h3>
        {#if sizesLoading}
          <p class="pp-note">Reading effect sizes…</p>
        {:else}
          {#if sizesFailed}<p class="pp-note" role="alert">Could not load the effect sizes, so no effect here is measured.</p>{/if}
          <table class="pp-table">
            <thead>
              <tr>
                <th></th>
                <th class="num">Shows, over {names.sire}</th>
                <th class="num">Shows, over {names.dam}</th>
                <th class="num">Breeds true, over {names[side]}</th>
                <th class="num">Not measured</th>
              </tr>
            </thead>
            <tbody>
              {#each Object.entries(attributes) as [key, info] (key)}
                {@const row = pair.changes.get(key)}
                <tr data-attribute={key}>
                  <th scope="row">{info.name}</th>
                  {#each SIDES as [parent] (parent)}
                    {@const value = row?.over[parent] ?? 0}
                    {@const reach = EIGHT_IN_TEN * (row?.spread ?? 0)}
                    <td class="num">
                      {@render change(value)}
                      {#if reach >= 0.5}<span class="pp-note">{signed(value - reach)} to {signed(value + reach)}</span>{/if}
                    </td>
                  {/each}
                  <td class="num">{@render change(row?.breedsTrue[side] ?? 0)}</td>
                  <td class="num pp-note">{row?.unmeasured || ''}</td>
                </tr>
              {/each}
            </tbody>
          </table>
          <p class="pp-note">
            Shows is what you would see: one dominant copy is enough, a recessive effect needs two. The small range holds about 8
            in 10 {foals}. Breeds true counts only wanted versions with two copies. Not measured is the number of effects with
            no known size, left out of the points.
          </p>
        {/if}
      </section>
    </div>

    <div class="pp-head">
      <div class="seg" role="group" aria-label="Compare with" data-testid="progress-side">
        {#each SIDES as [key, gender] (key)}
          <button type="button" class="seg-btn" class:active={side === key} aria-pressed={side === key} data-side={key} onclick={() => { side = key; }}>
            {capitalize(gender)} {foalWord} against {names[key]}
          </button>
        {/each}
      </div>
      <p class="pp-note">{capitalize(aFoal)} would replace the parent of its gender. The grid and the lists below compare with {names[side]}.</p>
    </div>

    <div class="pp-main">
      <div class="pp-left">
        <p class="pp-note">Each number is the chance, in percent, that {aFoal} breeds true for the wanted version of that gene.</p>
        <div class="pp-legend" data-testid="progress-legend">
          <span class="pp-key"><span class="gene-cell pp-cell pp-same pp-always pp-swatch">✓</span> always breeds true</span>
          <span class="pp-key"><span class="gene-cell pp-cell pp-gain pp-swatch">25</span> can gain: {names[side]} does not breed true</span>
          <span class="pp-key"><span class="gene-cell pp-cell pp-lose pp-swatch">50</span> can lose: {names[side]} breeds true</span>
          <span class="pp-key"><span class="gene-cell pp-cell pp-same pp-swatch">0</span> not possible, and {names[side]} does not either</span>
          <span class="pp-key"><span class="gene-cell pp-cell pp-hidden pp-swatch">?</span> hidden in a parent</span>
          {#if newGenes.size > 0}<span class="pp-key"><span class="gene-cell pp-cell pp-new pp-swatch">50</span> new to your line: the chance that {aFoal} has a copy</span>{/if}
        </div>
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
      </div>

      <section class="pp-card pp-side" data-testid="progress-gene">
        {#if selectedGene}
          <h3>Gene {selectedGene.gene}</h3>
          <p>
            Wanted: {selectedGene.target === 'D' ? 'dominant' : 'recessive'}. Over the other version:
            {describe(effectsOf(selectedGene.gene, selectedGene.target))}.
          </p>
          <dl class="pp-carry">
            <dt>{names.sire}</dt>
            <dd>{copiesText(selectedGene.sire)}</dd>
            <dt>{names.dam}</dt>
            <dd>{copiesText(selectedGene.dam)}</dd>
          </dl>
          {#if selectedGene.foal}
            <h4>{capitalize(aFoal)} of this pair</h4>
            <dl class="pp-carry">
              {#each [2, 1, 0] as const as copies (copies)}
                <dt>{copiesText(copies)}</dt>
                <dd>{percent(selectedGene.foal[copies])}</dd>
              {/each}
            </dl>
          {/if}
          {@const holders = holdersOf(selectedGene.gene, selectedGene.target, pair.others)}
          <h4>Other stabled pets that have it</h4>
          {#if holders.length > 0}
            <dl class="pp-carry">
              {#each holders.slice(0, 6) as holder (holder.id)}
                <dt>{nameOf(holder.id)}</dt>
                <dd>{copiesText(holder.copies)}</dd>
              {/each}
            </dl>
            {#if holders.length > 6}<p class="pp-note">and {holders.length - 6} more</p>{/if}
          {:else}
            <p class="pp-note">None.</p>
          {/if}
        {:else}
          <h3>Gene</h3>
          <p class="pp-note">Click a gene to see who carries it and what {aFoal} could get.</p>
        {/if}
      </section>
    </div>

    <div class="pp-lists">
      <section class="pp-card" data-testid="progress-gain">
        <h3>
          {capitalize(aFoal)} can gain: {pluralise(gain?.genes.length ?? 0, 'gene')}, {rounded(gain?.expected ?? 0)} on average{sizesLoading ? '' : `, about ${rounded(gain?.points ?? 0)} points`}
        </h3>
        <p class="pp-note">
          {names[side]} does not breed true for these and {aFoal} may. A wanted dominant gene that already shows adds no visible points.
        </p>
        {#if gain}{@render oddsList('gain', gain, 'Chance')}{/if}
      </section>
      <section class="pp-card" data-testid="progress-lose">
        <h3>
          {capitalize(aFoal)} can lose: {pluralise(lose?.genes.length ?? 0, 'gene')}, {rounded(lose?.expected ?? 0)} on average{sizesLoading ? '' : `, about ${rounded(lose?.points ?? 0)} points`}
        </h3>
        <p class="pp-note">{names[side]} breeds true for these and {aFoal} may not. It keeps at least one copy.</p>
        {#if lose}{@render oddsList('lose', lose, 'Risk')}{/if}
      </section>
      <section class="pp-card" data-testid="progress-missing">
        <h3>This pair cannot get: {pluralise(missing.length, 'gene')}</h3>
        <p class="pp-note">
          Neither parent has a copy.
          {#if bestSource}{nameOf(bestSource[0])} has {bestSource[1]} of them, the most in your stable.{:else if missing.length > 0}No stabled pet has any of them.{/if}
          {#if oneSided > 0}For {pluralise(oneSided, 'other gene')} only one parent has a copy, so {aFoal} can carry {oneSided === 1 ? 'it' : 'them'} but not breed true.{/if}
        </p>
        {#if missing.length > 0}
          <table class="pp-table">
            <thead><tr><th>Gene</th><th>Wanted version</th><th>Stabled pets that have it</th></tr></thead>
            <tbody>
              {#each opened.missing ? missing : missing.slice(0, GENE_ROWS) as g (g.gene)}
                <tr>
                  <td><button type="button" class="pp-link" onclick={() => { selected = g.gene; }}>{g.gene}</button></td>
                  <td>{describe(g.effects)}</td>
                  <td>{g.holders.length === 0 ? 'none' : `${nameOf(g.holders[0].id)}${g.holders.length > 1 ? ` and ${g.holders.length - 1} more` : ''}`}</td>
                </tr>
              {/each}
            </tbody>
          </table>
          {@render more('missing', missing.length)}
        {/if}
      </section>
    </div>

    <p class="pp-note">
      The odds treat each gene as inherited on its own, which is not verified for the game. Lists put the most points first, and
      points past 100 for the lower parent count for a quarter there.
    </p>
  {/if}
</div>

<style>
  .pp { display: flex; flex-direction: column; gap: var(--space-md); flex: 1; min-height: 0; overflow: auto; font-size: 12px; }
  .pp > * { flex-shrink: 0; }
  .pp h3 { font-size: 13px; }
  .pp h4 { font-size: 12px; }
  .pp .pp-title { font-size: 15px; }
  .pp-legend,
  .pp-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2xs) var(--space-xl); }
  .pp-btn {
    font-size: 12px;
    padding: 0 var(--space-sm);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background: var(--bg-primary);
    color: var(--text-primary);
    cursor: pointer;
  }
  .pp-top { display: grid; grid-template-columns: 2fr 3fr; align-items: start; gap: var(--space-md); }
  .pp-key { display: inline-flex; align-items: center; gap: var(--space-2xs); color: var(--text-secondary); }
  .pp-swatch { width: 18px; height: 16px; cursor: default; }
  .pp-main { display: flex; align-items: flex-start; gap: var(--space-lg); }
  .pp-left { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: var(--space-xs); }
  .pp-grid { display: flex; }
  .pp-side { flex: 0 0 250px; }
  .pp-lists { display: grid; grid-template-columns: repeat(3, 1fr); align-items: start; gap: var(--space-md); }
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
  .pp-carry { display: grid; grid-template-columns: 1fr auto; gap: var(--space-3xs) var(--space-md); width: 100%; }
  .pp-carry dt { overflow-wrap: anywhere; }
  .pp-note { color: var(--text-tertiary); font-size: 11px; font-weight: 400; }
  .pp-table .pp-note { display: block; }
  .pp-up { color: var(--success-text); }
  .pp-down { color: var(--error-text); }
  .pp-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .pp-table th { font-weight: 500; text-align: left; vertical-align: bottom; color: var(--text-secondary); }
  .pp-table th,
  .pp-table td { padding: var(--space-3xs) var(--space-2xs); }
  .pp-table td,
  .pp-table tbody th { vertical-align: top; }
  .pp-table .num { text-align: right; }
  .pp-link { padding: 0; border: none; background: none; font: inherit; color: var(--accent-text); cursor: pointer; }

  .pp :global(.pp-cell) {
    font-size: max(8px, calc(var(--cell-size, 16px) * 0.55));
    font-weight: 700;
    line-height: 1;
    border-width: 1px;
    background: transparent;
    border-color: var(--border-secondary);
    color: var(--text-tertiary);
  }
  .pp :global(.pp-always) { background: var(--bg-tertiary); border-color: var(--text-muted); color: var(--text-primary); }
  .pp :global(.pp-gain) { background: var(--success-bg); border-color: var(--success-text); color: var(--success-text); }
  .pp :global(.pp-lose) { background: var(--error-bg); border-color: var(--error); color: var(--error-text); }
  .pp :global(.pp-new) { background: var(--accent-soft); border: 2px solid var(--accent-text); color: var(--accent-text); }
  .pp :global(.pp-hidden) { border-style: dotted; }
</style>

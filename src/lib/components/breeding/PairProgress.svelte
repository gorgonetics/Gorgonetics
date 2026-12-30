<script lang="ts">
/**
 * What a foal of a stabled pair would be, measured against the target genome
 * (#674): the target genes it breeds true for next to its parents', what it can
 * gain and lose, and what its attributes would show.
 */
import TargetGrid, { type TargetCell } from '#lib/components/breeding/TargetGrid.svelte';
import EmptyState from '#lib/components/shared/EmptyState.svelte';
import StatusPane from '#lib/components/shared/StatusPane.svelte';
import { getAllAttributes } from '#lib/services/configService.js';
import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { localPetsRevision } from '#lib/services/petService.js';
import { breedingView } from '#lib/stores/breeding.svelte.js';
import { Gender, type Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import {
  attributeChanges,
  changeAgainst,
  EIGHT_IN_TEN,
  foalVerdict,
  forecastGenes,
  type GeneChange,
  type GeneEffect,
  type GeneList,
  geneList,
  holdersOf,
  lowerValues,
  measuredPoints,
  missingGenes,
  oneIn,
  type PairScore,
  percent,
  rankPairs,
  rounded,
  type Side,
  shownOver,
  signed,
  summarise,
  targetEffect,
} from '#lib/utils/foalOutlook.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import { keyedResource } from '#lib/utils/keyedResource.svelte.js';
import { loadAllPetLoci, type PetLoci } from '#lib/utils/petLoci.js';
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
  /** The stabled pets of the species. */
  pets: readonly Pet[];
}

const { species, targetName, genes, scope, targets, magnitudes, sizesLoading, pets }: Props = $props();

/** Rows drawn in the pair table, and in a gene list until it is opened. */
const PAIR_ROWS = 50;
const GENE_ROWS = 10;

const foalWord = $derived(species === 'horse' ? 'foal' : 'offspring');
const aFoal = $derived(species === 'horse' ? 'a foal' : 'an offspring');
const foals = $derived(species === 'horse' ? 'foals' : 'offspring');
const attributes = $derived(getAllAttributes(species));

const lociRes = keyedResource(
  () => (pets.length > 0 ? `${localPetsRevision()}|${pets.map((p) => p.id).join(',')}` : null),
  (key) => loadAllPetLoci(key.split('|')[1].split(',').map(Number)),
);
const lociById = $derived<ReadonlyMap<number, PetLoci>>(lociRes.value ?? new Map());
const petById = $derived(new Map(pets.map((p) => [p.id, p])));
const readable = $derived(pets.filter((p) => lociById.has(p.id)));
const males = $derived(readable.filter((p) => p.gender === Gender.MALE));
const females = $derived(readable.filter((p) => p.gender === Gender.FEMALE));
const nameOf = (id: number | undefined) => (id === undefined ? '' : (petById.get(id)?.name ?? ''));

// A gene the table no longer has cannot be weighed or shown.
const wanted = $derived(new Map([...targets].filter(([gene]) => genes[gene])));
const effectsOf = (gene: string, target: Allele) => targetEffect(genes[gene], gene, target, magnitudes);

// --- All pairs ---

/** Benched pets are bred elsewhere, so the table leaves them out as the Pairs side does. */
const free = (list: readonly Pet[]) => list.filter((p) => !breedingView.benchedIds.has(p.id)).map((p) => p.id);
const benched = $derived(readable.filter((p) => breedingView.benchedIds.has(p.id)).length);
const pointsByGene = $derived(new Map([...wanted].map(([g, target]) => [g, measuredPoints(effectsOf(g, target))])));
const ranking = $derived(
  rankPairs(wanted, free(males), free(females), lociById, (gene) => pointsByGene.get(gene) ?? 0),
);
type SortKey = 'beats' | 'maleBeats' | 'femaleBeats' | 'foal' | 'gained' | 'lost' | 'points';
let sortBy = $state<SortKey>('beats');
const SORTS: [SortKey, string, string][] = $derived([
  [
    'beats',
    `Better ${foalWord}`,
    `Chance that ${aFoal} breeds true for more target genes than the parent of its gender`,
  ],
  ['maleBeats', 'If male', `The same chance for a male ${foalWord}, against the male`],
  ['femaleBeats', 'If female', `The same chance for a female ${foalWord}, against the female`],
  ['foal', 'Breeds true', `Target genes an average ${foalWord} breeds true for`],
  ['gained', 'Gained', `Target genes an average ${foalWord} breeds true for and the parent of its gender does not`],
  ['lost', 'Lost', `Target genes the parent of its gender breeds true for and an average ${foalWord} does not`],
  ['points', 'Points', 'Measured attribute points of the genes gained'],
]);
// The ranking is by chance, and the sort is stable, so equal pairs stay in that order. Few genes lost come first.
const listed = $derived(
  [...ranking].sort((a: PairScore, b: PairScore) => (sortBy === 'lost' ? a.lost - b.lost : b[sortBy] - a[sortBy])),
);

// --- The pair ---

const chosen = $derived(breedingView.targetPairs[species]);
const sireId = $derived(males.some((p) => p.id === chosen?.sire) ? chosen?.sire : (ranking[0]?.sire ?? males[0]?.id));
const damId = $derived(females.some((p) => p.id === chosen?.dam) ? chosen?.dam : (ranking[0]?.dam ?? females[0]?.id));

function choose(sire: number | undefined, dam: number | undefined): void {
  if (sire !== undefined && dam !== undefined) breedingView.targetPairs[species] = { sire, dam };
}

const pair = $derived.by(() => {
  if (sireId === undefined || damId === undefined) return null;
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
let side = $state<Side>('sire');
const SIDES = [
  ['sire', 'male'],
  ['dam', 'female'],
] as const;

/** Genes near the top of an attribute come later: points past 100 for the lower parent count for a quarter. */
const worthOf = $derived.by(() => {
  const parents = [sireId, damId].map((id) => petById.get(id ?? -1)).filter((p): p is Pet => p !== undefined);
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

function effectText(effects: readonly GeneEffect[]): string {
  if (effects.length === 0) return 'no attribute effect';
  return effects
    .map((e) => {
      const name = attributes[e.attribute]?.name ?? capitalize(e.attribute);
      return e.points === null ? `${name} ${e.up ? 'up' : 'down'}, not measured` : `${name} ${signed(e.points)}`;
    })
    .join(', ');
}

// --- A foal in hand ---

let foalId = $state<number | null>(null);
let againstPick = $state<Side>('sire');
const candidates = $derived(readable.filter((p) => p.id !== sireId && p.id !== damId));
const foal = $derived(candidates.find((p) => p.id === foalId) ?? null);
/** Null when the record has no usable gender, so the player says which parent to compare. */
const ownSide = $derived<Side | null>(
  foal?.gender === Gender.MALE ? 'sire' : foal?.gender === Gender.FEMALE ? 'dam' : null,
);
const against = $derived(ownSide ?? againstPick);
const verdict = $derived.by(() => {
  const loci = foal && lociById.get(foal.id);
  if (!pair || !loci) return null;
  const parent = pair[against];
  return {
    ...foalVerdict(wanted, loci, parent, pair[against === 'sire' ? 'dam' : 'sire']),
    shown: shownOver(scope, genes, loci, parent, magnitudes),
  };
});

/** The reason in numbers, whichever way the verdict went. */
const reason = $derived.by(() => {
  if (!verdict || verdict.keep === null) return '';
  const net = verdict.gained.length - verdict.lost.length;
  const parent = names[against];
  if (net !== 0)
    return `it breeds true for ${pluralise(Math.abs(net), `${net > 0 ? 'more' : 'fewer'} target gene`)} than ${parent}.`;
  if (verdict.copies === 0) return `it matches ${parent}: as many target genes breeding true and as many copies.`;
  return `it breeds true for as many target genes as ${parent} and carries ${Math.abs(verdict.copies)} ${verdict.copies > 0 ? 'more' : 'fewer'} ${Math.abs(verdict.copies) === 1 ? 'copy' : 'copies'}.`;
});
const shownText = $derived.by(() => {
  if (!verdict) return '';
  const list = [...verdict.shown.changes].filter(([, points]) => signed(points) !== '0').sort((a, b) => b[1] - a[1]);
  return list.map(([key, points]) => `${attributes[key]?.name ?? capitalize(key)} ${signed(points)}`).join(', ');
});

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
            <td>{effectText(g.effects)}</td>
            <td class="num">{percent(g.chance)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
    {@render more(key, list.genes.length)}
  {/if}
{/snippet}

<div class="pp" data-testid="pair-progress">
  {#if pets.length === 0}
    <EmptyState
      icon="🐾"
      title="No stabled {capitalize(species)} pets"
      body="Pair progress works out what {aFoal} of two stabled pets would be. Stable some {capitalize(species)} pets in My Pets, then come back."
    />
  {:else if lociRes.error}
    <StatusPane variant="error" title="Could not read the genomes of your stabled pets." />
  {:else if lociRes.loading || !lociRes.value}
    <StatusPane variant="loading" body="Reading genomes…" />
  {:else if !pair}
    <EmptyState
      icon="💞"
      title="No pair to breed"
      body="A pair needs one stabled male and one stabled female with a saved genome. You have {pluralise(males.length, 'male')} and {pluralise(females.length, 'female')}."
    />
  {:else if wanted.size === 0}
    <EmptyState icon="🎯" title="This target has no genes yet" body="Set some under Edit target, then come back." />
  {:else}
    {@const s = pair.summary}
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
    </div>

    <h3 class="pp-title">What {aFoal} of {names.sire} and {names.dam} would be, measured against {targetName}</h3>
    <p class="pp-verdict" role="status" data-testid="progress-verdict">
      {#if s.compared === 0}
        The odds are unknown: at every target gene, one of the parents hides its version.
      {:else}
        {#each SIDES as [key, gender] (key)}
          <span>
            A {gender} {foalWord} has a <strong>{percent(s.beats[key])}</strong> chance{oneIn(s.beats[key]) ? ` (${oneIn(s.beats[key])})` : ''}
            of breeding true for more target genes than {names[key]}.
          </span>
        {/each}
      {/if}
    </p>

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
            {effectText(effectsOf(selectedGene.gene, selectedGene.target))}.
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
                  <td>{effectText(g.effects)}</td>
                  <td>{g.holders.length === 0 ? 'none' : `${nameOf(g.holders[0].id)}${g.holders.length > 1 ? ` and ${g.holders.length - 1} more` : ''}`}</td>
                </tr>
              {/each}
            </tbody>
          </table>
          {@render more('missing', missing.length)}
        {/if}
      </section>
    </div>

    <section class="pp-card" data-testid="progress-offspring">
      <h3>Keep this {foalWord}?</h3>
      <div class="pp-pick">
        <select
          class="pp-select"
          aria-label="{capitalize(foalWord)} to check"
          data-testid="progress-offspring-pick"
          value={foal?.id ?? ''}
          onchange={(e) => { foalId = Number(e.currentTarget.value) || null; }}
        >
          <option value="">{candidates.length > 0 ? 'Choose a stabled pet…' : 'No other stabled pet'}</option>
          {#each candidates as pet (pet.id)}<option value={pet.id}>{pet.name}</option>{/each}
        </select>
        {#if foal && !ownSide}
          <label>
            Its gender is not recorded. Compare with
            <select class="pp-select" data-testid="progress-offspring-against" bind:value={againstPick}>
              <option value="sire">{names.sire}</option>
              <option value="dam">{names.dam}</option>
            </select>
          </label>
        {/if}
      </div>
      {#if verdict && foal}
        <div class="pp-result" data-testid="progress-offspring-result">
          {#if verdict.keep === null}
            <p>Cannot tell: at every target gene, {foal.name} or {names[against]} hides its version.</p>
          {:else}
            <p><strong>{verdict.keep ? 'Keep' : "Don't keep"}</strong>: {reason}</p>
            <p>Gained {pluralise(verdict.gained.length, 'gene')} breeding true{verdict.gained.length > 0 ? `: ${verdict.gained.join(', ')}` : ''}.</p>
            <p>Lost {pluralise(verdict.lost.length, 'gene')} breeding true{verdict.lost.length > 0 ? `: ${verdict.lost.join(', ')}` : ''}.</p>
            {#if !sizesLoading}
              <p>
                Shows {shownText || 'no measured change'} against {names[against]}{verdict.shown.unmeasured > 0 ? `, and ${pluralise(verdict.shown.unmeasured, 'change')} of no known size` : ''}.
              </p>
            {/if}
            {#if verdict.gone.length > 0}
              <p class="pp-down">In place of {names[against]}, the pair would have no copy left of {pluralise(verdict.gone.length, 'gene')}: {verdict.gone.join(', ')}.</p>
            {/if}
            {#if verdict.hidden > 0}<p class="pp-note">{pluralise(verdict.hidden, 'hidden gene')} not compared.</p>{/if}
          {/if}
        </div>
      {/if}
    </section>

    <section class="pp-card" data-testid="progress-ranking">
      <h3>All stabled pairs</h3>
      <p class="pp-note">
        Averages for one {foalWord}, against the parent of its gender, with males and females alike. Better {foalWord} is the chance
        that it breeds true for more target genes than that parent.
        {#if listed.length > PAIR_ROWS}The first {PAIR_ROWS} of {listed.length} pairs are shown.{/if}
        {#if benched > 0}{pluralise(benched, 'benched pet')} left out.{/if}
      </p>
      {#if listed.length === 0}
        <p>Every male or every female is benched.</p>
      {:else}
        <table class="pp-table">
          <thead>
            <tr>
              <th>Male</th>
              <th>Female</th>
              {#each SORTS as [key, label, hint] (key)}
                <th class="num" title={hint} aria-sort={sortBy === key ? (key === 'lost' ? 'ascending' : 'descending') : 'none'}>
                  <button type="button" class="pp-sort" class:active={sortBy === key} onclick={() => { sortBy = key; }}>{label}</button>
                </th>
              {/each}
              <th><span class="sr-only">Show</span></th>
            </tr>
          </thead>
          <tbody>
            {#each listed.slice(0, PAIR_ROWS) as row (`${row.sire}-${row.dam}`)}
              {@const current = row.sire === sireId && row.dam === damId}
              <tr class:pp-current={current}>
                <td>{nameOf(row.sire)}</td>
                <td>{nameOf(row.dam)}</td>
                <td class="num">{percent(row.beats)}</td>
                <td class="num">{percent(row.maleBeats)}</td>
                <td class="num">{percent(row.femaleBeats)}</td>
                <td class="num">{rounded(row.foal)}</td>
                <td class="num">{signed(row.gained)}</td>
                <td class="num">{signed(-row.lost)}</td>
                <td class="num">{sizesLoading ? '…' : signed(row.points)}</td>
                <td class="num">
                  <button type="button" class="pp-btn" disabled={current} onclick={() => choose(row.sire, row.dam)}>{current ? 'Shown' : 'Show'}</button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>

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
  .pp-pick,
  .pp-legend,
  .pp-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2xs) var(--space-xl); }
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
  .pp-btn { padding-block: 0; }
  .pp-btn:disabled { color: var(--text-muted); cursor: default; }
  .pp-verdict {
    display: flex;
    flex-direction: column;
    gap: var(--space-3xs);
    padding: var(--space-sm) var(--space-lg);
    border-radius: var(--radius-md);
    background: var(--accent-soft);
    font-size: 13px;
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
  .pp-result { display: flex; flex-direction: column; gap: var(--space-2xs); overflow-wrap: anywhere; }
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
  .pp-link,
  .pp-sort { padding: 0; border: none; background: none; font: inherit; cursor: pointer; }
  .pp-link { color: var(--accent-text); }
  .pp-sort { color: inherit; }
  .pp-sort.active { color: var(--text-primary); font-weight: 700; }
  .pp-current { background: var(--bg-selected); }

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
  .pp :global(.pp-hidden) { border-style: dotted; }
</style>

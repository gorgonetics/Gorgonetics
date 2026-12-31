<script lang="ts">
/**
 * A wild animal against the active target genome (#674): what it costs the
 * main line, where it goes in the stable, what it brings, and its genome with
 * the genes that decide marked. The verdict itself is in the Capture tab.
 */

import TargetGrid, { type TargetCell } from '#lib/components/breeding/TargetGrid.svelte';
import StableSpaceLine from '#lib/components/shared/StableSpaceLine.svelte';
import type { TargetReading } from '#lib/services/captureService.js';
import { stableSpace } from '#lib/stores/stableSpace.js';
import { Gender } from '#lib/types/index.js';
import {
  type AdviceWords,
  type Brought,
  costText,
  hiddenText,
  roomText,
  type TargetAdvice,
} from '#lib/utils/captureTarget.js';
import { holdersOf, rounded } from '#lib/utils/foalOutlook.js';
import { pluralise } from '#lib/utils/string.js';
import { genesInScope, targetCopies } from '#lib/utils/targetGenome.js';

interface Props {
  /** The breed whose own genes the target has in scope, or null. */
  breed: string | null;
  reading: TargetReading;
  /** The advice for each sex the animal can have. */
  shown: readonly { sex: Gender; target: TargetAdvice }[];
  words: AdviceWords;
  effect: (index: number) => string;
}

const { breed, reading, shown, words, effect }: Props = $props();

/** Rows drawn before "Show all". */
const ROWS = 10;
let opened = $state<Record<string, boolean>>({});

const list = $derived(reading.list);
/** What it brings and costs is the same for both sexes; only its place in the stable differs. */
const advice = $derived(shown[0].target);
const rooms = $derived.by(() => {
  const texts = shown.map(({ sex, target }) => ({ sex, text: roomText(target, words) }));
  const same = texts.every((r) => r.text === texts[0].text);
  return same ? [{ sex: null, text: texts[0].text }] : texts;
});
const unknown = $derived(hiddenText(advice));

function inStable(b: Brought): string {
  const best = b.best && `${words.nameOf(b.best.id)} (${rounded(b.best.average)} to recover)`;
  switch (b.kind) {
    case 'new':
      return 'Nobody has it';
    case 'cheaper':
      return `Cheaper donor than ${best}`;
    case 'unsure':
      return 'Not known, a genome hides it';
    case 'carrier':
      return `Adds a carrier to ${best}`;
  }
}

// --- Grid ---

const scope = $derived(genesInScope(reading.genes, breed));
const indexOf = $derived(new Map(list.map((g, i) => [g.gene, i])));
const looks = $derived.by(() => {
  const byIndex = new Map<number, { cls: string; mark: string; note: string; key: string }>();
  for (const b of advice.brings) {
    if (b.kind === 'new')
      byIndex.set(b.index, { cls: 'ct-new', mark: '+', note: 'nobody in your stable has it', key: 'new' });
    else if (b.kind === 'cheaper')
      byIndex.set(b.index, { cls: 'ct-cheaper', mark: '+', note: 'a cheaper donor than you have', key: 'cheaper' });
  }
  for (const i of advice.cost.none)
    byIndex.set(i, { cls: 'ct-none', mark: '0', note: 'kept gene, it has no copy', key: 'none' });
  for (const i of advice.cost.one)
    byIndex.set(i, { cls: 'ct-one', mark: '1', note: 'kept gene, it has one copy', key: 'one' });
  list.forEach(({ gene, target }, i) => {
    if (targetCopies(reading.wildLoci.get(gene), target) === null)
      byIndex.set(i, { cls: 'ct-hidden', mark: '?', note: 'its genome hides it', key: 'hidden' });
  });
  return byIndex;
});
const count = (key: string) => [...looks.values()].filter((l) => l.key === key).length;
const faded = $derived(new Set(scope.filter((id) => !looks.has(indexOf.get(id) ?? -1))));

function cellOf(id: string): TargetCell {
  const index = indexOf.get(id);
  if (index === undefined) return { cls: null, label: `${id}: not in the target`, data: { 'data-hint': 'any' } };
  const look = looks.get(index);
  if (look) {
    return {
      cls: `gene-cell ct-cell ${look.cls}`,
      label: `${id}: ${look.note}`,
      mark: look.mark,
      data: { 'data-hint': look.key },
    };
  }
  return { cls: 'gene-cell ct-cell', label: `${id}: changes nothing`, data: { 'data-hint': 'other' } };
}

let selected = $state<string | null>(null);
const selectedIndex = $derived(selected === null ? undefined : indexOf.get(selected));
const holders = $derived(
  selectedIndex === undefined
    ? []
    : holdersOf(list[selectedIndex].gene, list[selectedIndex].target, reading.stableLoci),
);
const hiddenIn = $derived(
  selectedIndex === undefined
    ? 0
    : [...reading.stableLoci.values()].filter(
        (loci) => targetCopies(loci.get(list[selectedIndex].gene), list[selectedIndex].target) === null,
      ).length,
);
const COPIES = ['no copy', 'one copy', 'two copies'];
const copiesText = (gene: string, target: 'D' | 'R') => {
  const copies = targetCopies(reading.wildLoci.get(gene), target as never);
  return copies === null ? 'hidden' : COPIES[copies];
};
</script>

{#snippet more(key: string, total: number)}
  {#if total > ROWS}
    <button type="button" class="ct-link" onclick={() => { opened[key] = !opened[key]; }}>
      {opened[key] ? 'Show fewer' : `Show all ${total}`}
    </button>
  {/if}
{/snippet}

<section class="ct" data-testid="capture-target">
  <h3>Against your target: {words.targetName}</h3>
  {#if reading.sizesFailed}
    <p class="ct-note" role="alert">Could not load the effect sizes, so every effect counts as 1 point here.</p>
  {/if}
  <p data-testid="capture-cost"><strong>Cost</strong>: {costText(advice, words)}</p>
  <!-- With too many pets, the Capture tab warns at its top. -->
  {#if !$stableSpace?.over}<StableSpaceLine />{/if}
  {#each rooms as r (r.sex)}
    <p data-testid="capture-room">
      <strong>Room{r.sex ? ` as a ${r.sex === Gender.MALE ? 'male' : 'female'}` : ''}</strong>: {r.text}
    </p>
  {/each}
  {#if unknown}<p data-testid="capture-unknown"><strong>Not known</strong>: {unknown}</p>{/if}

  <div class="ct-legend" data-testid="capture-legend">
    <span class="ct-key"><span class="gene-cell ct-cell ct-new ct-swatch">+</span> nobody has it: {count('new')}</span>
    <span class="ct-key"><span class="gene-cell ct-cell ct-cheaper ct-swatch">+</span> cheaper donor: {count('cheaper')}</span>
    <span class="ct-key"><span class="gene-cell ct-cell ct-none ct-swatch">0</span> kept gene, no copy: {count('none')}</span>
    <span class="ct-key"><span class="gene-cell ct-cell ct-one ct-swatch">1</span> kept gene, one copy: {count('one')}</span>
    <span class="ct-key"><span class="gene-cell ct-cell ct-hidden ct-swatch">?</span> hidden: {count('hidden')}</span>
    <span class="ct-key ct-note">faded: changes nothing</span>
  </div>
  <div class="ct-main">
    <div class="ct-grid">
      <TargetGrid
        geneIds={scope}
        {cellOf}
        {faded}
        {selected}
        onActivate={(gene) => { selected = gene; }}
        onSelect={(gene) => { selected = gene; }}
        testid="capture-grid"
      />
    </div>
    <div class="ct-side" data-testid="capture-gene">
      {#if selected && selectedIndex !== undefined}
        {@const g = list[selectedIndex]}
        <h4>Gene {g.gene}</h4>
        <p>Wanted: {g.target === 'D' ? 'dominant' : 'recessive'}. Over the other version: {effect(selectedIndex)}.</p>
        <p>This animal: {copiesText(g.gene, g.target)}.</p>
        <h4>Stabled pets that have it</h4>
        {#if holders.length > 0}
          <dl class="ct-carry">
            {#each holders.slice(0, ROWS) as h (h.id)}
              <dt>{words.nameOf(h.id)}</dt>
              <dd>{COPIES[h.copies]}</dd>
            {/each}
          </dl>
          {#if holders.length > ROWS}<p class="ct-note">and {holders.length - ROWS} more</p>{/if}
        {:else}
          <p>None{hiddenIn > 0 ? ' that shows it' : ''}.</p>
        {/if}
        {#if hiddenIn > 0}<p class="ct-note">{pluralise(hiddenIn, 'genome')} hides it.</p>{/if}
      {:else if selected}
        <h4>Gene {selected}</h4>
        <p>Not in the target.</p>
      {:else}
        <p class="ct-note">Click a gene to see who in your stable has it.</p>
      {/if}
    </div>
  </div>

  <div class="ct-two">
    <div data-testid="capture-brings">
      <h4>What it brings: {pluralise(advice.brings.length, 'gene')} your line lacks</h4>
      {#if advice.brings.length > 0}
        <table class="ct-table">
          <thead><tr><th>Gene</th><th>Effect</th><th>In your stable</th><th class="num">Worth</th></tr></thead>
          <tbody>
            {#each opened.brings ? advice.brings : advice.brings.slice(0, ROWS) as b (b.index)}
              <tr data-gene={list[b.index].gene} data-kind={b.kind}>
                <td>{list[b.index].gene}</td>
                <td>{effect(b.index)}</td>
                <td>{inStable(b)}</td>
                <td class="num">{rounded(list[b.index].worth)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        {@render more('brings', advice.brings.length)}
      {/if}
      {#if advice.alreadyInLine.length > 0}
        <p class="ct-note">
          It also has {pluralise(advice.alreadyInLine.length, 'target gene')} that your line has a copy of but not fixed.
        </p>
      {/if}
    </div>
    <div data-testid="capture-still-missing">
      <h4>Still in no stabled pet after a capture: {pluralise(advice.stillMissing.length, 'target gene')}</h4>
      {#if advice.stillMissing.length > 0}
        <table class="ct-table">
          <thead><tr><th>Gene</th><th>Wanted</th><th>Effect</th></tr></thead>
          <tbody>
            {#each opened.missing ? advice.stillMissing : advice.stillMissing.slice(0, ROWS) as i (i)}
              <tr>
                <td>{list[i].gene}</td>
                <td>{list[i].target === 'D' ? 'dominant' : 'recessive'}</td>
                <td>{effect(i)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
        {@render more('missing', advice.stillMissing.length)}
      {/if}
    </div>
  </div>
  <p class="ct-note">
    Kept genes are those that both animals of your main line have in two copies, as in Next steps. Worth is in attribute
    points, where an effect with no measured size counts as 1, and points past 100 for the lower line animal count for a
    quarter.
  </p>
</section>

<style>
  .ct { display: flex; flex-direction: column; gap: var(--space-xs); border-top: 1px solid var(--border-primary); padding-top: var(--space-sm); font-size: 12px; }
  .ct h3 { font-size: 13px; }
  .ct h4 { font-size: 12px; }
  .ct p { margin: 0; }
  .ct-note { color: var(--text-tertiary); font-size: 11px; }
  .ct-legend { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2xs) var(--space-xl); }
  .ct-key { display: inline-flex; align-items: center; gap: var(--space-2xs); color: var(--text-secondary); }
  .ct-swatch { width: 18px; height: 16px; cursor: default; }
  .ct-main { display: flex; align-items: flex-start; gap: var(--space-lg); }
  .ct-grid { display: flex; flex: 1; min-width: 0; }
  .ct-side { flex: 0 0 230px; display: flex; flex-direction: column; gap: var(--space-2xs); }
  .ct-carry { display: grid; grid-template-columns: 1fr auto; gap: var(--space-3xs) var(--space-md); margin: 0; }
  .ct-carry dt { overflow-wrap: anywhere; }
  .ct-carry dd { margin: 0; }
  .ct-two { display: grid; grid-template-columns: 3fr 2fr; align-items: start; gap: var(--space-xl); }
  .ct-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .ct-table th { font-weight: 500; text-align: left; color: var(--text-secondary); }
  .ct-table th,
  .ct-table td { padding: var(--space-3xs) var(--space-2xs); vertical-align: top; }
  .ct-table .num { text-align: right; }
  .ct-table tr[data-kind='new'] td:first-child,
  .ct-table tr[data-kind='cheaper'] td:first-child { font-weight: 600; }
  .ct-link { padding: 0; border: none; background: none; font: inherit; color: var(--accent-text); cursor: pointer; }

  .ct :global(.ct-cell) {
    font-size: max(8px, calc(var(--cell-size, 16px) * 0.55));
    font-weight: 700;
    line-height: 1;
    border-width: 1px;
    background: transparent;
    border-color: var(--border-secondary);
    color: var(--text-tertiary);
  }
  .ct :global(.ct-new) { background: var(--accent-text); border-color: var(--accent-text); color: var(--bg-primary); }
  .ct :global(.ct-cheaper) { background: var(--accent-soft); border: 2px solid var(--accent-text); color: var(--accent-text); }
  .ct :global(.ct-none) { background: var(--error-bg); border-color: var(--error); color: var(--error-text); }
  .ct :global(.ct-one) { background: var(--warning-bg); border-color: var(--warning-text); color: var(--warning-text); }
  .ct :global(.ct-hidden) { border-style: dotted; }
</style>

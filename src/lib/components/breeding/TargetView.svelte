<script lang="ts">
/**
 * Target genome editor (#674): the genes a breeding project wants, set by
 * clicking them in the genome view. The Target side of the Breed destination.
 */
import { tick } from 'svelte';
import BreedingGuide from '#lib/components/breeding/BreedingGuide.svelte';
import TargetGrid, { type TargetCell } from '#lib/components/breeding/TargetGrid.svelte';
import EmptyState from '#lib/components/shared/EmptyState.svelte';
import GeneFilterPills from '#lib/components/shared/GeneFilterPills.svelte';
import StatusPane from '#lib/components/shared/StatusPane.svelte';
import { getAllAttributes, normalizeSpecies } from '#lib/services/configService.js';
import { getGeneEffectsCached, getParsedGenesCached, isHorseBreedFiltered } from '#lib/services/geneService.js';
import { localPetsRevision } from '#lib/services/petService.js';
import { publishedImpactsChanges } from '#lib/services/publishedImpactsService.js';
import { attributeMagnitudesFor, loadGeneImpact, studyInputsKey } from '#lib/services/studyService.js';
import { breedingView } from '#lib/stores/breeding.svelte.js';
import { pets } from '#lib/stores/pets.js';
import { targetEditor } from '#lib/stores/targetEditor.svelte.js';
import { EMPTY_MAGNITUDES } from '#lib/utils/attributePoints.js';
import { focusTrap } from '#lib/utils/focusTrap.js';
import { createGeneCellBuilder } from '#lib/utils/geneGridCells.js';
import { formatPoints, type SlotImpact, slotImpact } from '#lib/utils/geneImpact.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import { keyedResource } from '#lib/utils/keyedResource.svelte.js';
import { loadAllPetLoci } from '#lib/utils/petLoci.js';
import { BREEDS_BY_SPECIES } from '#lib/utils/species.js';
import { capitalize } from '#lib/utils/string.js';
import {
  changeBreed,
  countBest,
  gainsOver,
  isRowBest,
  nextVersion,
  toggleRow,
  withVersion,
} from '#lib/utils/targetEditing.js';
import { bestTarget, genesInScope, type Targets, targetFromPet } from '#lib/utils/targetGenome.js';

interface Props {
  /** Normalized species key. */
  species: string;
}

const { species }: Props = $props();

$effect(() => {
  void targetEditor.load(species);
});

// The gene table alone gives the grid; the effect sizes can take longer.
const table = keyedResource(
  () => {
    void $pets;
    return studyInputsKey(species);
  },
  async (key) => {
    const forSpecies = key.split('|')[0];
    const [parsed, effects] = await Promise.all([getParsedGenesCached(forSpecies), getGeneEffectsCached(forSpecies)]);
    return { species: forSpecies, parsed, effects: effects?.effects ?? {} };
  },
);
const sizes = keyedResource(
  () => {
    void $pets;
    void $publishedImpactsChanges;
    return studyInputsKey(species);
  },
  async (key) => {
    const [impact, scoring] = await Promise.all([loadGeneImpact(key), attributeMagnitudesFor(key.split('|')[0])]);
    return { shown: impact.magnitudes, scoring, failed: impact.studyFailed };
  },
);
const genes = $derived(table.value?.species === species ? table.value.parsed : {});
const scoring = $derived(sizes.value?.scoring ?? EMPTY_MAGNITUDES);

const target = $derived(targetEditor.open?.species === species ? targetEditor.open : null);
const attributes = $derived(getAllAttributes(species));

/** Breeds that have genes of their own in this species' table. */
const breeds = $derived.by(() => {
  const present = new Set(Object.values(genes).map((g) => g.breed));
  return Object.keys(BREEDS_BY_SPECIES[species] ?? {}).filter((breed) => present.has(breed));
});

const breed = $derived(target?.breed ?? null);
const scope = $derived(genesInScope(genes, breed));
const best = $derived(bestTarget(genes, breed, scoring));
const progress = $derived(countBest(target?.genes ?? new Map(), best));

const cellBuilder = $derived(
  createGeneCellBuilder({
    effectsDB: table.value?.effects ?? {},
    attributeNames: Object.keys(attributes).map(capitalize),
    // Appearance classes are not shown here.
    appearanceLookup: new Map(),
    speciesKey: species,
  }),
);

/** A set gene looks like a pet that breeds true for that version. */
function cellOf(id: string): TargetCell {
  const version = target?.genes.get(id);
  if (!version) return { cls: null, label: `${id}: any`, data: { 'data-target': 'any' } };
  const cell = cellBuilder.makeCell({ id, type: version });
  return {
    cls: cell.attributeCls,
    label: `${id}: ${version === 'D' ? 'dominant' : 'recessive'}, ${cell.effect}`,
    data: { 'data-target': version },
  };
}

// --- Attribute filter ---

let attributeFilter = $state<string | null>(null);
const activeFilter = $derived(attributeFilter && attributeFilter in attributes ? attributeFilter : null);
const pills = $derived(Object.entries(attributes).map(([key, info]) => ({ key, name: info.name, icon: info.icon })));
const faded = $derived(
  activeFilter
    ? new Set(
        scope.filter(
          (id) => genes[id].dominantAttribute !== activeFilter && genes[id].recessiveAttribute !== activeFilter,
        ),
      )
    : null,
);

// --- Edits ---

const editing = $derived(breedingView.targetView === 'edit');

let selected = $state<string | null>(null);
const selectedGene = $derived(selected && scope.includes(selected) ? selected : null);

function setGenes(next: Targets): void {
  if (target) targetEditor.edit({ breed: target.breed, genes: next });
}

function step(gene: string): void {
  selected = gene;
  if (target) setGenes(withVersion(target.genes, gene, nextVersion(target.genes.get(gene), best.get(gene))));
}

function setVersion(version: Allele | undefined): void {
  if (!target || !selectedGene || target.genes.get(selectedGene) === version) return;
  setGenes(withVersion(target.genes, selectedGene, version));
}

function setRow(row: readonly string[]): void {
  if (target) setGenes(toggleRow(target.genes, row, best));
}

function setBreed(next: string | null): void {
  if (!target) return;
  targetEditor.edit({ breed: next, genes: changeBreed(target.genes, genes, next, bestTarget(genes, next, scoring)) });
}

let startError = $state<string | null>(null);

async function startFrom(choice: string): Promise<void> {
  const id = target?.id;
  startError = null;
  if (choice === 'best') setGenes(best);
  else if (choice === 'empty') setGenes(new Map());
  else if (choice) {
    const petId = Number(choice);
    try {
      const loci = (await loadAllPetLoci([petId])).get(petId);
      // The player may have moved to another target while the genome was read.
      if (targetEditor.open?.id !== id) return;
      if (loci) setGenes(targetFromPet(loci, genes, breed, scoring));
      else startError = 'That pet has no saved genome.';
    } catch (err) {
      console.error('Could not read the genome to start from:', err);
      startError = "Could not read that pet's genome.";
    }
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (!editing || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'z') return;
  if ((event.target as HTMLElement).closest('input, textarea, [role="alertdialog"]')) return;
  event.preventDefault();
  if (event.shiftKey) targetEditor.redo();
  else targetEditor.undo();
}

// --- Name and delete ---

let renaming = $state(false);
let draftName = $state('');
let nameInput = $state<HTMLInputElement | null>(null);
let confirmingDelete = $state(false);

async function startRename(): Promise<void> {
  if (!target) return;
  draftName = target.name;
  renaming = true;
  await tick();
  nameInput?.select();
}

function finishRename(save: boolean): void {
  if (!renaming) return;
  renaming = false;
  if (save && target && draftName.trim() !== target.name) targetEditor.rename(target.id, draftName);
}

async function createTarget(): Promise<void> {
  breedingView.targetView = 'edit';
  if ((await targetEditor.create()) !== undefined) await startRename();
}

async function deleteTarget(): Promise<void> {
  confirmingDelete = false;
  if (target) await targetEditor.remove(target.id);
}

// --- Side panel ---

/** Only a stabled pet can breed, so only those are offered, as on the Pairs side. */
const stabledPets = $derived(
  $pets
    .filter((p) => p.stabled && normalizeSpecies(p.species) === species)
    .sort((a, b) => a.name.localeCompare(b.name)),
);
const noneStabled = $derived(`No stabled ${capitalize(species)} pets`);
let compareId = $state<number | null>(null);
const comparePet = $derived(stabledPets.find((p) => p.id === compareId) ?? null);
const compareLoci = keyedResource(
  // A pet's genome can be replaced under the same id.
  () => (comparePet ? `${localPetsRevision()}|${comparePet.id}|${comparePet.content_hash}` : null),
  async (key) => {
    const id = Number(key.split('|')[1]);
    return (await loadAllPetLoci([id])).get(id) ?? null;
  },
);
const gains = $derived(
  comparePet && target && compareLoci.value
    ? gainsOver(
        compareLoci.value,
        target.genes,
        genes,
        scoring,
        (gene) => isHorseBreedFiltered(species, comparePet.breed, gene.breed),
        breed,
      )
    : null,
);

const versions = [
  ['D', 'dominant', 'Dominant'],
  ['R', 'recessive', 'Recessive'],
] as const;

const impactOf = (gene: string, expression: 'dominant' | 'recessive') =>
  slotImpact(genes[gene], gene, expression, sizes.value?.shown ?? EMPTY_MAGNITUDES);

function effectText(impact: SlotImpact): string {
  if (impact.kind === 'none') return 'No attribute effect';
  if (impact.kind === 'known') return `${impact.attribute} ${formatPoints(impact.points)}`;
  return `${impact.attribute}${impact.sign}`;
}

function effectNote(impact: SlotImpact): string {
  if (impact.kind === 'known') return impact.assumed ? 'assumed split of a measured gap' : '';
  if (impact.kind === 'none') return '';
  return sizes.loading ? 'loading size…' : 'size not measured';
}
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="target-view" data-testid="target-view" onkeydown={onKeydown}>
  {#if targetEditor.error && targetEditor.ready}
    <div class="banner banner-error tv-banner" role="alert">
      {targetEditor.error}.
      <button type="button" class="tv-btn" onclick={() => targetEditor.dismissErrors()}>Dismiss</button>
    </div>
  {/if}
  {#if table.error}
    <StatusPane variant="error" title="Could not load the gene table." />
  {:else if targetEditor.failed && !targetEditor.ready}
    <StatusPane
      variant="error"
      title="Could not read your saved targets."
      actionLabel="Try again"
      onAction={() => void targetEditor.load(species)}
    />
  {:else if !targetEditor.ready || !table.value}
    <StatusPane variant="loading" body="Loading targets…" />
  {:else if !target}
    <EmptyState
      icon="🎯"
      title="No target genome yet"
      body="A target holds the genes you want your {capitalize(species)} pair to breed true. Set them by clicking the genome."
      actionLabel="Create target"
      onAction={createTarget}
    />
  {:else}
    <div class="tv-bar">
      <div class="seg" role="group" aria-label="Target view" data-testid="target-mode">
        {#each [['edit', 'Edit target'], ['progress', 'Next steps']] as const as [view, label] (view)}
          <button
            type="button"
            class="seg-btn"
            class:active={breedingView.targetView === view}
            aria-pressed={breedingView.targetView === view}
            data-view={view}
            onclick={() => { breedingView.targetView = view; }}
          >{label}</button>
        {/each}
      </div>
      <div class="tv-group">
        {#if renaming && editing}
          <input
            class="tv-input"
            data-testid="target-name-input"
            aria-label="Target name"
            bind:this={nameInput}
            bind:value={draftName}
            onblur={() => finishRename(true)}
            onkeydown={(e) => {
              if (e.key === 'Enter') finishRename(true);
              else if (e.key === 'Escape') finishRename(false);
            }}
          />
        {:else}
          <select
            class="tv-select"
            data-testid="target-picker"
            aria-label="Target"
            value={target.id}
            onchange={(e) => targetEditor.select(Number(e.currentTarget.value))}
          >
            {#each targetEditor.targets as t (t.id)}
              <option value={t.id}>{t.name}{t.active ? ' (active)' : ''}</option>
            {/each}
          </select>
        {/if}
        {#if editing}
        <button type="button" class="tv-btn" data-testid="target-new" onclick={createTarget}>New</button>
        <button type="button" class="tv-btn" data-testid="target-rename" onclick={startRename}>Rename</button>
        <button
          type="button"
          class="tv-btn"
          data-testid="target-activate"
          disabled={target.active}
          onclick={() => targetEditor.activate(target.id)}
        >{target.active ? 'Active' : 'Set active'}</button>
        <button type="button" class="tv-btn" data-testid="target-delete" onclick={() => { confirmingDelete = true; }}>Delete</button>
        {/if}
      </div>

      {#if editing && breeds.length > 0}
        <label class="tv-group">
          <span class="tv-label">Genes</span>
          <select
            class="tv-select"
            data-testid="target-scope"
            disabled={sizes.loading}
            value={breed ?? ''}
            onchange={(e) => setBreed(e.currentTarget.value || null)}
          >
            <option value="">Generic only</option>
            {#each breeds as name (name)}
              <option value={name}>Generic + {name}</option>
            {/each}
          </select>
        </label>
      {/if}

      {#if editing}
      <div class="tv-group">
        <select
          class="tv-select"
          data-testid="target-start"
          aria-label="Start from"
          disabled={sizes.loading}
          title={sizes.loading ? 'Reading the effect sizes…' : undefined}
          value=""
          onchange={(e) => {
            const choice = e.currentTarget.value;
            e.currentTarget.value = '';
            void startFrom(choice);
          }}
        >
          <option value="" disabled>Start from…</option>
          <option value="best">Best genes everywhere</option>
          <option value="empty">Empty</option>
          <optgroup label="One of your stabled pets">
            {#each stabledPets as pet (pet.id)}
              <option value={pet.id}>{pet.name}</option>
            {:else}
              <option value="" disabled>{noneStabled}</option>
            {/each}
          </optgroup>
        </select>
        <button
          type="button"
          class="tv-btn"
          data-testid="target-undo"
          disabled={!targetEditor.canUndo}
          onclick={() => targetEditor.undo()}
        >Undo</button>
        <button
          type="button"
          class="tv-btn"
          data-testid="target-redo"
          disabled={!targetEditor.canRedo}
          onclick={() => targetEditor.redo()}
        >Redo</button>
      </div>
      {/if}
    </div>
    {#if !editing}
      <BreedingGuide
        {species}
        {genes}
        {scope}
        targets={target.genes}
        magnitudes={scoring}
        targetName={target.name}
        sizesLoading={sizes.loading}
        sizesFailed={Boolean(sizes.error)}
        pets={stabledPets}
      />
    {:else}
    {#if sizes.error}
      <div class="banner banner-error tv-banner" role="alert">
        Could not load the effect sizes, so the better version of a gene goes by its sign alone.
      </div>
    {/if}
    {#if startError}<div class="banner banner-error tv-banner" role="alert">{startError}</div>{/if}

    <GeneFilterPills
      label="Attribute"
      items={pills}
      selected={activeFilter ? [activeFilter] : []}
      hidden={[]}
      onToggle={(key) => { attributeFilter = activeFilter === key ? null : key; }}
      onReset={() => { attributeFilter = null; }}
      testid="target-attributes"
    />

    <div class="tv-summary">
      <strong data-testid="target-progress">{progress.set} of {progress.useful} useful genes set to the better version</strong>
      <span class="tv-legend">
        <span class="gene-cell gene-positive gene-dominant tv-swatch"></span> dominant
        <span class="gene-cell gene-positive gene-recessive tv-swatch"></span> recessive
        <span class="gene-cell gene-neutral gene-dominant tv-swatch"></span> no attribute effect
        <span class="tv-swatch tv-swatch-any"></span> any
      </span>
      <span class="tv-hint">Click a gene to change it, or a chromosome number for its whole row</span>
    </div>

    <div class="tv-main">
      <TargetGrid
        geneIds={scope}
        {cellOf}
        {faded}
        selected={selectedGene}
        onActivate={step}
        onSelect={(gene) => { selected = gene; }}
        rowAction={{
          disabled: sizes.loading,
          label: (row) => (isRowBest(target.genes, row, best) ? 'Clear' : 'Set the best genes of'),
          run: setRow,
        }}
      />

      <aside class="tv-side">
        <section class="tv-card" data-testid="target-gene-panel">
          {#if selectedGene}
            {@const current = target.genes.get(selectedGene)}
            <h3>Gene {selectedGene}</h3>
            <dl class="tv-effects">
              {#each versions as [version, expression, label] (version)}
                {@const impact = impactOf(selectedGene, expression)}
                <dt>{label}</dt>
                <dd>
                  <span
                    class:tv-pos={impact.kind !== 'none' && impact.sign === '+'}
                    class:tv-neg={impact.kind !== 'none' && impact.sign === '-'}
                  >{effectText(impact)}</span>
                  {#if effectNote(impact)}<span class="tv-note">{effectNote(impact)}</span>{/if}
                </dd>
              {/each}
            </dl>
            <div class="seg" role="group" aria-label="Wanted version of {selectedGene}">
              {#each versions as [version, , label] (version)}
                <button
                  type="button"
                  class="seg-btn"
                  class:active={current === version}
                  aria-pressed={current === version}
                  onclick={() => setVersion(version)}
                >{label}</button>
              {/each}
              <button
                type="button"
                class="seg-btn"
                class:active={!current}
                aria-pressed={!current}
                onclick={() => setVersion(undefined)}
              >Any</button>
            </div>
          {:else}
            <h3>Gene</h3>
            <p class="tv-note">Click a gene to see what each version does.</p>
          {/if}
        </section>

        <section class="tv-card" data-testid="target-gains">
          <h3>Points gained</h3>
          <select
            class="tv-select tv-wide"
            data-testid="target-compare"
            aria-label="Compare with"
            value={comparePet?.id ?? ''}
            onchange={(e) => { compareId = Number(e.currentTarget.value) || null; }}
          >
            <option value="">{stabledPets.length > 0 ? 'Compare with a stabled pet…' : noneStabled}</option>
            {#each stabledPets as pet (pet.id)}
              <option value={pet.id}>{pet.name}</option>
            {/each}
          </select>
          {#if comparePet}
            {#if sizes.loading || compareLoci.loading}
              <p class="tv-note">Loading effect sizes…</p>
            {:else if !gains || sizes.error}
              <p class="tv-note">{sizes.error ? 'Could not load the effect sizes.' : 'This pet has no readable genome.'}</p>
            {:else}
              <table class="tv-gains">
                <tbody>
                  {#each Object.entries(attributes) as [key, info] (key)}
                    {@const gain = gains.byAttribute.get(key)}
                    {@const unknown = (gain?.unmeasuredUp ?? 0) + (gain?.unmeasuredDown ?? 0)}
                    <tr data-attribute={key}>
                      <th scope="row">{info.name}</th>
                      <td class:tv-pos={(gain?.points ?? 0) > 0} class:tv-neg={(gain?.points ?? 0) < 0}>
                        {formatPoints(gain?.points ?? 0)}
                      </td>
                      <td class="tv-note" title={unknown > 0 ? `${gain?.unmeasuredUp} raise it, ${gain?.unmeasuredDown} lower it` : undefined}>
                        {unknown > 0 ? `${unknown} not measured` : ''}
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
              <p class="tv-note">
                If every target gene bred true and the other genes stayed as they are.
                The game shows attributes from 0 to 100, so part of a gain may not show.
                {#if gains.hidden > 0}
                  {gains.hidden} target {gains.hidden === 1 ? 'gene is' : 'genes are'} hidden in this pet and not counted.
                {/if}
                {#if sizes.value?.failed}The study failed, so only published sizes are used.{/if}
              </p>
            {/if}
          {/if}
        </section>
      </aside>
    </div>

    {/if}

    {#if confirmingDelete}
      <div
        class="modal-backdrop"
        onclick={(e) => { if (e.target === e.currentTarget) confirmingDelete = false; }}
        onkeydown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); confirmingDelete = false; } }}
      >
        <div class="confirm-dialog" role="alertdialog" aria-label="Confirm delete" aria-modal="true" use:focusTrap>
          <p>Delete <strong>{target.name}</strong>?</p>
          <p class="tv-note">This action cannot be undone.</p>
          <div class="confirm-actions">
            <button class="btn btn-secondary" onclick={() => { confirmingDelete = false; }}>Cancel</button>
            <button class="btn btn-danger" data-testid="target-delete-confirm" onclick={deleteTarget}>Delete</button>
          </div>
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .target-view {
    display: flex;
    flex-direction: column;
    gap: var(--space-sm);
    flex: 1;
    min-height: 0;
    padding: var(--space-sm) var(--space-2xl) var(--space-xl);
  }
  .tv-banner { margin: 0; }
  .tv-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm) var(--space-2xl); }
  .tv-group { display: flex; align-items: center; gap: var(--space-xs); }
  .tv-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); }
  .tv-select,
  .tv-input,
  .tv-btn {
    font-size: 12px;
    padding: var(--space-3xs) var(--space-sm);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background: var(--bg-primary);
    color: var(--text-primary);
  }
  .tv-select,
  .tv-btn { cursor: pointer; }
  .tv-select { max-width: 220px; }
  .tv-wide { width: 100%; max-width: none; }
  .tv-btn:hover:not(:disabled) { background: var(--bg-hover); }
  .tv-btn:disabled { color: var(--text-muted); cursor: default; }
  .tv-summary { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2xs) var(--space-xl); font-size: 12px; }
  .tv-legend { display: inline-flex; align-items: center; gap: var(--space-2xs); color: var(--text-secondary); }
  .tv-swatch { width: 14px; height: 14px; cursor: default; }
  .tv-swatch:not(:first-child) { margin-left: var(--space-sm); }
  .tv-swatch-any { border: 1px dashed var(--text-muted); border-radius: 3px; }
  .tv-hint,
  .tv-note { color: var(--text-tertiary); font-size: 11px; }
  .tv-main { display: flex; gap: var(--space-lg); flex: 1; min-height: 0; }
  .tv-side { flex: 0 0 250px; display: flex; flex-direction: column; gap: var(--space-sm); overflow: auto; }
  .tv-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-sm);
    padding: var(--space-md) var(--space-lg);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background: var(--bg-secondary);
    font-size: 12px;
  }
  .tv-card h3 { font-size: 13px; }
  .tv-effects { display: grid; grid-template-columns: auto 1fr; gap: var(--space-2xs) var(--space-md); }
  .tv-effects dt { color: var(--text-tertiary); }
  .tv-effects .tv-note { display: block; }
  .tv-pos { color: var(--gene-positive); font-weight: 600; }
  .tv-neg { color: var(--gene-negative); font-weight: 600; }
  .tv-gains { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .tv-gains th { font-weight: 500; text-align: left; color: var(--text-secondary); }
  .tv-gains td { padding: var(--space-3xs) 0 var(--space-3xs) var(--space-sm); text-align: right; }
  .confirm-dialog {
    width: min(360px, 90%);
    padding: var(--space-2xl);
    border-radius: var(--radius-xl);
    background: var(--bg-primary);
    box-shadow: var(--shadow-lg);
  }
  .confirm-actions { display: flex; justify-content: flex-end; gap: var(--space-sm); margin-top: var(--space-xl); }
</style>

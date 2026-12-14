<script lang="ts">
/**
 * The look recorded for one pet (design `appearance-study-v1.md` §1c): its
 * values, whether it was confirmed on screen or inferred from a gene save,
 * and when it was viewed. A wrong one can be removed, or replaced by viewing
 * the animal again (stabled pets, desktop only).
 *
 * Shown in the appearance view's stats drawer (`variant="drawer"`, values
 * folded) and in the pet editor (`variant="editor"`, values open, the
 * editor's own section heading).
 */
import { Camera, Check, CircleHelp, Eye, RefreshCw, Trash2 } from '@lucide/svelte';
import {
  deleteObservation,
  observationsFor,
  pairOnScreen,
  type StoredObservation,
} from '#lib/services/appearanceService.js';
import { refreshObserved, screenshotOnRecord, screenshotPet } from '#lib/stores/appearance.js';
import type { Pet } from '#lib/types/index.js';
import { groupSightings } from '#lib/utils/appearanceCapture.js';
import type { AnimalDescriptor } from '#lib/utils/appearanceLog.js';
import { isTauri } from '#lib/utils/environment.js';
import {
  COLOUR_SCALES,
  type ColourScale,
  colourSwatch,
  defaultColourScale,
  formatLookValue,
  groupLook,
  type LookValue,
} from '#lib/utils/lookGroups.js';

interface Props {
  pet: Pet;
  variant?: 'drawer' | 'editor';
}

const { pet, variant = 'drawer' }: Props = $props();

let looks = $state<StoredObservation[]>([]);
let loaded = $state(false);
let open = $state<Record<number, boolean>>({});
let confirmRemove = $state<number | null>(null);
let shotMessage = $state<{ ok: boolean; text: string } | null>(null);
let busy = $state(false);
let recording = $state(false);
let message = $state<{ ok: boolean; text: string } | null>(null);
let choices = $state<AnimalDescriptor[]>([]);
/** How colour channels are read for the swatches: a guess, switchable per look. */
let scales = $state<Record<number, ColourScale>>({});

function scaleOf(look: StoredObservation): ColourScale {
  return scales[look.id] ?? defaultColourScale(look.species);
}

const canRecord = $derived(isTauri() && pet.stabled && !pet.wild);

async function load(hash: string): Promise<void> {
  try {
    looks = await observationsFor(hash);
  } catch (err) {
    console.warn('appearance: could not read looks', err);
    looks = [];
  }
  loaded = true;
}

$effect(() => {
  void load(pet.content_hash);
});

function isOpen(id: number): boolean {
  return open[id] ?? variant === 'editor';
}

async function screenshot(): Promise<void> {
  busy = true;
  shotMessage = await screenshotPet(pet.id);
  busy = false;
}

/** One entry per distinct look: the same look seen again is not listed twice. */
const sightings = $derived(groupSightings(looks));

async function remove(ids: readonly number[]): Promise<void> {
  busy = true;
  try {
    for (const id of ids) await deleteObservation(id);
    confirmRemove = null;
    message = { ok: true, text: 'Look removed.' };
    await load(pet.content_hash);
    await refreshObserved();
  } finally {
    busy = false;
  }
}

async function record(chosenKey?: string): Promise<void> {
  busy = true;
  message = null;
  try {
    const hadLook = looks.length > 0;
    const result = await pairOnScreen(pet, chosenKey, true);
    // The animal is still on screen (after a "which one" answer it may not
    // be). No screenshot when pairing failed: retries would pile them up.
    if (!chosenKey && $screenshotOnRecord && result.kind !== 'error') shotMessage = await screenshotPet(pet.id);
    if (result.kind === 'stored') {
      choices = [];
      recording = false;
      message = { ok: true, text: hadLook ? 'Look replaced.' : 'Look recorded.' };
      await load(pet.content_hash);
      await refreshObserved();
    } else if (result.kind === 'choose') {
      choices = result.descriptors;
      message = { ok: false, text: 'More than one animal of this kind loaded in the last minute. Which is it?' };
    } else {
      message = { ok: false, text: result.reason };
    }
  } catch (err) {
    message = { ok: false, text: String(err) };
  } finally {
    busy = false;
  }
}

function when(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function choiceLabel(d: AnimalDescriptor): string {
  const keys = d.species === 'horse' ? ['coatcolorh', 'hashorn', 'scalebody'] : ['bodycolorh', 'wingcolorh'];
  const values = keys.filter((k) => k in d.params).map((k) => `${k} ${formatLookValue(d.params[k])}`);
  return [new Date(d.at).toLocaleTimeString(), d.breed, ...values].filter(Boolean).join(' · ');
}

const NUMBER_GROUPS: { key: 'scales' | 'deformities' | 'random' | 'other'; title: string }[] = [
  { key: 'scales', title: 'Scale' },
  { key: 'deformities', title: 'Deformity' },
  { key: 'other', title: 'Other' },
  { key: 'random', title: 'Random (rand_)' },
];
</script>

{#snippet numbers(values: LookValue[])}
  <div class="rl-nums">
    {#each values as v (v.key)}
      <div class="rl-num" title={v.key}>
        <span class="rl-num-label">{v.label}</span>
        <span class="rl-num-value">{formatLookValue(v.value)}</span>
      </div>
    {/each}
  </div>
{/snippet}

<section class="rl rl-{variant}" data-testid="recorded-look">
  {#if variant === 'drawer'}
    <h4 class="rl-title">Recorded look</h4>
  {/if}

  {#if loaded && looks.length === 0}
    <p class="rl-empty">
      <CircleHelp size={14} />
      No look recorded yet.
    </p>
  {/if}

  {#if sightings.length > 1}
    <p class="rl-meta" data-testid="recorded-look-conflict">
      These looks differ, so at most one is this animal's. Remove the wrong one.
    </p>
  {/if}

  {#each sightings as sighting (sighting.look.descriptor_key)}
    {@const look = sighting.look}
    {@const groups = groupLook(look.params)}
    <article class="rl-card" data-testid="recorded-look-entry">
      <header class="rl-head">
        <span class="rl-status" class:confirmed={sighting.confirmed}>
          {#if sighting.confirmed}<Check size={12} /> Confirmed{:else}<Eye size={12} /> Inferred{/if}
        </span>
        <span class="rl-meta">
          {#if sighting.ids.length > 1}
            seen {sighting.ids.length} times · last {when(sighting.lastSeen)}
          {:else}
            {look.source === 'save' ? 'from a gene save' : look.source === 'community' ? 'from the community' : 'seen on screen'} · {when(look.viewed_at)}
          {/if}
        </span>
        <span class="rl-actions">
          {#if confirmRemove === look.id}
            <span class="rl-meta">Remove?</span>
            <button type="button" class="rl-btn danger" disabled={busy} onclick={() => remove(sighting.ids)}>Yes</button>
            <button type="button" class="rl-btn" onclick={() => { confirmRemove = null; }}>No</button>
          {:else}
            <button
              type="button"
              class="rl-icon"
              title="Remove this look"
              aria-label="Remove this look"
              data-testid="recorded-look-remove"
              disabled={busy}
              onclick={() => { confirmRemove = look.id; }}
            ><Trash2 size={14} /></button>
          {/if}
        </span>
      </header>

      {#if isOpen(look.id)}
        <div class="rl-body">
          {#if groups.colours.length > 0}
            <div class="rl-group">
              <div class="rl-group-head">
                <span class="rl-group-title">Colour</span>
                {#if look.species === 'horse'}
                  <span class="rl-note">How these values become the colours seen in game is not known yet, so no swatches are shown.</span>
                {:else}
                <span class="rl-scale" title="The game's colour ranges are not known yet: pick the reading that matches the animal in game">
                  {#each COLOUR_SCALES as s (s.id)}
                    <button
                      type="button"
                      class:active={scaleOf(look) === s.id}
                      onclick={() => { scales = { ...scales, [look.id]: s.id }; }}
                    >{s.label}</button>
                  {/each}
                </span>
                {/if}
              </div>
              <div class="rl-colours">
                {#each groups.colours as c (c.key)}
                  {@const swatch = colourSwatch(c.channels, scaleOf(look))}
                  <div class="rl-colour" title={c.key}>
                    {#if look.species !== 'horse'}
                      <span class="rl-swatch" class:none={!swatch} style:background={swatch}></span>
                    {/if}
                    <span class="rl-num-label">{c.label}</span>
                    {#each c.channels as [ch, v] (ch)}
                      <span class="rl-chan"><i>{ch}</i>{formatLookValue(v)}</span>
                    {/each}
                  </div>
                {/each}
              </div>
            </div>
          {/if}

          {#if groups.flags.length > 0}
            <div class="rl-group">
              <span class="rl-group-title">Flags</span>
              <div class="rl-flags">
                {#each groups.flags as f (f.key)}
                  <span class="rl-flag" class:on={f.value !== 0} title="{f.key} = {f.value}">
                    {f.label}{f.value !== 0 && f.value !== 1 ? ` ${formatLookValue(f.value)}` : ''}
                  </span>
                {/each}
              </div>
            </div>
          {/if}

          {#each NUMBER_GROUPS as g (g.key)}
            {#if groups[g.key].length > 0}
              <div class="rl-group">
                <span class="rl-group-title">{g.title}</span>
                {@render numbers(groups[g.key])}
              </div>
            {/if}
          {/each}
        </div>
      {/if}

      <button
        type="button"
        class="rl-toggle"
        onclick={() => { open = { ...open, [look.id]: !isOpen(look.id) }; }}
      >{isOpen(look.id) ? 'Hide values' : `Show ${Object.keys(look.params).length} values`}</button>
    </article>
  {/each}

  {#if canRecord}
    {#if recording || looks.length === 0}
      <div class="rl-record">
        <p class="rl-meta">
          Open this animal in your stable so it is on screen, then within a minute press:
        </p>
        <div class="rl-row">
          <button
            type="button"
            class="btn btn-primary rl-record-btn"
            data-testid="recorded-look-record"
            disabled={busy}
            onclick={() => record()}
          >{busy ? 'Reading log…' : 'On screen now'}</button>
          <label class="rl-check">
            <input type="checkbox" bind:checked={$screenshotOnRecord} />
            Also screenshot the game
          </label>
          {#if looks.length > 0}
            <button type="button" class="btn btn-secondary rl-record-btn" onclick={() => { recording = false; choices = []; message = null; }}>Cancel</button>
          {/if}
        </div>
        {#each choices as d (d.key)}
          <div class="rl-row rl-choice">
            <span class="rl-meta">{choiceLabel(d)}</span>
            <button type="button" class="rl-btn" disabled={busy} onclick={() => record(d.key)}>This one</button>
          </div>
        {/each}
      </div>
    {:else}
      <div class="rl-row">
        <button type="button" class="rl-btn rl-rerecord" data-testid="recorded-look-rerecord" onclick={() => { recording = true; }}>
          <RefreshCw size={12} /> Record again
        </button>
        <button type="button" class="rl-btn" data-testid="recorded-look-screenshot" disabled={busy} onclick={screenshot}>
          <Camera size={12} /> Screenshot game
        </button>
      </div>
    {/if}
  {/if}

  {#if shotMessage}
    <p class="rl-msg" class:ok={shotMessage.ok} role="status">{shotMessage.text}</p>
  {/if}
  {#if message}
    <p class="rl-msg" class:ok={message.ok} role="status">{message.text}</p>
  {/if}
</section>

<style>
  .rl {
    font-size: 12px;
    color: var(--text-secondary);
  }

  .rl-drawer {
    padding-bottom: var(--space-lg);
    margin-bottom: var(--space-lg);
    border-bottom: 1px solid var(--border-primary);
  }

  .rl-title {
    margin: 0 0 var(--space-sm);
    font-size: 11px;
    font-weight: 600;
    color: var(--text-tertiary);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .rl-empty {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
    margin: 0 0 var(--space-sm);
    color: var(--text-tertiary);
  }

  .rl-card {
    border: 1px solid var(--border-primary);
    border-radius: 8px;
    background: var(--bg-primary);
    margin-bottom: var(--space-sm);
    overflow: hidden;
  }

  .rl-head {
    display: flex;
    align-items: center;
    gap: var(--space-sm);
    padding: var(--space-xs) var(--space-sm);
    background: var(--bg-secondary);
    border-bottom: 1px solid var(--border-primary);
  }

  .rl-status {
    display: inline-flex;
    align-items: center;
    gap: var(--space-3xs);
    padding: var(--space-3xs) var(--space-xs);
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-secondary);
    background: var(--bg-tertiary, var(--bg-primary));
    border: 1px solid var(--border-primary);
    white-space: nowrap;
  }

  .rl-status.confirmed {
    color: var(--success-text);
    border-color: var(--success-text);
  }

  .rl-meta {
    color: var(--text-tertiary);
    font-size: 11px;
  }

  .rl-head .rl-meta {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rl-actions {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2xs);
  }

  .rl-icon {
    display: inline-flex;
    padding: var(--space-2xs);
    border: none;
    border-radius: 4px;
    background: none;
    color: var(--text-tertiary);
    cursor: pointer;
  }

  .rl-icon:hover:not(:disabled) {
    color: var(--error-text);
    background: var(--bg-primary);
  }

  .rl-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2xs);
    padding: var(--space-3xs) var(--space-sm);
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    background: var(--bg-primary);
    color: var(--text-secondary);
    font-size: 11px;
    cursor: pointer;
  }

  .rl-btn:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--text-primary);
  }

  .rl-btn.danger {
    color: var(--error-text);
    border-color: var(--error-text);
  }

  .rl-body {
    display: flex;
    flex-direction: column;
    gap: var(--space-md);
    padding: var(--space-sm);
  }

  .rl-group {
    display: flex;
    flex-direction: column;
    gap: var(--space-2xs);
  }

  .rl-group-title {
    font-size: 10px;
    font-weight: 600;
    color: var(--text-muted, var(--text-tertiary));
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .rl-colours {
    display: flex;
    flex-direction: column;
    gap: var(--space-3xs);
  }

  .rl-colour {
    display: grid;
    grid-template-columns: 16px 56px repeat(3, minmax(0, 1fr));
    gap: var(--space-xs);
    align-items: baseline;
  }

  .rl-note {
    font-size: 11px;
    color: var(--text-secondary);
  }

  .rl-swatch {
    width: 16px;
    height: 16px;
    align-self: center;
    border-radius: 4px;
    border: 1px solid var(--border-primary);
  }

  .rl-swatch.none {
    background: repeating-linear-gradient(45deg, transparent 0 3px, var(--border-primary) 3px 4px);
  }

  .rl-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-sm);
  }

  .rl-scale {
    display: inline-flex;
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    overflow: hidden;
  }

  .rl-scale button {
    padding: 0 var(--space-xs);
    border: none;
    background: none;
    color: var(--text-tertiary);
    font-size: 10px;
    cursor: pointer;
  }

  .rl-scale button.active {
    background: var(--accent-soft);
    color: var(--text-primary);
  }

  .rl-chan {
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }

  .rl-chan i {
    margin-right: var(--space-3xs);
    font-style: normal;
    color: var(--text-tertiary);
  }

  .rl-flags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2xs);
  }

  .rl-flag {
    padding: var(--space-3xs) var(--space-xs);
    border-radius: 4px;
    border: 1px dashed var(--border-primary);
    color: var(--text-tertiary);
    font-size: 11px;
  }

  .rl-flag.on {
    border-style: solid;
    border-color: var(--accent);
    color: var(--text-primary);
    background: var(--accent-soft);
  }

  .rl-nums {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
    gap: var(--space-3xs) var(--space-md);
  }

  .rl-editor .rl-nums {
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  }

  .rl-num {
    display: flex;
    justify-content: space-between;
    gap: var(--space-xs);
    border-bottom: 1px dotted var(--border-primary);
  }

  .rl-num-label {
    color: var(--text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rl-num-value {
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }

  .rl-toggle {
    display: block;
    width: 100%;
    padding: var(--space-2xs);
    border: none;
    border-top: 1px solid var(--border-primary);
    background: none;
    color: var(--text-tertiary);
    font-size: 11px;
    cursor: pointer;
  }

  .rl-toggle:hover {
    color: var(--text-primary);
    background: var(--bg-secondary);
  }

  .rl-record {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
    padding: var(--space-sm);
    border: 1px dashed var(--border-primary);
    border-radius: 8px;
  }

  .rl-record .rl-meta {
    margin: 0;
  }

  .rl-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-sm);
  }

  .rl-record-btn {
    font-size: 12px;
  }

  .rl-check {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2xs);
    font-size: 11px;
    color: var(--text-secondary);
  }

  .rl-choice {
    justify-content: space-between;
  }

  .rl-msg {
    margin: var(--space-xs) 0 0;
    color: var(--error-text);
  }

  .rl-msg.ok {
    color: var(--success-text);
  }
</style>

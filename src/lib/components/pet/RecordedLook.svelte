<script lang="ts">
/**
 * The look recorded for one pet (design `appearance-study-v1.md` §1c): its
 * values, whether it was confirmed on screen or inferred from a gene save,
 * and when it was viewed. A wrong one can be removed, or replaced by viewing
 * the animal again (stabled pets, desktop only).
 */
import {
  deleteObservation,
  observationsFor,
  pairOnScreen,
  type StoredObservation,
} from '#lib/services/appearanceService.js';
import { refreshObserved } from '#lib/stores/appearance.js';
import type { Pet } from '#lib/types/index.js';
import type { AnimalDescriptor } from '#lib/utils/appearanceLog.js';
import { isTauri } from '#lib/utils/environment.js';

interface Props {
  pet: Pet;
}

const { pet }: Props = $props();

let looks = $state<StoredObservation[]>([]);
let loaded = $state(false);
let showValues = $state<Record<number, boolean>>({});
let confirmRemove = $state<number | null>(null);
let busy = $state(false);
let message = $state<{ ok: boolean; text: string } | null>(null);
let choices = $state<AnimalDescriptor[]>([]);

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

async function remove(id: number): Promise<void> {
  busy = true;
  try {
    await deleteObservation(id);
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
    const result = await pairOnScreen(pet, chosenKey, true);
    if (result.kind === 'stored') {
      choices = [];
      message = { ok: true, text: looks.length > 0 ? 'Look replaced.' : 'Look recorded.' };
      await load(pet.content_hash);
      await refreshObserved();
    } else if (result.kind === 'choose') {
      choices = result.descriptors;
      message = { ok: false, text: 'Several animals of this kind loaded in the last minute. Which one is it?' };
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
  return new Date(iso).toLocaleString();
}

function entries(params: Record<string, number>): [string, number][] {
  return Object.entries(params).sort(([a], [b]) => a.localeCompare(b));
}

function choiceLabel(d: AnimalDescriptor): string {
  const keys = d.species === 'horse' ? ['coatcolorh', 'hashorn', 'scalebody'] : ['bodycolorh', 'wingcolorh'];
  const values = keys.filter((k) => k in d.params).map((k) => `${k} ${d.params[k]}`);
  return [new Date(d.at).toLocaleTimeString(), d.breed, ...values].filter(Boolean).join(' · ');
}
</script>

<section class="rl" data-testid="recorded-look">
  <h4>Recorded look</h4>

  {#if loaded && looks.length === 0}
    <p class="rl-muted">No look recorded for this {pet.species === 'Horse' ? 'horse' : 'animal'}.</p>
  {/if}

  {#each looks as look (look.id)}
    <div class="rl-look" data-testid="recorded-look-entry">
      <div class="rl-row">
        <span class="rl-badge" class:rl-confirmed={look.status === 'confirmed'}>
          {look.status === 'confirmed' ? 'Confirmed on screen' : 'Inferred from gene save'}
        </span>
        <span class="rl-muted">{when(look.viewed_at)}{look.breed_code ? ` · ${look.breed_code}` : ''}</span>
      </div>
      <div class="rl-row">
        <button
          type="button"
          class="rl-link"
          onclick={() => { showValues = { ...showValues, [look.id]: !showValues[look.id] }; }}
        >{showValues[look.id] ? 'Hide' : 'Show'} {Object.keys(look.params).length} values</button>
        {#if confirmRemove === look.id}
          <span class="rl-muted">Remove this look?</span>
          <button type="button" class="btn btn-secondary rl-btn" disabled={busy} onclick={() => remove(look.id)}>Remove</button>
          <button type="button" class="btn btn-secondary rl-btn" onclick={() => { confirmRemove = null; }}>Cancel</button>
        {:else}
          <button
            type="button"
            class="btn btn-secondary rl-btn"
            data-testid="recorded-look-remove"
            disabled={busy}
            onclick={() => { confirmRemove = look.id; }}
          >Remove</button>
        {/if}
      </div>
      {#if showValues[look.id]}
        <dl class="rl-values">
          {#each entries(look.params) as [k, v] (k)}
            <dt>{k}</dt>
            <dd>{v}</dd>
          {/each}
        </dl>
      {/if}
    </div>
  {/each}

  {#if canRecord}
    <p class="rl-muted">
      To {looks.length > 0 ? 'replace it' : 'record it'}, open this animal in your stable, then within a minute:
    </p>
    <button
      type="button"
      class="btn btn-secondary rl-btn"
      data-testid="recorded-look-record"
      disabled={busy}
      onclick={() => record()}
    >{busy ? 'Reading log…' : 'On screen now'}</button>
    {#each choices as d (d.key)}
      <div class="rl-row rl-choice">
        <span class="rl-muted">{choiceLabel(d)}</span>
        <button type="button" class="btn btn-secondary rl-btn" disabled={busy} onclick={() => record(d.key)}>This one</button>
      </div>
    {/each}
  {/if}

  {#if message}
    <p class:rl-ok={message.ok} class:rl-error={!message.ok}>{message.text}</p>
  {/if}
</section>

<style>
  .rl {
    padding: var(--space-sm) 0 var(--space-lg);
    margin-bottom: var(--space-lg);
    border-bottom: 1px solid var(--border-primary);
    font-size: 12px;
  }

  .rl h4 {
    margin: 0 0 var(--space-xs);
    font-size: 13px;
    font-weight: 700;
    color: var(--text-primary);
  }

  .rl p {
    margin: var(--space-xs) 0;
  }

  .rl-muted {
    color: var(--text-tertiary);
  }

  .rl-ok {
    color: var(--success-text);
  }

  .rl-error {
    color: var(--error-text);
  }

  .rl-look {
    padding: var(--space-xs) 0;
  }

  .rl-row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-sm);
    align-items: center;
    margin-bottom: var(--space-2xs);
  }

  .rl-badge {
    padding: 0 var(--space-xs);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-sm);
    color: var(--text-secondary);
  }

  .rl-confirmed {
    color: var(--success-text);
    border-color: var(--success-text);
  }

  .rl-link {
    padding: 0;
    border: none;
    background: none;
    color: var(--text-secondary);
    text-decoration: underline;
    cursor: pointer;
    font-size: 12px;
  }

  .rl-btn {
    font-size: 12px;
  }

  .rl-choice {
    padding-left: var(--space-lg);
  }

  .rl-values {
    display: grid;
    grid-template-columns: max-content max-content;
    column-gap: var(--space-lg);
    margin: var(--space-xs) 0 0;
    max-height: 240px;
    overflow-y: auto;
    font-family: var(--font-mono, monospace);
    font-size: 11px;
  }

  .rl-values dt {
    color: var(--text-secondary);
  }

  .rl-values dd {
    margin: 0;
    color: var(--text-primary);
  }
</style>

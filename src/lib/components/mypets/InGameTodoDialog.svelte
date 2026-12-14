<script lang="ts">
/**
 * "To do in game" — the stabled animals that need the player in the game
 * (design `appearance-study-v1.md` §1c). Only stabled ones: the player
 * cannot view any other.
 *
 * - Look not recorded: view the animal in the stable, then press "On screen
 *   now". The app pairs it with the look the game logged in the last minute.
 *   When several looks qualify (another player's animal loaded too), the
 *   player picks theirs.
 * - Attributes missing: no readings parsed from the name or entered by hand;
 *   open the pet to enter them.
 */
import { canRecordLooks, pairOnScreen } from '#lib/services/appearanceService.js';
import { observed, refreshObserved, screenshotOnRecord, screenshotPet } from '#lib/stores/appearance.js';
import { pets } from '#lib/stores/pets.js';
import { uiActions } from '#lib/stores/ui.js';
import type { Pet } from '#lib/types/index.js';
import { needsAppearance, needsAttributes } from '#lib/utils/appearanceCapture.js';
import type { AnimalDescriptor } from '#lib/utils/appearanceLog.js';
import { focusTrap } from '#lib/utils/focusTrap.js';
import { getSpeciesEmoji } from '#lib/utils/species.js';

interface Props {
  onClose: () => void;
}

const { onClose }: Props = $props();

// Looks need the game's logs, which are read on Windows only for now.
const lookQueue = $derived(canRecordLooks() ? needsAppearance($pets, $observed) : []);
const attrQueue = $derived(needsAttributes($pets));

let busyId = $state<number | null>(null);
/** Per pet: the last outcome to show beside it. */
let outcome = $state<Record<number, { ok: boolean; text: string }>>({});
/** Per pet: the looks to choose between, when more than one qualified. */
let choices = $state<Record<number, AnimalDescriptor[]>>({});

async function onScreen(pet: Pet, chosenKey?: string): Promise<void> {
  busyId = pet.id;
  try {
    const result = await pairOnScreen(pet, chosenKey);
    // The animal is still on screen (after a "which one" answer it may not
    // be). No screenshot when pairing failed: retries would pile them up.
    const shot = !chosenKey && $screenshotOnRecord && result.kind !== 'error' ? await screenshotPet(pet.id) : null;
    if (result.kind === 'stored') {
      const text = shot ? `Look recorded. ${shot.text}` : 'Look recorded.';
      outcome = { ...outcome, [pet.id]: { ok: !shot || shot.ok, text } };
      choices = { ...choices, [pet.id]: [] };
      await refreshObserved();
    } else if (result.kind === 'choose') {
      choices = { ...choices, [pet.id]: result.descriptors };
      outcome = {
        ...outcome,
        [pet.id]: { ok: false, text: 'Several animals of this kind loaded in the last minute. Which one is it?' },
      };
    } else {
      outcome = { ...outcome, [pet.id]: { ok: false, text: result.reason } };
    }
  } catch (err) {
    outcome = { ...outcome, [pet.id]: { ok: false, text: String(err) } };
  } finally {
    busyId = null;
  }
}

/** A few values that tell two looks apart at a glance. */
function summary(d: AnimalDescriptor): string {
  const keys =
    d.species === 'horse' ? ['coatcolorh', 'hashorn', 'scalebody'] : ['bodycolorh', 'wingcolorh', 'scalelookup'];
  const time = new Date(d.at).toLocaleTimeString();
  return `${time}${d.breed ? ` · ${d.breed}` : ''} · ${keys
    .filter((k) => k in d.params)
    .map((k) => `${k} ${d.params[k]}`)
    .join(', ')}`;
}

function openPet(pet: Pet): void {
  onClose();
  uiActions.openEditor(pet);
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
    class="dialog ingame-dialog"
    role="dialog"
    aria-label="To do in game"
    aria-modal="true"
    tabindex="-1"
    use:focusTrap
    data-testid="ingame-todo-dialog"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => {
      if (e.key === 'Escape') onClose();
    }}
  >
    <div class="dialog-header">
      <h3>To do in game</h3>
      <button type="button" class="close-btn" aria-label="Close" onclick={onClose}>✕</button>
    </div>

    <div class="dialog-body">
      <section class="ig-section" data-testid="ingame-looks">
        <h4>Look not recorded ({lookQueue.length})</h4>
        <p class="ig-muted">
          Open the animal in your stable so it is on screen, then press <b>On screen now</b> within a minute.
        </p>
        <label class="ig-check">
          <input type="checkbox" bind:checked={$screenshotOnRecord} />
          Also screenshot the game into the pet's gallery
        </label>
        {#if lookQueue.length === 0}
          <p class="ig-muted">Every stabled horse, bee and wasp has a recorded look.</p>
        {:else}
          <ul class="ig-list">
            {#each lookQueue as pet, i (pet.id)}
              <li class="ig-item" class:ig-next={i === 0}>
                <div class="ig-row">
                  <span class="ig-name">{getSpeciesEmoji(pet.species)} {pet.name}</span>
                  <span class="ig-muted">{pet.breed}</span>
                  <button
                    type="button"
                    class="btn btn-secondary ig-btn"
                    data-testid="ingame-on-screen"
                    disabled={busyId !== null}
                    onclick={() => onScreen(pet)}
                  >{busyId === pet.id ? 'Reading log…' : 'On screen now'}</button>
                </div>
                {#if outcome[pet.id]}
                  <p class:ig-ok={outcome[pet.id].ok} class:ig-error={!outcome[pet.id].ok}>{outcome[pet.id].text}</p>
                {/if}
                {#each choices[pet.id] ?? [] as d (d.key)}
                  <div class="ig-row ig-choice">
                    <span class="ig-muted">{summary(d)}</span>
                    <button
                      type="button"
                      class="btn btn-secondary ig-btn"
                      disabled={busyId !== null}
                      onclick={() => onScreen(pet, d.key)}
                    >This one</button>
                  </div>
                {/each}
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="ig-section" data-testid="ingame-attributes">
        <h4>Attributes missing ({attrQueue.length})</h4>
        <p class="ig-muted">No values from the name or entered by hand. Read them in game, then enter them on the pet.</p>
        {#if attrQueue.length === 0}
          <p class="ig-muted">Every stabled animal has its attributes.</p>
        {:else}
          <ul class="ig-list">
            {#each attrQueue as pet (pet.id)}
              <li class="ig-item">
                <div class="ig-row">
                  <span class="ig-name">{getSpeciesEmoji(pet.species)} {pet.name}</span>
                  <span class="ig-muted">{pet.breed}</span>
                  <button type="button" class="btn btn-secondary ig-btn" onclick={() => openPet(pet)}>Enter values</button>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </div>

    <div class="dialog-footer">
      <button type="button" class="btn btn-secondary" onclick={onClose}>Close</button>
    </div>
  </div>
</div>

<style>
  .ingame-dialog {
    max-width: 620px;
  }

  .ig-section + .ig-section {
    margin-top: var(--space-xl);
    padding-top: var(--space-lg);
    border-top: 1px solid var(--border-primary);
  }

  .ig-section h4 {
    margin: 0 0 var(--space-xs);
    font-size: 13px;
    font-weight: 700;
    color: var(--text-primary);
  }

  .ig-section p {
    margin: 0 0 var(--space-sm);
    font-size: 13px;
  }

  .ig-check {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
    margin-bottom: var(--space-sm);
    font-size: 12px;
    color: var(--text-secondary);
  }

  .ig-muted {
    color: var(--text-tertiary);
  }

  .ig-ok {
    color: var(--success-text, var(--text-secondary));
  }

  .ig-error {
    color: var(--error-text);
  }

  .ig-list {
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 260px;
    overflow-y: auto;
  }

  .ig-item {
    padding: var(--space-xs) 0;
    border-bottom: 1px solid var(--border-primary);
  }

  .ig-next .ig-name {
    font-weight: 700;
  }

  .ig-row {
    display: flex;
    gap: var(--space-sm);
    align-items: center;
    font-size: 13px;
  }

  .ig-name {
    flex: 1;
    color: var(--text-primary);
  }

  .ig-choice {
    padding-left: var(--space-lg);
  }

  .ig-btn {
    font-size: 12px;
  }
</style>

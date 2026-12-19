<script lang="ts" module>
/** Global-shortcut register/unregister calls, run one after another across dialog instances. */
const shortcutQueue: { tail: Promise<void> } = { tail: Promise.resolve() };
</script>

<script lang="ts">
/**
 * Read stable — walk the game's stable and let the app read each animal
 * (design `appearance-study-v1.md` §1c). With the dialog open, Ctrl+Shift+G
 * works while the game has focus: select an animal in View Stable, press it,
 * select the next. Each read records the look, saves a portrait, fills or
 * checks the attributes, and keeps the parents. See stableReadService.
 */
import { onDestroy, onMount } from 'svelte';
import {
  applyChoice,
  applyGeneticsChoice,
  importFromScreen,
  readStable,
  type StableRead,
  screenCharacter,
} from '#lib/services/stableReadService.js';
import { refreshMutations, refreshObserved, screenshotOnRecord } from '#lib/stores/appearance.js';
import { appState, pets } from '#lib/stores/pets.js';
import { focusTrap } from '#lib/utils/focusTrap.js';
import type { Pet } from '#lib/types/index.js';
import { genderInName } from '#lib/utils/stablePanel.js';
import { capitalize } from '#lib/utils/string.js';

interface Props {
  onClose: () => void;
}

const { onClose }: Props = $props();

// Control on every platform, so the key named in the dialog is the one
// registered (and macOS's Cmd+Shift+G stays free).
const SHORTCUT = 'Control+Shift+G';

interface Entry {
  id: number;
  at: Date;
  read?: StableRead;
  error?: string;
  applied?: boolean;
  /** "Use game breed" was pressed. */
  breedApplied?: boolean;
  /** Name typed for "Add from screen", prefilled from what was read. */
  addName?: string;
  /** Owning character for "Add from screen", prefilled from Player.log or the last import. */
  addCharacter?: string;
  added?: { ok: boolean; text: string };
}

let entries = $state<Entry[]>([]);
let busy = $state(false);
let shortcutError = $state<string | null>(null);
let nextId = 0;

async function readNow(): Promise<void> {
  if (busy) return;
  busy = true;
  const id = nextId++;
  try {
    const result = await readStable($pets, { portrait: $screenshotOnRecord });
    const importable = result.ok && result.read.genetics?.kind === 'unmatched' && result.read.genetics.importable;
    const entry: Entry = result.ok
      ? {
          id,
          at: new Date(),
          read: result.read,
          addName:
            result.read.fields.name ?? (result.read.genetics?.kind === 'unmatched' ? result.read.genetics.name : ''),
          addCharacter: importable ? await screenCharacter() : '',
        }
      : { id, at: new Date(), error: result.reason };
    entries = [entry, ...entries].slice(0, 30);
    await afterRead(result.ok ? result.read : null);
  } catch (err) {
    entries = [{ id, at: new Date(), error: String(err) }, ...entries];
  } finally {
    busy = false;
  }
}

async function afterRead(read: StableRead | null): Promise<void> {
  await refreshObserved();
  await refreshMutations();
  // With auto-share on, publish this pet with what was just read (look,
  // mutations, parents). A pet with real attributes may be shared for the
  // first time; others only get a correction (see autoShareReadPet). In the
  // background; it never fails the read.
  if (read?.pet) {
    const petId = read.pet.id;
    void import('#lib/services/autoShare.js')
      .then((m) => m.autoShareReadPet(petId))
      .catch((err) => console.warn('auto-share after a stable read failed:', err));
  }
}

/** The user said which pet the panel (and the Genetics window beside it) shows. */
async function choose(entry: Entry, pet: Pet): Promise<void> {
  if (!entry.read || busy) return;
  busy = true;
  try {
    const read = await applyChoice(entry.read, pet, { portrait: $screenshotOnRecord });
    entries = entries.map((e) => (e.id === entry.id ? { ...e, read } : e));
    await afterRead(read);
  } catch (err) {
    entries = entries.map((e) => (e.id === entry.id ? { ...e, error: String(err) } : e));
  } finally {
    busy = false;
  }
}

/** The user said which pet a Genetics window showing another animal is. */
async function chooseGenetics(entry: Entry, pet: Pet): Promise<void> {
  if (!entry.read || busy) return;
  busy = true;
  try {
    const read = await applyGeneticsChoice(entry.read, pet);
    entries = entries.map((e) => (e.id === entry.id ? { ...e, read } : e));
    await refreshMutations();
  } catch (err) {
    entries = entries.map((e) => (e.id === entry.id ? { ...e, error: String(err) } : e));
  } finally {
    busy = false;
  }
}

/** What tells one candidate from another on the pick list. */
function describe(pet: Pet): string {
  const parts = [genderInName(pet.name), pet.breed, pet.stabled ? 'stabled' : null].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

/** The Genetics window's reading of the name, when it differs from the panel's. */
function otherReading(read: StableRead): string | null {
  const g = read.capture.genetics;
  if (!g || !read.sameAnimal || !read.fields.name) return null;
  return g.name.replace(/\s+/g, ' ') !== read.fields.name.replace(/\s+/g, ' ') ? g.name : null;
}

/** The name has characters screen reading mixes up (5/S, 1/I/l, 0/O). */
function hasLookalikes(name: string | undefined): boolean {
  return !!name && /[5S1Il|0O]/.test(name);
}

async function addFromScreen(entry: Entry): Promise<void> {
  const g = entry.read?.genetics;
  if (g?.kind !== 'unmatched' || !g.importable) return;
  // The panel's gender and breed are this animal's only when the panel and
  // the Genetics window show the same one.
  const same = !!entry.read?.sameAnimal;
  const added = await importFromScreen(
    g.importable,
    entry.addName ?? '',
    entry.addCharacter ?? '',
    same ? (entry.read?.gender ?? null) : null,
    same ? (entry.read?.fields.breed ?? null) : null,
  );
  entries = entries.map((e) => (e.id === entry.id ? { ...e, added } : e));
  if (added.ok) await refreshMutations();
}

async function useGameBreed(entry: Entry): Promise<void> {
  const read = entry.read;
  if (!read?.pet || !read.breedDiffers) return;
  await appState.updatePet(read.pet.id, { breed: read.breedDiffers.game });
  entries = entries.map((e) => (e.id === entry.id ? { ...e, breedApplied: true } : e));
}

async function useGameValues(entry: Entry): Promise<void> {
  const read = entry.read;
  if (!read?.pet) return;
  const values = Object.fromEntries(Object.entries(read.fields.attributes).map(([k, a]) => [k, a.value]));
  await appState.updatePet(read.pet.id, { attributes: values });
  entries = entries.map((e) => (e.id === entry.id ? { ...e, applied: true } : e));
}

// Registration and release are chained so they run in order: a dialog
// closed before `register` finished must still release the shortcut, and a
// quick reopen must not have its new registration removed by the old
// dialog's release. Module-level, so it spans dialog instances.
let destroyed = false;

onMount(() => {
  shortcutQueue.tail = shortcutQueue.tail.then(async () => {
    if (destroyed) return;
    try {
      const { register } = await import('@tauri-apps/plugin-global-shortcut');
      await register(SHORTCUT, (event) => {
        if (event.state === 'Pressed' && !destroyed) void readNow();
      });
    } catch (err) {
      shortcutError = `The Ctrl+Shift+G shortcut is unavailable (${String(err)}). Use Read now instead.`;
    }
  });
});

onDestroy(() => {
  destroyed = true;
  shortcutQueue.tail = shortcutQueue.tail.then(async () => {
    try {
      const { unregister } = await import('@tauri-apps/plugin-global-shortcut');
      await unregister(SHORTCUT);
    } catch {
      // Not registered.
    }
  });
});

function lookText(read: StableRead): { ok: boolean; text: string } | null {
  const l = read.look;
  if (!l) return null;
  if (l.kind === 'stored') return { ok: true, text: 'Look recorded' };
  if (l.kind === 'choose') return { ok: false, text: 'Several animals loaded: record its look from the pet page' };
  return { ok: false, text: l.reason };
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
    class="dialog rs-dialog"
    role="dialog"
    aria-label="Read stable"
    aria-modal="true"
    tabindex="-1"
    use:focusTrap
    data-testid="read-stable-dialog"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => {
      if (e.key === 'Escape') onClose();
    }}
  >
    <div class="dialog-header">
      <h3>Read stable</h3>
      <button type="button" class="close-btn" aria-label="Close" onclick={onClose}>✕</button>
    </div>

    <div class="dialog-body">
      <ol class="rs-steps">
        <li>In game, open <b>View Stable</b> and select an animal.</li>
        <li>Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>G</kbd> (works while the game is in front), then select the next one.</li>
        <li>Optional: open its <b>Genes</b> window beside the panel to also record mutated genes (drawn red in game).</li>
      </ol>
      <p class="rs-muted">
        Each read records the animal's look, fills its attributes if it has none (or shows where they differ), and keeps
        its parents. Keep this dialog open while you go.
      </p>
      {#if shortcutError}
        <p class="rs-bad">{shortcutError}</p>
      {/if}
      <div class="rs-row">
        <button type="button" class="btn btn-primary" data-testid="read-stable-now" disabled={busy} onclick={readNow}>
          {busy ? 'Reading…' : 'Read now'}
        </button>
        <label class="rs-check">
          <input type="checkbox" bind:checked={$screenshotOnRecord} />
          Save the portrait to the pet's gallery
        </label>
      </div>

      <ul class="rs-list">
        {#each entries as entry (entry.id)}
          <li class="rs-card" data-testid="read-stable-entry">
            <div class="rs-head">
              <span class="rs-name">
                {#if entry.read?.pet}
                  {entry.read.pet.name}
                {:else if entry.read && entry.read.choices.length > 0}
                  Which animal is “{entry.read.fields.name}”?
                {:else if entry.read?.genetics?.kind === 'choose'}
                  Which animal is “{entry.read.genetics.name}”?
                {:else if entry.read && entry.read.breedConflict.length > 0}
                  Is “{entry.read.fields.name}” one of your animals?
                {:else if entry.read}
                  No pet named “{entry.read.fields.name ?? (entry.read.genetics?.kind === 'unmatched' ? entry.read.genetics.name : '?')}”
                {:else}
                  Could not read
                {/if}
              </span>
              <span class="rs-muted">{entry.at.toLocaleTimeString()}</span>
            </div>

            {#if entry.error}
              <p class="rs-bad">{entry.error}</p>
            {:else if entry.read}
              {@const read = entry.read}
              {@const gridProblems = read.genetics?.kind === 'partial' || read.genetics?.kind === 'unmatched' ? read.genetics.problems : []}
              {#if read.panelProblems.length > 0 || gridProblems.length > 0}
                <div class="rs-warn" role="alert" data-testid="read-stable-warning">
                  <b>Part of the screen could not be read.</b>
                  {#if read.panelProblems.length > 0}
                    <span>Stable panel: {read.panelProblems.join('; ')}. Attributes were not filled.</span>
                  {/if}
                  {#if gridProblems.length > 0}
                    <span>Genetics window: {gridProblems.join('; ')}. Mutations were not saved{read.pet ? '' : ' and the animal cannot be added from it'}.</span>
                  {/if}
                  <span class="rs-muted">Make sure the whole panel and grid are on screen with nothing over them (enlarge or move the windows), then read again.</span>
                </div>
              {/if}
              {#if !read.pet && read.choices.length > 0}
                <p class="rs-muted">
                  More than one of your animals fits what was read, and nothing on screen tells them apart. Pick the one
                  shown in game:
                </p>
                <div class="rs-choices" data-testid="read-stable-choices">
                  {#each read.choices as c (c.id)}
                    <button type="button" class="rs-btn" disabled={busy} onclick={() => choose(entry, c)}>{c.name}{describe(c)}</button>
                  {/each}
                </div>
              {:else if !read.pet && read.genetics?.kind === 'choose'}
                <p class="rs-muted">More than one of your animals fits the Genetics window. Pick the one shown in game:</p>
                <div class="rs-choices">
                  {#each read.genetics.pets as c (c.id)}
                    <button type="button" class="rs-btn" disabled={busy} onclick={() => chooseGenetics(entry, c)}>{c.name}{describe(c)}</button>
                  {/each}
                </div>
              {:else if !read.pet}
                {#if read.breedConflict.length > 0}
                  <p class="rs-muted" data-testid="read-stable-breed-conflict">
                    The game shows a {read.fields.breed ?? 'different breed'}, but your animal{read.breedConflict.length > 1 ? 's' : ''}
                    with this name {read.breedConflict.length > 1 ? 'have' : 'has'} another breed saved. If it is the same
                    animal, pick it (its breed can then be corrected); otherwise it is a different animal.
                  </p>
                  <div class="rs-choices">
                    {#each read.breedConflict as c (c.id)}
                      <button type="button" class="rs-btn" disabled={busy} onclick={() => choose(entry, c)}>{c.name}{describe(c)}</button>
                    {/each}
                  </div>
                {/if}
                {#if read.genetics?.kind === 'unmatched' && read.genetics.importable}
                  {#if entry.added?.ok}
                    <p class="rs-ok-inline">{entry.added.text} Read it again to record its look and portrait.</p>
                  {:else}
                    <p class="rs-muted">
                      Its genes were read from the Genetics window ({read.genetics.importable.species === 'horse' ? 'horse' : 'bee/wasp'},
                      {read.genetics.importable.mutated.length > 0 ? `mutated ${read.genetics.importable.mutated.join(', ')}` : 'no mutations'}).
                      Check the animal's name and its owner's character name match the game exactly (they go into its gene
                      file, so a gene file saved later is recognised as the same animal), then add it.
                    </p>
                    <div class="rs-add">
                      <input type="text" aria-label="Animal name" placeholder="Animal name" bind:value={entry.addName} />
                      <input type="text" aria-label="Character" placeholder="Character" bind:value={entry.addCharacter} />
                      <button type="button" class="rs-btn" data-testid="read-stable-add" onclick={() => addFromScreen(entry)}>Add from screen</button>
                    </div>
                    {#if otherReading(read)}
                      {@const other = otherReading(read) ?? ''}
                      <p class="rs-muted rs-hint">
                        The Genetics window reads the name as “{other}”.
                        {#if entry.addName !== other}
                          <button type="button" class="rs-btn" onclick={() => { entry.addName = other; }}>Use that</button>
                        {/if}
                      </p>
                    {/if}
                    {#if hasLookalikes(entry.addName)}
                      <p class="rs-muted rs-hint">Screen reading can mix up 5 and S, 1, I and l, 0 and O: check those against the game.</p>
                    {/if}
                    {#if entry.added}
                      <p class="rs-bad">{entry.added.text}</p>
                    {/if}
                  {/if}
                {:else if read.genetics?.kind === 'unmatched'}
                  <p class="rs-muted">Read it again once the whole Genetics grid is visible, or save its gene file in game.</p>
                {:else}
                  <p class="rs-muted">Open its Genes window beside the panel and read again to add it from the screen, or save its gene file in game.</p>
                {/if}
              {:else}
                <ul class="rs-facts">
                  {#if lookText(read)}
                    {@const look = lookText(read)}
                    <li class:ok={look?.ok} class:bad={!look?.ok}>{look?.text}</li>
                  {/if}
                  {#if read.portrait}
                    <li class:ok={read.portrait.ok} class:bad={!read.portrait.ok}>{read.portrait.text}</li>
                  {/if}
                  {#if read.breedFilled}
                    <li class="ok">Breed set to {read.breedFilled} from the game</li>
                  {:else if read.breedDiffers}
                    <li class="bad">
                      {#if read.breedDiffers.app}
                        Breed differs: app {read.breedDiffers.app}, game {read.breedDiffers.game}
                      {:else}
                        No breed saved; the game shows {read.breedDiffers.game}
                      {/if}
                      {#if entry.breedApplied}
                        <span class="rs-ok-inline">Updated.</span>
                      {:else}
                        <button type="button" class="rs-btn" onclick={() => useGameBreed(entry)}>Use game breed</button>
                      {/if}
                    </li>
                  {/if}
                  {#if read.attributes.kind === 'filled'}
                    <li class="ok">
                      Attributes filled from the game{#if read.attributes.capped.length > 0}<span class="rs-muted">
                          ({read.attributes.capped.map(capitalize).join(', ')} shown as 100+ in game, saved as 100: edit if you know the exact value)</span
                        >{/if}
                    </li>
                  {:else if read.attributes.kind === 'match'}
                    <li class="ok">Attributes match the game</li>
                  {:else if read.attributes.kind === 'differ'}
                    <li class="bad">
                      Attributes differ:
                      {#each read.attributes.differences as d (d.attribute)}
                        <span class="rs-diff">{capitalize(d.attribute)} app {d.app ?? '—'}, game {d.game.value}{d.game.capped ? '+' : ''}</span>
                      {/each}
                      {#if entry.applied}
                        <span class="rs-ok-inline">Updated.</span>
                      {:else}
                        <button type="button" class="rs-btn" onclick={() => useGameValues(entry)}>Use game values</button>
                      {/if}
                    </li>
                  {/if}
                  {#if read.fields.father || read.fields.mother}
                    <li class="rs-parents">
                      Parents: {read.fields.father ?? '?'}{read.father ? ' ✓' : ''} × {read.fields.mother ?? '?'}{read.mother ? ' ✓' : ''}
                    </li>
                  {/if}
                  {#if read.genetics?.kind === 'stored'}
                    {#if read.genetics.pet.id !== read.pet.id}
                      <li class="bad">Genetics window shows {read.genetics.pet.name}, not this animal: mutations saved for {read.genetics.pet.name}</li>
                    {:else if read.genetics.mutated.length > 0}
                      <li class="rs-mutated">Mutated genes: {read.genetics.mutated.join(', ')}</li>
                    {:else}
                      <li class="ok">No mutated genes</li>
                    {/if}
                    {#if read.genetics.sameAsFile === false}
                      <li class="bad">The Genetics window does not match this pet's imported genes: check it is the same animal</li>
                    {/if}
                  {:else if read.genetics?.kind === 'partial'}
                    <li class="bad">Mutations not saved (see above)</li>
                  {:else if read.genetics?.kind === 'unmatched'}
                    <li class="bad">Genetics window shows “{read.genetics.name}”, which matches no pet</li>
                  {:else if read.genetics?.kind === 'choose'}
                    <li class="bad">
                      Genetics window shows “{read.genetics.name}”: which animal is it?
                      {#each read.genetics.pets as c (c.id)}
                        <button type="button" class="rs-btn" disabled={busy} onclick={() => chooseGenetics(entry, c)}>{c.name}{describe(c)}</button>
                      {/each}
                    </li>
                  {/if}
                </ul>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>
    </div>

    <div class="dialog-footer">
      <button type="button" class="btn btn-secondary" onclick={onClose}>Close</button>
    </div>
  </div>
</div>

<style>
  .rs-dialog {
    max-width: 620px;
  }

  .rs-steps {
    margin: 0 0 var(--space-sm);
    padding-left: var(--space-xl);
    font-size: 13px;
    color: var(--text-primary);
  }

  .rs-steps li + li {
    margin-top: var(--space-2xs);
  }

  kbd {
    padding: 0 var(--space-2xs);
    border: 1px solid var(--border-primary);
    border-radius: 4px;
    font-size: 11px;
    background: var(--bg-secondary);
  }

  .rs-muted {
    margin: 0 0 var(--space-sm);
    font-size: 12px;
    color: var(--text-tertiary);
  }

  .rs-bad,
  .rs-facts .bad {
    color: var(--error-text);
  }

  .rs-facts .ok,
  .rs-ok-inline {
    color: var(--success-text);
  }

  .rs-row {
    display: flex;
    align-items: center;
    gap: var(--space-lg);
    margin-bottom: var(--space-lg);
  }

  .rs-check {
    display: inline-flex;
    align-items: center;
    gap: var(--space-xs);
    font-size: 12px;
    color: var(--text-secondary);
  }

  .rs-list {
    margin: 0;
    padding: 0;
    list-style: none;
    max-height: 360px;
    overflow-y: auto;
  }

  .rs-card {
    padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--border-primary);
    border-radius: 8px;
    margin-bottom: var(--space-sm);
    background: var(--bg-primary);
  }

  .rs-card:first-child {
    border-color: var(--accent);
  }

  .rs-head {
    display: flex;
    justify-content: space-between;
    gap: var(--space-sm);
    margin-bottom: var(--space-2xs);
  }

  .rs-name {
    font-weight: 600;
    font-size: 13px;
    color: var(--text-primary);
  }

  .rs-facts {
    margin: 0;
    padding-left: var(--space-xl);
    font-size: 12px;
    color: var(--text-secondary);
  }

  .rs-facts li + li {
    margin-top: var(--space-3xs);
  }

  .rs-diff {
    margin-left: var(--space-xs);
    white-space: nowrap;
  }

  .rs-btn {
    margin-left: var(--space-xs);
    padding: 0 var(--space-xs);
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    background: var(--bg-primary);
    color: var(--text-secondary);
    font-size: 11px;
    cursor: pointer;
  }

  .rs-mutated {
    color: var(--error-text);
    font-weight: 600;
  }

  .rs-warn {
    display: flex;
    flex-direction: column;
    gap: var(--space-3xs);
    margin-bottom: var(--space-xs);
    padding: var(--space-xs) var(--space-sm);
    border-radius: 6px;
    background: var(--warning-bg);
    color: var(--warning-text);
    font-size: 12px;
  }

  .rs-warn .rs-muted {
    margin: 0;
  }

  .rs-add {
    display: flex;
    gap: var(--space-xs);
    align-items: center;
  }

  .rs-add input {
    flex: 1;
    min-width: 0;
    padding: var(--space-3xs) var(--space-xs);
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    background: var(--bg-primary);
    color: var(--text-primary);
    font-size: 12px;
  }

  .rs-choices {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-xs);
  }

  .rs-choices .rs-btn {
    margin-left: 0;
    padding: var(--space-3xs) var(--space-sm);
    font-size: 12px;
  }

  .rs-hint {
    margin: var(--space-2xs) 0 0;
  }

  .rs-parents {
    color: var(--text-secondary);
  }
</style>

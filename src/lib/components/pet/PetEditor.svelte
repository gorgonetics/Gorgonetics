<script lang="ts">
import { FlaskConicalOff, House, PawPrint, Star } from '@lucide/svelte';
import { untrack } from 'svelte';
import DetailOverlay from '#lib/components/shared/DetailOverlay.svelte';
import { getAllAttributeDisplayInfo, getAllAttributeNames } from '#lib/services/configService.js';
import { mutations } from '#lib/stores/appearance.js';
import { allTags as allTagsStore, appState } from '#lib/stores/pets.js';
import type { AttributeInfo, Gender, Pet } from '#lib/types/index.js';
import { HORSE_BREEDS } from '#lib/types/index.js';
import { appearanceSpecies } from '#lib/utils/appearanceCapture.js';
import { focusTrap } from '#lib/utils/focusTrap.js';
import { updatesFromName } from '#lib/utils/nameAttributes.js';
import { computePetChanges } from '#lib/utils/petChanges.js';
import RecordedLook from './RecordedLook.svelte';
import TagInput from './TagInput.svelte';

interface Props {
  pet: Pet;
  onClose?: () => void;
  onSave?: (petId: number) => void;
}

const ALL_ATTRIBUTES: AttributeInfo[] = getAllAttributeDisplayInfo();

let { pet, onClose, onSave }: Props = $props();

const BREED_OPTIONS: Record<string, string[]> = {
  BeeWasp: ['Bee', 'Wasp'],
  Horse: Object.keys(HORSE_BREEDS),
  default: ['Mixed'],
};

const getBreedOptions = (species: string): string[] => BREED_OPTIONS[species] ?? BREED_OPTIONS.default;
const breedOptions: string[] = $derived(getBreedOptions(pet.species));

function initEditState(p: Pet): { name: string; gender: Gender; breed: string; attributes: Record<string, number> } {
  const opts = getBreedOptions(p.species);
  return {
    name: p.name || '',
    gender: (p.gender || 'Male') as Gender,
    // An unknown/unset breed maps to '' (the explicit "Not set" option) so
    // opening and saving the editor can't silently assign the first option.
    breed: opts.includes(p.breed) ? p.breed : '',
    attributes: Object.fromEntries(
      ALL_ATTRIBUTES.map((attr) => [
        attr.key.toLowerCase(),
        ((p as unknown as Record<string, unknown>)[attr.key.toLowerCase()] as number) ?? 50,
      ]),
    ),
  };
}

const initial = untrack(() => initEditState(pet));
let editName: string = $state(initial.name);
let editGender: Gender = $state(initial.gender);
let editBreed: string = $state(initial.breed);
const editAttributes: Record<string, number> = $state(initial.attributes);
let editTags: string[] = $state(untrack(() => [...(pet.tags ?? [])]));
let editStarred: boolean = $state(untrack(() => !!pet.starred));
let editStabled: boolean = $state(untrack(() => !!pet.stabled));
let editIsPetQuality: boolean = $state(untrack(() => !!pet.is_pet_quality));
let editUseForStudies: boolean = $state(untrack(() => pet.use_for_studies !== false));
let saveError: string = $state('');
let confirmingDiscard: boolean = $state(false);

const allTags: string[] = $derived($allTagsStore);

const availableAttributes: string[] = $derived(getAllAttributeNames(pet.species));
const filteredAttributeList: AttributeInfo[] = $derived(
  ALL_ATTRIBUTES.filter((attr) => availableAttributes.includes(attr.key.toLowerCase())),
);

/** The current form values, in the shape `computePetChanges` diffs against the pet. */
function currentEdits() {
  return {
    name: editName,
    gender: editGender,
    breed: editBreed,
    attributes: editAttributes,
    tags: editTags,
    starred: editStarred,
    stabled: editStabled,
    isPetQuality: editIsPetQuality,
    useForStudies: editUseForStudies,
  };
}

async function handleSave(): Promise<void> {
  try {
    const updateData = computePetChanges(pet, currentEdits());

    if (Object.keys(updateData).length > 0) {
      await appState.updatePet(pet.id, updateData);
      onSave?.(pet.id);
    }
    onClose?.();
  } catch (err) {
    saveError = (err as Error).message || 'Failed to save changes.';
  }
}

function handleCancel(): void {
  saveError = '';
  // Dirty guard: backing out (Cancel / back button / Escape) with pending
  // changes asks for confirmation instead of silently discarding them.
  // `computePetChanges` diffs the form against the saved pet, so reverting an
  // edit by hand counts as clean again.
  if (Object.keys(computePetChanges(pet, currentEdits())).length > 0) {
    confirmingDiscard = true;
    return;
  }
  onClose?.();
}

function keepEditing(): void {
  confirmingDiscard = false;
}

function discardChanges(): void {
  confirmingDiscard = false;
  onClose?.();
}

/**
 * Whether the attribute fields were last set from the name. Import reads a
 * structured name once; renaming into the format here fills the fields the
 * same way, before Save, so the player sees the values and can still adjust
 * them. Typing in a field afterwards clears the note, not the values.
 */
let filledFromName = $state(false);

/** What the name last said, so an edit that keeps those values fills nothing. */
const nameClaim = (updates: ReturnType<typeof updatesFromName>): string | null =>
  updates ? JSON.stringify([updates.attributes, updates.gender]) : null;

/**
 * The claim already accounted for. For a measured pet that is its current
 * name's claim: the stored values may be hand corrections made under it, and
 * adding a label must not revert them. An unmeasured pet starts with none, so
 * its name's values fill as soon as the name is touched.
 */
let lastClaim: string | null = untrack(() =>
  pet.attributes_measured
    ? nameClaim(updatesFromName({ name: pet.name, species: pet.species, breed: pet.breed }))
    : null,
);

function handleNameInput(value: string): void {
  editName = value;
  const updates = updatesFromName({ name: value, species: pet.species, breed: editBreed });
  const claim = nameClaim(updates);
  if (!updates || claim === lastClaim) {
    if (!updates) filledFromName = false;
    return;
  }
  lastClaim = claim;
  for (const [key, attrValue] of Object.entries(updates.attributes)) editAttributes[key] = attrValue;
  editGender = updates.gender;
  if (updates.breed && breedOptions.includes(updates.breed)) editBreed = updates.breed;
  filledFromName = true;
}

function updateAttribute(attrKey: string, value: string): void {
  filledFromName = false;
  editAttributes[attrKey] = Number.parseInt(value, 10) || 0;
}
</script>

<DetailOverlay onBack={handleCancel} ariaLabel="Edit pet" testid="pet-editor" backTestid="pet-editor-back">
  {#snippet title()}Edit Pet{/snippet}
  {#snippet children()}
    <div class="editor">
      <div class="editor-scroll">
        <div class="editor-inner">
          {#if saveError}
            <div class="save-error" role="alert">{saveError}</div>
          {/if}

          <section class="form-section">
            <h3>Basic Information</h3>
            <div class="field">
              <label for="petName">Pet Name</label>
              <input
                id="petName"
                type="text"
                value={editName}
                oninput={(e) => handleNameInput((e.currentTarget as HTMLInputElement).value)}
                placeholder="Enter pet name"
              />
              {#if filledFromName}
                <p class="name-fill-note" data-testid="pet-editor-name-fill">Attributes filled from the name.</p>
              {/if}
            </div>
            <div class="field-row">
              <div class="field">
                <label for="petGender">Gender</label>
                <select id="petGender" bind:value={editGender}>
                  <option value="Male">Male</option>
                  <option value="Female">Female</option>
                </select>
              </div>
              <div class="field">
                <label for="petBreed">Breed</label>
                <select id="petBreed" bind:value={editBreed}>
                  <option value="">Not set</option>
                  {#each breedOptions as breed}
                    <option value={breed}>{breed}</option>
                  {/each}
                </select>
              </div>
            </div>
            <p class="meta-line">
              <span><span class="meta-label">Species</span> {pet.species || 'Unknown'}</span>
              <span><span class="meta-label">Breeder</span> {pet.breeder || 'Unknown'}</span>
            </p>
          </section>

          <section class="form-section">
            <h3>Tags</h3>
            <TagInput tags={editTags} {allTags} onchange={(t) => { editTags = t; }} />
          </section>

          <section class="form-section">
            <h3>Markers</h3>
            <div class="markers">
              <button
                type="button"
                class="marker star"
                class:active={editStarred}
                aria-pressed={editStarred}
                onclick={() => { editStarred = !editStarred; }}
              >
                <Star size={15} fill={editStarred ? 'currentColor' : 'none'} />
                <span>Starred</span>
                <span class="marker-hint">favourites</span>
              </button>
              <button
                type="button"
                class="marker stable"
                class:active={editStabled}
                aria-pressed={editStabled}
                disabled={pet.wild}
                onclick={() => { editStabled = !editStabled; }}
              >
                <House size={15} fill={editStabled ? 'currentColor' : 'none'} />
                <span>Stabled</span>
                <span class="marker-hint">{pet.wild ? 'wild: import its file after capture' : 'available in your stables'}</span>
              </button>
              <button
                type="button"
                class="marker pet-quality"
                class:active={editIsPetQuality}
                aria-pressed={editIsPetQuality}
                onclick={() => { editIsPetQuality = !editIsPetQuality; }}
              >
                <PawPrint size={15} fill={editIsPetQuality ? 'currentColor' : 'none'} />
                <span>Pet quality</span>
                <span class="marker-hint">not used for breeding</span>
              </button>
              <!-- The Study tab offers this only for animals it lists, and its
                   lists are capped: a bad record can be crowded out by its own
                   partners, so it has to be reachable from the pet as well. -->
              <button
                type="button"
                class="marker no-study"
                class:active={!editUseForStudies}
                aria-pressed={!editUseForStudies}
                data-testid="pet-editor-exclude-study"
                onclick={() => { editUseForStudies = !editUseForStudies; }}
              >
                <FlaskConicalOff size={15} />
                <span>Excluded from studies</span>
                <span class="marker-hint">attributes not trusted</span>
              </button>
            </div>
          </section>

          <section class="form-section">
            <h3>Attributes ({pet.species})</h3>
            <div class="attributes-grid">
              {#each filteredAttributeList as attr (attr.key)}
                <div class="attr-field">
                  <label for="attr-{attr.key}">
                    <span class="attr-icon">{attr.icon}</span>
                    {attr.name}
                  </label>
                  <input
                    type="number"
                    id="attr-{attr.key}"
                    min="0"
                    max="100"
                    value={editAttributes[attr.key.toLowerCase()] ?? 50}
                    oninput={(e) => updateAttribute(attr.key.toLowerCase(), (e.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              {/each}
            </div>
          </section>

          {#if $mutations.has(pet.content_hash)}
            {@const m = $mutations.get(pet.content_hash)}
            <section class="form-section" data-testid="pet-editor-mutations">
              <h3>Mutated genes</h3>
              {#if m && m.genes.length > 0}
                <p class="mutation-line mutated">{m.genes.join(', ')}</p>
              {:else}
                <p class="mutation-line">None in the game's Genetics window.</p>
              {/if}
              <p class="mutation-note">Read from the game {m ? new Date(m.read_at).toLocaleString() : ''}. Shown ringed in red on the gene grid.</p>
            </section>
          {/if}

          {#if appearanceSpecies(pet.species)}
            <section class="form-section" data-testid="pet-editor-look">
              <h3>Recorded look</h3>
              <RecordedLook {pet} variant="editor" />
            </section>
          {/if}
        </div>
      </div>

      <div class="editor-footer">
        <button class="btn btn-secondary" onclick={handleCancel}>Cancel</button>
        <button class="btn btn-primary" onclick={handleSave}>Save Changes</button>
      </div>

      {#if confirmingDiscard}
        <!-- Same true-modal pattern as PetActions' delete confirm: a focus-
             trapped alertdialog on .modal-backdrop. DetailOverlay's document-
             level Escape defers to any open .modal-backdrop, so Escape here
             closes only this dialog (keep editing), not the editor. -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="modal-backdrop"
          data-testid="pet-editor-discard-confirm"
          onclick={(e) => { if (e.target === e.currentTarget) keepEditing(); }}
          onkeydown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); keepEditing(); } }}
        >
          <div class="confirm-dialog" role="alertdialog" aria-label="Discard unsaved changes" aria-modal="true" use:focusTrap>
            <p class="confirm-message">Discard unsaved changes?</p>
            <p class="confirm-subtext">Your edits to <strong>{pet.name}</strong> have not been saved.</p>
            <div class="confirm-actions">
              <button class="btn btn-secondary" data-testid="discard-keep-editing" onclick={keepEditing}>Keep editing</button>
              <button class="btn btn-danger" data-testid="discard-confirm" onclick={discardChanges}>Discard</button>
            </div>
          </div>
        </div>
      {/if}
    </div>
  {/snippet}
</DetailOverlay>

<style>
  .editor {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .editor-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }

  .editor-inner {
    max-width: 640px;
    margin: 0 auto;
    padding: var(--space-2xl);
  }

  .editor-footer {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-sm);
    padding: 14px var(--space-2xl);
    border-top: 1px solid var(--border-primary);
    background: var(--bg-secondary);
    flex-shrink: 0;
  }

  .form-section {
    margin-bottom: var(--space-2xl);
  }

  .form-section:last-child {
    margin-bottom: 0;
  }

  .form-section h3 {
    margin: 0 0 var(--space-lg) 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--text-tertiary);
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .field {
    margin-bottom: var(--space-lg);
  }

  .field label {
    display: block;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-secondary);
    margin-bottom: var(--space-2xs);
  }

  .field input,
  .field select {
    width: 100%;
    padding: var(--space-sm) var(--space-md);
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    font-size: 13px;
    color: var(--text-primary);
    background: var(--bg-primary);
    outline: none;
    transition: border-color 0.15s;
    box-sizing: border-box;
  }

  .field input:focus,
  .field select:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-soft);
  }

  .field-row {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: var(--space-lg);
  }

  /* Read-only provenance shown as plain text, not fake-editable inputs. */
  .meta-line {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-xs) var(--space-2xl);
    margin: var(--space-2xs) 0 0 0;
    font-size: 13px;
    color: var(--text-secondary);
  }

  .meta-label {
    color: var(--text-muted);
    margin-right: var(--space-2xs);
  }

  .attributes-grid {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: var(--space-md);
  }

  .attr-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-2xs);
  }

  .attr-field label {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
    font-size: 13px;
    font-weight: 500;
    color: var(--text-secondary);
  }

  .attr-icon {
    font-size: 14px;
  }

  .attr-field input {
    width: 100%;
    padding: var(--space-xs) var(--space-md);
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    font-size: 13px;
    color: var(--text-primary);
    background: var(--bg-primary);
    outline: none;
    box-sizing: border-box;
  }

  .attr-field input:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent-soft);
  }

  .markers {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }

  .marker {
    display: inline-flex;
    align-items: center;
    gap: var(--space-sm);
    padding: var(--space-xs) var(--space-md);
    border: 1px solid var(--border-primary);
    background: var(--bg-primary);
    color: var(--text-muted);
    border-radius: 6px;
    font-size: 13px;
    cursor: pointer;
    transition: color 0.15s, border-color 0.15s, background 0.15s;
    text-align: left;
  }

  .marker:hover:not(:disabled) {
    border-color: var(--border-secondary);
    color: var(--text-primary);
  }

  .marker:disabled {
    cursor: not-allowed;
    opacity: 0.6;
  }

  .marker.star.active {
    color: #f59e0b;
    border-color: #f59e0b;
  }

  .marker.stable.active {
    color: var(--accent);
    border-color: var(--accent);
  }

  .marker.no-study.active {
    color: var(--gene-negative);
    border-color: var(--gene-negative);
  }

  .marker.pet-quality.active {
    color: var(--text-primary);
    border-color: var(--text-primary);
  }

  .marker-hint {
    color: var(--text-muted);
    font-size: 12px;
    margin-left: auto;
  }

  .name-fill-note {
    margin: var(--space-2xs) 0 0;
    font-size: 12px;
    color: var(--text-tertiary);
  }

  .save-error {
    background: var(--error-bg);
    border: 1px solid var(--error-border);
    border-radius: 6px;
    color: var(--error-text);
    font-size: 13px;
    padding: var(--space-md) 14px;
    margin-bottom: var(--space-xl);
  }

  /* Discard-confirm dialog (mirrors PetActions' delete confirm). */
  .confirm-dialog {
    background: var(--bg-primary);
    border-radius: 12px;
    box-shadow: var(--shadow-xl);
    padding: var(--space-3xl);
    width: 340px;
    max-width: 90vw;
    text-align: center;
  }

  .confirm-message {
    font-size: 15px;
    color: var(--text-primary);
    margin: 0 0 var(--space-2xs) 0;
  }

  .confirm-subtext {
    font-size: 12px;
    color: var(--text-muted);
    margin: 0 0 var(--space-2xl) 0;
  }

  .confirm-actions {
    display: flex;
    gap: var(--space-sm);
    justify-content: center;
  }
  .mutation-line {
    margin: 0;
    font-size: 13px;
    color: var(--text-secondary);
  }

  .mutation-line.mutated {
    color: var(--error-text);
    font-weight: 600;
  }

  .mutation-note {
    margin: var(--space-2xs) 0 0;
    font-size: 11px;
    color: var(--text-tertiary);
  }
</style>

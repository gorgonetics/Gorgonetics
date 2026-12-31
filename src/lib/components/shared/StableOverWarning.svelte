<script lang="ts">
/**
 * Shown only while more pets are marked stabled than the stable holds. That
 * cannot be true in the game, so either the marks or the size are out of date.
 */
import StableSizeInput from '#lib/components/shared/StableSizeInput.svelte';
import { showStabledPets } from '#lib/stores/mypets.svelte.js';
import { appState } from '#lib/stores/pets.js';
import { stableSpace } from '#lib/stores/stableSpace.js';
import { uiActions } from '#lib/stores/ui.js';
import { pluralise } from '#lib/utils/string.js';

interface Props {
  /** Called when the player goes to the stabled pets, so that a dialog can close. */
  onShow?: () => void;
}
const { onShow }: Props = $props();

const space = $derived($stableSpace);

function show(): void {
  showStabledPets();
  uiActions.closeSettings();
  appState.switchTab('mypets');
  onShow?.();
}
</script>

{#if space && space.over > 0}
  <div class="banner banner-warn stable-over" role="status" data-testid="stable-over">
    <strong>⚠ {pluralise(space.used, 'pet')} {space.used === 1 ? 'is' : 'are'} marked stabled, but your stable size is <StableSizeInput />: {space.over} too many.</strong>
    Edit the pets that are no longer in your stable to unmark them, or correct the size.
    <button type="button" data-testid="stable-over-show" onclick={show}>Show stabled pets</button>
  </div>
{/if}

<style>
  .stable-over { margin: 0; line-height: 1.6; }
  button { padding: 0; border: none; background: none; font: inherit; color: var(--accent-text); cursor: pointer; }
</style>

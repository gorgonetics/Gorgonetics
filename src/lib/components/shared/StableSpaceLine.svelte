<script lang="ts">
/**
 * How many stable spaces are free. The size is edited in place, because it can
 * change at any time; until it is set, this line asks for it.
 */
import { settingsActions } from '#lib/stores/settings.js';
import { stableSpace } from '#lib/stores/stableSpace.js';
import { parseStableSize, STABLE_SIZE_KEY } from '#lib/utils/stableSpace.js';
import { pluralise } from '#lib/utils/string.js';

const space = $derived($stableSpace);

function save(input: HTMLInputElement): void {
  const size = parseStableSize(input.value);
  // An empty field clears the size. Anything else that is not a size changes nothing.
  if (size === null && (input.value !== '' || input.validity.badInput)) {
    input.value = String(space?.size ?? '');
    return;
  }
  void settingsActions.update(STABLE_SIZE_KEY, size);
}
</script>

{#snippet field()}
  <input
    type="number"
    min="1"
    step="1"
    aria-label="Stable size"
    title="Your stable size: change it here when it changes in the game"
    data-testid="stable-size"
    value={space?.size ?? ''}
    onchange={(e) => save(e.currentTarget)}
  />
{/snippet}

<p class="stable-space" class:over={space !== null && space.over > 0} data-testid="stable-space">
  {#if space === null}
    Set your stable size to see how many spaces are free: {@render field()}
  {:else if space.over > 0}
    {pluralise(space.used, 'pet')} are stabled here, but your stable size is {@render field()}: {space.over} too many. Release {space.over}, or correct the size.
  {:else}
    <strong>{space.free}</strong> of {@render field()} stable spaces free ({space.used} stabled, all species).
  {/if}
</p>

<style>
  .stable-space { margin: 0; font-size: 13px; color: var(--text-secondary); }
  .stable-space.over { color: var(--error-text, var(--text-primary)); font-weight: 600; }
  .stable-space input { width: 7ch; font: inherit; padding: 0 var(--space-3xs); border: 1px solid var(--border-primary); border-radius: 6px; background: var(--bg-primary); color: var(--text-primary); }
</style>

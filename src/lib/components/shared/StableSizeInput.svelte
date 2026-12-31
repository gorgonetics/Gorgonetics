<script lang="ts">
/** The stable size, edited in place wherever it shows, because it can change at any time. */
import { settingsActions } from '#lib/stores/settings.js';
import { stableSpace } from '#lib/stores/stableSpace.js';
import { parseStableSize, STABLE_SIZE_KEY } from '#lib/utils/stableSpace.js';

const size = $derived($stableSpace?.size ?? '');

function save(input: HTMLInputElement): void {
  const next = parseStableSize(input.value);
  // An empty field clears the size. Anything else that is not a size changes nothing.
  if (next === null && (input.value !== '' || input.validity.badInput)) {
    input.value = String(size);
    return;
  }
  void settingsActions.update(STABLE_SIZE_KEY, next);
}
</script>

<input
  type="number"
  min="1"
  step="1"
  aria-label="Stable size"
  title="Your stable size: change it here when it changes in the game"
  data-testid="stable-size"
  value={size}
  onchange={(e) => save(e.currentTarget)}
/>

<style>
  input { width: 7ch; font: inherit; padding: 0 var(--space-3xs); border: 1px solid var(--border-primary); border-radius: 6px; background: var(--bg-primary); color: var(--text-primary); }
</style>

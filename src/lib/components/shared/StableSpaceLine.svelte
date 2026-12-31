<script lang="ts">
/**
 * How many stable spaces are free. Until the size is set, this line asks for
 * it; with more pets than spaces, the warning takes its place.
 */
import StableOverWarning from '#lib/components/shared/StableOverWarning.svelte';
import StableSizeInput from '#lib/components/shared/StableSizeInput.svelte';
import { stableSpace } from '#lib/stores/stableSpace.js';

interface Props {
  onShow?: () => void;
}
const { onShow }: Props = $props();

const space = $derived($stableSpace);
</script>

{#if space && space.over > 0}
  <StableOverWarning {onShow} />
{:else}
  <p class="stable-space" data-testid="stable-space">
    {#if space}
      <strong>{space.free}</strong> of <StableSizeInput /> stable spaces free ({space.used} stabled, all species).
    {:else}
      Set your stable size to see how many spaces are free: <StableSizeInput />
    {/if}
  </p>
{/if}

<style>
  .stable-space { margin: 0; font-size: 13px; color: var(--text-secondary); }
</style>

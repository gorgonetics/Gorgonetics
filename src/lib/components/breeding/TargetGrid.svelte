<script lang="ts">
/**
 * A target genome as a clickable genome view (#674). The rows, cell sizes and
 * cell colours are the genome view's own: a set gene is drawn as a pet that
 * breeds true for that version, and "any" is a dashed empty cell.
 */
import '#lib/components/gene/geneCell.css';
import type { GeneCell } from '#lib/utils/geneGridCells.js';
import { computeGeneCellSize } from '#lib/utils/geneGridCells.js';
import type { Allele } from '#lib/utils/geneticQuality.js';
import { buildGenomeMapGrid } from '#lib/utils/genomeMapGrid.js';
import { handleGridNavigation } from '#lib/utils/keyboard.js';
import type { Targets } from '#lib/utils/targetGenome.js';

interface Props {
  /** Every gene in scope. */
  geneIds: readonly string[];
  targets: Targets;
  /** Builds the genome view's cell for a gene set to a version. */
  makeCell: (gene: { id: string; type: Allele }) => GeneCell;
  /** Genes to fade, or null to fade none. */
  faded: ReadonlySet<string> | null;
  selected: string | null;
  /** Whether a click on a chromosome clears it, rather than sets its best genes. */
  rowIsBest: (genes: readonly string[]) => boolean;
  onStep: (gene: string) => void;
  onSelect: (gene: string) => void;
  onRow: (genes: readonly string[]) => void;
  /** The best genes are not known yet, so a chromosome cannot be set. */
  rowsLocked?: boolean;
}

const {
  geneIds,
  targets,
  makeCell,
  faded,
  selected,
  rowIsBest,
  onStep,
  onSelect,
  onRow,
  rowsLocked = false,
}: Props = $props();

let containerEl = $state<HTMLElement | null>(null);
let containerWidth = $state(0);

const grid = $derived(buildGenomeMapGrid(geneIds));
const cellSize = $derived(
  computeGeneCellSize({
    containerWidth,
    totalColumns: grid.totalColumns,
    blockCount: grid.sortedBlocks.length,
  }),
);
const blockIndices = $derived(
  grid.sortedBlocks.map((block) => Array.from({ length: grid.blockMaxGenes.get(block) ?? 0 }, (_, i) => i)),
);
const rows = $derived(
  grid.rows.map((row) => ({ ...row, genes: row.cells.flat().filter((id): id is string => id !== null) })),
);
/** The one cell in the tab order; arrow keys move it. */
const tabStop = $derived(selected && geneIds.includes(selected) ? selected : (rows[0]?.genes[0] ?? null));

function describe(id: string, version: Allele | undefined, cell: GeneCell | null): string {
  if (!version || !cell) return `${id}: any`;
  return `${id}: ${version === 'D' ? 'dominant' : 'recessive'}, ${cell.effect}`;
}

$effect(() => {
  const el = containerEl;
  if (!el) return;
  const ro = new ResizeObserver((entries) => {
    for (const entry of entries) containerWidth = entry.contentRect.width;
  });
  ro.observe(el);
  containerWidth = el.clientWidth;
  return () => ro.disconnect();
});

/** The cell above or below, or the nearest one when that chromosome has no gene there. */
function cellInNextRow(cell: HTMLElement, step: 1 | -1): HTMLElement | null {
  const column = (el: Element) => el.closest('td')?.cellIndex ?? 0;
  const row = cell.closest('tr');
  const next = step < 0 ? row?.previousElementSibling : row?.nextElementSibling;
  const from = column(cell);
  return Array.from(next?.querySelectorAll<HTMLElement>('.gene-cell[data-gene-id]') ?? []).reduce<HTMLElement | null>(
    (best, el) => (best && Math.abs(column(best) - from) <= Math.abs(column(el) - from) ? best : el),
    null,
  );
}

// Delegated on the container, as the genome view does: the cells are the
// controls and the container stays a plain wrapper.
$effect(() => {
  const el = containerEl;
  if (!el) return;
  const onKeydown = (event: KeyboardEvent) => {
    const cell = (event.target as HTMLElement).closest<HTMLElement>('.gene-cell[data-gene-id]');
    if (!cell) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onStep(cell.dataset.geneId ?? '');
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      cellInNextRow(cell, event.key === 'ArrowUp' ? -1 : 1)?.focus();
      return;
    }
    const cells = Array.from(el.querySelectorAll<HTMLElement>('.gene-cell[data-gene-id]'));
    const columns = cell.closest('tr')?.querySelectorAll('.gene-cell[data-gene-id]').length ?? 1;
    handleGridNavigation(cells, cells.indexOf(cell), event, columns);
  };
  el.addEventListener('keydown', onKeydown);
  return () => el.removeEventListener('keydown', onKeydown);
});
</script>

<div
  class="gene-grid-container"
  data-testid="target-grid"
  bind:this={containerEl}
  style="--cell-size: {cellSize}px"
>
  <table class="gene-grid-table">
    <thead class="gene-headers">
      <tr>
        <th class="chromosome-header">Chr</th>
        {#each grid.sortedBlocks as block, bi (block)}
          {#each blockIndices[bi] as i (i)}
            <th class="position-header" class:block-start={i === 0}>{i === 0 ? block : ''}</th>
          {/each}
        {/each}
      </tr>
    </thead>
    <tbody class="gene-rows">
      {#each rows as row (row.chromosome)}
        {@const action = rowIsBest(row.genes) ? 'Clear' : 'Set the best genes of'}
        <tr class="chromosome-row" data-chromosome={row.chromosome}>
          <td class="chromosome-label">
            <button
              type="button"
              class="row-btn"
              disabled={rowsLocked}
              title="{action} chromosome {row.chromosome}"
              aria-label="{action} chromosome {row.chromosome}"
              onclick={() => onRow(row.genes)}
            >{row.chromosome}</button>
          </td>
          {#each grid.sortedBlocks as block, bi (block)}
            {#each blockIndices[bi] as i (i)}
              {@const id = row.cells[bi]?.[i] ?? null}
              <td class="gene-cell-container" class:block-start={i === 0}>
                {#if id}
                  {@const version = targets.get(id)}
                  {@const cell = version ? makeCell({ id, type: version }) : null}
                  <!-- svelte-ignore a11y_click_events_have_key_events -->
                  <div
                    class={cell ? cell.attributeCls : 'gene-cell target-any'}
                    class:target-faded={faded?.has(id)}
                    class:target-selected={selected === id}
                    data-gene-id={id}
                    data-target={version ?? 'any'}
                    role="button"
                    tabindex={tabStop === id ? 0 : -1}
                    aria-label={describe(id, version, cell)}
                    title={describe(id, version, cell)}
                    onclick={() => onStep(id)}
                    onfocus={() => onSelect(id)}
                  ></div>
                {/if}
              </td>
            {/each}
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  /* KEEP IN SYNC with GenomeMap.svelte: `computeGeneCellSize` budgets the
     label column, the block gaps and the cell gutters set here. */
  .gene-grid-container {
    flex: 1;
    align-self: flex-start;
    min-width: 0;
    max-height: 100%;
    overflow: auto;
    border: 1px solid var(--border-primary);
    border-radius: 6px;
    background: var(--bg-secondary);
    scrollbar-gutter: stable;
  }

  .gene-grid-table {
    border-collapse: collapse;
    table-layout: fixed;
  }

  .chromosome-header,
  .chromosome-label {
    width: 28px;
    min-width: 28px;
    padding: 0;
    font-size: 10px;
    color: var(--text-tertiary);
    text-align: center;
    position: sticky;
    left: 0;
    background: var(--bg-secondary);
    z-index: 1;
  }

  .row-btn {
    width: 100%;
    padding: 0;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary);
    font-size: 10px;
    font-weight: 600;
    line-height: var(--cell-size, 16px);
    cursor: pointer;
  }

  .row-btn:hover {
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  .position-header {
    width: var(--cell-size, 16px);
    min-width: var(--cell-size, 16px);
    max-width: var(--cell-size, 16px);
    height: 14px;
    font-size: 9px;
    font-weight: 600;
    color: var(--text-tertiary);
    text-align: left;
  }

  .position-header.block-start {
    padding-left: var(--space-md);
  }

  .gene-cell-container {
    padding: 1px;
    text-align: center;
    vertical-align: middle;
    line-height: 0;
    width: var(--cell-size, 16px);
  }

  .gene-cell-container.block-start {
    /* KEEP IN SYNC with BLOCK_GAP in utils/geneGridCells.ts */
    padding-left: var(--space-sm);
  }

  .target-any {
    border: 1px dashed color-mix(in oklab, var(--text-muted) 70%, transparent);
    background: transparent;
  }

  .target-faded {
    opacity: 0.2;
  }

  /* The container class outranks the app-wide rule that drops the outline of
     a clicked control. */
  .gene-grid-container .gene-cell.target-selected {
    outline: 2px solid var(--text-primary);
    outline-offset: 1px;
    opacity: 1;
    z-index: 2;
  }
</style>

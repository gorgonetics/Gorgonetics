<script lang="ts">
/**
 * The detail view of one animal: the genome grid with its lenses, the stats
 * drawer and the breed filter. One view for every source — My Pets passes a
 * stable pet; the community catalogue passes a preview pet, its genome as
 * `grid`, and its own header items and actions through the snippets.
 * Gallery, Share and Edit/Delete need the animal in the local database, so
 * they show only for one that is.
 */
import { onDestroy, type Snippet, untrack } from 'svelte';
import SharePetDialog from '#lib/components/community/SharePetDialog.svelte';
import GeneStatsTable from '#lib/components/gene/GeneStatsTable.svelte';
import GeneVisualizer from '#lib/components/gene/GeneVisualizer.svelte';
import QualityGeneList from '#lib/components/gene/QualityGeneList.svelte';
import BreedSelector from '#lib/components/shared/BreedSelector.svelte';
import PetActions from '#lib/components/shared/PetActions.svelte';
import StatusBanner from '#lib/components/shared/StatusBanner.svelte';
import { normalizeSpecies } from '#lib/services/configService.js';
import { populationForTier, type RarityTier } from '#lib/services/frequencyService.js';
import { targetDraftFromPet } from '#lib/services/petTargetService.js';
import { showTargetEditor } from '#lib/stores/breeding.svelte.js';
import { pets as allPets, appState } from '#lib/stores/pets.js';
import { settings } from '#lib/stores/settings.js';
import { targetEditor } from '#lib/stores/targetEditor.svelte.js';
import type { DialogResult, Pet } from '#lib/types/index.js';
import { HORSE_BREEDS } from '#lib/types/index.js';
import { appearanceSpecies } from '#lib/utils/appearanceCapture.js';
import type { ParsedChromosome } from '#lib/utils/geneAnalysis.js';
import type { AttributeImpact } from '#lib/utils/geneImpact.js';
import type { StatsMap } from '#lib/utils/geneStats.js';
import type { QualityRow } from '#lib/utils/qualityLens.js';
import { PREVIEW_PET_ID } from '#lib/utils/sharedPet.js';
import PetImageGallery from './PetImageGallery.svelte';
import RecordedLook from './RecordedLook.svelte';

interface GeneVisualizerInstance {
  getStatsData(): {
    currentStats: StatsMap | null;
    impactRows: AttributeImpact[] | null;
    quality: { rows: QualityRow[]; share: number; total: number; inStable: boolean; meaningful: boolean } | null;
    highlightedGene: string | null;
    currentView: string;
    selectedAttributes: string[];
    hiddenAttributes: string[];
    totalGenes: number;
    neutralGenes: number;
    petSpecies: string | undefined;
  };
  handleViewChange(view: string): void;
  handleAttributeFilter(event: CustomEvent<{ attribute: string; ctrlKey: boolean; altKey: boolean }>): void;
  setBreedFilter(breed: string): void;
  highlightGene(geneId: string): void;
}

interface Props {
  pet?: Pet | null;
  /** Genome from outside the local database (a community pet). Without it the grid loads `pet.id`'s loci. */
  grid?: Record<string, ParsedChromosome> | null;
  /** More items for the meta line. */
  meta?: Snippet;
  /** More header actions, after the local ones. */
  actions?: Snippet;
  /** Strips under the header: notes, status banners. */
  notice?: Snippet;
  /** Shown in place of the grid while the genome cannot be (loading, failed). */
  placeholder?: Snippet;
  /** The view to open in, e.g. `quality` from the roster's Quality column. */
  initialView?: string;
}

const { pet, grid = null, meta, actions, notice, placeholder, initialView = 'attribute' }: Props = $props();

/** In the local database, so its images, sharing and editing exist. */
const inStable = $derived(!!pet && pet.id !== PREVIEW_PET_ID);

/**
 * Drawer heading per view. A record rather than a chain of ternaries so adding a
 * view is one entry, and an unknown value falls back instead of silently
 * reading as "Appearance Effects".
 */
const DRAWER_TITLES: Record<string, string> = {
  attribute: 'Attribute Effects',
  appearance: 'Appearance Effects',
  rarity: 'Stats',
  quality: 'Genes behind the Quality score',
  impact: 'Impact',
};

let geneVisualizerRef = $state<GeneVisualizerInstance | undefined>(undefined);
// The prop only seeds the view; the buttons own it from then on.
// svelte-ignore state_referenced_locally
let currentView = $state(initialView);
// svelte-ignore state_referenced_locally
let statsOpen = $state(initialView === 'quality');
let galleryOpen = $state(false);
let drawerWidth = $state<number>(320);
// Read inside `$derived`, so the drawer follows the grid's state with no refresh
// calls. Only while the drawer is open: closed, it reads nothing.
const stats = $derived(statsOpen ? (geneVisualizerRef?.getStatsData() ?? null) : null);
let breedFilter = $state('');
let autoBreed = $state(false);
let showShare = $state(false);
let notification = $state<DialogResult | null>(null);

// --- Rarity lens ------------------------------------------------------------
// Defaults to the widest local baseline: more evidence per locus, and `stabled`
// is a housekeeping marker rather than a claim about which animals count as
// your genetic stock. It also keeps the default clear of the small-baseline
// regime where the sole-carrier step is suppressed.
let rarityPopulation = $state<RarityTier>('all');
const population = $derived(populationForTier(rarityPopulation, $allPets));

function handleShareResult(result: DialogResult): void {
  notification = result;
}

// --- Use as target ----------------------------------------------------------
let makingTarget = $state(false);
let destroyed = false;

/** Save this genome as a new target and open it in the editor. The other targets stay as they are. */
async function useAsTarget(): Promise<void> {
  if (!pet || makingTarget) return;
  const source = pet;
  const species = normalizeSpecies(source.species);
  const left = () => destroyed || pet?.id !== source.id;
  makingTarget = true;
  notification = null;
  try {
    const draft = await targetDraftFromPet(source);
    if (left()) return;
    if (!draft) {
      notification = { type: 'error', message: 'This genome shows no gene to use as a target.' };
      return;
    }
    await targetEditor.load(species);
    if (left()) return;
    const id = await targetEditor.create({ name: source.name || 'Pet', ...draft });
    if (id === undefined) throw new Error('The target was not created');
    if (left()) return;
    showTargetEditor(species);
    appState.switchTab('breed');
  } catch (err) {
    console.error('Could not use the genome as a target:', err);
    notification = { type: 'error', message: 'Could not create a target from this pet.' };
  } finally {
    makingTarget = false;
  }
}

const isHorse = $derived(pet?.species?.toLowerCase() === 'horse');
const petHasKnownBreed = $derived(isHorse && pet?.breed && HORSE_BREEDS[pet.breed]);

// Initialize autoBreed from setting when a new pet is loaded. Previews all
// share one id, so the content hash tells them apart.
$effect(() => {
  void pet?.id;
  void pet?.content_hash;
  autoBreed = !!$settings['horse.autoSelectBreedFilter'];
});

// Apply the breed filter whenever autoBreed or pet changes
$effect(() => {
  if (autoBreed && petHasKnownBreed && pet) {
    breedFilter = pet.breed;
  }
  if (geneVisualizerRef) {
    geneVisualizerRef.setBreedFilter(breedFilter);
  }
});

// Hand the view to the grid whenever one mounts: the first time, and again
// when a new genome remounts it, which would otherwise reset it to Attributes
// under a header still showing the old view.
$effect(() => {
  const ref = geneVisualizerRef;
  if (ref) untrack(() => ref.handleViewChange(currentView));
});

function toggleAutoBreed(): void {
  autoBreed = !autoBreed;
  if (autoBreed && petHasKnownBreed && pet) {
    breedFilter = pet.breed;
  } else {
    breedFilter = '';
  }
  if (geneVisualizerRef) {
    geneVisualizerRef.setBreedFilter(breedFilter);
  }
}

function handleBreedChange(fullName: string): void {
  breedFilter = fullName;
  if (geneVisualizerRef) {
    geneVisualizerRef.setBreedFilter(breedFilter);
  }
}

// Cleanup refs for resize listeners
let cleanupResize = $state<(() => void) | null>(null);

function handleViewChange(view: string): void {
  // Picking a grid view always brings the grid back if the gallery took over.
  galleryOpen = false;
  currentView = view;
  if (geneVisualizerRef) {
    geneVisualizerRef.handleViewChange(view);
  }
}

function toggleStats(): void {
  // The stats drawer belongs to the grid content: opening it brings the grid
  // back if the gallery took over, so pressed state always matches the screen.
  if (!statsOpen) galleryOpen = false;
  statsOpen = !statsOpen;
}

function toggleGallery(): void {
  galleryOpen = !galleryOpen;
  // The gallery hides the grid and its stats drawer; close Stats too so its
  // pressed state never points at a hidden panel.
  if (galleryOpen) statsOpen = false;
}

function handleAttributeFilter(event: CustomEvent<{ attribute: string; ctrlKey: boolean; altKey: boolean }>): void {
  if (geneVisualizerRef?.handleAttributeFilter) {
    geneVisualizerRef.handleAttributeFilter(event);
  }
}

function startResize(e: MouseEvent): void {
  e.preventDefault();
  const startX = e.clientX;
  const startWidth = drawerWidth;

  function onMove(e: MouseEvent): void {
    drawerWidth = Math.max(240, Math.min(600, startWidth + (startX - e.clientX)));
  }

  function onUp(): void {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    cleanupResize = null;
  }

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  cleanupResize = onUp;
}

onDestroy(() => {
  destroyed = true;
  if (cleanupResize) cleanupResize();
});
</script>

<div class="pet-visualization">
    <div class="detail-header">
        <div class="detail-header-info">
            <!-- The pet name lives in the DetailOverlay title; only the meta line here. -->
            <div class="detail-meta">
                <span>{pet?.species || 'Unknown'}</span>
                {#if pet?.breed && pet.breed !== 'Mixed'}
                    <span class="meta-dot">·</span>
                    <span>{pet.breed}</span>
                {/if}
                <span class="meta-dot">·</span>
                <span>{pet?.gender || 'Unknown'}</span>
                {#if pet?.known_genes}
                    <span class="meta-dot">·</span>
                    <span class="gene-count">{pet.known_genes} known genes</span>
                {/if}
                {#if pet?.has_unknown_genes}
                    <span class="meta-dot">·</span>
                    <span class="unknown-badge">⚠ Unknown genes</span>
                {/if}
                {@render meta?.()}
            </div>
        </div>
        <div class="header-controls">
            {#if isHorse}
                <div class="breed-filter">
                    {#if petHasKnownBreed}
                        <button
                            type="button"
                            class="auto-btn"
                            class:active={autoBreed}
                            aria-pressed={autoBreed}
                            onclick={toggleAutoBreed}
                            title="Auto-select pet's breed"
                        >Auto</button>
                    {/if}
                    <BreedSelector
                        value={breedFilter}
                        breeds={HORSE_BREEDS}
                        disabled={autoBreed && !!petHasKnownBreed}
                        onChange={handleBreedChange}
                    />
                </div>
            {/if}
            <div class="seg view-controls" role="group" aria-label="Grid view">
                <button
                    class="seg-btn view-btn"
                    class:active={!galleryOpen && currentView === "attribute"}
                    onclick={() => handleViewChange("attribute")}
                >
                    Attributes
                </button>
                <button
                    class="seg-btn view-btn"
                    class:active={!galleryOpen && currentView === "appearance"}
                    onclick={() => handleViewChange("appearance")}
                >
                    Appearance
                </button>
                <button
                    class="seg-btn view-btn"
                    class:active={!galleryOpen && currentView === "rarity"}
                    data-testid="view-rarity-btn"
                    title="Shade each gene by how rare its value is across the baseline"
                    onclick={() => handleViewChange("rarity")}
                >
                    Rarity
                </button>
                <button
                    class="seg-btn view-btn"
                    class:active={!galleryOpen && currentView === "quality"}
                    data-testid="view-quality-btn"
                    title="Colour each gene by how much your stable needs this pet for it — the genes behind the Quality score"
                    onclick={() => handleViewChange("quality")}
                >
                    Quality
                </button>
                <button
                    class="seg-btn view-btn"
                    class:active={!galleryOpen && currentView === "impact"}
                    data-testid="view-impact-btn"
                    title="Colour each gene by the attribute points the study measured for it"
                    onclick={() => handleViewChange("impact")}
                >
                    Impact
                </button>
            </div>
            {#if currentView === "rarity" && !galleryOpen}
                <!-- Its own class, not `view-controls`: it shares the segmented
                     look but is a different axis (which pets to measure against,
                     not which view to show), and conflating them would make
                     "the view group" ambiguous to query. -->
                <div class="seg rarity-population" role="group" aria-label="Rarity baseline">
                    <button
                        class="seg-btn view-btn"
                        class:active={rarityPopulation === "stabled"}
                        data-testid="rarity-pop-stabled"
                        onclick={() => { rarityPopulation = "stabled"; }}
                    >
                        Stabled
                    </button>
                    <button
                        class="seg-btn view-btn"
                        class:active={rarityPopulation === "all"}
                        data-testid="rarity-pop-all"
                        onclick={() => { rarityPopulation = "all"; }}
                    >
                        All my pets
                    </button>
                    <button
                        class="seg-btn view-btn"
                        class:active={rarityPopulation === "community"}
                        data-testid="rarity-pop-community"
                        title="The shared catalogue as last fetched in the Study tab: rare among uploaded pets"
                        onclick={() => { rarityPopulation = "community"; }}
                    >
                        Community
                    </button>
                </div>
            {/if}
            <div class="toggle-controls">
                <button
                    class="toggle-btn"
                    class:active={statsOpen}
                    aria-pressed={statsOpen}
                    data-testid="detail-stats-toggle"
                    title="Toggle the stats side panel"
                    onclick={toggleStats}
                >
                    Stats
                </button>
                {#if inStable}
                    <button
                        class="toggle-btn"
                        class:active={galleryOpen}
                        aria-pressed={galleryOpen}
                        data-testid="detail-gallery-toggle"
                        title="Toggle the image gallery"
                        onclick={toggleGallery}
                    >
                        Gallery
                    </button>
                {/if}
            </div>
            {#if inStable && pet}
                <div class="seg header-actions">
                    <button
                        class="seg-btn"
                        data-testid="use-as-target-btn"
                        title="Create a new target genome from this pet and open it in the Target editor. Your other targets stay as they are."
                        disabled={makingTarget}
                        onclick={useAsTarget}
                    >
                        Use as target
                    </button>
                    {#if !pet.wild}
                        <button
                            class="seg-btn"
                            data-testid="share-pet-btn"
                            title="Share this pet to the public community catalogue"
                            onclick={() => { showShare = true; }}
                        >
                            Share
                        </button>
                    {/if}
                    <PetActions {pet} variant="button" />
                </div>
            {/if}
            {#if actions}
                <div class="extra-actions">{@render actions()}</div>
            {/if}
        </div>
    </div>

    {@render notice?.()}

    {#if showShare && pet}
        <SharePetDialog
            {pet}
            onClose={() => { showShare = false; }}
            onResult={handleShareResult}
        />
    {/if}

    {#if notification}
        <StatusBanner
            type={notification.type}
            message={notification.message}
            toast
            autoDismissMs={5000}
            onDismiss={() => { notification = null; }}
        />
    {/if}

    <div class="content-area">
      {#if galleryOpen && pet}
        <div class="gallery-container">
            <PetImageGallery {pet} />
        </div>
      {:else if placeholder}
        {@render placeholder()}
      {:else}
        <div class="visualizer-container">
            <!-- Keyed on the grid: previews share one id, so a new genome must remount. -->
            {#key grid}
                <GeneVisualizer {pet} gridOverride={grid} {population} bind:this={geneVisualizerRef} />
            {/key}
        </div>

        <!-- The drawer stays MOUNTED in every view, including rarity.
             `.content-area` is a row: this drawer and `.visualizer-container`
             (flex: 1) share the width, so unmounting it hands the grid an extra
             `drawerWidth` px, the ResizeObserver fires and every cell resizes.
             That is precisely the §4 non-goal — the grid must be byte-identical
             across views. Stats have no rarity analogue, so the BODY swaps for a
             short note while the geometry stays put. -->
        {#if statsOpen}
            <div class="stats-drawer" style="width: {drawerWidth}px;">
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div class="resize-handle" onmousedown={startResize}></div>
                <div class="stats-drawer-header">
                    <span class="stats-drawer-title">
                        {DRAWER_TITLES[currentView] ?? DRAWER_TITLES.attribute}
                    </span>
                    <button class="stats-close" onclick={toggleStats}>×</button>
                </div>
                <div class="stats-drawer-body">
                    {#if currentView === "quality"}
                        {#if stats?.quality}
                            <QualityGeneList
                                rows={stats.quality.rows}
                                share={stats.quality.share}
                                total={stats.quality.total}
                                inStable={stats.quality.inStable}
                                meaningful={stats.quality.meaningful}
                                highlighted={stats.highlightedGene}
                                onSelect={(gene) => geneVisualizerRef?.highlightGene(gene)}
                            />
                        {:else}
                            <p class="stats-empty">Scoring…</p>
                        {/if}
                    {:else if currentView === "rarity"}
                        <p class="stats-empty" data-testid="stats-rarity-note">
                            Effect and appearance stats don't apply to the rarity view.
                            The legend below the grid shows the scale, and hovering a
                            gene gives its exact figures.
                        </p>
                    {:else}
                        {#if currentView === "appearance" && pet && pet.id !== PREVIEW_PET_ID && appearanceSpecies(pet.species)}
                            <RecordedLook {pet} />
                        {/if}
                        <GeneStatsTable
                            currentStats={stats?.currentStats}
                            currentView={stats?.currentView ?? currentView}
                            selectedAttributes={stats?.selectedAttributes ?? []}
                            hiddenAttributes={stats?.hiddenAttributes ?? []}
                            totalGenes={stats?.totalGenes ?? 0}
                            neutralGenes={stats?.neutralGenes ?? 0}
                            petSpecies={stats?.petSpecies ?? pet?.species}
                            pet={pet}
                            impactRows={stats?.impactRows ?? null}
                            on:attributeFilter={handleAttributeFilter}
                        />
                    {/if}
                </div>
            </div>
        {/if}
      {/if}
    </div>
</div>

<style>
    .pet-visualization {
        height: 100%;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        /* Fill the row instead of being sized by our own content (#436).
         *
         * `.do-body` is a flex ROW and this was a flex item with no `flex` and
         * no width, so its width was shrink-to-fit over its contents — meaning
         * the *header's* intrinsic width set the grid's width, and every cell
         * resized whenever a control was added, removed or relabelled. Adding
         * the rarity population toggle grew the header by ~327px and the grid
         * went with it.
         *
         * `min-width: 0` is load-bearing: flex items default to
         * `min-width: auto`, so without it a wide header could still push this
         * past the container and reintroduce the coupling. */
        flex: 1;
        min-width: 0;
    }

    .detail-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-lg);
        flex-wrap: wrap;
        padding: var(--space-sm) var(--space-xl);
        border-bottom: 1px solid var(--border-primary);
        background: var(--bg-primary);
        flex-shrink: 0;
    }

    .detail-meta {
        font-size: 12px;
        color: var(--text-tertiary);
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        flex-wrap: wrap;
    }

    .unknown-badge {
        color: var(--warning-text);
        font-weight: 600;
    }

    /* Three control kinds, each its own cluster: exclusive views (segmented),
       panel/content toggles (bordered, pressed state), actions (Share/Edit/
       Delete). Wraps so everything stays reachable at narrow widths. */
    .header-controls {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: var(--space-xs) var(--space-lg);
    }

    .breed-filter {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
    }

    /* Auto = follow the pet's breed; it owns the BreedSelector while active. */
    .auto-btn {
        padding: 3px var(--space-sm);
        border: 1px solid var(--border-primary);
        border-radius: 4px;
        background: var(--bg-primary);
        color: var(--text-tertiary);
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        transition: all 0.15s;
    }

    .auto-btn:hover {
        border-color: var(--border-secondary);
        color: var(--text-secondary);
    }

    .auto-btn.active {
        background: var(--auto-active);
        border-color: var(--auto-active);
        color: var(--bg-primary);
    }

    .extra-actions {
        display: flex;
        align-items: center;
    }

    .toggle-controls {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
    }

    .toggle-btn {
        padding: var(--space-2xs) var(--space-lg);
        border: 1px solid var(--border-primary);
        border-radius: 6px;
        background: var(--bg-primary);
        color: var(--text-tertiary);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.15s ease;
    }

    .toggle-btn:hover {
        border-color: var(--border-secondary);
        color: var(--text-secondary);
    }

    .toggle-btn.active {
        background: var(--accent);
        border-color: var(--accent);
        color: var(--bg-primary);
    }

    .content-area {
        flex: 1;
        min-height: 0;
        display: flex;
        overflow: hidden;
    }

    .visualizer-container {
        flex: 1;
        min-height: 0;
        overflow: hidden;
    }

    .gallery-container {
        flex: 1;
        min-height: 0;
        overflow: hidden;
    }

    .stats-drawer {
        flex-shrink: 0;
        border-left: 1px solid var(--border-primary);
        background: var(--bg-secondary);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        position: relative;
    }

    .resize-handle {
        position: absolute;
        left: -3px;
        top: 0;
        bottom: 0;
        width: 6px;
        cursor: col-resize;
        z-index: 10;
    }

    .resize-handle:hover {
        background: rgba(59, 130, 246, 0.3);
    }

    .stats-drawer-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: var(--space-md) var(--space-lg);
        background: var(--bg-tertiary);
        border-bottom: 1px solid var(--border-primary);
        flex-shrink: 0;
    }

    .stats-drawer-title {
        font-size: 12px;
        font-weight: 600;
        color: var(--text-secondary);
    }

    .stats-close {
        background: none;
        border: none;
        font-size: 18px;
        color: var(--text-tertiary);
        cursor: pointer;
        padding: 0 var(--space-2xs);
        line-height: 1;
    }

    .stats-close:hover {
        color: var(--text-primary);
    }

    .stats-drawer-body {
        flex: 1;
        overflow-y: auto;
    }

    .stats-empty {
        padding: 14px var(--space-xl);
        font-size: 12px;
        line-height: 1.5;
        color: var(--text-tertiary);
    }
</style>

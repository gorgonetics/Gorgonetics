<script lang="ts">
import { onDestroy, onMount } from 'svelte';
import './geneCell.css';
import StatusPane from '#lib/components/shared/StatusPane.svelte';
import {
  getAllAppearanceDisplayInfo,
  getAllAttributeDisplayInfo,
  getAllAttributeNames,
  getAppearanceAttributes,
  getAppearanceConfig,
  getAttributeConfig,
  getAttributeMatcher,
  normalizeSpecies,
} from '#lib/services/configService.js';
import { loadRarityLookup, type RarityLookup, type RarityPopulation } from '#lib/services/frequencyService.js';
import { getGeneEffectsCached } from '#lib/services/geneService.js';
import { explainQuality } from '#lib/services/geneticQualityService.js';
import { loadPetGridFromDb } from '#lib/services/petService.js';
import { publishedImpactsChanges } from '#lib/services/publishedImpactsService.js';
import { loadGeneImpact, STUDYABLE_SPECIES, studyInputsKey } from '#lib/services/studyService.js';
import { mutations } from '#lib/stores/appearance.js';
import { corpusRevision } from '#lib/stores/corpus.js';
import { pets as petList } from '#lib/stores/pets.js';
import { settings } from '#lib/stores/settings.js';
import { EFFECT_COLORS } from '#lib/theme/gene-colors.js';
import type { AppearanceInfo, Gender, GeneType, Pet } from '#lib/types/index.js';
import { buildVisualizerFilterCSS, type ChrBreedRelevance, joinAttrs } from '#lib/utils/filterCSS.js';
import { resolveFilterClick } from '#lib/utils/filterToggle.js';
import {
  breedFor,
  effectFor,
  type GeneEffectData,
  isNoEffect,
  type ParsedChromosome,
  type ParsedGene,
} from '#lib/utils/geneAnalysis.js';
import { RARITY_BUCKET_NEVER, RARITY_STEP_LABELS } from '#lib/utils/geneFrequency.js';
import { computeGeneCellSize } from '#lib/utils/geneGridCells.js';
import {
  buildImpactCSS,
  buildImpactTooltip,
  expressedImpact,
  expressedSlot,
  formatPoints,
  type ImpactCell,
  maxAbsPoints,
  type SlotImpact,
  slotImpact,
  summarizeImpact,
} from '#lib/utils/geneImpact.js';
import {
  updateStats as accumulateStats,
  initializeStats as buildEmptyStats,
  type StatsMap,
} from '#lib/utils/geneStats.js';
import { parseBreedLockWeight } from '#lib/utils/geneticQuality.js';
import { handleGridNavigation } from '#lib/utils/keyboard.js';
import { keyedResource } from '#lib/utils/keyedResource.svelte.js';
import { buildQualityCSS, gridToLoci, qualityRows, qualityTooltip, STANDING_HINT } from '#lib/utils/qualityLens.js';
import { buildRarityCSS, type RarityCell } from '#lib/utils/rarityCSS.js';
import { buildRarityTooltip, placeRarityTooltip } from '#lib/utils/rarityTooltip.js';
import { capitalize, escapeHtml, pluralise } from '#lib/utils/string.js';
import GeneTooltip from './GeneTooltip.svelte';

const ALL_ATTRIBUTES = getAllAttributeDisplayInfo();
const FALLBACK_APPEARANCE_KEYS = getAllAppearanceDisplayInfo('beewasp').map((a) => a.key.replace(/_/g, '-'));

// Build appearance category lookup maps from configService data (avoids long if/else chains)
function buildAppearanceLookup(species: string): Map<string, string> {
  const attrs = getAppearanceAttributes(species);
  const byName = new Map<string, string>();
  for (const [key, info] of Object.entries(attrs) as [string, { name: string }][]) {
    byName.set(info.name.toLowerCase(), key);
  }
  return byName;
}

const HORSE_APPEARANCE = buildAppearanceLookup('horse');
const BEEWASP_APPEARANCE = buildAppearanceLookup('beewasp');

function categorizeAppearance(species: string, appearance: string) {
  if (!appearance || appearance === 'None') return 'appearance-neutral';
  const lower = appearance.toLowerCase();

  if (species === 'horse') {
    for (const [name, key] of HORSE_APPEARANCE) {
      if (lower.startsWith(name)) return key;
    }
  } else {
    for (const [name, key] of BEEWASP_APPEARANCE) {
      if (lower.includes(name)) return key;
    }
  }
  return 'appearance-neutral';
}

interface Props {
  pet?: Pet | null;
  /**
   * Pre-built chromosome grid to render instead of loading from the local
   * DB by `pet.id`. Used for community-catalogue previews, whose genome
   * lives in the share blob (not the local `loci`) — see `genomeTextToGrid`.
   * When set, `loadPetGridFromDb` is bypassed entirely.
   */
  gridOverride?: Record<string, ParsedChromosome> | null;
  /**
   * Population the rarity baseline is computed over (rarity view only).
   * Owned by the parent so the baseline toggle lives with the other view
   * controls. Filtered to the viewed pet's species internally.
   */
  population?: RarityPopulation;
}

/**
 * One rendered grid cell. Built ONCE per pet load with every filter/colour
 * input precomputed as a CSS class or data attribute; filtering then happens
 * entirely through an injected stylesheet (`buildVisualizerFilterCSS`) with
 * zero component re-render or DOM rebuild. Both views' colour classes are
 * baked in so the attribute↔appearance toggle is a class swap, not a rebuild.
 */
interface VisCell {
  id: string;
  type: string;
  /** Colour class for the attribute view (`gene-cell gene-<effectType> gene-<zygosity>`). */
  attributeCls: string;
  /** Colour class for the appearance view. */
  appearanceCls: string;
  /**
   * Neutral base class for the rarity view: `gene-cell` + the zygosity class
   * only, with no effect / appearance / inactive-breed colour. The injected
   * rarity stylesheet supplies the colour on top via custom properties.
   *
   * Baked here rather than computed in the template because it is **static**
   * per cell — it carries no rarity data, so it does not re-enter the async
   * rebuild trap that baking a colour class would (see the design's §4). The
   * alternative, a function call in the `{#each}`, would allocate ~1600
   * strings on every view toggle.
   */
  rarityCls: string;
  /** Active-allele attribute (attribute-view hidden filter + per-attribute stats). */
  attr: string;
  /** Delimited union of both alleles' attributes (attribute-view select filter). */
  attrs: string;
  /** Appearance category for the appearance-view filter ('' for inactive-breed). */
  appearance: string;
  /** Resolved/promoted effect type (attribute-view effect filter). */
  effectType: string;
  /** Appearance category used for appearance-view stats. */
  appearanceStatsType: string;
  /** `dominant` | `recessive` | `mixed` | `unknown` (value filter). */
  zygosity: string;
  /** Delimited attributes this cell recolours potential-positive for when singly selected. */
  ctxpos: string;
  /** Delimited attributes this cell recolours potential-negative for. */
  ctxneg: string;
  /** Active-allele effect string — the attribute-view tooltip's "Current Effect". */
  effect: string;
  /** Appearance string (or "Different breed") — the appearance-view tooltip's "Current Effect". */
  appearanceEffect: string;
}

interface ChromosomeRow {
  chromosome: string;
  cells: (VisCell | null)[][]; // [blockIndex][positionIndex]
}

interface HeaderStructure {
  sortedBlocks: string[];
  blockMaxGenes: Map<string, number>;
}

const { pet, gridOverride = null, population = { tier: 'all', pets: [] } }: Props = $props();

let loading = $state(false);
let error = $state<string | null>(null);
let currentPet = $state<{
  id: number;
  name: string;
  species: string;
  breed: string;
  gender: Gender;
  grid: Record<string, ParsedChromosome>;
} | null>(null);
let currentView = $state<'attribute' | 'appearance' | 'rarity' | 'quality' | 'impact'>('attribute');

// --- Rarity lens state ------------------------------------------------------
// `rarityLoading` is deliberately NOT the component's `loading`: that one swaps
// the whole grid for a full-pane StatusPane, so reusing it would blank the grid
// on every population toggle. The grid stays on screen; cells just read as
// missing data until the baseline arrives.
let rarityLookup = $state<RarityLookup | null>(null);
let rarityLoading = $state(false);
let rarityError = $state<string | null>(null);
/** Guards against an out-of-order baseline resolving after a newer request. */
let raritySeq = 0;
let geneEffectsDB: Record<string, Record<string, GeneEffectData>> | null = null;

// Stats
let currentStats = $state<StatsMap | null>(null);
let totalGenes = $state(0);
let neutralGenes = $state(0);
let appearanceList = $state<AppearanceInfo[]>([]);
let attributeStatNames: string[] = [];
let appearanceStatNames: string[] = [];

// Filter state — plain reactive state; changing it only regenerates the
// injected stylesheet (see the $effect below), never rebuilds the grid.
let selectedAttributes = $state<string[]>([]);
let hiddenAttributes = $state<string[]>([]);
let selectedChromosomes = $state<string[]>([]);
let hiddenChromosomes = $state<string[]>([]);
let currentEffectFilter = $state<string[]>([]);
let hiddenEffectFilters = $state<string[]>([]);
let currentValueFilter = $state<string[]>([]);
let hiddenValueFilters = $state<string[]>([]);
let currentBreedFilter = $state('');

// Per-chromosome breed relevance (horse) — drives the breed row-hide in CSS.
// $state so buildGrid()'s reassignment on a pet switch retriggers the filter
// stylesheet $effect (a plain `let` would leave stale row-hiding when the breed
// filter is active and the other reactive inputs are unchanged).
let chrBreedRelevance = $state<Record<string, ChrBreedRelevance>>({});
const isHorse = $derived(normalizeSpecies(currentPet?.species ?? '') === 'horse');

// Tooltip state
let tooltipVisible = $state(false);
let tooltipX = $state(0);
let tooltipY = $state(0);
let tooltipGeneId = $state('');
let tooltipGeneType = $state('');
let tooltipEffect = $state('');
let tooltipPotentialEffects = $state<string[]>([]);
/** Rarity view only; empty elsewhere so the other branches are unchanged. */
let tooltipSubtitle = $state('');
let tooltipEffectsLabel = $state('Potential Effects');

// Built grid
let headerStructure = $state<HeaderStructure | null>(null);
let chromosomeData = $state<ChromosomeRow[]>([]);

// Responsive cell sizing — scale the fixed-cell grid to fill its container.
let gridContainerEl = $state<HTMLDivElement>();
let gridContainerWidth = $state(0);
const totalGeneColumns = $derived.by(() => {
  const hs = headerStructure;
  if (!hs) return 0;
  let total = 0;
  for (const block of hs.sortedBlocks) total += hs.blockMaxGenes.get(block) ?? 0;
  return total;
});
const cellSize = $derived(
  computeGeneCellSize({
    containerWidth: gridContainerWidth,
    totalColumns: totalGeneColumns,
    blockCount: headerStructure?.sortedBlocks.length ?? 0,
  }),
);

$effect(() => {
  const el = gridContainerEl;
  if (!el) return;
  const ro = new ResizeObserver((entries) => {
    for (const entry of entries) gridContainerWidth = entry.contentRect.width;
  });
  ro.observe(el);
  gridContainerWidth = el.clientWidth;
  return () => ro.disconnect();
});

// Tooltip + keyboard-nav listeners are delegated on the grid container (rather
// than per-cell inline handlers) — attaching them here instead of as inline
// attributes keeps the 1576-cell grid handler-free and sidesteps the
// mouse/focus a11y lint (the keyboard path is covered via focusin/keydown).
$effect(() => {
  const el = gridContainerEl;
  if (!el) return;
  el.addEventListener('mouseover', handleGridPointerOver);
  el.addEventListener('mouseout', handleGridPointerOut);
  el.addEventListener('focusin', handleGridFocusIn);
  el.addEventListener('focusout', handleGridFocusOut);
  el.addEventListener('keydown', handleGridKeydown);
  return () => {
    el.removeEventListener('mouseover', handleGridPointerOver);
    el.removeEventListener('mouseout', handleGridPointerOut);
    el.removeEventListener('focusin', handleGridFocusIn);
    el.removeEventListener('focusout', handleGridFocusOut);
    el.removeEventListener('keydown', handleGridKeydown);
  };
});

// Gene effects DB — persists across pet selections.
let globalGeneEffectsDB: Record<string, Record<string, GeneEffectData>> = {};

// --- Injected filter stylesheet (zero rebuild / zero re-render) --------------
// A GeneVisualizer never coexists with another (pet detail OR community detail),
// so a single shared `.gene-grid-container`-scoped sheet is safe.
let filterStyleEl: HTMLStyleElement | null = null;
/** Separate sheet from the filters one — never overload that. */
let rarityStyleEl: HTMLStyleElement | null = null;
let impactStyleEl: HTMLStyleElement | null = null;
let qualityStyleEl: HTMLStyleElement | null = null;

onMount(() => {
  filterStyleEl = document.createElement('style');
  filterStyleEl.id = 'gene-visualizer-filters';
  document.head.appendChild(filterStyleEl);
  rarityStyleEl = document.createElement('style');
  rarityStyleEl.id = 'gene-visualizer-rarity';
  document.head.appendChild(rarityStyleEl);
  impactStyleEl = document.createElement('style');
  impactStyleEl.id = 'gene-visualizer-impact';
  document.head.appendChild(impactStyleEl);
  qualityStyleEl = document.createElement('style');
  qualityStyleEl.id = 'gene-visualizer-quality';
  document.head.appendChild(qualityStyleEl);
  // Warm the effect cache for the common species; the load path also loads
  // on demand, so this is a best-effort optimisation only.
  void preloadGeneEffects();
});

onDestroy(() => {
  filterStyleEl?.remove();
  filterStyleEl = null;
  rarityStyleEl?.remove();
  rarityStyleEl = null;
  impactStyleEl?.remove();
  impactStyleEl = null;
  qualityStyleEl?.remove();
  qualityStyleEl = null;
  cleanup();
});

// Load the baseline lazily: only once the lens is actually opened, and again
// when the pet's species or the population changes. Seq-guarded so a slower
// earlier request cannot overwrite a newer one.
$effect(() => {
  if (currentView !== 'rarity' || !currentPet) return;
  const species = currentPet.species;
  const pop = population;
  // A community baseline reads the cache, so a refresh must reload it; a local
  // one must not reload on it.
  if (pop.tier === 'community') void $corpusRevision;
  const mine = ++raritySeq;
  rarityLoading = true;
  rarityError = null;
  loadRarityLookup(pop, species)
    .then((lookup) => {
      if (mine !== raritySeq) return;
      rarityLookup = lookup;
      rarityLoading = false;
    })
    .catch((err: unknown) => {
      if (mine !== raritySeq) return;
      console.error('Failed to compute rarity baseline:', err);
      rarityError = 'Could not analyse rarity';
      rarityLookup = null;
      rarityLoading = false;
    });
});

/**
 * Whether the baseline in hand actually describes the grid on screen.
 *
 * `rarityLookup !== null` is not enough on its own. A lookup outlives the state
 * that produced it, so two cases would otherwise paint the grid with numbers
 * that are not about it:
 *
 * - **Mid-load.** The population toggle keeps the previous baseline until the
 *   new one resolves, so the grid would show all-pets colours under an
 *   "Analysing…" legend.
 * - **Wrong species.** The detail overlay stays mounted across a pet switch, so
 *   a Beewasp can be rendered while a Horse baseline is still in hand — and gene
 *   ids collide between species, so *every* selector still matches and the grid
 *   shades confidently from the wrong tallies.
 *
 * Until it is ready the cells read as missing data (`rarity-unscored`), which is
 * the design's loading contract and, more importantly, the only honest state:
 * bucket 0 would assert that nothing here is scarce.
 */
const rarityReady = $derived(
  currentView === 'rarity' &&
    !rarityLoading &&
    rarityLookup !== null &&
    currentPet !== null &&
    rarityLookup.species === normalizeSpecies(currentPet.species),
);

// Regenerate the rarity sheet from the baseline + the rendered cells. Cells are
// never rebuilt or re-rendered by this — only the stylesheet text changes.
$effect(() => {
  if (!rarityStyleEl) return;
  if (!rarityReady || !rarityLookup) {
    rarityStyleEl.textContent = '';
    return;
  }
  rarityStyleEl.textContent = buildRarityCSS({ cells: renderedCells(), lookup: rarityLookup });
});

// --- Impact lens ------------------------------------------------------------
// Loaded lazily, like the rarity baseline, and never through `loading` for the
// same reason: the grid stays on screen while the study table arrives. Keyed
// on the study's inputs, read whenever the pet list reloads (which every pet
// edit does), so a correction repaints the lens instead of leaving the table
// solved before it on screen.
const impactKey = $derived.by(() => {
  if (currentView !== 'impact' || !currentPet) return null;
  void $petList;
  // The published-values switch is a study input the pet list does not carry.
  void $publishedImpactsChanges;
  return studyInputsKey(currentPet.species);
});
const impact = keyedResource(() => impactKey, loadGeneImpact);
const impactData = $derived(impact.value ?? null);
const impactLoading = $derived(impact.loading);
const impactError = $derived(
  impact.error
    ? 'Could not load gene impact'
    : impactData?.studyFailed
      ? impactData.magnitudes.published?.size
        ? 'The study failed — showing published sizes only'
        : 'The study failed — showing declared effects only'
      : null,
);

/** Same readiness rule as the rarity baseline: the data must be about this species. */
const impactReady = $derived(
  currentView === 'impact' &&
    !impactLoading &&
    impactData !== null &&
    currentPet !== null &&
    impactData.species === normalizeSpecies(currentPet.species),
);

/** Each rendered cell's expressed slot, or `none` for `?` and off-breed loci. */
const impactCells = $derived.by((): { geneId: string; type: string; impact: SlotImpact }[] => {
  if (!impactReady || !impactData || !currentPet) return [];
  const sk = normalizeSpecies(currentPet.species);
  const { parsed, magnitudes } = impactData;
  const out: { geneId: string; type: string; impact: SlotImpact }[] = [];
  for (const row of chromosomeData) {
    for (const block of row.cells) {
      for (const cell of block) {
        if (!cell) continue;
        const inactive = !isGeneRelevantToBreed(sk, cell.id);
        out.push({
          geneId: cell.id,
          type: cell.type,
          impact: expressedImpact(parsed[cell.id], cell.id, cell.type, magnitudes, inactive),
        });
      }
    }
  }
  return out;
});

const impactMaxAbs = $derived(impactData ? maxAbsPoints(impactData.magnitudes) : 0);

const impactSummary = $derived(
  summarizeImpact(
    impactCells.map((c) => c.impact),
    currentPet ? getAllAttributeNames(currentPet.species).map(capitalize) : [],
  ),
);

/** Toggle an attribute filter from an impact chip, with the stats table's click rules. */
function handleImpactChipClick(attribute: string, event: MouseEvent) {
  applyAttributeFilter(attribute, event.ctrlKey || event.metaKey, event.altKey);
}

/** Whether the study covers this species at all, or only the declarations can be shown. */
const impactStudied = $derived(!!currentPet && STUDYABLE_SPECIES.includes(normalizeSpecies(currentPet.species)));

/** Below this a points label no longer fits inside a cell. */
const IMPACT_LABEL_MIN_CELL = 17;

$effect(() => {
  if (!impactStyleEl) return;
  if (!impactReady) {
    impactStyleEl.textContent = '';
    return;
  }
  const cells: ImpactCell[] = impactCells.map((c) => ({ geneId: c.geneId, fill: c.impact }));
  impactStyleEl.textContent = buildImpactCSS({
    scope: '.view-impact.gene-grid-container',
    cells,
    maxAbs: impactMaxAbs,
    labels: true,
  });
});

// --- Quality lens -----------------------------------------------------------
// The roster's Quality score for this pet, drawn per cell. Scored against the
// same population and weighting as the column — the stabled pets of the
// species and the two quality settings — so the two cannot disagree. Lazy,
// like the other lenses, and keyed on everything the score reads.
const qualityPool = $derived(
  currentPet
    ? $petList.filter((p) => p.stabled && normalizeSpecies(p.species) === normalizeSpecies(currentPet?.species ?? ''))
    : [],
);
const qualityFocus = $derived(String($settings['quality.focusBreed'] ?? ''));
const qualityLockWeight = $derived(parseBreedLockWeight($settings['quality.breedLockWeight']));
// Read from the live prop: an in-place sex edit keeps the id, so it does not
// reload `currentPet`, and a recessive is judged per sex.
const qualityGender = $derived(pet && currentPet && pet.id === currentPet.id ? pet.gender : currentPet?.gender);
const qualityKey = $derived.by(() => {
  if (currentView !== 'quality' || !currentPet) return null;
  return [
    currentPet.species,
    currentPet.id,
    qualityGender,
    pet?.content_hash ?? '',
    qualityFocus,
    qualityLockWeight ?? 'auto',
    qualityPool.map((p) => `${p.id}${p.gender}`).join(','),
  ].join('|');
});
const quality = keyedResource(
  () => qualityKey,
  () => {
    const p = currentPet;
    if (!p) return Promise.reject(new Error('No pet'));
    return explainQuality({
      species: p.species,
      petId: p.id,
      loci: gridToLoci(p.grid),
      gender: qualityGender,
      pool: qualityPool,
      focusBreed: qualityFocus,
      breedLockWeight: qualityLockWeight,
    });
  },
);
const qualityReport = $derived(currentView === 'quality' && !quality.loading ? (quality.value ?? null) : null);
const qualityError = $derived(quality.error ? 'Could not score this pet' : null);
const qualityGeneRows = $derived(qualityReport ? qualityRows(qualityReport.result.contributions) : []);
/** A gene picked in the drawer list, outlined on the grid. */
let highlightedGene = $state<string | null>(null);

/** Genes the game draws as mutated (red) for this genome, from Read stable. */
const mutatedGenes = $derived(new Set(pet?.content_hash ? ($mutations.get(pet.content_hash)?.genes ?? []) : []));

$effect(() => {
  if (!qualityStyleEl) return;
  qualityStyleEl.textContent = qualityReport
    ? buildQualityCSS({
        scope: '.view-quality.gene-grid-container',
        standing: qualityReport.standing,
        highlight: highlightedGene,
      })
    : '';
});

/** Every cell currently in the grid, as the rarity sheet needs them. */
function renderedCells(): RarityCell[] {
  const out: RarityCell[] = [];
  for (const row of chromosomeData) {
    for (const block of row.cells) {
      for (const cell of block) {
        if (cell) out.push({ geneId: cell.id, type: cell.type as GeneType });
      }
    }
  }
  return out;
}

$effect(() => {
  if (!filterStyleEl) return;
  filterStyleEl.textContent = buildVisualizerFilterCSS({
    selectedChromosomes,
    hiddenChromosomes,
    selectedAttributes,
    hiddenAttributes,
    currentEffectFilter,
    hiddenEffectFilters,
    currentValueFilter,
    hiddenValueFilters,
    currentView,
    breedFilter: currentBreedFilter,
    isHorse,
    chrBreedRelevance,
  });
});

async function preloadGeneEffects() {
  const commonSpecies = ['horse', 'beewasp'];
  await Promise.all(
    commonSpecies.map(async (species) => {
      try {
        const normalizedSpecies = normalizeSpecies(species);
        if (!globalGeneEffectsDB[normalizedSpecies]) {
          const data = await getGeneEffectsCached(species);
          if (data) globalGeneEffectsDB[normalizedSpecies] = data.effects;
        }
      } catch (err) {
        console.warn(`Failed to preload gene effects for ${species}:`, err);
      }
    }),
  );
}

// --- Single load path -------------------------------------------------------
// One trigger only. The old component loaded from BOTH onMount and a reactive
// $effect, so the initial mount raced two loads (the "About to render N DOM
// elements" warning fired twice). A single keyed effect guarantees one build.
//
// `loadedKey` is the pet actually built and displayed — set only when a load
// *finishes* (not when it starts), so a pet that changes mid-load is not
// silently acknowledged and dropped. The effect reads `loading`, so it re-runs
// when an in-flight load settles and reconciles to the latest requested pet;
// loads stay serialized (the `loading` guard) so completions can't interleave.
let loadedKey: string | null = null;
$effect(() => {
  const key = pet ? String(pet.id) : null;
  if (key === null) {
    if (loadedKey !== null || currentPet) {
      loadedKey = null;
      cleanup();
    }
    return;
  }
  // Reading `loading` makes this effect re-run when a load settles, so a pet
  // switched during an in-flight load is picked up once the earlier load ends.
  if (loading) return;
  if (key !== loadedKey) loadPetData();
});

function cleanup() {
  currentPet = null;
  currentStats = null;
  totalGenes = 0;
  neutralGenes = 0;
  selectedAttributes = [];
  hiddenAttributes = [];
  selectedChromosomes = [];
  hiddenChromosomes = [];
  currentEffectFilter = [];
  hiddenEffectFilters = [];
  currentValueFilter = [];
  hiddenValueFilters = [];
  headerStructure = null;
  chromosomeData = [];
  error = null;
}

async function loadPetData() {
  // Capture the pet at entry so a mid-load prop change can't scramble this
  // build; the effect reconciles to the newer pet once this load settles.
  const p = pet;
  if (!p || loading) return;
  try {
    loading = true;
    error = null;

    const grid = gridOverride ?? (await loadPetGridFromDb(p.id));
    currentPet = { id: p.id, name: p.name, species: p.species, breed: p.breed, gender: p.gender, grid };

    await loadGeneEffectsForSpecies(p.species);
    loadAppearanceConfigForSpecies(p.species);

    buildGrid();
  } catch (err: unknown) {
    error = `Failed to load pet: ${err instanceof Error ? err.message : String(err)}`;
    console.error('❌ Error loading pet data:', err);
    headerStructure = null;
    chromosomeData = [];
  } finally {
    // Mark this pet as built (success or error) so the effect won't re-load it,
    // then drop `loading` — that flip re-runs the effect, which reconciles to a
    // pet that changed while this load was in flight.
    loadedKey = String(p.id);
    loading = false;
  }
}

async function loadGeneEffectsForSpecies(species: string) {
  const normalizedSpecies = normalizeSpecies(species);
  if (globalGeneEffectsDB[normalizedSpecies]) {
    geneEffectsDB = globalGeneEffectsDB;
    return;
  }
  const data = await getGeneEffectsCached(species);
  if (data) globalGeneEffectsDB[normalizedSpecies] = data.effects;
  geneEffectsDB = globalGeneEffectsDB;
}

function loadAppearanceConfigForSpecies(species: string) {
  if (!species) {
    appearanceList = [];
    return;
  }
  const config = getAppearanceConfig(normalizeSpecies(species));
  appearanceList = config.appearance_attributes || [];
}

// --- Effect / breed helpers (shared by cell build + tooltip) ----------------

function getGeneEffect(speciesKey: string, geneId: string, geneType: string) {
  return effectFor(geneEffectsDB?.[speciesKey]?.[geneId], geneType);
}

function getGeneAppearance(speciesKey: string, geneId: string) {
  if (!geneEffectsDB) return 'No appearance effect';
  const geneData = geneEffectsDB[speciesKey]?.[geneId];
  if (
    !geneData?.appearance ||
    geneData.appearance === 'None' ||
    geneData.appearance.includes('String for me to fill')
  ) {
    return 'No appearance effect';
  }
  return geneData.appearance;
}

function getGeneBreed(speciesKey: string, geneId: string) {
  return breedFor(geneEffectsDB?.[speciesKey]?.[geneId]);
}

/** Breed-inactive styling is a property of the PET's own breed, not the filter. */
function isGeneRelevantToBreed(speciesKey: string, geneId: string) {
  if (speciesKey !== 'horse') return true;
  const petBreed = pet?.breed;
  if (!petBreed || petBreed === 'Mixed') return true;
  const geneBreed = getGeneBreed(speciesKey, geneId);
  return !geneBreed || geneBreed === petBreed;
}

/** Whether either allele carries a real (non-neutral) effect. */
function hasAnyPotentialEffect(speciesKey: string, geneId: string) {
  const d = getGeneEffect(speciesKey, geneId, 'D');
  const r = getGeneEffect(speciesKey, geneId, 'R');
  return (!isNoEffect(d) && d.trim() !== '') || (!isNoEffect(r) && r.trim() !== '');
}

/** The promoted potential type for a neutral gene, or null. */
function analyzePotentialEffectType(speciesKey: string, geneId: string): string | null {
  const d = getGeneEffect(speciesKey, geneId, 'D');
  const r = getGeneEffect(speciesKey, geneId, 'R');
  let hasPositive = false;
  let hasNegative = false;
  if (!isNoEffect(d)) {
    if (d.includes('+')) hasPositive = true;
    if (d.includes('-')) hasNegative = true;
  }
  if (!isNoEffect(r)) {
    if (r.includes('+')) hasPositive = true;
    if (r.includes('-')) hasNegative = true;
  }
  if (hasPositive) return 'potential-positive';
  if (hasNegative) return 'potential-negative';
  return null;
}

// --- Build the grid (once per pet) ------------------------------------------

function buildGrid() {
  const petData = currentPet;
  if (!petData?.grid || Object.keys(petData.grid).length === 0) {
    headerStructure = null;
    chromosomeData = [];
    currentStats = null;
    totalGenes = 0;
    neutralGenes = 0;
    return;
  }

  if (import.meta.env.DEV) console.time('🚀 Gene Visualization Build');

  const speciesKey = normalizeSpecies(petData.species);
  const parsedGenes = petData.grid;
  const matcher = getAttributeMatcher(speciesKey);

  // Resolve the per-view stat attribute name lists once.
  const attrConfig = getAttributeConfig(speciesKey);
  attributeStatNames = attrConfig ? attrConfig.all_attribute_names.map(capitalize) : ALL_ATTRIBUTES.map((a) => a.key);
  const apConfig = getAppearanceConfig(speciesKey);
  appearanceStatNames = apConfig ? apConfig.appearance_attribute_names : FALLBACK_APPEARANCE_KEYS;

  // Per-chromosome breed relevance (horse only) → row hide via CSS.
  chrBreedRelevance = {};
  if (speciesKey === 'horse') {
    const speciesEffects = geneEffectsDB?.[speciesKey] ?? {};
    for (const [geneId, data] of Object.entries(speciesEffects)) {
      const chr = geneId.replace(/[A-Z].*/i, '');
      if (!chrBreedRelevance[chr]) chrBreedRelevance[chr] = { generic: false, breeds: new Set() };
      if (!data.breed) chrBreedRelevance[chr].generic = true;
      else chrBreedRelevance[chr].breeds.add(data.breed);
    }
  }

  const cellCache = new Map<string, VisCell>();
  const makeCell = (gene: ParsedGene): VisCell => {
    const cacheKey = `${gene.id}_${gene.type}`;
    const cached = cellCache.get(cacheKey);
    if (cached) return cached;

    const zygosity =
      gene.type === 'D'
        ? 'dominant'
        : gene.type === 'R'
          ? 'recessive'
          : gene.type === 'x'
            ? 'mixed'
            : gene.type === '?'
              ? 'unknown'
              : 'recessive';

    const relevant = isGeneRelevantToBreed(speciesKey, gene.id);
    const activeEffect = getGeneEffect(speciesKey, gene.id, gene.type);

    // Attribute-view type + active attribute (mirrors the old analyzeGeneEffect
    // attribute branch, plus the neutral→potential promotion done afterwards).
    let effectType: string;
    let activeAttr = '';
    if (!relevant) {
      effectType = 'inactive-breed';
    } else if (isNoEffect(activeEffect)) {
      effectType = 'neutral';
    } else {
      activeAttr = matcher.findFirst(activeEffect) ?? '';
      const isPotential = activeEffect.includes('?') || activeEffect.toLowerCase().includes('potential');
      const hasPlus = activeEffect.includes('+');
      const hasMinus = activeEffect.includes('-');
      if (isPotential && hasPlus) effectType = 'potential-positive';
      else if (isPotential && hasMinus) effectType = 'potential-negative';
      else if (!isPotential && hasPlus) effectType = 'positive';
      else if (!isPotential && hasMinus) effectType = 'negative';
      else effectType = 'neutral';
    }
    if (effectType === 'neutral' && hasAnyPotentialEffect(speciesKey, gene.id)) {
      const pt = analyzePotentialEffectType(speciesKey, gene.id);
      if (pt) effectType = pt;
    }
    const inactiveBreed = effectType === 'inactive-breed';

    // Appearance-view category + the appearance-view tooltip string (the old
    // analyzeGeneEffect appearance branch used the appearance text, or
    // "Different breed" for an inactive-breed gene).
    const appearanceString = getGeneAppearance(speciesKey, gene.id);
    const appearanceCategory = categorizeAppearance(speciesKey, appearanceString);
    const appearance = inactiveBreed ? '' : appearanceCategory;
    const appearanceStatsType = inactiveBreed ? 'inactive-breed' : appearanceCategory;
    const appearanceEffect = inactiveBreed ? 'Different breed' : appearanceString;

    // Both alleles' attributes (either-allele attribute select filter) + the
    // contextual-recolor targets (old getContextualAnalysis).
    const dEff = getGeneEffect(speciesKey, gene.id, 'D');
    const rEff = getGeneEffect(speciesKey, gene.id, 'R');
    const attrSet = new Set<string>();
    if (!isNoEffect(dEff)) for (const a of matcher.findAll(dEff)) attrSet.add(a);
    if (!isNoEffect(rEff)) for (const a of matcher.findAll(rEff)) attrSet.add(a);
    const attrs = joinAttrs(attrSet);

    const ctxPosSet = new Set<string>();
    const ctxNegSet = new Set<string>();
    if (!inactiveBreed) {
      for (const a of attrSet) {
        if (a === activeAttr) continue;
        for (const eff of [dEff, rEff]) {
          if (isNoEffect(eff)) continue;
          if (eff.includes(a)) {
            if (eff.includes('+')) {
              ctxPosSet.add(a);
              break;
            }
            if (eff.includes('-')) {
              ctxNegSet.add(a);
              break;
            }
          }
        }
      }
    }
    const ctxpos = joinAttrs(ctxPosSet);
    const ctxneg = joinAttrs(ctxNegSet);

    const zygCls = `gene-${zygosity}`;
    let attributeCls: string;
    let appearanceCls: string;
    let rarityCls: string;
    if (gene.type === '?') {
      attributeCls = 'gene-cell gene-neutral gene-unknown';
      appearanceCls = 'gene-cell gene-neutral gene-unknown';
      // Keep both classes: `.gene-neutral.gene-unknown` is what carries the
      // dashed "not revealed" style, and the rarity view wants it unchanged.
      rarityCls = 'gene-cell gene-neutral gene-unknown';
    } else {
      attributeCls = `gene-cell gene-${effectType} ${zygCls}`;
      const appType = inactiveBreed ? 'inactive-breed' : appearanceCategory || 'appearance-neutral';
      appearanceCls = `gene-cell gene-${appType} ${zygCls}`;
      // No effect / appearance / inactive-breed colour class. Dropping
      // `gene-inactive-breed` matters most: its greys are `!important` and
      // would defeat the rarity fill on wrong-breed cells — 84% of a horse
      // genome — which is exactly where the cross-breed signal lives.
      rarityCls = `gene-cell ${zygCls}`;
    }

    const cell: VisCell = {
      id: gene.id,
      type: gene.type,
      attributeCls,
      appearanceCls,
      rarityCls,
      attr: activeAttr,
      attrs,
      appearance,
      effectType,
      appearanceStatsType,
      zygosity,
      ctxpos,
      ctxneg,
      effect: activeEffect,
      appearanceEffect,
    };
    cellCache.set(cacheKey, cell);
    return cell;
  };

  // Collect block shape.
  const allBlocks = new Set<string>();
  const blockMaxGenes = new Map<string, number>();
  for (const chromosome of Object.values(parsedGenes)) {
    const perBlock = new Map<string, number>();
    for (const gene of chromosome.allGenes) {
      allBlocks.add(gene.block);
      perBlock.set(gene.block, (perBlock.get(gene.block) || 0) + 1);
    }
    for (const [block, count] of perBlock) {
      blockMaxGenes.set(block, Math.max(blockMaxGenes.get(block) || 0, count));
    }
  }

  const sortedBlocks = Array.from(allBlocks).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const sortedChromosomes = Object.entries(parsedGenes).sort(([a], [b]) => parseInt(a, 10) - parseInt(b, 10));

  const rows: ChromosomeRow[] = sortedChromosomes.map(([chromosome, data]) => {
    const genesByBlock = new Map<string, ParsedGene[]>();
    for (const gene of data.allGenes) {
      const list = genesByBlock.get(gene.block);
      if (list) list.push(gene);
      else genesByBlock.set(gene.block, [gene]);
    }
    const cells: (VisCell | null)[][] = sortedBlocks.map((block) => {
      const genesInBlock = genesByBlock.get(block) || [];
      const max = blockMaxGenes.get(block) || 0;
      const out: (VisCell | null)[] = new Array(max);
      for (let i = 0; i < max; i++) out[i] = genesInBlock[i] ? makeCell(genesInBlock[i]) : null;
      return out;
    });
    return { chromosome, cells };
  });

  if (import.meta.env.DEV) {
    let totalDOMElements = 0;
    const chromosomeCount = Object.keys(parsedGenes).length;
    for (const maxGenes of blockMaxGenes.values()) totalDOMElements += chromosomeCount * maxGenes;
    console.warn(`ℹ️ Rendering ${totalDOMElements} gene cells (${chromosomeCount} chromosomes × blocks × genes)`);
  }

  headerStructure = { sortedBlocks, blockMaxGenes };
  chromosomeData = rows;
  computeStats();

  if (import.meta.env.DEV) console.timeEnd('🚀 Gene Visualization Build');
}

// Stats depend on (pet, view) only — never on filters — so they recompute on
// load and on view change, not per filter click.
function computeStats() {
  // These stats are attribute/appearance-specific: `buildEmptyStats` has no
  // bucket shape for rarity or impact. The drawer stays mounted in both
  // (unmounting it would resize the grid); rarity swaps its body for a note,
  // and impact reads `impactSummary` through `getStatsData` instead. So there
  // is nothing to recompute; leave the last computed stats in place.
  if (currentView === 'rarity' || currentView === 'impact' || currentView === 'quality') return;
  const view = currentView;
  const names = view === 'attribute' ? attributeStatNames : appearanceStatNames;
  const stats = buildEmptyStats(view, names);
  let total = 0;
  for (const row of chromosomeData) {
    for (const block of row.cells) {
      for (const cell of block) {
        if (!cell) continue;
        total++;
        const analysis =
          view === 'attribute'
            ? { type: cell.effectType, attribute: cell.attr || null }
            : { type: cell.appearanceStatsType, attribute: cell.appearanceStatsType };
        accumulateStats(stats, analysis, cell.type, view);
      }
    }
  }
  currentStats = stats;
  const inactiveRaw = stats['inactive-breed'];
  const inactiveCount = typeof inactiveRaw === 'number' ? inactiveRaw : 0;
  totalGenes = total - inactiveCount;
  if (view === 'attribute') {
    neutralGenes = typeof stats.neutral === 'number' ? stats.neutral : 0;
  } else {
    neutralGenes = typeof stats['appearance-neutral'] === 'number' ? stats['appearance-neutral'] : 0;
  }
}

// --- Tooltip (event-delegated; no per-cell components / handlers) -----------

// The potential-effect lines are rendered via {@html} in GeneTooltip, so any
// DB/genome-file text interpolated into them is escaped by `escapeHtml`. (The
// "Current Effect" itself is a plain text binding in GeneTooltip and needs no
// escaping here.)

function showTooltipForCell(cell: HTMLElement, clientX: number, clientY: number) {
  const geneId = cell.dataset.geneId ?? '';
  const geneType = cell.dataset.geneType ?? '';

  if (currentView === 'rarity') {
    const sk = currentPet ? normalizeSpecies(currentPet.species) : '';
    // The same readiness gate the fills use: a baseline that is loading or was
    // built for another species must not be quoted as this locus's evidence.
    // `null` makes the card read "Analysing…" instead.
    const { subtitle, lines } = buildRarityTooltip(
      rarityReady ? rarityLookup : null,
      geneId,
      capitalize(currentPet?.species ?? 'pets'),
      {
        dominant: getGeneEffect(sk, geneId, 'D'),
        recessive: getGeneEffect(sk, geneId, 'R'),
      },
    );
    const { x, y } = placeRarityTooltip(clientX, clientY, lines.length, {
      width: window.innerWidth,
      height: window.innerHeight,
    });

    tooltipX = x;
    tooltipY = y;
    tooltipGeneId = geneId;
    tooltipGeneType = geneType;
    tooltipEffect = '';
    tooltipSubtitle = subtitle;
    tooltipEffectsLabel = 'Rarity';
    tooltipPotentialEffects = lines;
    tooltipVisible = true;
    return;
  }
  if (currentView === 'quality') {
    const { subtitle, lines } = qualityReport
      ? qualityTooltip(geneId, qualityReport.standing.get(geneId), qualityReport.result.contributions)
      : { subtitle: qualityError ?? 'Scoring…', lines: [] };
    const { x, y } = placeRarityTooltip(clientX, clientY, lines.length, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    tooltipX = x;
    tooltipY = y;
    tooltipGeneId = geneId;
    tooltipGeneType = geneType;
    tooltipEffect = '';
    tooltipSubtitle = subtitle;
    tooltipEffectsLabel = 'Quality';
    tooltipPotentialEffects = lines;
    tooltipVisible = true;
    return;
  }
  if (currentView === 'impact') {
    const sk = currentPet ? normalizeSpecies(currentPet.species) : '';
    const gd = impactReady ? impactData?.parsed[geneId] : undefined;
    const magnitudes = impactData?.magnitudes;
    let subtitle = '';
    let lines: string[] = [];
    if (!impactReady || !magnitudes) {
      subtitle = impactError ?? 'Loading…';
    } else if (!isGeneRelevantToBreed(sk, geneId)) {
      subtitle = `${getGeneBreed(sk, geneId)} breed only — no effect on this pet`;
    } else {
      ({ subtitle, lines } = buildImpactTooltip(
        slotImpact(gd, geneId, 'dominant', magnitudes),
        slotImpact(gd, geneId, 'recessive', magnitudes),
        expressedSlot(geneType),
      ));
      if (expressedSlot(geneType) === null) subtitle = 'Not revealed — nothing known is expressed';
    }
    const { x, y } = placeRarityTooltip(clientX, clientY, lines.length, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    tooltipX = x;
    tooltipY = y;
    tooltipGeneId = geneId;
    tooltipGeneType = geneType;
    tooltipEffect = '';
    tooltipSubtitle = subtitle;
    tooltipEffectsLabel = 'Impact';
    tooltipPotentialEffects = lines;
    tooltipVisible = true;
    return;
  }
  tooltipSubtitle = '';
  // Restate GeneTooltip's own default rather than '' — passing an empty string
  // would override the default and blank the heading in the other views.
  tooltipEffectsLabel = 'Potential Effects';
  // "Current Effect" is view-specific: the attribute-view effect string in the
  // attribute view, the appearance string (or "Different breed") in appearance.
  const effectInfo = currentView === 'appearance' ? (cell.dataset.appearanceEffect ?? '') : (cell.dataset.effect ?? '');

  const potentialEffects: string[] = [];
  if (currentPet) {
    const sk = normalizeSpecies(currentPet.species);
    const dominantEffect = getGeneEffect(sk, geneId, 'D');
    const recessiveEffect = getGeneEffect(sk, geneId, 'R');

    if (geneType !== 'D' && !isNoEffect(dominantEffect)) {
      const color = dominantEffect.includes('+')
        ? EFFECT_COLORS.positive
        : dominantEffect.includes('-')
          ? EFFECT_COLORS.negative
          : '#666';
      potentialEffects.push(`If Dominant: <span style="color: ${color}">${escapeHtml(dominantEffect)}</span>`);
    }
    if (geneType !== 'R' && !isNoEffect(recessiveEffect)) {
      const color = recessiveEffect.includes('+')
        ? EFFECT_COLORS.positive
        : recessiveEffect.includes('-')
          ? EFFECT_COLORS.negative
          : '#666';
      potentialEffects.push(`If Recessive: <span style="color: ${color}">${escapeHtml(recessiveEffect)}</span>`);
    }

    const geneBreed = getGeneBreed(sk, geneId);
    if (!isGeneRelevantToBreed(sk, geneId) && geneBreed) {
      potentialEffects.push(
        `<span style="color: #9ca3af">⚬ ${escapeHtml(geneBreed)} breed only — no effect on this pet</span>`,
      );
    }
  }

  const tooltipWidth = 250;
  const baseHeight = 45;
  const effectHeight = 20;
  const potentialEffectHeight = 15;
  const tooltipHeight =
    baseHeight + (!isNoEffect(effectInfo) ? effectHeight : 0) + potentialEffects.length * potentialEffectHeight;
  const offset = 12;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;

  let x = clientX + offset;
  let y = clientY + offset;
  if (x + tooltipWidth > viewportWidth) x = clientX - tooltipWidth - offset;
  if (y + tooltipHeight > viewportHeight) y = clientY - tooltipHeight - offset;
  if (y < 0) y = clientY + offset;
  if (x < 0) x = clientX + offset;

  tooltipX = x;
  tooltipY = y;
  tooltipGeneId = geneId;
  tooltipGeneType = geneType;
  tooltipEffect = effectInfo;
  tooltipPotentialEffects = potentialEffects;
  tooltipVisible = true;
}

function cellFromEvent(e: Event): HTMLElement | null {
  const target = e.target as HTMLElement | null;
  return target?.closest?.('.gene-cell[data-gene-id]') ?? null;
}

function handleGridPointerOver(e: MouseEvent) {
  const cell = cellFromEvent(e);
  if (cell) showTooltipForCell(cell, e.clientX, e.clientY);
}

function handleGridPointerOut(e: MouseEvent) {
  const cell = cellFromEvent(e);
  if (!cell) return;
  const to = e.relatedTarget as Node | null;
  if (to && cell.contains(to)) return;
  tooltipVisible = false;
}

function handleGridFocusIn(e: FocusEvent) {
  const cell = cellFromEvent(e);
  if (!cell) return;
  const rect = cell.getBoundingClientRect();
  showTooltipForCell(cell, rect.left + rect.width / 2, rect.top);
}

function handleGridFocusOut() {
  tooltipVisible = false;
}

function handleGridKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    tooltipVisible = false;
    return;
  }
  const active = document.activeElement as HTMLElement | null;
  const activeCell = (active?.closest?.('.gene-cell[data-gene-id]') as HTMLElement | null) ?? null;
  if ((e.key === 'Enter' || e.key === ' ') && activeCell) {
    e.preventDefault();
    const rect = activeCell.getBoundingClientRect();
    showTooltipForCell(activeCell, rect.left + rect.width / 2, rect.top);
    return;
  }
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;

  const container = e.currentTarget as HTMLElement;
  const cells = Array.from(container.querySelectorAll<HTMLElement>('.gene-cell[role="button"]'));
  const current = activeCell ? cells.indexOf(activeCell) : -1;
  if (current < 0) return;
  const row = activeCell?.closest('tr');
  const cols = row ? row.querySelectorAll('.gene-cell[role="button"]').length : 1;
  handleGridNavigation(cells, current, e, cols);
}

// --- Filter actions (state-only; the injected sheet reacts) -----------------

function toggleChromosomeFilter(chromosome: string, ctrlKey = false, altKey = false) {
  if (altKey) {
    hiddenChromosomes = hiddenChromosomes.includes(chromosome)
      ? hiddenChromosomes.filter((c) => c !== chromosome)
      : [...hiddenChromosomes, chromosome];
  } else if (ctrlKey) {
    selectedChromosomes = selectedChromosomes.includes(chromosome)
      ? selectedChromosomes.filter((c) => c !== chromosome)
      : [...selectedChromosomes, chromosome];
  } else {
    selectedChromosomes = selectedChromosomes.length === 1 && selectedChromosomes[0] === chromosome ? [] : [chromosome];
  }
}

function handleLegendFilterClick(filterType: string, event: MouseEvent | KeyboardEvent) {
  const isCtrlClick = event.ctrlKey || event.metaKey;
  const isAltClick = event.altKey;

  if (currentView === 'attribute') {
    if (['positive', 'negative', 'neutral', 'potential-positive', 'potential-negative'].includes(filterType)) {
      handleEffectFilter(filterType, isCtrlClick, isAltClick);
    } else if (['dominant', 'recessive', 'mixed', 'unknown'].includes(filterType)) {
      handleValueFilter(filterType, isCtrlClick, isAltClick);
    }
  } else {
    handleAppearanceFilter(filterType, isCtrlClick, isAltClick);
  }
}

function handleEffectFilter(effectType: string, isCtrlClick = false, isAltClick = false) {
  const result = resolveFilterClick(currentEffectFilter, hiddenEffectFilters, effectType, isCtrlClick, isAltClick);
  currentEffectFilter = result.selected;
  hiddenEffectFilters = result.hidden;
}

function handleValueFilter(valueType: string, isCtrlClick = false, isAltClick = false) {
  const valueMap: Record<string, string> = {
    dominant: 'gene-dominant',
    recessive: 'gene-recessive',
    mixed: 'gene-mixed',
    unknown: 'gene-unknown',
  };
  const mappedValueType = valueMap[valueType] || valueType;
  const result = resolveFilterClick(currentValueFilter, hiddenValueFilters, mappedValueType, isCtrlClick, isAltClick);
  currentValueFilter = result.selected;
  hiddenValueFilters = result.hidden;
}

function handleAppearanceFilter(appearanceType: string, isCtrlClick = false, isAltClick = false) {
  let attributeGroups: string[] = [];
  switch (appearanceType) {
    case 'body-color':
      attributeGroups = ['body-color-hue', 'body-color-saturation', 'body-color-intensity'];
      break;
    case 'wing-color':
      attributeGroups = ['wing-color-hue', 'wing-color-saturation', 'wing-color-intensity'];
      break;
    case 'deformity':
      attributeGroups = ['leg-deformity', 'antenna-deformity'];
      break;
    case 'particles':
      attributeGroups = ['particles', 'particle-location'];
      break;
    case 'glow':
      attributeGroups = ['glow'];
      break;
    case 'neutral':
      attributeGroups = ['appearance-neutral'];
      break;
    case 'scale':
      attributeGroups = ['scale'];
      break;
    case 'attributes':
      attributeGroups = ['attributes'];
      break;
    case 'selector':
      attributeGroups = ['selector'];
      break;
    case 'horn':
      attributeGroups = ['horn'];
      break;
    case 'aura':
      attributeGroups = ['aura'];
      break;
    case 'coat':
      attributeGroups = ['coat'];
      break;
    case 'face-markings':
      attributeGroups = ['face-markings'];
      break;
    case 'hair':
      attributeGroups = ['hair'];
      break;
    case 'leg-markings':
      attributeGroups = ['leg-markings'];
      break;
    case 'magical':
      attributeGroups = ['magical'];
      break;
    case 'markings':
      attributeGroups = ['markings'];
      break;
    case 'body-scale':
    case 'wing-scale':
    case 'head-scale':
    case 'tail-scale':
    case 'antenna-scale':
      attributeGroups = ['body-scale', 'wing-scale', 'head-scale', 'tail-scale', 'antenna-scale'];
      break;
  }

  for (const attr of attributeGroups) {
    if (isAltClick) {
      hiddenAttributes = hiddenAttributes.includes(attr)
        ? hiddenAttributes.filter((a) => a !== attr)
        : [...hiddenAttributes, attr];
    } else if (isCtrlClick) {
      selectedAttributes = selectedAttributes.includes(attr)
        ? selectedAttributes.filter((a) => a !== attr)
        : [...selectedAttributes, attr];
    }
  }
  if (!isAltClick && !isCtrlClick) {
    const allSelected = attributeGroups.every((a) => selectedAttributes.includes(a));
    if (allSelected) {
      selectedAttributes = selectedAttributes.filter((a) => !attributeGroups.includes(a));
    } else {
      const next = [...selectedAttributes];
      for (const a of attributeGroups) if (!next.includes(a)) next.push(a);
      selectedAttributes = next;
    }
  }
}

// --- Exported API (unchanged signatures for PetVisualization / community) ----

/** Select, add or hide an attribute, with the stats table's click rules. */
function applyAttributeFilter(attribute: string, ctrlKey: boolean, altKey: boolean) {
  const result = resolveFilterClick(selectedAttributes, hiddenAttributes, attribute, ctrlKey, altKey);
  selectedAttributes = result.selected;
  hiddenAttributes = result.hidden;
}

export function handleAttributeFilter(event: CustomEvent<{ attribute: string; ctrlKey: boolean; altKey: boolean }>) {
  const { attribute, ctrlKey, altKey } = event.detail;
  applyAttributeFilter(attribute, ctrlKey, altKey);
}

/** The views this component can render. Anything else coerces to `attribute`. */
const VIEWS = ['attribute', 'appearance', 'rarity', 'quality', 'impact'] as const;

export function handleViewChange(view: string) {
  // The coercion is load-bearing: an unrecognised value must not leave the
  // component in a view the template cannot render. Membership in VIEWS rather
  // than a ternary chain, so adding a view means adding it there — not editing
  // a condition that silently no-ops when missed.
  currentView = (VIEWS as readonly string[]).includes(view) ? (view as (typeof VIEWS)[number]) : 'attribute';
  highlightedGene = null;
  computeStats();
}

/**
 * Outline a gene and scroll it into view; the same gene again clears it.
 * Used by the Quality drawer list.
 */
export function highlightGene(geneId: string) {
  highlightedGene = highlightedGene === geneId ? null : geneId;
  if (!highlightedGene) return;
  const cell = gridContainerEl?.querySelector<HTMLElement>(`.gene-cell[data-gene-id="${CSS.escape(geneId)}"]`);
  cell?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

export function setBreedFilter(breed: string) {
  currentBreedFilter = breed;
}

/**
 * The drawer's view of this grid. Every field is read from reactive state, so
 * a parent that calls this inside `$derived` stays current with no callback:
 * filter clicks, view switches and impact totals arriving later all re-run it.
 */
export function getStatsData() {
  return {
    currentStats,
    impactRows: impactReady ? impactSummary : null,
    quality: qualityReport
      ? {
          rows: qualityGeneRows,
          share: qualityReport.share,
          total: qualityReport.result.atRiskCapability,
          inStable: qualityReport.inStable,
          meaningful: qualityReport.meaningful,
        }
      : null,
    highlightedGene,
    currentView,
    selectedAttributes,
    hiddenAttributes,
    totalGenes,
    neutralGenes,
    petSpecies: currentPet?.species,
  };
}

const blockIndices = $derived.by(() => {
  const hs = headerStructure;
  if (!hs) return {} as Record<string, number[]>;
  const out: Record<string, number[]> = {};
  for (const block of hs.sortedBlocks) {
    out[block] = Array.from({ length: hs.blockMaxGenes.get(block) ?? 0 }, (_, i) => i);
  }
  return out;
});
</script>

<div class="gene-visualizer">
    {#if loading}
        <div class="visualizer-state"><StatusPane variant="loading" body="Loading gene data..." /></div>
    {:else if error}
        <div class="visualizer-state"><StatusPane variant="error" body={`Error: ${error}`} /></div>
    {:else if !currentPet}
        <div class="visualizer-state"><StatusPane variant="empty" body="Select a pet to visualize its genes" /></div>
    {:else}
        <div class="visualizer-content">
            <div class="gene-section">
                <!-- Legend — clickable dual-encoding (effect colour / value zygosity) filters -->
                <div class="gene-legend">
                    <div class="legend-items">
                        {#if currentView === "attribute"}
                            <div class="legend-row">
                                <span class="legend-label legend-label-effect">Effect:</span>

                                {#each [["positive", "Positive", "dominant"], ["potential-positive", "Potential Positive", "dominant"], ["neutral", "Neutral", "dominant"], ["potential-negative", "Potential Negative", "dominant"], ["negative", "Negative", "dominant"]] as [key, label, zyg] (key)}
                                    <span
                                        class="legend-item effect-legend-item {currentEffectFilter.includes(key) ? 'selected' : ''} {hiddenEffectFilters.includes(key) ? 'hidden-effect' : ''}"
                                        role="button"
                                        tabindex="0"
                                        onclick={(e) => handleLegendFilterClick(key, e)}
                                        onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleLegendFilterClick(key, e); }}
                                    >
                                        <span class="gene-cell gene-{key} gene-{zyg}"></span>
                                        <span>{label}</span>
                                    </span>
                                {/each}

                                <span class="legend-label legend-label-value">Value:</span>

                                {#each [["dominant", "Dominant"], ["recessive", "Recessive"], ["mixed", "Mixed"], ["unknown", "Unknown"]] as [key, label] (key)}
                                    {@const stateKey = `gene-${key}`}
                                    <span
                                        class="legend-item value-legend-item {currentValueFilter.includes(stateKey) ? 'selected' : ''} {hiddenValueFilters.includes(stateKey) ? 'hidden-effect' : ''}"
                                        role="button"
                                        tabindex="0"
                                        onclick={(e) => handleLegendFilterClick(key, e)}
                                        onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleLegendFilterClick(key, e); }}
                                    >
                                        <span class="gene-cell gene-neutral gene-{key}"></span>
                                        <span>{label}</span>
                                    </span>
                                {/each}
                            </div>
                        {:else if currentView === "rarity"}
                            <!-- Diverging bar, not a one-way ramp: it teaches the
                                 whole model at a glance — two arms, a shared
                                 common centre, hue saying which allele is scarce. -->
                            <div class="legend-row rarity-legend" data-testid="rarity-legend">
                                <span class="legend-label">Rare recessive</span>
                                {#each [5, 4, 3, 2, 1] as b (b)}
                                    <span
                                        class="rarity-swatch"
                                        class:rarity-swatch-never={b === RARITY_BUCKET_NEVER}
                                        style="background: var(--rarity-r-{b})"
                                        title={RARITY_STEP_LABELS[b]}
                                    ></span>
                                {/each}
                                <span class="rarity-swatch" style="background: var(--rarity-neutral)" title="Common"></span>
                                {#each [1, 2, 3, 4, 5] as b (b)}
                                    <span
                                        class="rarity-swatch"
                                        class:rarity-swatch-never={b === RARITY_BUCKET_NEVER}
                                        style="background: var(--rarity-d-{b})"
                                        title={RARITY_STEP_LABELS[b]}
                                    ></span>
                                {/each}
                                <span class="legend-label">Rare dominant</span>

                                <!-- The outermost step earns its own label: it is not one more
                                     shade of scarce but the one reading you cannot breed your
                                     way to, so it is what a capture decision turns on. -->
                                <span class="rarity-swatch rarity-swatch-never rarity-key-never" style="background: var(--rarity-r-5)"></span>
                                <span class="legend-label legend-label-muted">Never seen</span>

                                <span class="rarity-swatch rarity-swatch-missing" title="Not enough data"></span>
                                <span class="legend-label legend-label-muted">No data</span>

                                <span class="legend-label legend-label-muted" data-testid="rarity-baseline">
                                    {#if rarityError}
                                        {rarityError}
                                    {:else if rarityLoading || !rarityLookup}
                                        Analysing…
                                    {:else}
                                        <!-- The POPULATION size, plus a flag when it is not
                                             the whole truth: pets studied at a lower Genetics
                                             level make the denominator vary per locus, so no
                                             single number here is right for every cell. The
                                             exact per-locus figure belongs in the tooltip,
                                             where it can be. -->
                                        {#if population.tier === "community" && rarityLookup.petCount === 0}
                                            No shared {capitalize(currentPet?.species ?? "pet")}s cached · fetch them in the Study tab
                                        {:else if population.tier === "community"}
                                            baseline: {pluralise(rarityLookup.petCount, `shared ${capitalize(currentPet?.species ?? "pet")}`)}
                                            {#if rarityLookup.refreshAdvised}
                                                <span class="rarity-coverage" data-testid="rarity-refresh-advised">· refresh in the Study tab to add the animals an older version left out</span>
                                            {/if}
                                        {:else}
                                            baseline: {pluralise(rarityLookup.petCount, capitalize(currentPet?.species ?? "pet"))}
                                        {/if}
                                        {#if rarityLookup.partialPets > 0}
                                            <span
                                                class="rarity-coverage"
                                                title="Studied at a lower Genetics level, so some loci are measured across fewer pets. Hover a cell for its own count."
                                            >· {rarityLookup.partialPets} studied less deeply</span>
                                        {/if}
                                    {/if}
                                </span>
                            </div>
                        {:else if currentView === "quality"}
                            <div class="legend-row quality-legend" data-testid="quality-legend">
                                {#each [["sole", "Only carrier"], ["lock", "Only true breeder"], ["backed", "Backed up"]] as [key, label] (key)}
                                    <span class="rarity-swatch" style="background: var(--quality-{key})" title={STANDING_HINT[key as "sole"]}></span>
                                    <span class="legend-label">{label}</span>
                                {/each}
                                <span class="rarity-swatch legend-gap" style="background: var(--impact-neutral)"></span>
                                <span class="legend-label legend-label-muted">No benefit allele</span>
                                <span class="legend-label legend-label-muted" data-testid="quality-status">
                                    {#if qualityError}
                                        {qualityError}
                                    {:else if !qualityReport}
                                        Scoring…
                                    {:else if !qualityReport.meaningful}
                                        Too few stabled {capitalize(currentPet?.species ?? "pet")}s to compare against each other.
                                    {:else}
                                        {qualityReport.result.atRiskCapability.toFixed(1)} slot-units, {qualityReport.share.toFixed(0)}% of the stable's total{qualityReport.inStable ? "" : " if added to it"}
                                    {/if}
                                </span>
                            </div>
                        {:else if currentView === "impact"}
                            <div class="legend-row impact-legend" data-testid="impact-legend">
                                {#each [4, 3, 2, 1] as l (l)}
                                    <span class="rarity-swatch" style="background: var(--impact-neg-{l})"></span>
                                {/each}
                                <span class="rarity-swatch" style="background: var(--impact-neutral)" title="No attribute effect"></span>
                                {#each [1, 2, 3, 4] as l (l)}
                                    <span class="rarity-swatch" style="background: var(--impact-pos-{l})"></span>
                                {/each}
                                <span class="legend-label">
                                    {#if impactMaxAbs > 0}Measured points, up to ±{impactMaxAbs}{:else}Measured points{/if}
                                </span>
                                <span class="rarity-swatch legend-gap" style="background: var(--impact-pos-unknown)"></span>
                                <span class="rarity-swatch" style="background: var(--impact-neg-unknown)"></span>
                                <span class="legend-label">Declared, size not measured</span>
                                <span class="legend-label legend-label-muted" data-testid="impact-status">
                                    {#if impactError}
                                        {impactError}
                                    {:else if !impactReady}
                                        Loading study…
                                    {:else if !impactStudied}
                                        The study does not cover {capitalize(currentPet?.species ?? "this species")} yet — only declared effects are shown.
                                    {/if}
                                </span>
                            </div>
                            {#if impactReady && impactSummary.length > 0}
                                <div class="legend-row impact-summary" data-testid="impact-summary">
                                    {#each impactSummary as row (row.attribute)}
                                        {@const unknown = row.unknownPositive + row.unknownNegative}
                                        <button
                                            type="button"
                                            class="impact-chip"
                                            class:selected={selectedAttributes.includes(row.attribute)}
                                            class:hidden-effect={hiddenAttributes.includes(row.attribute)}
                                            aria-pressed={selectedAttributes.includes(row.attribute)}
                                            data-attribute={row.attribute}
                                            title={`${row.known} measured, ${row.unknownPositive} unmeasured positive, ${row.unknownNegative} unmeasured negative. Click to show only genes affecting ${row.attribute}; Ctrl+click to add; Alt+click to hide.`}
                                            onclick={(e) => handleImpactChipClick(row.attribute, e)}
                                        >
                                            <span class="impact-chip-name">{row.attribute}</span>
                                            {#if row.known > 0}
                                                <span class="impact-chip-points" class:pos={row.points > 0} class:neg={row.points < 0}>{formatPoints(row.points)}</span>
                                            {/if}
                                            {#if unknown > 0}
                                                <span class="impact-chip-unknown">{unknown} unknown</span>
                                            {/if}
                                        </button>
                                    {/each}
                                </div>
                            {/if}
                        {:else if currentView === "appearance"}
                            <div class="legend-row">
                                <span class="legend-label legend-label-appearance">Appearance:</span>

                                {#each appearanceList as appearance (appearance.key)}
                                    {@const attrKey = appearance.key.replace(/_/g, "-")}
                                    <span
                                        class="legend-item appearance-legend-item {selectedAttributes.includes(attrKey) ? 'selected' : ''} {hiddenAttributes.includes(attrKey) ? 'hidden-effect' : ''}"
                                        role="button"
                                        tabindex="0"
                                        onclick={(e) => handleLegendFilterClick(attrKey, e)}
                                        onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleLegendFilterClick(attrKey, e); }}
                                    >
                                        <span class="gene-cell gene-{attrKey} gene-dominant"></span>
                                        <span>{appearance.name}</span>
                                    </span>
                                {/each}
                            </div>
                        {/if}
                    </div>
                </div>

                <!-- Gene grid — plain divs built once; filtering is CSS-only.
                     Tooltip + keyboard-nav listeners are delegated on this
                     container via addEventListener (see the $effect above). -->
                <div
                    class="gene-grid-container {currentView === 'rarity' ? 'view-rarity' : ''} {currentView === 'impact' ? 'view-impact' : ''} {currentView === 'quality' ? 'view-quality' : ''}"
                    class:rarity-unscored={currentView === "rarity" && !rarityReady}
                    class:impact-no-labels={cellSize < IMPACT_LABEL_MIN_CELL}
                    bind:this={gridContainerEl}
                    style="--cell-size: {cellSize}px"
                >
                    {#if headerStructure && chromosomeData.length > 0}
                        {#key headerStructure}
                            <table class="gene-grid-table">
                                <thead class="gene-headers">
                                    <tr>
                                        <th class="chromosome-header">Chr</th>
                                        {#each headerStructure.sortedBlocks as block (block)}
                                            {#each blockIndices[block] as i (i)}
                                                <th class="position-header {i === 0 ? 'block-label block-start' : ''}">{i === 0 ? block : ""}</th>
                                            {/each}
                                        {/each}
                                    </tr>
                                </thead>
                                <tbody class="gene-rows">
                                    {#each chromosomeData as row (row.chromosome)}
                                        <tr class="chromosome-row" data-chromosome={row.chromosome}>
                                            <td
                                                class="chromosome-label {selectedChromosomes.includes(row.chromosome) ? 'selected' : ''} {hiddenChromosomes.includes(row.chromosome) ? 'hidden-chromosome' : ''}"
                                                data-chromosome={row.chromosome}
                                                onclick={(e) => toggleChromosomeFilter(row.chromosome, e.ctrlKey || e.metaKey, e.altKey)}
                                            >{row.chromosome}</td>
                                            {#each headerStructure.sortedBlocks as block, bi (block)}
                                                {#each blockIndices[block] as i (i)}
                                                    {@const cell = row.cells[bi]?.[i] ?? null}
                                                    <td class="gene-cell-container {i === 0 ? 'block-start' : ''} {!cell ? 'empty' : ''}">
                                                        {#if cell}
                                                            <div
                                                                class={currentView === "appearance" ? cell.appearanceCls : currentView === "rarity" || currentView === "impact" || currentView === "quality" ? cell.rarityCls : cell.attributeCls}
                                                                data-gene-id={cell.id}
                                                                data-mutated={mutatedGenes.has(cell.id) ? '' : undefined}
                                                                data-gene-type={cell.type}
                                                                data-effect={cell.effect}
                                                                data-appearance-effect={cell.appearanceEffect}
                                                                data-attrs={cell.attrs}
                                                                data-attr={cell.attr}
                                                                data-appearance={cell.appearance}
                                                                data-effecttype={cell.effectType}
                                                                data-zygosity={cell.zygosity}
                                                                data-ctxpos={cell.ctxpos}
                                                                data-ctxneg={cell.ctxneg}
                                                                role="button"
                                                                tabindex="0"
                                                                aria-label={`Gene ${cell.id}${mutatedGenes.has(cell.id) ? ' (mutated)' : ''}${cell.effect ? ': ' + cell.effect : ''}`}
                                                            >{#if cell.type === "?"}<span class="gene-unknown-symbol" title="Unknown gene">?</span>{/if}</div>
                                                        {/if}
                                                    </td>
                                                {/each}
                                            {/each}
                                        </tr>
                                    {/each}
                                </tbody>
                            </table>
                        {/key}
                    {/if}
                </div>
            </div>
        </div>
    {/if}

    <GeneTooltip
        visible={tooltipVisible}
        x={tooltipX}
        y={tooltipY}
        geneId={tooltipGeneId}
        geneType={tooltipGeneType}
        effect={tooltipEffect}
        potentialEffects={tooltipPotentialEffects}
        subtitle={tooltipSubtitle}
        effectsLabel={tooltipEffectsLabel}
        valenceFromText={currentView !== "rarity" && currentView !== "impact"}
    />
</div>

<style>
    /* Gene colors defined as --gene-* CSS vars in :root in src/app.css.
       Shared .gene-cell visuals live in ./geneCell.css (imported above). */

    .visualizer-state {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .gene-visualizer {
        display: flex;
        flex-direction: column;
        height: 100%;
        background: var(--bg-primary);
        min-height: 0;
    }

    .visualizer-content {
        display: flex;
        flex-direction: column;
        flex: 1;
        min-height: 0;
    }

    .gene-section {
        padding: var(--space-xs) var(--space-sm);
        display: flex;
        flex-direction: column;
        flex: 1;
        min-height: 0;
    }

    .gene-legend {
        margin-bottom: var(--space-xs);
        flex-shrink: 0;
    }

    .legend-items {
        width: 100%;
    }

    .legend-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 0.5em;
    }

    .legend-label-effect {
        font-weight: 600;
        margin-right: 1em;
    }

    .legend-label-value {
        font-weight: 600;
        margin-left: 2em;
        margin-right: 1em;
    }

    .legend-label-appearance {
        font-weight: 600;
        margin-right: 1em;
    }

    /* Rarity legend — the swatches run edge to edge with no gap so the two arms
       read as one continuous scale meeting at a shared neutral centre, rather
       than as nine separate categories. */
    .rarity-legend {
        gap: 0.35em;
    }

    .rarity-legend .legend-label {
        font-weight: 600;
    }

    .impact-legend,
    .impact-summary {
        font-size: 11px;
        color: var(--text-secondary);
    }

    .impact-legend {
        gap: 0.35em;
    }

    .impact-legend .legend-label {
        font-weight: 600;
    }

    .impact-legend .legend-gap {
        margin-left: 1.5em;
    }

    .impact-summary {
        gap: var(--space-xs);
        margin-top: var(--space-xs);
    }

    .impact-chip {
        display: inline-flex;
        align-items: baseline;
        gap: 0.4em;
        padding: 0.15em 0.55em;
        border: 1px solid var(--border-secondary);
        border-radius: 999px;
        background: var(--bg-primary);
        font: inherit;
        color: inherit;
        cursor: pointer;
    }

    .impact-chip:hover {
        background: var(--bg-secondary);
    }

    .impact-chip.selected {
        border-color: var(--accent);
        background: var(--bg-selected);
    }

    .impact-chip.hidden-effect {
        opacity: 0.45;
        text-decoration: line-through;
    }

    .impact-chip-name {
        font-weight: 600;
    }

    .impact-chip-points {
        font-variant-numeric: tabular-nums;
        font-weight: 700;
    }

    .impact-chip-points.pos {
        color: var(--gene-positive);
    }

    .impact-chip-points.neg {
        color: var(--gene-negative);
    }

    .impact-chip-unknown {
        color: var(--text-tertiary);
    }

    .legend-label-muted {
        color: var(--text-tertiary);
        font-weight: 500;
        margin-left: 1.5em;
    }

    .rarity-swatch {
        width: 1.15em;
        height: 1.15em;
        border-radius: 3px;
        border: 1px solid var(--border-secondary);
        display: inline-block;
        margin: 0 -0.3em;
    }

    /* Same 1px width the grid's cells use, so the legend swatch shows the real
       marker rather than an exaggerated one. */
    .rarity-swatch-never {
        border-color: var(--rarity-never-edge);
    }

    .rarity-swatch-missing {
        background: var(--rarity-missing-bg);
        border: 2px dashed var(--rarity-missing-border);
        margin: 0 0.25em 0 1.5em;
    }

    /* The standalone "Never seen" key sits apart from the ramp, like the "No
       data" one. Keyed off its own class rather than sibling position: the ramp's
       outermost swatch is also a `.rarity-swatch-never` preceded by a label, so
       positional selectors put this gap inside the diverging bar. */
    .rarity-key-never {
        margin: 0 0.25em 0 1.5em;
    }

    .legend-item {
        display: flex;
        align-items: center;
        gap: 0.3em;
        font-size: 10px;
        color: var(--text-tertiary);
        white-space: nowrap;
        cursor: pointer;
        padding: var(--space-3xs) var(--space-xs);
        border-radius: 4px;
        transition: background-color 0.2s ease;
    }

    .legend-item:hover {
        background-color: var(--bg-hover);
    }

    /* Sample swatch sizing for the legend (a plain .gene-cell with no grid --cell-size) */
    .legend-item :global(.gene-cell) {
        width: 14px;
        height: 14px;
        margin: 0 var(--space-2xs) 0 0;
        pointer-events: none;
    }

    .effect-legend-item,
    .value-legend-item,
    .appearance-legend-item {
        cursor: pointer;
        transition:
            background 0.2s,
            box-shadow 0.2s,
            outline 0.2s;
    }

    .effect-legend-item.selected,
    .value-legend-item.selected,
    .appearance-legend-item.selected {
        background: var(--accent-soft) !important;
        border-radius: 6px;
        box-shadow: 0 2px 8px var(--accent-soft);
        outline: 2px solid var(--accent);
        outline-offset: 2px;
    }

    .effect-legend-item.hidden-effect,
    .value-legend-item.hidden-effect,
    .appearance-legend-item.hidden-effect {
        opacity: 0.7;
        color: var(--error-text) !important;
        text-decoration: line-through;
        filter: grayscale(0.7);
        pointer-events: auto;
        background: var(--error-bg);
        border-radius: 6px;
        box-shadow: 0 2px 8px var(--error-bg);
        outline: 2px solid var(--error);
        outline-offset: 2px;
        transition:
            opacity 0.2s,
            color 0.2s,
            outline 0.2s;
    }

    .gene-grid-container {
        flex: 1;
        min-height: 0;
        overflow: auto;
        /* Reserve the scrollbar space permanently (#436).
         *
         * Cell size is computed from this box's `contentRect.width`, which
         * EXCLUDES a vertical scrollbar that takes layout space. This box is
         * the `flex: 1` remainder under the legend and toolbar, so anything
         * that changes their height changes this box's height, which flips the
         * vertical scrollbar near the overflow boundary, which changes the
         * measured width — and a purely vertical change leaks into cell WIDTH.
         * That is what has repeatedly destabilised layout work here. */
        scrollbar-gutter: stable;
        border: 1px solid var(--border-primary);
        border-radius: 6px;
        background: var(--bg-secondary);
    }

    .gene-grid-table {
        width: auto;
        border-collapse: collapse;
        table-layout: fixed;
    }

    .gene-headers {
        position: sticky;
        top: 0;
        z-index: 10;
        background: var(--bg-secondary);
    }

    .gene-headers th {
        background: var(--bg-secondary);
        border-bottom: 1px solid var(--border-primary);
        padding: var(--space-3xs) var(--space-2xs);
        font-size: 9px;
        font-weight: normal;
        color: var(--text-secondary);
        text-align: center;
        white-space: nowrap;
    }

    .chromosome-header {
        position: sticky;
        left: 0;
        z-index: 11;
        background: var(--bg-secondary);
        font-weight: bold;
        width: 28px;
        min-width: 28px;
        max-width: 28px;
    }

    .position-header {
        width: var(--cell-size, 16px);
        min-width: var(--cell-size, 16px);
        max-width: var(--cell-size, 16px);
        font-weight: normal;
    }

    .position-header.block-label {
        font-weight: bold;
    }

    .position-header.block-start {
        padding-left: var(--space-md);
    }

    .position-header.block-start:first-of-type {
        padding-left: var(--space-3xs);
    }

    .gene-rows {
        background: var(--bg-secondary);
    }

    .chromosome-row {
        border-bottom: 1px solid var(--bg-tertiary);
    }

    .chromosome-row:hover {
        background: var(--bg-secondary);
    }

    .chromosome-label {
        position: sticky;
        left: 0;
        z-index: 1;
        background: var(--bg-secondary);
        border-right: 1px solid var(--border-primary);
        padding: 3px var(--space-3xs);
        font-size: 10px;
        font-weight: 600;
        color: var(--text-secondary);
        text-align: center;
        cursor: pointer;
        transition: background-color 0.2s ease;
        user-select: none;
        /* KEEP IN SYNC with CHR_COL_WIDTH in utils/geneGridCells.ts */
        width: 28px;
        min-width: 28px;
        max-width: 28px;
    }

    .chromosome-label:hover {
        background: var(--bg-hover);
    }

    .chromosome-label.selected {
        background: #f3e8ff;
        color: #7c3aed;
        border-left: 3px solid #7c3aed;
        font-weight: 600;
    }

    .chromosome-label.hidden-chromosome {
        background: #fff7ed;
        color: #ea580c;
        border-left: 3px solid #ea580c;
        font-weight: 600;
    }

    .gene-cell-container {
        padding: 1px;
        text-align: center;
        vertical-align: middle;
        position: relative;
        width: var(--cell-size, 16px);
    }

    .gene-cell-container.empty {
        background: var(--bg-secondary);
    }

    .gene-cell-container.block-start {
        /* KEEP IN SYNC with BLOCK_GAP in utils/geneGridCells.ts */
        padding-left: var(--space-sm);
    }

    .gene-cell-container.block-start:first-of-type {
        padding-left: 1px;
    }
</style>

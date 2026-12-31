<script lang="ts">
/**
 * Capture: capture or let go the wild animal just analysed (#367).
 *
 * A capture starts a cooldown and stable space is small, so the view answers
 * one question for the latest wild import only. A pinned hunt allele, a better
 * parent or what the active target genome needs (#674) suggests a capture: the
 * player picks the attributes they breed for, pins the alleles they want from
 * the hunt list, and everything else the animal brings is shown as information. With auto-import on it follows the game:
 * each new wild file replaces the animal shown. The sex is read in the game;
 * until it is set here, the advice is shown for both, since a recessive
 * allele is needed only by the sex that lacks it.
 */
import TargetHint from '#lib/components/capture/TargetHint.svelte';
import EmptyState from '#lib/components/shared/EmptyState.svelte';
import PageHeader from '#lib/components/shared/PageHeader.svelte';
import PetActions from '#lib/components/shared/PetActions.svelte';
import { assessWildPet, projectWildAttributes } from '#lib/services/captureService.js';
import { getAllAttributeNames, getAllAttributes, normalizeSpecies } from '#lib/services/configService.js';
import { publishedImpactsChanges } from '#lib/services/publishedImpactsService.js';
import { studyInputsKey } from '#lib/services/studyService.js';
import { getActiveTargetGenome } from '#lib/services/targetGenomeService.js';
import { guideOptions } from '#lib/stores/breeding.svelte.js';
import { captureView } from '#lib/stores/capture.svelte.js';
import { myPetsView, requestOpenPet } from '#lib/stores/mypets.svelte.js';
import { appState, pets } from '#lib/stores/pets.js';
import { settings, settingsActions } from '#lib/stores/settings.js';
import { targetEditor } from '#lib/stores/targetEditor.svelte.js';
import { Gender, GeneType } from '#lib/types/index.js';
import {
  type BreedingComparison,
  breedsBetter,
  type CaptureAdvice,
  type CaptureInfo,
  groupByAllele,
  type HuntAllele,
  pinKey,
} from '#lib/utils/captureAdvice.js';
import { type AdviceWords, targetCalls, verdictText } from '#lib/utils/captureTarget.js';
import { effectText, targetEffect } from '#lib/utils/foalOutlook.js';
import { parseBreedLockWeight } from '#lib/utils/geneticQuality.js';
import { keyedResource } from '#lib/utils/keyedResource.svelte.js';
import type { AttributeProjection } from '#lib/utils/projectedAttributes.js';
import { benefitText } from '#lib/utils/qualityLens.js';
import { capitalize, pluralise } from '#lib/utils/string.js';

const PINS_KEY = 'capture.pins';
const ATTRIBUTES_KEY = 'capture.attributes';

const wildPets = $derived($pets.filter((p) => p.wild).sort((a, b) => b.created_at.localeCompare(a.created_at)));
/**
 * The animal from the latest wild file, or `null` once it was captured. A
 * captured row keeps the created_at of its wild import, so an older wild row
 * cannot pass for the animal just analysed.
 */
const lastWildImport = $derived(
  $pets
    .filter((p) => p.wild || p.captured_at)
    .reduce((latest, p) => (p.created_at > latest ? p.created_at : latest), ''),
);
const wild = $derived(wildPets[0] && wildPets[0].created_at === lastWildImport ? wildPets[0] : null);
const species = $derived(wild ? normalizeSpecies(wild.species) : '');
const sex = $derived(wild ? (captureView.sexOf[wild.id] ?? null) : null);

/** Pinned alleles per species, as `pinKey`s. */
const allPins = $derived(($settings[PINS_KEY] ?? {}) as Record<string, string[]>);
const pinList = $derived(allPins[species] ?? []);
const pins = $derived(new Set(pinList));
const wantedList = $derived(($settings[ATTRIBUTES_KEY] ?? []) as string[]);
const wanted = $derived(new Set(wantedList));
const attributeNames = $derived(species ? getAllAttributeNames(species) : []);

const focusBreed = $derived(String($settings['quality.focusBreed'] ?? ''));
const breedLockWeight = $derived(parseBreedLockWeight($settings['quality.breedLockWeight']));
const stableIds = $derived(
  $pets
    .filter((p) => p.stabled)
    .map((p) => p.id)
    .join(','),
);

/** The target the species is bred towards. An edit that is still being saved is waited for. */
const activeTarget = keyedResource(
  () => species || null,
  async (key) => {
    await targetEditor.settled();
    return { target: await getActiveTargetGenome(key) };
  },
);
const target = $derived(activeTarget.value?.target ?? null);
const targetSlots = $derived((($settings['target.stableSlots'] ?? {}) as Record<string, number | undefined>)[species]);
const targetOptions = $derived(
  guideOptions(
    species,
    $pets.filter((p) => p.stabled),
    targetSlots,
  ),
);
/** What the advice on the target depends on. */
const targetKey = $derived(
  target
    ? JSON.stringify([
        target.id,
        target.updatedAt,
        targetSlots,
        targetOptions.picked,
        targetOptions.first,
        targetOptions.slots,
        [...(targetOptions.busy ?? [])],
        [...(targetOptions.pinned ?? [])],
      ])
    : '',
);

const assessment = keyedResource(
  () =>
    wild && (activeTarget.value || activeTarget.error)
      ? `${wild.id}|${focusBreed}|${breedLockWeight ?? 'auto'}|${stableIds}|${pinList.join(',')}|${wantedList.join(',')}|${targetKey}`
      : null,
  () =>
    assessWildPet({
      wild: wild as NonNullable<typeof wild>,
      pets: $pets,
      focusBreed,
      breedLockWeight,
      pins,
      wanted,
      target: target && { genes: target.genes, options: targetOptions },
    }),
);

/**
 * The horse's attribute values as its genes project them. Its own resource:
 * the study solve behind it can be slow on a session's first open, and the
 * verdict must not wait for it.
 */
const projection = keyedResource(
  () => {
    if (!wild) return null;
    void $pets;
    void $publishedImpactsChanges;
    return `${wild.id}|${wild.breed}|${studyInputsKey(wild.species)}`;
  },
  () => projectWildAttributes(wild as NonNullable<typeof wild>),
);

/** The best recorded value per attribute among the stabled horses of the species. */
const stableBest = $derived.by(() => {
  const best = new Map<string, { value: number; name: string }>();
  if (!wild) return best;
  for (const p of $pets) {
    if (!p.stabled || p.wild || !p.attributes_measured || normalizeSpecies(p.species) !== species) continue;
    const row = p as unknown as Record<string, unknown>;
    for (const name of attributeNames) {
      const value = row[name.toLowerCase()];
      if (typeof value !== 'number') continue;
      const seen = best.get(name.toLowerCase());
      if (!seen || value > seen.value) best.set(name.toLowerCase(), { value, name: p.name });
    }
  }
  return best;
});

/**
 * What the projection says, in one cell. Unmeasured effects are at least one
 * point each, so when they all go one way the value is a bound; a hidden
 * locus could go either way, so it never yields one.
 */
function projectedText(p: AttributeProjection): string {
  if (p.raw === null) return '—';
  const clampText = (v: number) => String(Math.min(100, Math.max(0, v)));
  if (p.hidden > 0 || (p.unknownPositive > 0 && p.unknownNegative > 0)) return `~${p.value}`;
  if (p.unknownPositive > 0) return `≥ ${clampText(p.raw + p.unknownPositive)}`;
  if (p.unknownNegative > 0) return `≤ ${clampText(p.raw - p.unknownNegative)}`;
  return String(p.value);
}

/** The lowest the projection allows, or `null` when nothing bounds it from below. */
function floorOf(p: AttributeProjection): number | null {
  if (p.raw === null || p.hidden > 0 || p.unknownNegative > 0) return null;
  return Math.min(100, Math.max(0, p.raw + p.unknownPositive));
}

/** Whether the horse is projected above every stabled horse's recorded value. */
function beatsStable(p: AttributeProjection): boolean {
  const floor = floorOf(p);
  const best = stableBest.get(p.attribute);
  return floor !== null && best !== undefined && floor > best.value;
}

function projectedTitle(p: AttributeProjection): string {
  if (p.raw === null) return `No ${wild?.breed ?? ''} base is known for ${p.attribute} yet, so it cannot be projected.`;
  const parts = [
    p.base === 'reading'
      ? `Base read off your ${wild?.breed} horses, with the effects they all share inside it`
      : p.base === 'published'
        ? 'Base from the published values'
        : 'Exact base from your study',
    `measured effects ${p.known >= 0 ? '+' : '−'}${Math.abs(p.known)}`,
  ];
  if (p.raw !== p.value) parts.push(`${p.raw} before the 0–100 range`);
  if (p.unknownPositive > 0)
    parts.push(`${pluralise(p.unknownPositive, 'positive effect')} not yet measured (+1 or more each)`);
  if (p.unknownNegative > 0)
    parts.push(`${pluralise(p.unknownNegative, 'negative effect')} not yet measured (−1 or more each)`);
  if (p.hidden > 0) parts.push(`${pluralise(p.hidden, 'gene')} hidden at your genetics skill, left out`);
  return parts.join('; ');
}

/** Breed-generic alleles first: they serve every breed you might target. */
const genericFirst = (alleles: HuntAllele[]) => [
  ...alleles.filter((a) => a.generic),
  ...alleles.filter((a) => !a.generic),
];
const huntList = $derived(assessment.value ? genericFirst(groupByAllele(assessment.value.targets)) : []);
/** Each pin, and whether the stable still lacks it. A met pin cannot trigger a capture. */
const pinStatus = $derived.by(() => {
  const open = new Map(
    (assessment.value ? groupByAllele(assessment.value.allTargets) : []).map((a) => [pinKey(a.geneId, a.allele), a]),
  );
  return pinList.map((key) => ({ key, target: open.get(key) ?? null }));
});
/** Chips shown before "show all", per verdict. */
const CHIP_LIMIT = 12;
let expanded = $state<Record<string, boolean>>({});

const shown = $derived.by((): { sex: Gender; advice: CaptureAdvice }[] => {
  const value = assessment.value;
  if (!value) return [];
  const sexes = sex ? [sex] : [Gender.MALE, Gender.FEMALE];
  return sexes.map((s) => ({ sex: s, advice: value.advice[s] }));
});

const words = $derived.by((): AdviceWords => {
  const reading = assessment.value?.target;
  const names = new Map($pets.map((p) => [p.id, p.name]));
  const id = (i: number) => reading?.list[i].gene ?? '';
  return {
    targetName: target?.name ?? '',
    foal: species === 'horse' ? 'foal' : 'offspring',
    foals: species === 'horse' ? 'foals' : 'offspring',
    nameOf: (petId) => names.get(petId) ?? '',
    id,
    gene: (i) => `${id(i)} (${targetEffectText(i)})`,
  };
});
function targetEffectText(i: number): string {
  const reading = assessment.value?.target;
  if (!reading) return '';
  const { gene, target: version } = reading.list[i];
  const attributes = getAllAttributes(species);
  return effectText(
    targetEffect(reading.genes[gene], gene, version, reading.magnitudes),
    (key) => attributes[key]?.name ?? capitalize(key),
  );
}
const onTarget = $derived(
  shown.flatMap(({ sex: s, advice }) => (advice.target ? [{ sex: s, target: advice.target }] : [])),
);

async function setSex(next: Gender): Promise<void> {
  if (!wild) return;
  const id = wild.id;
  const before = captureView.sexOf[id];
  captureView.sexOf = { ...captureView.sexOf, [id]: next };
  if (wild.gender === next) return;
  try {
    await appState.updatePet(id, { gender: next });
  } catch {
    // The store has set its error banner; show the sex that is stored.
    const { [id]: _, ...rest } = captureView.sexOf;
    captureView.sexOf = before ? { ...rest, [id]: before } : rest;
  }
}

function togglePin(key: string): void {
  const next = pins.has(key) ? pinList.filter((k) => k !== key) : [...pinList, key];
  void settingsActions.update(PINS_KEY, { ...allPins, [species]: next });
}

function toggleAttribute(name: string): void {
  const next = wanted.has(name) ? wantedList.filter((a) => a !== name) : [...wantedList, name];
  void settingsActions.update(ATTRIBUTES_KEY, next);
}

function openGenome(): void {
  if (!wild) return;
  requestOpenPet(wild.id);
  appState.switchTab('mypets');
}

function showOlder(): void {
  myPetsView.wildOnly = true;
  appState.switchTab('mypets');
}

const alleleText = (allele: string) => (allele === GeneType.DOMINANT ? 'D' : 'R');
const keyText = (key: string) => key.replace(':', ' ');
const targetText = (a: HuntAllele) => `${a.geneId} ${alleleText(a.allele)} · ${a.targets.map(benefitText).join(' · ')}`;
const sexWord = (s: Gender) => (s === Gender.MALE ? 'male' : 'female');
const sexesText = (a: HuntAllele) => (a.sexes.length === 2 ? 'either sex' : `a ${sexWord(a.sexes[0])}`);
const pct = (share: number) => `${share.toFixed(1)}%`;

function infoTitle(r: CaptureInfo): string {
  switch (r.kind) {
    case 'needed':
      return `Also brings ${pluralise(groupByAllele(r.targets).length, 'unpinned allele')} your stable cannot breed${wanted.size > 0 ? ', on your attributes' : ''}`;
    case 'never-seen':
      return `Carries ${pluralise(r.alleles.length, 'allele')} none of your stabled horses has`;
    case 'quality':
      return `Quality ${pct(r.share)} as stabled; your weakest, ${r.weakest.name}, has ${pct(r.weakest.share)}`;
  }
}

const signed = (n: number, unit: BreedingComparison['unit']) =>
  `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(1)} ${unit === 'points' ? 'points' : 'net effects'}`;

/** The pin half of the verdict: what it carries, or why nothing pinned counts. */
function pinWhy(advice: CaptureAdvice): string {
  if (advice.pinned.length > 0)
    return `Carries ${pluralise(groupByAllele(advice.pinned).length, 'pinned allele')} your stable lacks`;
  if (pinList.length === 0) return 'No alleles pinned';
  const open = pinStatus.filter((p) => p.target).length;
  if (open === 0) return 'Your stable has every pinned allele now';
  return `Carries none of your ${pluralise(open, 'open pin')}`;
}

/** The breeding half: the animal as a parent against the weakest stabled one of its sex. */
function breedingWhy(b: BreedingComparison, s: Gender): string {
  if (!b.withIt) return `No stabled ${s === Gender.MALE ? 'female' : 'male'} to pair it with`;
  const on = wanted.size > 0 ? ` on your attributes${b.unit === 'effects' ? ' (positives only)' : ''}` : '';
  const mine = `As a parent its median foal, over ${pluralise(b.withIt.partners, 'partner')}, is ${signed(b.withIt.total, b.unit)}${on}`;
  if (!b.weakest) return `${mine}; you have no stabled ${sexWord(s)} to compare it with`;
  const verb = breedsBetter(b) ? 'better than' : 'not better than';
  return `${mine}: ${verb} your weakest ${sexWord(s)}, ${b.weakest.name} (${signed(b.weakest.total, b.unit)})`;
}
</script>

<div class="capture-view" data-testid="capture-view">
  <h2 class="sr-only">Capture</h2>
  <PageHeader subtitle="Capture or let go the wild horse you just analysed. A capture is suggested only for an allele you pinned, {target ? 'for what your active target needs, ' : ''}or when it is a better parent than your weakest horse of its sex: a capture starts a cooldown, and stable space is small." />

  <div class="cv-body">
    {#if !wild}
      <EmptyState
        icon="🌿"
        title={lastWildImport ? 'No wild horse waiting' : 'No wild horse imported yet'}
        body={lastWildImport
          ? 'The last wild horse you analysed was captured. Save the next one in the game; with auto-import on, it appears here as soon as the game writes it.'
          : "Save a wild horse's genes in the game and import the file. With auto-import on, it appears here as soon as the game writes it."}
      />
      {#if wildPets.length > 0}
        <div class="cv-actions">
          <button type="button" class="btn btn-secondary" data-testid="capture-older" onclick={showOlder}>
            {wildPets.length} earlier wild {wildPets.length === 1 ? 'entry' : 'entries'}
          </button>
        </div>
      {/if}
    {:else}
      <section class="cv-card" data-testid="capture-wild">
        <div class="cv-who">
          <div>
            <div class="cv-name">{wild.name}</div>
            <div class="cv-meta">{wild.breed || 'Breed unknown'} · {wild.species}</div>
          </div>
          <div class="seg" role="group" aria-label="Sex as seen in the game" data-testid="capture-sex">
            {#each [Gender.MALE, Gender.FEMALE] as s (s)}
              <button
                type="button"
                class="seg-btn"
                class:active={sex === s}
                aria-pressed={sex === s}
                onclick={() => setSex(s)}
              >{s}</button>
            {/each}
          </div>
        </div>

        {#if assessment.error}
          <p class="cv-error" role="alert">Could not assess this horse: {assessment.error}</p>
        {:else if !assessment.value}
          <p class="cv-muted">Reading the horse against your stable…</p>
        {:else}
          {#if activeTarget.error}
            <p class="cv-error" role="alert">Could not read your active target, so it is left out here.</p>
          {/if}
          {#if !sex}
            <p class="cv-muted">Set its sex to see one answer. A recessive allele is needed only by the sex that lacks it.</p>
          {/if}
          <div class="cv-verdicts">
            {#each shown as { sex: s, advice } (s)}
              <div class="cv-verdict" class:capture={advice.capture} data-testid="capture-verdict" data-sex={s}>
                <div class="cv-answer">
                  {#if !sex}<span class="cv-as">As a {sexWord(s)}:</span>{/if}
                  <strong>{advice.capture ? 'Capture' : 'Let go'}</strong>
                </div>
                {#if advice.target}
                  {@const text = verdictText(advice.target, words)}
                  <p class="cv-why" class:met={targetCalls(advice.target)} data-testid="capture-target-verdict">
                    🎯 {text.title}. {text.why}
                  </p>
                {/if}
                <p class="cv-why" class:met={advice.pinned.length > 0} data-testid="capture-why">{pinWhy(advice)}</p>
                {#if advice.pinned.length > 0}
                  <span class="cv-chips">
                    {#each groupByAllele(advice.pinned) as t (`${t.geneId}${t.allele}`)}
                      <span class="cv-chip pinned" class:generic={t.generic}>📌 {targetText(t)}</span>
                    {/each}
                  </span>
                {/if}
                {#if advice.breeding}
                  <p class="cv-why" class:met={breedsBetter(advice.breeding)} data-testid="capture-breeding">
                    {breedingWhy(advice.breeding, s)}
                  </p>
                {/if}
                <ul class="cv-info">
                  {#each advice.info as info (info.kind)}
                    <li data-testid="capture-info" data-kind={info.kind}>
                      <span class="cv-reason">{infoTitle(info)}</span>
                      {#if info.kind === 'needed'}
                        {@const alleles = genericFirst(groupByAllele(info.targets))}
                        {@const open = expanded[s] ?? false}
                        <span class="cv-chips">
                          {#each open ? alleles : alleles.slice(0, CHIP_LIMIT) as t (`${t.geneId}${t.allele}`)}
                            <span class="cv-chip" class:generic={t.generic}>{targetText(t)}</span>
                          {/each}
                          {#if alleles.length > CHIP_LIMIT}
                            <button type="button" class="cv-more" onclick={() => { expanded = { ...expanded, [s]: !open }; }}>
                              {open ? 'Show fewer' : `Show all ${alleles.length}`}
                            </button>
                          {/if}
                        </span>
                      {/if}
                    </li>
                  {/each}
                </ul>
              </div>
            {/each}
          </div>
          <p class="cv-muted">
            Read against your {pluralise(assessment.value.stableSize, `stabled ${wild.species.toLowerCase()}`)}{focusBreed ? `, breeding toward ${focusBreed}` : ''}.
            Foal totals are the genetic part of the expected attribute total for one generation, ranked as the Breed tab ranks pairs.
            Highlighted alleles are breed-generic. After a capture, import its gene file: this entry becomes the stabled horse.
          </p>
          {#if target && assessment.value.target && onTarget.length > 0}
            <TargetHint
              breed={target.breed}
              reading={assessment.value.target}
              shown={onTarget}
              {words}
              slots={targetSlots}
              effect={targetEffectText}
            />
          {/if}
        {/if}

        <div class="cv-projection" data-testid="capture-projection">
          <h3 class="cv-heading">Projected attributes</h3>
          {#if !wild.breed || wild.breed === 'Mixed'}
            <p class="cv-muted">Set its breed to project its attributes: each breed has its own base and its own genes.</p>
          {:else if projection.error}
            <p class="cv-error" role="alert">Could not project its attributes: {projection.error}</p>
          {:else if projection.loading || projection.value === undefined}
            <p class="cv-muted">Projecting from the study…</p>
          {:else if projection.value === null}
            <p class="cv-muted">The study does not cover {wild.species.toLowerCase()} attributes, so they cannot be projected.</p>
          {:else}
            <table class="cv-proj-table" data-testid="capture-projection-table">
              <thead>
                <tr>
                  <th>Attribute</th>
                  <th class="num" title="Its breed's base plus every expressed effect whose size is measured">Projected</th>
                  <th class="num" title="Expressed effects with no measured size yet, up / down, and genes hidden at your genetics skill">Unmeasured</th>
                  <th class="num" title="The highest recorded value among your stabled horses">Best stabled</th>
                </tr>
              </thead>
              <tbody>
                {#each projection.value.attributes as p (p.attribute)}
                  {@const best = stableBest.get(p.attribute)}
                  <tr
                    data-attribute={p.attribute}
                    class:wanted={wanted.has(p.attribute)}
                    class:beats={beatsStable(p)}
                  >
                    <td>{capitalize(p.attribute)}</td>
                    <td class="num proj" title={projectedTitle(p)} data-testid="capture-projected">{projectedText(p)}</td>
                    <td class="num unmeasured">
                      {#if p.unknownPositive > 0}<span class="up">↑{p.unknownPositive}</span>{/if}
                      {#if p.unknownNegative > 0}<span class="down">↓{p.unknownNegative}</span>{/if}
                      {#if p.hidden > 0}<span class="hid">·{p.hidden}?</span>{/if}
                    </td>
                    <td class="num" title={best ? best.name : 'No stabled horse has this recorded'}>{best?.value ?? '—'}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
            <p class="cv-muted">
              Base for its breed plus the measured effects of the genes it expresses. ≥ and ≤ count each unmeasured effect
              as one point, the least it can be; ~ means unmeasured effects go both ways, or a hidden gene is left out.
              Highlighted rows beat every stabled horse even at their lowest.{#if projection.value.studyFailed} The study
              could not run, so only published bases are used.{/if}
            </p>
          {/if}
        </div>

        <div class="cv-actions">
          <button type="button" class="btn btn-secondary" data-testid="capture-open" onclick={openGenome}>Open genome</button>
          <PetActions pet={wild} variant="button" />
          {#if wildPets.length > 1}
            <button type="button" class="btn btn-secondary" data-testid="capture-older" onclick={showOlder}>{wildPets.length - 1} earlier wild {wildPets.length === 2 ? 'entry' : 'entries'}</button>
          {/if}
        </div>
      </section>

      <section class="cv-card" data-testid="capture-hunt">
        <h3 class="cv-heading">Hunting for</h3>
        {#if pinStatus.length === 0}
          <p class="cv-muted">Nothing pinned yet. Pin alleles from the list below; a wild horse that carries one is worth a capture.</p>
        {:else}
          <span class="cv-chips" data-testid="capture-pins">
            {#each pinStatus as { key, target } (key)}
              <span class="cv-chip pinned" class:met={!target}>
                📌 {target ? `${targetText(target)} · from ${sexesText(target)}` : `${keyText(key)} · your stable has it now`}
                <button type="button" class="cv-unpin" aria-label="Unpin {keyText(key)}" onclick={() => togglePin(key)}>✕</button>
              </span>
            {/each}
          </span>
        {/if}

        <div class="cv-attrs" role="group" aria-label="Attributes you breed for" data-testid="capture-attributes">
          <span class="cv-label">Breeding for</span>
          {#each attributeNames as name (name)}
            <button
              type="button"
              class="cv-attr"
              class:active={wanted.has(name)}
              aria-pressed={wanted.has(name)}
              onclick={() => toggleAttribute(name)}
            >{capitalize(name)}</button>
          {/each}
          {#if wanted.size === 0}<span class="cv-muted">all attributes</span>{/if}
        </div>

        {#if assessment.value}
          <details class="cv-hunt">
            <summary>
              {pluralise(huntList.length, 'benefit allele')} your stable cannot breed{wanted.size > 0 ? ' on these attributes' : ''}
            </summary>
            {#if huntList.length === 0}
              <p class="cv-muted">Your stable carries every one{focusBreed ? ` for ${focusBreed}` : ''}.</p>
            {:else}
              <ul class="cv-hunt-list" data-testid="capture-hunt-list">
                {#each huntList as t (`${t.geneId}${t.allele}`)}
                  {@const key = pinKey(t.geneId, t.allele)}
                  <li>
                    <button
                      type="button"
                      class="cv-pin"
                      class:active={pins.has(key)}
                      aria-pressed={pins.has(key)}
                      title={pins.has(key) ? 'Unpin' : 'Pin: a wild horse carrying this is worth a capture'}
                      onclick={() => togglePin(key)}
                    >📌</button>
                    <span class="cv-chip" class:generic={t.generic}>{targetText(t)}</span>
                    <span class="cv-muted">from {sexesText(t)}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          </details>
        {/if}
      </section>
    {/if}
  </div>
</div>

<style>
  .capture-view { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .cv-body { flex: 1; min-height: 0; overflow: auto; padding: var(--space-sm) var(--space-2xl) var(--space-xl); display: flex; flex-direction: column; gap: var(--space-md); }
  .cv-card { border: 1px solid var(--border-primary); border-radius: var(--radius-sm); padding: var(--space-md); display: flex; flex-direction: column; gap: var(--space-sm); background: var(--bg-primary); }
  .cv-who { display: flex; justify-content: space-between; align-items: center; gap: var(--space-md); }
  .cv-name { font-weight: 600; font-size: 15px; }
  .cv-heading { margin: 0; font-size: 13px; font-weight: 600; color: var(--text-secondary); }
  .cv-meta, .cv-muted { font-size: 12px; color: var(--text-tertiary); margin: 0; }
  .cv-error { font-size: 12px; color: var(--error-text, var(--text-primary)); margin: 0; }
  .cv-verdicts { display: flex; gap: var(--space-md); flex-wrap: wrap; }
  .cv-verdict { flex: 1 1 280px; border: 1px solid var(--border-primary); border-left-width: 4px; border-radius: var(--radius-sm); padding: var(--space-sm) var(--space-md); display: flex; flex-direction: column; gap: var(--space-xs); }
  .cv-verdict.capture { border-left-color: var(--accent); }
  .cv-answer { font-size: 16px; }
  .cv-as { font-size: 12px; color: var(--text-secondary); margin-right: var(--space-xs); }
  .cv-why { margin: 0; font-size: 13px; color: var(--text-secondary); }
  .cv-why.met { color: var(--text-primary); font-weight: 600; }
  .cv-info { list-style: none; margin: var(--space-xs) 0 0; padding: var(--space-xs) 0 0; border-top: 1px solid var(--border-primary); display: flex; flex-direction: column; gap: var(--space-xs); }
  .cv-reason { font-size: 12px; color: var(--text-tertiary); }
  .cv-chips { display: flex; flex-wrap: wrap; gap: var(--space-2xs); margin-top: var(--space-2xs); align-items: center; }
  .cv-chip { font-size: 11px; font-variant-numeric: tabular-nums; border: 1px solid var(--border-primary); border-radius: var(--radius-sm); padding: 0 var(--space-xs); color: var(--text-primary); white-space: nowrap; }
  .cv-chip.generic { border-color: var(--accent); }
  .cv-chip.pinned { font-weight: 600; }
  .cv-chip.met { color: var(--text-tertiary); font-weight: normal; }
  .cv-more, .cv-unpin { background: none; border: none; padding: 0; font: inherit; font-size: 11px; color: var(--accent-text, var(--accent)); cursor: pointer; }
  .cv-unpin { margin-left: var(--space-2xs); color: var(--text-tertiary); }
  .cv-actions { display: flex; gap: var(--space-sm); align-items: center; flex-wrap: wrap; }
  .cv-attrs { display: flex; flex-wrap: wrap; gap: var(--space-2xs); align-items: center; }
  .cv-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-right: var(--space-xs); }
  .cv-attr { font: inherit; font-size: 11px; padding: 0 var(--space-xs); border: 1px solid var(--border-primary); border-radius: var(--radius-sm); background: var(--bg-primary); color: var(--text-secondary); cursor: pointer; }
  .cv-attr.active { background: var(--bg-selected); color: var(--text-primary); border-color: var(--accent); }
  .cv-hunt summary { cursor: pointer; font-size: 12px; font-weight: 600; color: var(--text-secondary); }
  .cv-hunt-list { list-style: none; padding: 0; margin: var(--space-sm) 0 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: var(--space-2xs) var(--space-md); font-size: 12px; }
  .cv-hunt-list li { display: flex; align-items: center; gap: var(--space-xs); }
  .cv-pin { background: none; border: none; padding: 0; cursor: pointer; filter: grayscale(1); opacity: 0.35; }
  .cv-pin.active { filter: none; opacity: 1; }
  .cv-projection { display: flex; flex-direction: column; gap: var(--space-xs); border-top: 1px solid var(--border-primary); padding-top: var(--space-sm); }
  .cv-proj-table { border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; max-width: 480px; }
  .cv-proj-table th { text-align: left; font-weight: 600; color: var(--text-secondary); padding: var(--space-3xs) var(--space-sm) var(--space-3xs) 0; border-bottom: 1px solid var(--border-primary); }
  .cv-proj-table td { padding: var(--space-3xs) var(--space-sm) var(--space-3xs) 0; color: var(--text-secondary); }
  .cv-proj-table .num { text-align: right; }
  .cv-proj-table td.proj { color: var(--text-primary); font-weight: 600; cursor: help; }
  .cv-proj-table tr.wanted td:first-child { color: var(--text-primary); font-weight: 600; }
  .cv-proj-table tr.beats td { background: var(--bg-selected); }
  .cv-proj-table .up { color: var(--success-text, var(--text-primary)); margin-left: var(--space-2xs); }
  .cv-proj-table .down { color: var(--error-text, var(--text-primary)); margin-left: var(--space-2xs); }
  .cv-proj-table .hid { color: var(--text-tertiary); margin-left: var(--space-2xs); }
</style>

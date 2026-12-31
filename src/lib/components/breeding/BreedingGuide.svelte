<script lang="ts">
/**
 * What to breed next to get closer to the target genome (#674): a main line,
 * and new genes brought into it one at a time. Shows the pairs to breed now,
 * the genes to bring in, what each stabled pet is for, and whether to keep a
 * foal. A pair opens in detail.
 */
import PairProgress from '#lib/components/breeding/PairProgress.svelte';
import EmptyState from '#lib/components/shared/EmptyState.svelte';
import StableSpaceLine from '#lib/components/shared/StableSpaceLine.svelte';
import StatusPane from '#lib/components/shared/StatusPane.svelte';
import { getAllAttributes } from '#lib/services/configService.js';
import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { localPetsRevision } from '#lib/services/petService.js';
import { qualityOf } from '#lib/services/petTargetService.js';
import { breedingView, guideOptions } from '#lib/stores/breeding.svelte.js';
import { settings } from '#lib/stores/settings.js';
import { stableSpace } from '#lib/stores/stableSpace.js';
import { Gender, type Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import {
  averageFixed,
  buildGuide,
  type Cross,
  canTakePart,
  costWords,
  fixedCount,
  foalAdvice,
  type GuideGene,
  MAX_PARALLEL_PAIRS,
  type Member,
  type Phase,
  planPlaces,
  type Release,
  ROLE_NAME,
  ROLES,
  recoveryCost,
  suggestReleases,
  weighStable,
} from '#lib/utils/breedingGuide.js';
import { effectText, percent, rounded, targetEffect } from '#lib/utils/foalOutlook.js';
import { keyedResource } from '#lib/utils/keyedResource.svelte.js';
import { loadAllPetLoci, type PetLoci } from '#lib/utils/petLoci.js';
import { releasesNeeded } from '#lib/utils/stableSpace.js';
import { capitalize, pluralise } from '#lib/utils/string.js';
import type { Targets } from '#lib/utils/targetGenome.js';

interface Props {
  species: string;
  targetName: string;
  genes: Readonly<Record<string, ParsedGeneRecord>>;
  /** Genes shown in the grid of a pair. */
  scope: readonly string[];
  targets: Targets;
  /** A scoring table, as for `geneWorth`. */
  magnitudes: AttributeMagnitudes;
  /** The effect sizes are still being read, so nothing can be ordered yet. */
  sizesLoading: boolean;
  /** The effect sizes could not be read, so every effect counts the same. */
  sizesFailed?: boolean;
  /** The stabled pets of the species. */
  pets: readonly Pet[];
}

const {
  species,
  targetName,
  genes,
  scope,
  targets,
  magnitudes,
  sizesLoading,
  sizesFailed = false,
  pets,
}: Props = $props();

/** Rows drawn before "Show all". */
const ROWS = 10;
const foalWord = $derived(species === 'horse' ? 'foal' : 'offspring');
const aFoal = $derived(species === 'horse' ? 'a foal' : 'an offspring');
const aFoalCap = $derived(capitalize(aFoal));
const foals = $derived(species === 'horse' ? 'foals' : 'offspring');
const attributes = $derived(getAllAttributes(species));

const lociRes = keyedResource(
  () => (pets.length > 0 ? `${localPetsRevision()}|${pets.map((p) => p.id).join(',')}` : null),
  (key) => loadAllPetLoci(key.split('|')[1].split(',').map(Number)),
);
const lociById = $derived<ReadonlyMap<number, PetLoci>>(lociRes.value ?? new Map());
const petById = $derived(new Map(pets.map((p) => [p.id, p])));
const nameOf = (id: number | undefined) => petById.get(id ?? -1)?.name ?? '';

const usable = $derived(pets.filter((p) => canTakePart(p, lociById)));
const benched = $derived(pets.filter((p) => breedingView.benchedIds.has(p.id)).length);
const noGender = $derived(pets.filter((p) => p.gender !== Gender.MALE && p.gender !== Gender.FEMALE).length);

// A gene the table no longer has cannot be weighed or shown.
const wanted = $derived(new Map([...targets].filter(([gene]) => genes[gene])));

const options = $derived(guideOptions(species, pets));
const weighed = $derived(
  weighStable({
    targets: wanted,
    genes,
    magnitudes,
    attributes: Object.keys(attributes),
    pets,
    loci: lociById,
    picked: options.picked,
  }),
);
const list = $derived(weighed.list);
const stable = $derived(weighed.stable);
const guide = $derived(buildGuide(list, stable, options));
const line = $derived(guide.line);
const busyInPlan = $derived(guide.uses.some((u) => breedingView.benchedIds.has(u.member.pet.id)));
/** Pets that every other cross needs one of: they have all kept genes. */
const full = $derived(guide.members.filter((m) => m.role === 'line' || m.role === 'spare'));
const inOthers = $derived(guide.news.length);

const overview = $derived(
  [...guide.members].sort(
    (a, b) =>
      ROLES.findIndex(([r]) => r === a.role) - ROLES.findIndex(([r]) => r === b.role) ||
      recoveryCost(a) - recoveryCost(b),
  ),
);

const releaseIds = $derived(new Set(guide.releases.map((r) => r.member.pet.id)));
const space = $derived($stableSpace);
/** With a stable size: the pets that must go before the pairs to breed now have a space for each foal. */
const needed = $derived(space ? releasesNeeded(space, guide.crosses.length) : 0);
/** With a stable size: spaces the player wants besides those. */
let extraSpaces = $state(0);
/** Without one: empty spaces the player wants to make. Each pair to breed now needs one for its foal. */
let ownSpaces = $state<number | null>(null);
const spaces = $derived(Math.max(0, Math.floor(space ? needed + extraSpaces : (ownSpaces ?? guide.crosses.length))));
/** Only for ties, so the list does not wait for it. */
const quality = keyedResource(
  () =>
    pets.length > 0
      ? `${species}|${localPetsRevision()}|${$settings['quality.focusBreed']}|${$settings['quality.breedLockWeight']}|${pets.map((p) => p.id).join(',')}`
      : null,
  () => qualityOf(species, pets, $settings),
);
const makeRoom = $derived(suggestReleases(list, guide, spaces, { quality: quality.value ?? undefined }));
const suggested = $derived(makeRoom.suggested);
/** Everyone that can make room, the cheapest for the target first. */
const ranking = $derived([...suggested, ...makeRoom.after]);
/** Pairs that get a space when not enough pets can go. */
const pairsWithSpace = $derived(space ? Math.max(0, space.size - space.used + Math.min(needed, suggested.length)) : 0);
const suggestedLost = $derived(suggested.flatMap((r) => r.lost));
const places = $derived(planPlaces(guide));
const PLACE_TEXT = { used: 'Yes', go: 'No, can go', better: 'Better than your line' };
function planOf(m: Member): string {
  const place = places.get(m.pet.id) ?? 'out';
  return place === 'out' ? benchedOrStarred(m.pet.id) : PLACE_TEXT[place];
}
function benchedOrStarred(petId: number): string {
  if (breedingView.benchedIds.has(petId)) return 'No, benched';
  return petById.get(petId)?.starred ? 'No, starred' : 'Not known: hidden genes';
}

const PHASE_NAME: Record<Phase, string> = {
  fix: 'Fix',
  recover: 'Recover',
  spread: 'Second carrier',
  bring: 'Bring in',
  partner: 'Build a partner',
  line: 'Main line',
};

let opened = $state<Record<string, boolean>>({});
/** The open pair. A cross names genes by their place in the target it was made for. */
let detail = $state.raw<{ cross: Cross; targets: Targets } | null>(null);
/** Nothing once the target has changed or one of the pair has left the stable. */
const shownPair = $derived(
  detail?.targets === targets && lociById.has(detail.cross.sire.pet.id) && lociById.has(detail.cross.dam.pet.id)
    ? detail.cross
    : null,
);
const openPair = (cross: Cross) => {
  detail = { cross, targets };
};

let checkId = $state<number | null>(null);
const checked = $derived(stable.find((p) => p.id === checkId) ?? null);
const advice = $derived(checked ? foalAdvice(list, checked, stable, options) : null);

/** For a donor, a list of kept genes is long and decides nothing. */
const compared = $derived(advice?.member.role === 'carrier' || advice?.member.role === 'ready');

function setLine(side: 'sire' | 'dam', value: string): void {
  breedingView.guideLine[species] = { ...breedingView.guideLine[species], [side]: Number(value) || undefined };
}
function toggleFirst(gene: string): void {
  const now = breedingView.guideFirst[species] ?? [];
  breedingView.guideFirst[species] = now.includes(gene) ? now.filter((g) => g !== gene) : [...now, gene];
}
const isFirst = (gene: string) => breedingView.guideFirst[species]?.includes(gene) ?? false;

const effect = (g: GuideGene) =>
  effectText(
    targetEffect(genes[g.gene], g.gene, g.target, magnitudes),
    (key) => attributes[key]?.name ?? capitalize(key),
  );
const id = (i: number) => list[i].gene;
const ids = (indexes: readonly number[]) => indexes.map(id).join(', ');
const name = (m: Member | null | undefined) => nameOf(m?.pet.id);
const gender = (m: Member) => (m.pet.male ? 'male' : 'female');
const share = (count: number) => `${(100 * count) / Math.max(1, list.length)}%`;
const genesText = (n: number) => pluralise(n, 'gene');
const every = (chance: number) => (chance === 1 ? `Every ${foalWord}` : `${percent(chance)} of ${foals}`);

/** "chromosome 1: 4, chromosome 2: 1". */
function byChromosome(indexes: readonly number[]): string {
  const counts = new Map<string, number>();
  for (const i of indexes) counts.set(id(i).slice(0, 2), (counts.get(id(i).slice(0, 2)) ?? 0) + 1);
  return [...counts].map(([chromosome, n]) => `chromosome ${Number(chromosome)}: ${n}`).join(', ');
}

/** The best of each gender. */
const upgrades = $derived(
  guide.upgrades.filter((u, i, all) => all.findIndex((o) => o.member.pet.male === u.member.pet.male) === i),
);

/** Genders that the plan has no spare line animal of. */
const spareSexes = $derived(
  (['male', 'female'] as const).filter(
    (sex) => !guide.members.some((m) => m.role === 'spare' && gender(m) === sex && !releaseIds.has(m.pet.id)),
  ),
);
/** Open genes that only one parent of a line pair has: a foal in its place must have them too. */
function onlyParent(c: Cross): string {
  const parts = [
    [c.sire, c.dam],
    [c.dam, c.sire],
  ].flatMap(([own, other]) => {
    const only = line.open.filter((i) => own.pet.copies[i] && !other.pet.copies[i]);
    return only.length > 0 ? [`for a ${gender(own)} also ${ids(only)}, which only ${name(own)} has`] : [];
  });
  return parts.length > 0 ? `, ${parts.join(', and ')}` : '';
}

/** What a cross is for, and which foal to keep, in numbers. */
function explain(c: Cross): { why: string; keep: string } {
  const w = c.worker;
  const gene = c.gene === null ? '' : id(c.gene);
  const what = c.gene === null ? '' : `${gene} (${effect(list[c.gene])})`;
  const kept = line.kept.length;
  if (c.phase === 'fix') {
    return {
      why: `Both have ${what} and all ${kept} kept genes. ${every(c.chance)} get two copies of ${gene}, and all keep the rest.`,
      keep: `${aFoal} with two copies of ${gene}. It takes the place of the line animal of its gender.`,
    };
  }
  if (c.phase === 'line') {
    const [a, b] = [c.sire.pet, c.dam.pet];
    return {
      why:
        `Every ${foalWord} has all ${kept} kept genes in two copies, so each one is a spare for the line, and spares let you bring in more genes at the same time.` +
        (line.open.length > 0
          ? ` The line has ${line.open.length} more target genes that are not fixed in both. An average ${foalWord} has ${rounded(averageFixed(a, b))} genes fixed, against ${fixedCount(a)} in ${name(c.sire)} and ${fixedCount(b)} in ${name(c.dam)}.`
          : ''),
      keep: c.room.adds
        ? `${spareSexes.length === 1 ? `a ${spareSexes[0]} ${foalWord}, because you have a spare ${spareSexes[0] === 'male' ? 'female' : 'male'} already. The more fixed genes, the better` : `the ${foalWord} with the most fixed genes`}.`
        : `${aFoal} that has more target genes fixed than the parent of its gender${onlyParent(c)}.`,
    };
  }
  if (!w) return { why: '', keep: '' };
  if (c.phase === 'partner') {
    return {
      why: `Your line has no ${gender(w)} yet. ${name(w)} is the closest, with ${genesText(w.one.length + w.none.length)} to recover.`,
      keep: `a ${gender(w)} ${foalWord} with more kept genes in two copies than ${name(w)}.`,
    };
  }
  const others = w.news.filter((i) => i !== c.gene);
  const also =
    others.length > 0
      ? ` ${name(w)} also has ${ids(others)}: each is a chance on its own, so do not wait for all of them.`
      : '';
  if (c.phase === 'bring') {
    return {
      why: `${name(w)} has ${what}, which your line lacks. Every ${foalWord} drops to one copy at ${genesText(w.none.length)} you keep (${byChromosome(w.none)}). That is on purpose: the next phase gets them back. An average ${foalWord} has ${rounded(recoveryCost(w))} to recover.${also}`,
      keep:
        c.chance === 1
          ? `the ${foalWord} with the fewest genes to recover. Every ${foalWord} has ${gene}.`
          : `${aFoal} that has ${gene}: ${percent(c.chance)} of ${foals} do.`,
    };
  }
  if (c.phase === 'spread') {
    return {
      why: `${name(w)} has ${what} and all ${kept} kept genes back. To fix ${gene} you also need a ${w.pet.male ? 'female' : 'male'} that has it. ${every(c.chance)} carry it, and all have the kept genes.${also}`,
      keep: `a ${w.pet.male ? 'female' : 'male'} ${foalWord} that has ${gene}.`,
    };
  }
  const n = w.one.length;
  return {
    why: `${name(w)} has ${what} and still has ${genesText(n)} to recover (${byChromosome(w.one)}). ${aFoalCap} gets each one back with a 50% chance, so about ${rounded(n / 2)} of ${n}.${also}`,
    keep: `${aFoal} that still has ${gene}${c.chance < 1 ? ` (${percent(c.chance)} of ${foals})` : ''} and has fewer than ${n} to recover.`,
  };
}

/** What the release of a pet costs the target, or why it costs nothing. */
function whyRelease(r: Release): string {
  const names = `${r.by.slice(0, 3).map(name).join(', ')}${r.by.length > 3 ? ` and ${r.by.length - 3} more` : ''}`;
  switch (r.reason) {
    case 'superseded':
      return `${names} is the same gender and has every target copy it has.`;
    case 'covered': {
      const { news } = r.member;
      const cost = recoveryCost(r.member);
      const nearer = news.filter((i) => !r.by.some((o) => o.pet.copies[i] && recoveryCost(o) <= cost)).length;
      return (
        `Its new genes (${ids(news.slice(0, 5))}${news.length > 5 ? ` and ${news.length - 5} more` : ''}) are also in ${names}.` +
        (nearer > 0 ? ` For ${nearer} of them it is the better donor, with less to recover.` : '')
      );
    }
    case 'spare':
      return 'It has every kept gene and nothing new, and no pair needs a stand-in now.';
    case 'nothing':
      return 'It has no gene that your line lacks.';
    default:
      return whyCostly(r, names);
  }
}

/** A pet that the plan counts on: what goes with it. */
function whyCostly(r: Release, others: string): string {
  const pair = r.pair ? guide.crosses.indexOf(r.pair) + 1 : 0;
  const parts = [
    r.lost.length > 0 ? `You lose ${genesText(r.lost.length)} that no other pet has: ${ids(r.lost)}.` : '',
    r.restarts.length > 0 ? `${ids(r.restarts)} must be brought in again, from ${others}.` : '',
    pair > 0 ? `Pair ${pair} to breed now needs it.` : '',
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(' ');
  if (r.member.role === 'spare') return 'No target gene goes with it, but you lose a spare for your line.';
  return others
    ? `No target gene goes with it: ${others} can give the same genes.`
    : 'No target gene goes with it, but the plan has a use for it.';
}

/** Whose place a kept foal of a pair takes, so that its space comes free again. */
function placeOf(c: Cross): string {
  const w = c.worker;
  const stays = 'so it needs its space for good';
  if (c.phase === 'fix') {
    if (c.room.stillFor.length === 0) {
      return `A male takes the place of ${name(c.sire)}, a female the place of ${name(c.dam)}.`;
    }
    return [c.sire, c.dam]
      .map((m) => {
        const needed = c.room.stillFor.filter((i) => m.pet.copies[i]);
        if (needed.length === 0) return `A ${gender(m)} takes the place of ${name(m)}.`;
        return `The plan still needs ${name(m)} for ${ids(needed)}, so a ${gender(m)} takes its place only if it has ${needed.length > 1 ? 'them' : 'it'} too.`;
      })
      .join(' ');
  }
  if (c.phase === 'line' && !c.room.adds) return 'It takes the place of the parent of its gender.';
  if (!w || c.phase === 'spread') return `It takes nobody's place, ${stays}.`;
  if (c.room.stillFor.length > 0) {
    const several = c.room.stillFor.length > 1;
    return `The plan still needs ${name(w)} for ${ids(c.room.stillFor)}, unless the ${foalWord} has ${several ? 'them' : 'it'} too, ${stays}.`;
  }
  const same = `A ${gender(w)} takes the place of ${name(w)}`;
  if (c.phase === 'bring') {
    if (line.sire && line.dam) return `It takes the place of ${name(w)}, which you can then release.`;
    // A line of one animal has no other partner.
    return `${same}. A ${w.pet.male ? 'female' : 'male'} does not: your line needs a ${gender(w)} to breed with.`;
  }
  return c.room.adds ? `${same}. A ${w.pet.male ? 'female' : 'male'} takes nobody's place.` : `${same}.`;
}

/** The verdict on a foal, and the reason. */
const verdict = $derived.by((): [string, string] | null => {
  if (!advice) return null;
  const { member: m, other, genes: about } = advice;
  const left = m.one.length + m.none.length;
  if (!advice.keep) {
    return ["Don't keep", advice.release ? whyRelease(advice.release) : 'the plan does not need it.'];
  }
  if (guide.uses.some((u) => u.why === 'line' && u.member.pet.id === m.pet.id) && advice.verdict !== 'replaces') {
    return ['Keep', 'it is in your main line.'];
  }
  const beside = other ? `${name(other)} has ${other.one.length + other.none.length}` : '';
  switch (advice.verdict) {
    case 'first':
      return ['Keep', `it is your only usable ${gender(m)}.`];
    case 'replaces':
      return [
        'Keep',
        `it is a better line animal than ${name(other)}. It has every kept gene, and ${fixedCount(m.pet)} target genes fixed against ${other ? fixedCount(other.pet) : 0}.`,
      ];
    case 'ready':
      return [
        'Keep',
        `it has ${ids(about)} and every kept gene. It is ready to fix ${about.length === 1 ? 'it' : 'them'} with a ${m.pet.male ? 'female' : 'male'} that also has ${about.length === 1 ? 'it' : 'one'}.`,
      ];
    case 'ahead':
      return [
        'Keep',
        `it has ${ids(about)}, with ${genesText(left)} to recover${other ? `. ${beside}, so this one takes its place` : ', and no other carrier of its gender has as few'}.`,
      ];
    case 'donor':
      return [
        'Keep, as a donor',
        `it has ${ids(about)}, which your line lacks, with ${genesText(left)} to recover${other ? `. ${beside}` : ''}.`,
      ];
    case 'spare':
      return [
        'Keep, as a spare',
        `it has every kept gene and nothing new, so it can stand in for ${other ? name(other) : 'your line'} and let you run one more pair.`,
      ];
    default: {
      const use = guide.uses.find((u) => u.member.pet.id === m.pet.id);
      return [
        'Keep',
        use && use.genes.length > 0 ? `the plan counts on it for ${ids(use.genes)}.` : 'the plan counts on it.',
      ];
    }
  }
});
</script>

{#snippet more(key: string, count: number)}
  {#if count > ROWS}
    <button type="button" class="bg-link" onclick={() => { opened[key] = !opened[key]; }}>
      {opened[key] ? 'Show fewer' : `Show all ${count}`}
    </button>
  {/if}
{/snippet}

{#snippet releaseTable(rows: readonly Release[])}
  <table class="bg-table bg-releases">
    <thead><tr><th class="num">Order</th><th>Name</th><th>Cost</th><th>Why</th></tr></thead>
    <tbody>
      {#each rows as r, i (r.member.pet.id)}
        <tr data-reason={r.reason}>
          <td class="num">{i + 1}</td>
          <td>{name(r.member)}</td>
          <td>{costWords(r).join(', ') || 'none'}</td>
          <td title={r.by.map(name).join(', ')}>{whyRelease(r)}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

{#if shownPair}
  <PairProgress
    {species}
    {targetName}
    {genes}
    {scope}
    {targets}
    {magnitudes}
    {sizesLoading}
    {sizesFailed}
    {pets}
    {lociById}
    sireId={shownPair.sire.pet.id}
    damId={shownPair.dam.pet.id}
    purpose={explain(shownPair).why}
    newGenes={new Set(shownPair.worker?.news.map(id))}
    compareWith={shownPair.worker && !shownPair.worker.pet.male ? 'dam' : 'sire'}
    onBack={() => { detail = null; }}
  />
{:else}
<div class="bg" data-testid="breeding-guide">
  {#if pets.length === 0}
    <EmptyState
      icon="🐾"
      title="No stabled {capitalize(species)} pets"
      body="The next steps come from the pets in your stable. Stable some {capitalize(species)} pets in My Pets, then come back."
    />
  {:else if wanted.size === 0}
    <EmptyState icon="🎯" title="This target has no genes yet" body="Set some under Edit target, then come back." />
  {:else if lociRes.error}
    <StatusPane variant="error" title="Could not read the genomes of your stabled pets." />
  {:else if lociRes.loading || !lociRes.value || sizesLoading}
    <StatusPane variant="loading" body="Reading your stable…" />
  {:else}
    {#if sizesFailed}
      <p class="banner banner-error" role="alert" data-testid="guide-sizes-failed">
        Could not load the effect sizes, so every gene counts the same here. Do not release pets on this order.
      </p>
    {/if}
    <section class="bg-card" data-testid="guide-standing">
      <h3>Your main line against {targetName}</h3>
      <div class="bg-head">
        {#each [['sire', 'Male', true], ['dam', 'Female', false]] as const as [side, label, male] (side)}
          {@const own = line[side]}
          <label>
            {label}
            <select
              class="bg-select"
              data-testid="guide-line-{side}"
              value={breedingView.guideLine[species]?.[side] ?? ''}
              onchange={(e) => setLine(side, e.currentTarget.value)}
            >
              <option value="">{own ? `Suggested: ${nameOf(own.id)}` : 'None close enough yet'}</option>
              {#each usable.filter((p) => (p.gender === Gender.MALE) === male) as pet (pet.id)}<option value={pet.id}>{pet.name}</option>{/each}
            </select>
          </label>
        {/each}
      </div>
      <div class="bg-bar" aria-hidden="true">
        <span class="bg-kept" style:width={share(line.kept.length)}></span><span class="bg-open" style:width={share(line.open.length)}></span><span class="bg-others" style:width={share(inOthers)}></span>
      </div>
      <ul class="bg-numbers">
        <li data-count="kept"><span class="bg-dot bg-kept"></span><strong>{line.kept.length}</strong> of {list.length} target genes are kept: {line.sire && line.dam ? 'both have' : 'it has'} two wanted copies</li>
        <li data-count="open"><span class="bg-dot bg-open"></span><strong>{line.open.length}</strong> are in the line, but not {line.sire && line.dam ? 'fixed in both' : 'fixed'}</li>
        <li data-count="others"><span class="bg-dot bg-others"></span><strong>{inOthers}</strong> are only in other stabled pets</li>
        <li data-count="missing"><span class="bg-dot"></span><strong>{guide.missing.length}</strong> are in none of your stabled pets</li>
        {#if guide.hidden.length > 0}<li data-count="hidden"><span class="bg-dot"></span><strong>{guide.hidden.length}</strong> cannot be told, because a genome hides them</li>{/if}
      </ul>
      {#each upgrades as u (u.member.pet.id)}
        <p data-testid="guide-upgrade">
          <strong>{name(u.member)}</strong> is a better line animal than {name(u.over)}: it has every kept gene, and target
          genes worth more are fixed.
          <button type="button" class="bg-link" onclick={() => setLine(u.member.pet.male ? 'sire' : 'dam', String(u.member.pet.id))}>Use it in your line</button>
        </p>
      {/each}
    </section>

    <section class="bg-section" data-testid="guide-breed-now">
      <div class="bg-head">
        <h3>Breed these now</h3>
        <label>
          Pairs at the same time
          <select class="bg-select" data-testid="guide-parallel" bind:value={breedingView.parallelPairs}>
            {#each { length: MAX_PARALLEL_PAIRS } as _, i (i)}<option value={i + 1}>{i + 1}</option>{/each}
          </select>
        </label>
      </div>
      <StableSpaceLine />
      <p data-testid="guide-room">
        {#if guide.crosses.length > 0}
          {guide.crosses.length === 1 ? 'This pair needs' : `These ${guide.crosses.length} pairs need`}
          <strong>{pluralise(guide.crosses.length, 'empty space')}</strong> in your stable, one for each {foalWord}. Both parents stay.
        {/if}
        {#if needed > 0}
          <strong>Release {pluralise(needed, 'pet')} first</strong>: the list is below.
        {:else if space && guide.crosses.length > 0}
          You have {guide.crosses.length === 1 ? 'it' : 'them'}, so no release is needed.
        {/if}
        The plan counts on <strong>{guide.uses.length}</strong> of your {pluralise(pets.length, 'stabled pet')}, and {guide.releases.length} can go at no cost to the target.
      </p>
      {#if guide.crosses.length === 0 && busyInPlan}
        <p>The pets the plan needs are benched. Return them in Pairs when they are free again.</p>
      {:else if guide.crosses.length === 0 && line.sire && line.dam}
        <p>Nothing to breed: your line has every target gene that your stable can give.</p>
      {:else if guide.crosses.length === 0}
        <p>There is no pair to breed: it takes one male and one female. You have {pluralise(stable.filter((p) => p.male).length, 'usable male')} and {pluralise(stable.filter((p) => !p.male).length, 'usable female')}.</p>
      {:else}
        <p class="bg-note">
          A new gene goes through three phases: bring it in, recover the genes you keep, then fix it. Genes under way
          come first, then new ones with the most points for the fewest genes to recover. Each pet is in one pair only.
          When the {foalWord} is born, add it to your stable and this list moves on.
        </p>
        <ol class="bg-pairs">
          {#each guide.crosses as c, i (`${c.sire.pet.id}-${c.dam.pet.id}`)}
            {@const text = explain(c)}
            <li class="bg-card" data-testid="guide-pair" data-phase={c.phase}>
              <span class="bg-phase">{PHASE_NAME[c.phase]}{c.gene !== null ? ` ${id(c.gene)}` : ''}</span>
              <h4>{i + 1}. {name(c.sire)} × {name(c.dam)}</h4>
              <p>{text.why}</p>
              <p><strong>Keep</strong> {text.keep}</p>
              <p data-testid="guide-place"><strong>When you keep it</strong>: {placeOf(c)}</p>
              <button type="button" class="bg-link" onclick={() => openPair(c)}>See every gene of this pair</button>
            </li>
          {/each}
        </ol>
        {#if guide.crosses.length < breedingView.parallelPairs && guide.spareLine}
          {@const extra = guide.spareLine}
          <div class="bg-card" data-testid="guide-more">
            <p>
              You can breed {breedingView.parallelPairs} pairs at once and this is {guide.crosses.length}. Each one needs a
              partner with all {line.kept.length} kept genes. You have {pluralise(full.filter((m) => m.pet.male).length, 'such male')}
              and {pluralise(full.filter((m) => !m.pet.male).length, 'such female')}.
            </p>
            <p>
              To run more, breed <strong>{name(extra.sire)} × {name(extra.dam)}</strong> for a round instead. {explain(extra).why} {placeOf(extra)}
              <button type="button" class="bg-link" onclick={() => openPair(extra)}>See every gene of this pair</button>
            </p>
          </div>
        {/if}
      {/if}
      {#if benched > 0 || noGender > 0}
        <p class="bg-note">
          Left out of the pairs:{benched > 0 ? ` ${pluralise(benched, 'benched pet')}` : ''}{benched > 0 && noGender > 0 ? ' and' : ''}{noGender > 0 ? ` ${pluralise(noGender, 'pet')} with no recorded gender` : ''}.
        </p>
      {/if}
    </section>

    <section class="bg-card" data-testid="guide-check">
      <h3>{aFoalCap} was born: keep it?</h3>
      <select
        class="bg-select"
        aria-label="Stabled pet to check"
        data-testid="guide-check-pick"
        value={checked?.id ?? ''}
        onchange={(e) => { checkId = Number(e.currentTarget.value) || null; }}
      >
        <option value="">Choose a stabled pet…</option>
        {#each usable as pet (pet.id)}<option value={pet.id}>{pet.name}</option>{/each}
      </select>
      {#if advice && verdict}
        <div class="bg-result" data-testid="guide-check-result">
          <p><strong>{verdict[0]}</strong>: {verdict[1]}</p>
          {#if checked && (checked.id === line.sire?.id || checked.id === line.dam?.id) && advice.verdict !== 'replaces'}
            <!-- The line is what everything else is judged against. -->
          {:else if advice.unneeded.length > 0}
            <p><strong>Release instead</strong>:</p>
            <ul>{#each advice.unneeded as r (r.member.pet.id)}<li>{name(r.member)}. {whyRelease(r)}</li>{/each}</ul>
          {:else if advice.keep}
            <p>
              {#if space && space.over === 0}
                It makes no pet unnecessary, so it keeps a space of its own.
              {:else}
                It makes no pet unnecessary, so it takes one more space{space ? ', and your stable has more pets than its size' : ''}. {advice.makeRoom
                  ? `The cheapest one to release for it is ${name(advice.makeRoom.member)}. ${whyRelease(advice.makeRoom)}`
                  : 'Nobody can be released for it.'}
              {/if}
            </p>
          {/if}
          {#if space && space.over === 0 && advice.keep}
            <p data-testid="guide-check-space">With it in your stable, {space.free === 0 ? 'no space is' : space.free === 1 ? '1 space is' : `${space.free} spaces are`} free.</p>
          {/if}
          {#if compared && advice.other && advice.recovered.length > 0}<p>Kept genes fixed here and not in {name(advice.other)}: {ids(advice.recovered)}.</p>{/if}
          {#if compared && advice.other && advice.behind.length > 0}<p>Kept genes fixed in {name(advice.other)} and not here: {ids(advice.behind)}.</p>{/if}
        </div>
      {/if}
    </section>

    <section class="bg-card" data-testid="guide-release">
      <div class="bg-head">
        <h3>Make room: whom to release</h3>
        {#if space}
        <label>
          Extra spaces to make
          <input
            class="bg-select bg-spaces"
            type="number"
            min="0"
            max={ranking.length}
            data-testid="guide-extra"
            value={extraSpaces}
            onchange={(e) => { extraSpaces = Math.max(0, Math.floor(Number(e.currentTarget.value) || 0)); }}
          />
        </label>
        {:else}
        <label>
          Empty spaces to make
          <input
            class="bg-select bg-spaces"
            type="number"
            min="0"
            max={ranking.length}
            data-testid="guide-spaces"
            value={spaces}
            onchange={(e) => { ownSpaces = e.currentTarget.value === '' ? null : Number(e.currentTarget.value); }}
          />
        </label>
        {/if}
      </div>
      <p class="bg-note">
        {!space && ownSpaces === null ? `One for each pair to breed now. If you have empty spaces already, ask for fewer. ` : ''}The order is by what {targetName}
        loses, the least first. A pet can matter to you for other reasons, so check before you release it. Your main line,
        benched pets and starred pets are never listed.
      </p>
      {#if ranking.length === 0}
        <p>Nobody can be released: all are in your main line, starred, benched, or hide a gene that decides.</p>
      {:else}
        <p data-testid="guide-release-sum">
          {#if spaces === 0}No release is needed now. {/if}{#if space && needed > 0}{pluralise(needed, 'pet')} must go before you breed{extraSpaces > 0 ? `, and ${extraSpaces} more for your extra spaces` : ''}. {/if}          {#if suggested.length < spaces}Only {pluralise(suggested.length, 'pet')} can go{makeRoom.short.length > 0 ? ', so that enough males and females stay for the pairs' : ', because the smallest stable to judge has 3'}. {/if}{#if space && suggested.length < needed && guide.crosses.length > 0}That leaves a space for {pairsWithSpace} of the {pluralise(guide.crosses.length, 'pair')}. {/if}{#if suggested.length > 0}{suggestedLost.length > 0
              ? `Releasing these ${suggested.length} loses ${pluralise(suggestedLost.length, 'target gene')}: ${ids(suggestedLost)}.`
              : `Releasing ${suggested.length === 1 ? 'this one' : `these ${suggested.length}`} loses no target gene.`}{/if}
        </p>
        {#if opened.release || suggested.length > 0}{@render releaseTable(opened.release ? ranking : suggested)}{/if}
        {#if ranking.length > suggested.length}
          <button type="button" class="bg-link" onclick={() => { opened.release = !opened.release; }}>
            {opened.release ? (suggested.length > 0 ? `Show only ${suggested.length}` : 'Hide the list') : `Show all ${ranking.length} in order`}
          </button>
        {/if}
      {/if}
    </section>

    <div class="bg-two">
      <section class="bg-card" data-testid="guide-next">
        <h3>Genes to bring in: {inOthers}</h3>
        <p class="bg-note">Your line lacks these and another stabled pet has them. The most points come first, or the ones you pick. To recover counts the kept genes that the donor does not have fixed.</p>
        <table class="bg-table">
          <thead><tr><th>Gene</th><th>Effect</th><th>Best donor</th><th class="num">To recover</th><th></th></tr></thead>
          <tbody>
            {#each opened.next ? guide.news : guide.news.slice(0, ROWS) as g (g.index)}
              {@const best = g.holders[0]}
              <tr data-gene={id(g.index)}>
                <td>{id(g.index)}</td>
                <td>{effect(list[g.index])}</td>
                <td>{name(best)}{best.pet.copies[g.index] === 2 ? ' (two copies)' : ''}{g.holders.length > 1 ? `, ${g.holders.length - 1} more` : ''}</td>
                <td class="num">{best.one.length + best.none.length}</td>
                <td class="num">
                  <button type="button" class="bg-link" aria-pressed={isFirst(id(g.index))} onclick={() => toggleFirst(id(g.index))}>{isFirst(id(g.index)) ? 'First ✓' : 'Do first'}</button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        {@render more('next', guide.news.length)}
      </section>

      <section class="bg-card" data-testid="guide-missing">
        <h3>Not in your stable: {pluralise(guide.missing.length, 'target gene')}</h3>
        {#if guide.missing.length > 0}
          <p class="bg-note">Breeding cannot give you these until a new pet brings them. The most points come first, so look for them when you capture.</p>
          <table class="bg-table">
            <thead><tr><th>Gene</th><th>Wanted</th><th>Effect</th></tr></thead>
            <tbody>
              {#each opened.missing ? guide.missing : guide.missing.slice(0, ROWS) as i (i)}
                <tr><td>{id(i)}</td><td>{list[i].target === 'D' ? 'dominant' : 'recessive'}</td><td>{effect(list[i])}</td></tr>
              {/each}
            </tbody>
          </table>
          {@render more('missing', guide.missing.length)}
        {:else}
          <p>Every target gene your pets show is in at least one of them.</p>
        {/if}
      </section>
    </div>

    <section class="bg-card" data-testid="guide-pets">
      <h3>What each stabled pet is for</h3>
      <table class="bg-table">
        <thead>
          <tr><th>Name</th><th>Role</th><th>In the plan</th><th class="num">Target genes fixed</th><th class="num">To recover, one copy</th><th class="num">To recover, no copy</th><th>New genes it has</th></tr>
        </thead>
        <tbody>
          {#each overview as m (m.pet.id)}
            <tr data-role={m.role}>
              <td>{name(m)}</td>
              <td>{ROLE_NAME[m.role]}</td>
              <td>{planOf(m)}</td>
              <td class="num">{fixedCount(m.pet)}</td>
              <td class="num">{m.one.length}</td>
              <td class="num">{m.none.length}</td>
              <td title={ids(m.news)}>{ids(m.news.slice(0, 5))}{m.news.length > 5 ? ` and ${m.news.length - 5} more` : ''}</td>
            </tr>
          {/each}
        </tbody>
      </table>
      <p class="bg-note">
        A donor has a new gene but no copy of some kept genes. A carrier has a new gene and at least one copy of every kept gene.
      </p>
    </section>

    <p class="bg-note">
      Points are the attribute points of the wanted version over the other one. An effect with no measured size counts as 1, and
      points past 100 for the lower line animal count for a quarter. The odds treat each gene as inherited on its own, which is
      not verified for the game. That a pet can be in only one pair at a time is assumed.
    </p>
  {/if}
</div>
{/if}

<style>
  .bg { display: flex; flex-direction: column; gap: var(--space-md); flex: 1; min-height: 0; overflow: auto; font-size: 12px; }
  .bg > * { flex-shrink: 0; }
  .bg h3 { font-size: 14px; }
  .bg h4 { font-size: 13px; }
  .bg ul,
  .bg ol { margin: 0; padding: 0; list-style: none; }
  .bg-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-xs);
    min-width: 0;
    padding: var(--space-md) var(--space-lg);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background: var(--bg-secondary);
    overflow-wrap: anywhere;
  }
  .bg-section { display: flex; flex-direction: column; gap: var(--space-xs); }
  .bg-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2xs) var(--space-xl); }
  .bg-head label { display: inline-flex; align-items: center; gap: var(--space-2xs); color: var(--text-secondary); }
  .bg-select {
    max-width: 260px;
    font-size: 12px;
    padding: var(--space-3xs) var(--space-sm);
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-md);
    background: var(--bg-primary);
    color: var(--text-primary);
  }
  .bg-spaces { width: 76px; }
  .bg-bar { display: flex; width: 100%; height: 10px; border-radius: var(--radius-sm); overflow: hidden; background: var(--bg-tertiary); }
  .bg-numbers { display: grid; grid-template-columns: repeat(2, auto); gap: var(--space-3xs) var(--space-xl); }
  .bg-dot { display: inline-block; width: 9px; height: 9px; margin-right: var(--space-2xs); border-radius: 50%; background: var(--bg-tertiary); border: 1px solid var(--border-secondary); }
  .bg-kept { background: var(--success-text); }
  .bg-open { background: var(--accent-text); }
  .bg-others { background: var(--warning-text); }
  .bg .bg-pairs,
  .bg-two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-md); }
  .bg-two { align-items: start; }
  .bg-result { display: flex; flex-direction: column; gap: var(--space-3xs); }
  .bg-note { color: var(--text-tertiary); font-size: 11px; }
  .bg-phase { padding: 0 var(--space-sm); border-radius: var(--radius-sm); background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
  .bg-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .bg-table th { font-weight: 500; text-align: left; vertical-align: bottom; color: var(--text-secondary); }
  .bg-table th,
  .bg-table td { padding: var(--space-3xs) var(--space-2xs); }
  .bg-table td { vertical-align: top; }
  .bg-table .num { text-align: right; }
  .bg-table td:first-child,
  .bg-table .bg-link { white-space: nowrap; }
  .bg-link { padding: 0; border: none; background: none; font: inherit; color: var(--accent-text); cursor: pointer; }
  .bg-releases th,
  .bg-releases td:not(:last-child) { white-space: nowrap; }
</style>

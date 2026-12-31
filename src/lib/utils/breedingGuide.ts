/**
 * What to breed next to get closer to a target genome (issue #674), the way a
 * line is improved by hand: keep a good main line and bring new genes into it
 * one at a time.
 *
 * - The **line** is the best male and the best female for the target. Its
 *   **kept genes** are the target genes both breed true for.
 * - A **new gene** is a target gene no line animal has a copy of and another
 *   stabled animal does.
 * - **To recover** are the kept genes an animal does not breed true for.
 *
 * A new gene goes through three phases, all read off the genomes, so no
 * progress is stored:
 *
 * 1. **Bring in**: a donor has the new gene but no copy of some kept genes.
 *    Every foal with a line animal drops to one copy there, on purpose.
 * 2. **Recover**: a carrier has the new gene and at least one copy of every
 *    kept gene. Each foal with a line animal gets about half of the rest back.
 * 3. **Fix**: a male and a female carrier have every kept gene back. Their
 *    foals can breed true for the new gene.
 *
 * Every foal and every capture needs an empty space in the stable, so the
 * guide also says who can make room. The **plan** is the animals it counts on:
 * the line, the parents of the pairs to breed now, the furthest carriers, and
 * the few donors that together hold every new gene. The rest can be released
 * at no cost. After those come the animals of the plan, each with what its
 * release costs the target. The number of spaces to free is the player's, so
 * the plan itself has no size limit.
 *
 * Genes count as inherited independently. A copy that a genome hides counts as
 * none, and a gene is never listed as missing while an animal hides it.
 *
 * Pure: no DB, no Svelte.
 */

import type { ParsedGeneRecord } from '#lib/services/geneService.js';
import { Gender, type Pet } from '#lib/types/index.js';
import type { AttributeMagnitudes } from '#lib/utils/attributePoints.js';
import { lowerValues } from '#lib/utils/foalOutlook.js';
import { type Allele, MIN_POPULATION } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';
import { pluralise } from '#lib/utils/string.js';
import { geneWorth, type Targets, targetCopies } from '#lib/utils/targetGenome.js';

/** Pairs a player can breed at the same time. */
export const MAX_PARALLEL_PAIRS = 6;

/** Share of a gene's worth by copies among the four of a pair, to pick the line. */
const COPY_SHARE = [0, 0.35, 0.6, 0.85, 1] as const;

/** An animal joins the best one in the line when it breeds true for this share of its kept genes. */
const LINE_SHARE = 0.5;

export interface GuideGene {
  gene: string;
  target: Allele;
  worth: number;
}

export interface GuidePet {
  id: number;
  male: boolean;
  /** Copies by gene index, null where the genome hides the gene. */
  copies: readonly (0 | 1 | 2 | null)[];
}

export function guideGenes(targets: Targets, worthOf: (gene: string, target: Allele) => number): GuideGene[] {
  // A gene the player set against its effect is still wanted, so none counts for nothing.
  return [...targets].map(([gene, target]) => ({ gene, target, worth: Math.max(0.25, worthOf(gene, target)) }));
}

export function guidePet(id: number, male: boolean, loci: PetLoci, genes: readonly GuideGene[]): GuidePet {
  return { id, male, copies: genes.map(({ gene, target }) => targetCopies(loci.get(gene), target)) };
}

const copiesOf = (pet: GuidePet, i: number) => pet.copies[i] ?? 0;

// --- The line ---

export interface Line {
  sire: GuidePet | null;
  dam: GuidePet | null;
  /** Indexes of the genes every line animal breeds true for. */
  kept: number[];
  /** Genes the line has a copy of but has not fixed in every animal. */
  open: number[];
  /** Genes no line animal has a copy of. */
  lacks: number[];
}

function lineOf(genes: readonly GuideGene[], sire: GuidePet | null, dam: GuidePet | null): Line {
  const line: Line = { sire, dam, kept: [], open: [], lacks: [] };
  const animals = [sire, dam].filter((p) => p !== null);
  genes.forEach((_, i) => {
    if (animals.length > 0 && animals.every((p) => copiesOf(p, i) === 2)) line.kept.push(i);
    else if (animals.some((p) => copiesOf(p, i) > 0)) line.open.push(i);
    else line.lacks.push(i);
  });
  return line;
}

/**
 * The best pair for the target, or the animals the player picked. When the
 * better of the two shares too little with the other, the other is a donor and
 * not a line animal, so the line starts from one animal.
 */
export function pickLine(
  genes: readonly GuideGene[],
  pets: readonly GuidePet[],
  picked: { sire?: number; dam?: number } = {},
): Line {
  const choose = (male: boolean, id: number | undefined) => {
    const all = pets.filter((p) => p.male === male);
    const own = all.filter((p) => p.id === id);
    return own.length > 0 ? own : all;
  };
  const sires = choose(true, picked.sire);
  const dams = choose(false, picked.dam);
  const fixedWorth = (p: GuidePet) =>
    genes.reduce(
      (sum, g, i) => sum + (copiesOf(p, i) === 2 ? g.worth : 0) + (copiesOf(p, i) === 1 ? g.worth / 1000 : 0),
      0,
    );
  const bestOf = (list: readonly GuidePet[]) =>
    list.reduce<GuidePet | null>((best, p) => (best && fixedWorth(best) >= fixedWorth(p) ? best : p), null);
  if (sires.length === 0 || dams.length === 0) return lineOf(genes, bestOf(sires), bestOf(dams));

  let best: { sire: GuidePet; dam: GuidePet; score: number } | null = null;
  for (const sire of sires) {
    for (const dam of dams) {
      const score = genes.reduce((sum, g, i) => sum + g.worth * COPY_SHARE[copiesOf(sire, i) + copiesOf(dam, i)], 0);
      if (!best || score > best.score) best = { sire, dam, score };
    }
  }
  const line = lineOf(genes, best?.sire ?? null, best?.dam ?? null);
  if (sires.length === 1 && sires[0].id === picked.sire && dams.length === 1 && dams[0].id === picked.dam) return line;
  const lead =
    bestOf([...sires, ...dams].filter((p) => p.id === picked.sire || p.id === picked.dam)) ??
    bestOf([...sires, ...dams]);
  const leadFixed = genes.filter((_, i) => lead && copiesOf(lead, i) === 2).length;
  if (!lead || line.kept.length >= leadFixed * LINE_SHARE) return line;
  return lead.male ? lineOf(genes, lead, null) : lineOf(genes, null, lead);
}

/** Whether a pet can take part: a known gender and a saved genome. */
export const canTakePart = (pet: Pet, loci: ReadonlyMap<number, PetLoci>) =>
  loci.has(pet.id) && (pet.gender === Gender.MALE || pet.gender === Gender.FEMALE);

/**
 * The target genes by worth, and the animals that can take part. The line's
 * attributes set which points are past 100 and count for less. A gene the
 * table no longer has cannot be weighed, so it is left out.
 */
export function weighStable(input: {
  targets: Targets;
  genes: Readonly<Record<string, ParsedGeneRecord>>;
  /** A scoring table, as for `geneWorth`. */
  magnitudes: AttributeMagnitudes;
  /** Lowercased attribute names of the species. */
  attributes: readonly string[];
  pets: readonly Pet[];
  loci: ReadonlyMap<number, PetLoci>;
  picked?: { sire?: number; dam?: number };
}): { list: GuideGene[]; stable: GuidePet[] } {
  const { targets, genes, magnitudes, attributes, pets, loci, picked } = input;
  const wanted = new Map([...targets].filter(([gene]) => genes[gene]));
  // In a set order, so that a tie gives the same line wherever the plan is made.
  const usable = pets.filter((p) => canTakePart(p, loci)).sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
  const weigh = (values: Record<string, number>) =>
    guideGenes(wanted, (gene, target) => geneWorth(genes[gene], gene, target, values, magnitudes));
  // The order of the genes does not depend on their worth, so the animals stay as they are.
  const plain = weigh({});
  const stable = usable.map((p) => guidePet(p.id, p.gender === Gender.MALE, loci.get(p.id) ?? new Map(), plain));
  const line = pickLine(plain, stable, picked);
  const parents = usable.filter((p) => p.id === line.sire?.id || p.id === line.dam?.id);
  return { list: parents.length > 0 ? weigh(lowerValues(attributes, parents)) : plain, stable };
}

// --- What each animal is for ---

export type Role =
  /** The best male and the best female. */
  | 'line'
  /** Breeds true for every kept gene and has no new one: it can stand in for a line animal. */
  | 'spare'
  /** Has a new gene and every kept gene back. */
  | 'ready'
  /** Has a new gene and a copy of every kept gene. */
  | 'carrier'
  /** Has a new gene and no copy of some kept gene. */
  | 'donor'
  /** Has no gene the line lacks. */
  | 'none';

/** Every role with its name, the most useful first. */
export const ROLES: readonly (readonly [Role, string])[] = [
  ['line', 'Main line'],
  ['spare', 'Spare for the line'],
  ['ready', 'Ready to fix'],
  ['carrier', 'Carrier, recovering'],
  ['donor', 'Donor'],
  ['none', 'Nothing new'],
];
export const ROLE_NAME = Object.fromEntries(ROLES) as Record<Role, string>;

export interface Member {
  pet: GuidePet;
  role: Role;
  /** Genes it has and the line lacks, the most worth first. */
  news: number[];
  /** Kept genes it has one copy of, and none of. */
  one: number[];
  none: number[];
}

/** Kept genes an average first foal with a line animal still has to recover. */
export const recoveryCost = (m: Member) => m.none.length + m.one.length / 2;
const toRecover = (m: Member) => m.none.length + m.one.length;

export function classify(genes: readonly GuideGene[], line: Line, pet: GuidePet): Member {
  const news = line.lacks.filter((i) => copiesOf(pet, i) > 0).sort((a, b) => genes[b].worth - genes[a].worth);
  const one = line.kept.filter((i) => copiesOf(pet, i) === 1);
  const none = line.kept.filter((i) => copiesOf(pet, i) === 0);
  let role: Role = 'none';
  if (pet.id === line.sire?.id || pet.id === line.dam?.id) role = 'line';
  else if (one.length + none.length === 0) role = news.length > 0 ? 'ready' : 'spare';
  else if (news.length > 0) role = none.length > 0 ? 'donor' : 'carrier';
  return { pet, role, news, one, none };
}

// --- Genes to bring in ---

export interface NewGene {
  index: number;
  /** Animals that have it, those with the least to recover first, then those with two copies. */
  holders: Member[];
  /** A carrier already has it, so its introduction has begun. */
  started: boolean;
}

function newGenes(
  genes: readonly GuideGene[],
  line: Line,
  members: readonly Member[],
  first: readonly string[],
): NewGene[] {
  const wanted = (i: number) => (first.includes(genes[i].gene) ? 1 : 0);
  return line.lacks
    .map((index) => {
      const holders = members
        .filter((m) => m.role !== 'line' && copiesOf(m.pet, index) > 0)
        .sort((a, b) => recoveryCost(a) - recoveryCost(b) || copiesOf(b.pet, index) - copiesOf(a.pet, index));
      return { index, holders, started: holders.some((m) => m.role === 'carrier' || m.role === 'ready') };
    })
    .filter((g) => g.holders.length > 0)
    .sort((a, b) => wanted(b.index) - wanted(a.index) || genes[b.index].worth - genes[a.index].worth);
}

// --- Pairs to breed ---

export type Phase = 'fix' | 'recover' | 'spread' | 'bring' | 'partner' | 'line';

export interface Cross {
  phase: Phase;
  sire: Member;
  dam: Member;
  /** The animal the cross is about, and its partner from the line. Null for `fix` and `line`. */
  worker: Member | null;
  /** The new gene it is for; null for `partner` and `line`. */
  gene: number | null;
  /** Chance that a foal keeps the gene: a copy of it, or both for `fix`. */
  chance: number;
  room: Room;
}

/** What a kept foal of a cross does to the animals the plan keeps. */
export interface Room {
  /** The worker is no longer needed once a foal has the gene. */
  replaces: boolean;
  /** Other new genes the plan counts on the worker for, which keep it in the stable. */
  stillFor: number[];
  /** A kept foal takes nobody's place, so it needs its space for good. */
  adds: boolean;
}

// --- The animals the plan counts on ---

export interface Use {
  member: Member;
  why: 'line' | 'partner' | 'carrier' | 'donor' | 'spare';
  /** The new genes it is kept for. */
  genes: number[];
}

export interface Release {
  member: Member;
  /**
   * `superseded`: another animal of its gender has every target copy it has.
   * `covered`: the plan has its new genes in other animals. `spare`: no pair
   * needs a stand-in. `nothing`: it has no new gene. `plan`: the plan counts
   * on it, so its release costs something or makes the plan use a worse animal.
   */
  reason: 'superseded' | 'covered' | 'spare' | 'nothing' | 'plan';
  /** The animals that make it unnecessary, or have its new genes when it is gone. */
  by: Member[];
  /** New genes that no animal that stays has. */
  lost: number[];
  /** New genes under way that no carrier that stays has, so their introduction starts again. */
  restarts: number[];
  /** The pair to breed now that it is in, while the other parent stays. */
  pair: Cross | null;
}

/** An animal that should take the place of a line animal. */
export interface Upgrade {
  member: Member;
  over: Member;
}

const passes = (m: Member, i: number) => copiesOf(m.pet, i) / 2;

export interface Guide {
  line: Line;
  members: Member[];
  /** Genes in another animal of the stable, in the order to bring them in. */
  news: NewGene[];
  /** Genes no animal has, the most worth first, and genes that only hidden copies could hold. */
  missing: number[];
  hidden: number[];
  crosses: Cross[];
  /** Breeding the line itself, when no cross above does. */
  spareLine: Cross | null;
  /** Animals that would do better in the line than the one there now, such as one the player picked. The best first. */
  upgrades: Upgrade[];
  /** The animals the plan counts on. */
  uses: Use[];
  /** Those it does not count on, the least useful first. All of them can go at no cost to the target. */
  releases: Release[];
  /**
   * The animals of the plan that can go after those, the cheapest first. Each
   * cost is what is lost when all before it have gone. Never the line, a
   * pinned animal or one that is breeding.
   */
  costly: Release[];
}

export interface GuideOptions {
  picked?: { sire?: number; dam?: number };
  /** Genes the player wants first. */
  first?: readonly string[];
  /** Pairs at the same time. */
  pairs?: number;
  /** Animals that are breeding already: in no new pair, and never released. */
  busy?: ReadonlySet<number>;
  /** Animals the player pinned: never released. */
  pinned?: ReadonlySet<number>;
}

const holds = (m: Member, i: number) => copiesOf(m.pet, i) > 0;

const fixedWorth = (genes: readonly GuideGene[], pet: GuidePet) =>
  genes.reduce((sum, g, i) => sum + (copiesOf(pet, i) === 2 ? g.worth : 0), 0);

/** Every kept gene, and more of the target fixed than the line animal it would replace. */
export const betters = (genes: readonly GuideGene[], m: Member, old: GuidePet | null) =>
  old !== null && old.id !== m.pet.id && toRecover(m) === 0 && fixedWorth(genes, m.pet) > fixedWorth(genes, old);

/** The new genes that no other animal of a list has. */
const onlyIn = (m: Member, others: readonly Member[]) =>
  m.news.filter((i) => !others.some((o) => o.pet.id !== m.pet.id && holds(o, i)));

/**
 * The few animals that keep the plan going, in the order they matter: the
 * line, the furthest carrier of each gender for each gene under way, then
 * donors until every other new gene is in one, the most worth for the least to
 * recover first. `done` is a gene to leave out, as if a foal had it already.
 */
function planUses(
  genes: readonly GuideGene[],
  line: Line,
  members: readonly Member[],
  news: readonly NewGene[],
  first: readonly string[],
  done: number | null = null,
): Use[] {
  const uses = new Map<number, Use>();
  const use = (member: Member, why: Use['why'], gene?: number) => {
    const entry = uses.get(member.pet.id) ?? { member, why, genes: [] };
    if (gene !== undefined) entry.genes.push(gene);
    uses.set(member.pet.id, entry);
  };
  for (const m of members) if (m.role === 'line') use(m, 'line');
  const lead = line.sire && line.dam ? null : (line.sire ?? line.dam);
  if (lead) {
    const partner = members
      .filter((m) => m.pet.male !== lead.male)
      .sort((a, b) => recoveryCost(a) - recoveryCost(b) || b.news.length - a.news.length)[0];
    if (partner) use(partner, 'partner');
  }
  for (const g of news) {
    if (!g.started || g.index === done) continue;
    for (const male of [true, false]) {
      const best = g.holders.find((m) => m.pet.male === male && (m.role === 'carrier' || m.role === 'ready'));
      if (best) use(best, 'carrier', g.index);
    }
  }
  const covered = (i: number) => i === done || [...uses.values()].some((u) => holds(u.member, i));
  const worth = (i: number) => genes[i].worth * (first.includes(genes[i].gene) ? 1000 : 1);
  // An animal of the same gender as a line of one has no partner yet, so it comes last.
  const reach = (m: Member) => (lead && lead.male === m.pet.male ? 0.01 : 1);
  for (;;) {
    let best: { m: Member; value: number } | null = null;
    for (const m of members) {
      const value = (reach(m) * Math.max(0, ...m.news.filter((i) => !covered(i)).map(worth))) / (1 + recoveryCost(m));
      if (value > (best?.value ?? 0)) best = { m, value };
    }
    if (!best) break;
    const { m } = best;
    for (const i of m.news.filter((n) => !covered(n))) use(m, 'donor', i);
  }
  return [...uses.values()];
}

export function buildGuide(genes: readonly GuideGene[], pets: readonly GuidePet[], options: GuideOptions = {}): Guide {
  const { picked, first = [], pairs = MAX_PARALLEL_PAIRS, busy = new Set(), pinned = new Set() } = options;
  const line = pickLine(genes, pets, picked);
  const members = pets.map((pet) => classify(genes, line, pet));
  const news = newGenes(genes, line, members, first);
  const inStable = new Set(news.map((g) => g.index));
  const hides = (i: number) => pets.some((p) => p.copies[i] === null);
  const absent = line.lacks.filter((i) => !inStable.has(i)).sort((a, b) => genes[b].worth - genes[a].worth);

  const uses = planUses(genes, line, members, news, first);
  const fixedIds = new Set([...busy, ...pinned]);
  const inPlan = new Set(uses.map((u) => u.member.pet.id));

  const used = new Set<number>(busy);
  const crosses: Cross[] = [];
  const idle = (m: Member) => !used.has(m.pet.id);
  const add = (
    phase: Phase,
    a: Member,
    b: Member,
    worker: Member | null,
    gene: number | null,
    chance: number,
    room: Room,
  ) => {
    used.add(a.pet.id).add(b.pet.id);
    crosses.push({ phase, sire: a.pet.male ? a : b, dam: a.pet.male ? b : a, worker, gene, chance, room });
  };
  const TAKES_PLACE: Room = { replaces: true, stillFor: [], adds: false };
  const ADDS: Room = { replaces: false, stillFor: [], adds: true };
  /** An idle animal with every kept gene. Spares go first, so the line stays free. */
  const partnerFor = (m: Member) =>
    members
      .filter((p) => p.pet.male !== m.pet.male && idle(p) && (p.role === 'line' || p.role === 'spare'))
      .sort((a, b) => Number(a.role === 'line') - Number(b.role === 'line'))[0];
  /** Count on an animal the plan had left out. */
  const take = (m: Member, why: Use['why'], kept: number[] = []) => {
    if (inPlan.has(m.pet.id)) return;
    inPlan.add(m.pet.id);
    uses.push({ member: m, why, genes: kept });
  };
  const takeSpare = (m: Member) => {
    if (m.role === 'spare') take(m, 'spare');
  };
  /** The genes the plan still counts on an animal for once a foal of it has this one. */
  const stillFor = (m: Member, gene: number) =>
    planUses(genes, line, members, news, first, gene).find((u) => u.member === m)?.genes ?? [];

  // 0. A line that differs only in genes both animals carry can fix one and lose nothing.
  if (line.sire && line.dam && pairs > 0) {
    const { sire, dam } = line;
    const both = line.open.filter((i) => copiesOf(sire, i) > 0 && copiesOf(dam, i) > 0);
    const [a, b] = [classify(genes, line, sire), classify(genes, line, dam)];
    if (both.length > 0 && both.length === line.open.length && idle(a) && idle(b)) {
      const gene = both.reduce((top, i) => (genes[i].worth > genes[top].worth ? i : top));
      add('fix', a, b, null, gene, passes(a, gene) * passes(b, gene), TAKES_PLACE);
    }
  }
  // 1. Finish what is ready: two animals with every kept gene and the same new gene.
  for (const g of news) {
    if (crosses.length >= pairs) break;
    const ready = g.holders.filter((m) => m.role === 'ready' && idle(m));
    const [sire, dam] = [ready.find((m) => m.pet.male), ready.find((m) => !m.pet.male)];
    if (!sire || !dam) continue;
    take(sire, 'carrier', [g.index]);
    take(dam, 'carrier', [g.index]);
    add('fix', sire, dam, null, g.index, passes(sire, g.index) * passes(dam, g.index), TAKES_PLACE);
  }
  // A parent with another new gene stays, unless one of its gender that is as far has that gene too.
  for (const c of crosses) {
    const { gene } = c;
    if (gene === null) continue;
    const needed = [c.sire, c.dam].flatMap((m) =>
      stillFor(m, gene).filter(
        (i) => !uses.some(({ member: o }) => o !== m && o.pet.male === m.pet.male && o.role === 'ready' && holds(o, i)),
      ),
    );
    if (needed.length > 0) c.room = { replaces: false, stillFor: [...new Set(needed)], adds: true };
  }
  const begun = new Set(crosses.map((c) => c.gene));
  // 2. Go on with what is under way, one gene to a pair.
  for (const g of news) {
    if (crosses.length >= pairs) break;
    if (begun.has(g.index)) continue;
    const worker = g.holders.find(
      (m) => (m.role === 'ready' || m.role === 'carrier') && inPlan.has(m.pet.id) && idle(m) && partnerFor(m),
    );
    const partner = worker && partnerFor(worker);
    if (!worker || !partner) continue;
    takeSpare(partner);
    begun.add(g.index);
    const ready = worker.role === 'ready';
    const others = ready ? [] : stillFor(worker, g.index);
    // A foal of the other gender takes nobody's place, unless a carrier of that gender is there to replace.
    const mate = g.holders.some((m) => m.pet.male !== worker.pet.male && (m.role === 'ready' || m.role === 'carrier'));
    add(ready ? 'spread' : 'recover', worker, partner, worker, g.index, passes(worker, g.index), {
      replaces: !ready && others.length === 0,
      stillFor: others,
      adds: ready || others.length > 0 || !mate,
    });
  }
  // 3. Start on new genes: the player's first, then the most worth for the fewest genes to recover.
  const starts = news
    .filter((g) => !g.started)
    .flatMap((g) => g.holders.map((m) => ({ m, index: g.index, value: genes[g.index].worth / (1 + recoveryCost(m)) })))
    .filter(({ m }) => inPlan.has(m.pet.id))
    .sort(
      (a, b) =>
        Number(first.includes(genes[b.index].gene)) - Number(first.includes(genes[a.index].gene)) || b.value - a.value,
    );
  /** The animal of a line of one. */
  const lead = line.sire && line.dam ? null : (line.sire ?? line.dam);
  for (const { m, index } of starts) {
    if (crosses.length >= pairs) break;
    if (begun.has(index) || !idle(m)) continue;
    const partner = partnerFor(m);
    if (!partner) continue;
    const others = stillFor(m, index);
    takeSpare(partner);
    begun.add(index);
    add('bring', m, partner, m, index, passes(m, index), {
      replaces: others.length === 0,
      stillFor: others,
      // With a line of one, only a foal of the donor's gender can take its place: the line needs a partner.
      adds: others.length > 0 || (lead !== null && lead.male !== m.pet.male),
    });
  }
  // 4. A line of one animal needs a partner that breeds true for the same genes.
  if (lead && crosses.length < pairs) {
    const own = classify(genes, line, lead);
    const partner = members
      .filter((m) => m.pet.male !== lead.male && idle(m) && inPlan.has(m.pet.id))
      .sort((a, b) => recoveryCost(a) - recoveryCost(b))[0];
    if (partner && idle(own)) add('partner', partner, own, partner, null, 1, TAKES_PLACE);
  }
  // 5. The line itself: its foals have every kept gene, so they are spare line animals. One spare of each
  // gender is enough. After that a foal is worth it only when it is better than the parent of its gender.
  let spareLine: Cross | null = null;
  const enough = [true, false].filter((male) => {
    const spares = members
      .filter((m) => m.role === 'spare' && m.pet.male === male)
      .sort((a, b) => fixedWorth(genes, b.pet) - fixedWorth(genes, a.pet));
    if (spares.some((m) => inPlan.has(m.pet.id) || fixedIds.has(m.pet.id))) return true;
    if (!line.sire || !line.dam || spares.length === 0) return false;
    takeSpare(spares[0]);
    return true;
  });
  if (line.sire && line.dam && (line.open.length > 0 || enough.length < 2)) {
    const room = enough.length < 2 ? ADDS : TAKES_PLACE;
    const [a, b] = [classify(genes, line, line.sire), classify(genes, line, line.dam)];
    if (idle(a) && idle(b) && crosses.length < pairs) add('line', a, b, null, null, 1, room);
    else if (
      !busy.has(a.pet.id) &&
      !busy.has(b.pet.id) &&
      !crosses.some((c) => c.sire.pet === line.sire && c.dam.pet === line.dam)
    ) {
      spareLine = { phase: 'line', sire: a, dam: b, worker: null, gene: null, chance: 1, room };
    }
  }

  // A donor in no pair is worth its space only for a gene that no other animal that stays has, the pinned ones
  // included. The donors with the most to recover go first, so the better ones stay.
  const bred = new Set(crosses.flatMap((c) => [c.sire.pet.id, c.dam.pet.id]));
  const kept = () => members.filter((m) => inPlan.has(m.pet.id) || fixedIds.has(m.pet.id));
  for (const { member: m } of uses
    .filter((u) => u.why === 'donor' && !bred.has(u.member.pet.id) && !fixedIds.has(u.member.pet.id))
    .sort((a, b) => recoveryCost(b.member) - recoveryCost(a.member))) {
    if (onlyIn(m, kept()).length === 0) inPlan.delete(m.pet.id);
  }
  const plan = uses.filter((u) => inPlan.has(u.member.pet.id));

  // What the plan does not count on can go.
  const stay = kept();
  const upgrades = members.flatMap((m) => {
    const old = m.pet.male ? line.sire : line.dam;
    return old && betters(genes, m, old) ? [{ member: m, over: classify(genes, line, old) }] : [];
  });
  upgrades.sort((a, b) => fixedWorth(genes, b.member.pet) - fixedWorth(genes, a.member.pet));
  const better = new Set(upgrades.map((u) => u.member));
  const releases = members
    .filter((m) => !inPlan.has(m.pet.id) && !fixedIds.has(m.pet.id) && !better.has(m))
    // A genome that hides a gene the plan has nowhere cannot be judged.
    .filter((m) => !line.lacks.some((i) => m.pet.copies[i] === null && !stay.some((o) => holds(o, i))))
    .map((m) => releaseOf(m, stay))
    .sort(
      (a, b) =>
        // An animal that can stand in for the line goes after those that cannot.
        Number(a.member.role === 'spare') - Number(b.member.role === 'spare') ||
        Number(b.reason === 'superseded') - Number(a.reason === 'superseded') ||
        recoveryCost(b.member) - recoveryCost(a.member),
    );
  // Then the plan, one at a time, because a gene goes only with the last animal that has it.
  const lines = new Set([line.sire?.id, line.dam?.id]);
  const free = new Set(releases.map((r) => r.member));
  let rest = members.filter((m) => !free.has(m));
  let able = plan.map((u) => u.member).filter((m) => !lines.has(m.pet.id) && !fixedIds.has(m.pet.id) && !better.has(m));
  const costly: Release[] = [];
  while (able.length > 0) {
    const [next] = able
      .map((m) => releaseCost(m, rest, crosses))
      .sort(
        (a, b) => compareCost(costKey(genes, a), costKey(genes, b)) || recoveryCost(b.member) - recoveryCost(a.member),
      );
    costly.push(next);
    rest = rest.filter((m) => m !== next.member);
    able = able.filter((m) => m !== next.member);
  }

  return {
    line,
    members,
    news,
    missing: absent.filter((i) => !hides(i)),
    hidden: absent.filter(hides),
    crosses,
    spareLine,
    upgrades,
    uses: plan,
    releases,
    costly,
  };
}

/**
 * Where an animal stands in the plan. `used`: the plan counts on it. `go`: it
 * can be released at no cost to the target. `better`: it would do better in
 * the line than the animal there now. `out`: it is benched or pinned, or it
 * hides a gene that decides.
 */
export type PlanPlace = 'used' | 'go' | 'better' | 'out';

/** The place in the plan of every animal of a guide, by id. */
export function planPlaces(guide: Guide): Map<number, PlanPlace> {
  const places = new Map<number, PlanPlace>(guide.members.map((m) => [m.pet.id, 'out']));
  for (const u of guide.upgrades) places.set(u.member.pet.id, 'better');
  for (const r of guide.releases) places.set(r.member.pet.id, 'go');
  for (const u of guide.uses) places.set(u.member.pet.id, 'used');
  return places;
}

/** What the release of an animal costs the target, given all the others that stay in the stable. */
export function releaseCost(m: Member, rest: readonly Member[], crosses: readonly Cross[]): Release {
  const others = rest.filter((o) => o.pet.id !== m.pet.id);
  const lost = onlyIn(m, others);
  const carries = (o: Member) => o.role === 'carrier' || o.role === 'ready';
  const left = m.news.filter((i) => !lost.includes(i));
  return {
    member: m,
    reason: 'plan',
    by: bestHolders(left, others),
    lost,
    restarts: carries(m) ? left.filter((i) => !others.some((o) => carries(o) && holds(o, i))) : [],
    pair:
      crosses.find(({ sire, dam }) => {
        const mate = sire.pet.id === m.pet.id ? dam : dam.pet.id === m.pet.id ? sire : null;
        return mate !== null && others.some((o) => o.pet.id === mate.pet.id);
      }) ?? null,
  };
}

/**
 * The cost of a release as numbers, to compare in this order: the worth of the
 * genes lost, which only a capture brings back, the worth of the genes to
 * start again, and whether it breaks a pair to breed now. All are 0 when the
 * release costs nothing.
 */
export function costKey(genes: readonly GuideGene[], r: Pick<Release, 'lost' | 'restarts' | 'pair'>): number[] {
  const worth = (indexes: readonly number[]) => indexes.reduce((sum, i) => sum + genes[i].worth, 0);
  return [worth(r.lost), worth(r.restarts), r.pair ? 1 : 0];
}
const compareCost = (a: readonly number[], b: readonly number[]) => a.map((v, i) => v - b[i]).find((d) => d !== 0) ?? 0;

/** The cost of a release in a few words each, or none when it costs nothing. */
export function costWords(cost: { lost: readonly unknown[]; restarts: readonly unknown[]; pair: unknown }): string[] {
  const words: string[] = [];
  if (cost.lost.length > 0) words.push(`loses ${pluralise(cost.lost.length, 'target gene')}`);
  if (cost.restarts.length > 0) words.push(`restarts ${pluralise(cost.restarts.length, 'gene')}`);
  if (cost.pair) words.push('breaks a pair');
  return words;
}

/** The best holder of each of some genes. */
const bestHolders = (indexes: readonly number[], among: readonly Member[]): Member[] => [
  ...new Set(
    indexes.map((i) => among.filter((o) => holds(o, i)).reduce((a, b) => (recoveryCost(b) < recoveryCost(a) ? b : a))),
  ),
];

/** What the stable suggests to release for a number of spaces. */
export interface ReleaseList {
  /** In this order: each cost is what is lost when all before it have gone. */
  suggested: Release[];
  /** Everyone else that could go, in the order that follows. */
  after: Release[];
  /** The one that one more space would take, or null when nobody else may go. */
  next: Release | null;
  /** Genders that keep more animals out of the list, so that enough pairs stay possible. */
  short: Gender[];
}

/**
 * Whom to release to make a number of spaces. Next steps and "Free up slots"
 * both use this, so they name the same animals in the same order: the lowest
 * cost to the target first, then the animal that is less useful to it as a
 * donor, then the lower Quality.
 *
 * The spaces are for foals, and each foal needs a male and a female, so a
 * gender keeps as many animals as pairs that the stable can form afterwards,
 * up to one pair for each space.
 */
export function suggestReleases(
  genes: readonly GuideGene[],
  guide: Guide,
  spaces: number,
  options: {
    /** Quality by animal id. */
    quality?: ReadonlyMap<number, number>;
    /** Animals not to suggest, besides those that the guide never releases. */
    except?: ReadonlySet<number>;
  } = {},
): ReleaseList {
  const { quality, except } = options;
  const count = Math.max(0, Math.min(Math.floor(spaces), guide.members.length - MIN_POPULATION));
  const floor = Math.floor(Math.min(count, (guide.members.length - count) / 2));
  const free = new Map(guide.releases.map((x) => [x.member, x]));
  let rest: Member[] = guide.members;
  let able = [...guide.releases, ...guide.costly].map((x) => x.member).filter((m) => !except?.has(m.pet.id));
  const held = (m: Member) => rest.filter((o) => o.pet.male === m.pet.male).length <= floor;
  /** What decides, the lowest first. */
  const key = ({ member: m, ...cost }: Release) => [
    ...costKey(genes, cost),
    free.has(m) ? 0 : 1,
    // An animal that can stand in for the line goes after those that cannot.
    m.role === 'spare' ? 1 : 0,
    free.get(m)?.reason === 'superseded' ? 0 : 1,
    -recoveryCost(m),
    quality?.get(m.pet.id) ?? 0,
    m.pet.id,
  ];
  const pick = (among: readonly Member[]): Release | null =>
    among
      .map((m) => releaseCost(m, rest, guide.crosses))
      .map((cost) => ({ cost, key: key(cost) }))
      .sort((a, b) => compareCost(a.key, b.key))[0]?.cost ?? null;
  const take = (list: Release[], cost: Release) => {
    const m = cost.member;
    const plain = free.get(m);
    // The reason the guide gives holds while the animals it names are there.
    const holdsTrue = plain && costWords(cost).length === 0 && plain.by.every((o) => rest.includes(o));
    list.push(holdsTrue ? plain : cost);
    rest = rest.filter((o) => o !== m);
    able = able.filter((o) => o !== m);
  };
  const suggested: Release[] = [];
  while (suggested.length < count) {
    const best = pick(able.filter((m) => !held(m)));
    if (!best) break;
    take(suggested, best);
  }
  const next = rest.length > MIN_POPULATION ? pick(able.filter((m) => !held(m))) : null;
  const short = [true, false]
    .filter((male) => able.some((m) => m.pet.male === male && held(m)))
    .map((male) => (male ? Gender.MALE : Gender.FEMALE));
  const after: Release[] = [];
  for (let best = pick(able); best; best = pick(able)) take(after, best);
  return { suggested, after, next, short };
}

/** Why an animal the plan does not count on can go. */
function releaseOf(m: Member, stay: readonly Member[]): Release {
  const rest = stay.filter((o) => o.pet.id !== m.pet.id);
  const free = { member: m, lost: [], restarts: [], pair: null };
  const better = rest.find(
    (o) => o.pet.male === m.pet.male && m.pet.copies.every((c, i) => c !== null && copiesOf(o.pet, i) >= c),
  );
  if (better) return { ...free, reason: 'superseded', by: [better] };
  if (m.role === 'spare') return { ...free, reason: 'spare', by: [] };
  if (m.news.length === 0) return { ...free, reason: 'nothing', by: [] };
  return { ...free, reason: 'covered', by: bestHolders(m.news, rest) };
}

/** Genes an average foal of two animals breeds true for. */
export function averageFixed(a: GuidePet, b: GuidePet): number {
  return a.copies.reduce<number>((sum, _, i) => sum + (copiesOf(a, i) / 2) * (copiesOf(b, i) / 2), 0);
}

export const fixedCount = (pet: GuidePet) => pet.copies.filter((c) => c === 2).length;

// --- A foal in hand ---

export interface FoalAdvice {
  /** The plan counts on it. Everything else is not worth its space. */
  keep: boolean;
  /** Why it can go, when it is not kept. */
  release: Release | null;
  /** Animals the plan stops counting on because of it. */
  unneeded: Release[];
  /** When it makes no animal unnecessary: the cheapest one to release, with what that costs. */
  makeRoom: Release | null;
  /**
   * `replaces`: a better line animal. `ready`: it has a new gene and every kept
   * gene. `ahead`: the furthest carrier of a new gene. `donor`: the best donor
   * of one. `spare`: a stand-in for a line animal. `behind`: another animal
   * does the same job better. `none`: it has no gene the line lacks.
   */
  verdict: 'replaces' | 'ready' | 'ahead' | 'donor' | 'spare' | 'behind' | 'none' | 'first';
  member: Member;
  /** The animal it takes the place of, or the one that is ahead of it. */
  other: Member | null;
  /** The new genes the verdict is about. */
  genes: number[];
  /** Kept genes it breeds true for and `other` does not, and the reverse. */
  recovered: number[];
  behind: number[];
}

/** Judge an animal against the line and the introductions of the rest of the stable. */
export function foalAdvice(
  genes: readonly GuideGene[],
  pet: GuidePet,
  stable: readonly GuidePet[],
  options: GuideOptions = {},
): FoalAdvice {
  const rest = stable.filter((p) => p.id !== pet.id);
  const before = buildGuide(genes, rest, options);
  const judged = judge(genes, pet, before);
  // A better line animal takes the place of one the player picked.
  const side = pet.male ? 'sire' : 'dam';
  const picked = judged.verdict === 'replaces' ? { ...options.picked, [side]: pet.id } : options.picked;
  const after = buildGuide(genes, stable, { ...options, picked });
  const use = after.uses.find((u) => u.member.pet.id === pet.id);
  const could = new Set(before.releases.map((r) => r.member.pet.id));
  const unneeded = use ? after.releases.filter((r) => !could.has(r.member.pet.id)) : [];
  return {
    ...judged,
    keep: use !== undefined,
    release: use
      ? null
      : (after.releases.find((r) => r.member.pet.id === pet.id) ??
        releaseOf(
          classify(genes, after.line, pet),
          after.uses.map((u) => u.member),
        )),
    unneeded,
    makeRoom: use && unneeded.length === 0 ? (cheapest(after, pet.id) ?? null) : null,
  };
}

/** The release that costs the target the least, other than of one animal. */
export const cheapest = (guide: Guide, except?: number): Release | undefined =>
  [...guide.releases, ...guide.costly].find((r) => r.member.pet.id !== except);

function judge(
  genes: readonly GuideGene[],
  pet: GuidePet,
  before: Guide,
): Omit<FoalAdvice, 'keep' | 'release' | 'unneeded' | 'makeRoom'> {
  const member = classify(genes, before.line, pet);
  const against = (other: Member | null) => ({
    other,
    recovered: other ? before.line.kept.filter((i) => copiesOf(pet, i) === 2 && copiesOf(other.pet, i) < 2) : [],
    behind: other ? before.line.kept.filter((i) => copiesOf(pet, i) < 2 && copiesOf(other.pet, i) === 2) : [],
  });
  const old = pet.male ? before.line.sire : before.line.dam;
  // The line can be without an animal of this gender because none is close enough yet.
  if (!old && !before.members.some((m) => m.pet.male === pet.male)) {
    return { verdict: 'first', member, genes: member.news, ...against(null) };
  }
  const oldMember = old && classify(genes, before.line, old);
  // Every kept gene and more of the target fixed.
  if (betters(genes, member, old)) return { verdict: 'replaces', member, genes: member.news, ...against(oldMember) };
  if (member.role === 'spare') return { verdict: 'spare', member, genes: [], ...against(oldMember) };
  if (member.role === 'none') return { verdict: 'none', member, genes: [], ...against(null) };

  // The furthest other animal of its gender with the same gene.
  const rival = (i: number) =>
    before.news.find((g) => g.index === i)?.holders.find((m) => m.pet.male === pet.male) ?? null;
  const ahead = member.news.filter((i) => {
    const other = rival(i);
    if (!other) return true;
    const gain = recoveryCost(other) - recoveryCost(member);
    return gain > 0 || (gain === 0 && copiesOf(pet, i) > copiesOf(other.pet, i));
  });
  if (ahead.length === 0) return { verdict: 'behind', member, genes: member.news, ...against(rival(member.news[0])) };
  const verdict = member.role === 'ready' ? 'ready' : member.role === 'carrier' ? 'ahead' : 'donor';
  return { verdict, member, genes: ahead, ...against(rival(ahead[0])) };
}

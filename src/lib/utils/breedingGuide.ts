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
 * Genes count as inherited independently. A copy that a genome hides counts as
 * none, and a gene is never listed as missing while an animal hides it.
 *
 * Pure: no DB, no Svelte.
 */

import type { Allele } from '#lib/utils/geneticQuality.js';
import type { PetLoci } from '#lib/utils/petLoci.js';
import { type Targets, targetCopies } from '#lib/utils/targetGenome.js';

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
const sumWorth = (genes: readonly GuideGene[], indexes: readonly number[]) =>
  indexes.reduce((sum, i) => sum + genes[i].worth, 0);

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
}

export interface GuideOptions {
  picked?: { sire?: number; dam?: number };
  /** Genes the player wants first. */
  first?: readonly string[];
  /** Pairs at the same time. */
  slots?: number;
}

export function buildGuide(genes: readonly GuideGene[], pets: readonly GuidePet[], options: GuideOptions = {}): Guide {
  const { picked, first = [], slots = MAX_PARALLEL_PAIRS } = options;
  const line = pickLine(genes, pets, picked);
  const members = pets.map((pet) => classify(genes, line, pet));
  const news = newGenes(genes, line, members, first);
  const held = new Set(news.map((g) => g.index));
  const hides = (i: number) => pets.some((p) => p.copies[i] === null);
  const absent = line.lacks.filter((i) => !held.has(i)).sort((a, b) => genes[b].worth - genes[a].worth);

  const used = new Set<number>();
  const crosses: Cross[] = [];
  const free = (m: Member) => !used.has(m.pet.id);
  const add = (phase: Phase, a: Member, b: Member, worker: Member | null, gene: number | null, chance: number) => {
    used.add(a.pet.id).add(b.pet.id);
    crosses.push({ phase, sire: a.pet.male ? a : b, dam: a.pet.male ? b : a, worker, gene, chance });
  };
  /** A free animal with every kept gene; spares go first, so the line animals stay free for the next cross. */
  const partnerFor = (m: Member) =>
    members
      .filter((p) => (p.role === 'spare' || p.role === 'line') && p.pet.male !== m.pet.male && free(p))
      .sort((a, b) => Number(a.role === 'line') - Number(b.role === 'line'))[0];

  // 0. A line that differs only in genes both animals carry can fix one and lose nothing.
  if (line.sire && line.dam && slots > 0) {
    const { sire, dam } = line;
    const both = line.open.filter((i) => copiesOf(sire, i) > 0 && copiesOf(dam, i) > 0);
    if (both.length > 0 && both.length === line.open.length) {
      const gene = both.reduce((top, i) => (genes[i].worth > genes[top].worth ? i : top));
      const [a, b] = [classify(genes, line, sire), classify(genes, line, dam)];
      add('fix', a, b, null, gene, passes(a, gene) * passes(b, gene));
    }
  }
  // 1. Finish what is ready: two animals with every kept gene and the same new gene.
  for (const g of news) {
    const ready = g.holders.filter((m) => m.role === 'ready' && free(m));
    const sire = ready.find((m) => m.pet.male);
    const dam = ready.find((m) => !m.pet.male);
    if (crosses.length < slots && sire && dam) {
      add('fix', sire, dam, null, g.index, passes(sire, g.index) * passes(dam, g.index));
    }
  }
  const busy = new Set(crosses.map((c) => c.gene));
  const start = (phase: Phase, worker: Member, index: number) => {
    const partner = partnerFor(worker);
    if (partner) {
      add(phase, worker, partner, worker, index, passes(worker, index));
      busy.add(index);
    }
  };
  // 2. Go on with what is under way, one gene to a pair.
  for (const g of news) {
    if (crosses.length >= slots) break;
    const worker = g.holders.find(
      (m) => (m.role === 'ready' || m.role === 'carrier') && free(m) && partnerFor(m) !== undefined,
    );
    if (worker && !busy.has(g.index)) start(worker.role === 'ready' ? 'spread' : 'recover', worker, g.index);
  }
  // 3. Start on new genes: the player's first, then the most worth for the fewest genes to recover.
  const starts = news
    .filter((g) => !g.started)
    .flatMap((g) => g.holders.map((m) => ({ m, index: g.index, value: genes[g.index].worth / (1 + recoveryCost(m)) })))
    .sort(
      (a, b) =>
        Number(first.includes(genes[b.index].gene)) - Number(first.includes(genes[a.index].gene)) || b.value - a.value,
    );
  for (const { m, index } of starts) {
    if (crosses.length >= slots) break;
    if (!busy.has(index) && free(m)) start('bring', m, index);
  }
  // 4. A line of one animal needs a partner that breeds true for the same genes.
  const lead = line.sire && line.dam ? null : (line.sire ?? line.dam);
  if (lead && crosses.length < slots && free(classify(genes, line, lead))) {
    const partner = members
      .filter((m) => m.pet.male !== lead.male && free(m))
      .sort((a, b) => recoveryCost(a) - recoveryCost(b))[0];
    if (partner) add('partner', partner, classify(genes, line, lead), partner, null, 1);
  }
  // 5. The line itself: its foals have every kept gene, so they are spare line animals.
  let spareLine: Cross | null = null;
  if (line.sire && line.dam) {
    const full = (male: boolean) =>
      members.filter((m) => (m.role === 'line' || m.role === 'spare') && m.pet.male === male);
    const sire = full(true).find(free);
    const dam = full(false).find(free);
    if (sire && dam && crosses.length < slots) add('line', sire, dam, null, null, 1);
    else if (!crosses.some((c) => c.sire.pet === line.sire && c.dam.pet === line.dam)) {
      const [a, b] = [classify(genes, line, line.sire), classify(genes, line, line.dam)];
      spareLine = { phase: 'line', sire: a, dam: b, worker: null, gene: null, chance: 1 };
    }
  }
  return {
    line,
    members,
    news,
    missing: absent.filter((i) => !hides(i)),
    hidden: absent.filter(hides),
    crosses,
    spareLine,
  };
}

/** Genes an average foal of two animals breeds true for. */
export function averageFixed(a: GuidePet, b: GuidePet): number {
  return a.copies.reduce<number>((sum, _, i) => sum + (copiesOf(a, i) / 2) * (copiesOf(b, i) / 2), 0);
}

export const fixedCount = (pet: GuidePet) => pet.copies.filter((c) => c === 2).length;

// --- A foal in hand ---

export interface FoalAdvice {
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
  const member = classify(genes, before.line, pet);
  const against = (other: Member | null) => ({
    other,
    recovered: other ? before.line.kept.filter((i) => copiesOf(pet, i) === 2 && copiesOf(other.pet, i) < 2) : [],
    behind: other ? before.line.kept.filter((i) => copiesOf(pet, i) < 2 && copiesOf(other.pet, i) === 2) : [],
  });
  const old = pet.male ? before.line.sire : before.line.dam;
  if (!old) return { verdict: 'first', member, genes: member.news, ...against(null) };

  // Every kept gene and more of the target fixed, or as much fixed and a new gene besides.
  const fixedOf = (p: GuidePet) =>
    sumWorth(
      genes,
      genes.map((_, i) => i).filter((i) => copiesOf(p, i) === 2),
    );
  if (toRecover(member) === 0 && fixedOf(pet) > fixedOf(old)) {
    return { verdict: 'replaces', member, genes: member.news, ...against(classify(genes, before.line, old)) };
  }
  if (member.role === 'spare')
    return { verdict: 'spare', member, genes: [], ...against(classify(genes, before.line, old)) };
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

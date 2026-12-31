/**
 * A wild animal measured against the target genome (issue #674), with the
 * same plan as the guide of what to breed next (`breedingGuide`).
 *
 * It is worth a capture for the target in two cases only: it has a target gene
 * that no stabled animal has, or it is a clearly cheaper donor of a gene the
 * line lacks, so fewer kept genes are to recover after it is brought in. A
 * gene that a stabled animal can bring at a similar cost only adds a carrier.
 *
 * A gene that a genome hides is unknown. It is never counted as missing or as
 * present, and a claim is made only when it holds whatever the hidden genes are.
 *
 * Pure: no DB, no Svelte.
 */

import {
  betters,
  buildGuide,
  cheapest,
  classify,
  type GuideGene,
  type GuideOptions,
  type GuidePet,
  type Line,
  type Release,
} from '#lib/utils/breedingGuide.js';
import type { StableSpace } from '#lib/utils/stableSpace.js';
import { pluralise } from '#lib/utils/string.js';

/** A donor is clearly cheaper from this many genes fewer to recover, */
export const CHEAPER_BY = 3;
/** and at most this share of what the best stabled donor has to recover. */
export const CHEAPER_SHARE = 0.75;
/** A donor is poor from this many times the middle cost of the stabled donors. */
export const POOR_TIMES = 2;

export interface RecoverCost {
  /** Kept genes it has no copy of, one copy of, and that its genome hides. */
  none: number[];
  one: number[];
  hidden: number[];
  /** Kept genes an average first foal with the line has to recover, hidden ones left out. */
  average: number;
}

export function recoverCost(line: Line, pet: GuidePet): RecoverCost {
  const at = (copies: 0 | 1 | null) => line.kept.filter((i) => pet.copies[i] === copies);
  const [none, one, hidden] = [at(0), at(1), at(null)];
  return { none, one, hidden, average: none.length + one.length / 2 };
}

/** A target gene that the line lacks and the animal has. */
export interface Brought {
  index: number;
  copies: 1 | 2;
  /**
   * `new`: no stabled animal has it. `cheaper`: one has it, with clearly more
   * to recover. `carrier`: one has it at a similar cost or less. `unsure`: no
   * stabled animal shows it, and the genome of one hides it.
   */
  kind: 'new' | 'cheaper' | 'carrier' | 'unsure';
  /** The stabled animal with it that has the least to recover, and how much. */
  best: { id: number; average: number } | null;
}

/** A capture takes one empty space. What it does to the plan, and who can make that space. */
export interface CaptureRoom {
  /** The plan would count on it. If not, it only takes a space. */
  counts: boolean;
  /**
   * The stabled animal whose release costs the target the least once this one
   * is there. Null when the plan does not count on it, or when nobody can go:
   * all are in the line, starred or benched.
   */
  release: Release | null;
  /** The plan counted on that animal before, and does not with this one in the stable. */
  replaces: boolean;
}

export interface TargetAdvice {
  /** It has a gene no stabled animal has, or the plan would count on it as a cheaper donor. */
  worth: boolean;
  line: Line;
  /** What it brings, the reasons for a capture first, then the most worth. */
  brings: Brought[];
  /** Genes that the line has a copy of but not fixed, and the animal has too. */
  alreadyInLine: number[];
  /** Genes no stabled animal has, and those still missing after a capture, the most worth first. */
  missing: number[];
  stillMissing: number[];
  cost: RecoverCost;
  /** The middle cost of the stabled animals with a gene the line lacks. Null when there are none. */
  usualCost: number | null;
  /** It has much more to recover than the stabled donors have. */
  poorDonor: boolean;
  /** Target genes that its genome hides, and how many of them no stabled animal has. */
  hidden: number;
  hiddenMissing: number;
  /** What it would be in the line itself: better than an animal there, or the only one of its gender. */
  inLine: { better: GuidePet } | 'only' | null;
  room: CaptureRoom;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const KIND_ORDER: Brought['kind'][] = ['new', 'cheaper', 'unsure', 'carrier'];

/** `wild` is not in `stable`. `options` are those of the guide, so both give the same plan. */
export function targetAdvice(
  genes: readonly GuideGene[],
  wild: GuidePet,
  stable: readonly GuidePet[],
  options: GuideOptions = {},
): TargetAdvice {
  const before = buildGuide(genes, stable, options);
  const { line, missing } = before;
  const costs = new Map(before.members.map((m) => [m.pet.id, recoverCost(line, m.pet).average]));
  const costById = (id: number) => costs.get(id) ?? 0;
  const cost = recoverCost(line, wild);
  // Every hidden kept gene could be one more to recover.
  const most = cost.average + cost.hidden.length;

  const holders = new Map(before.news.map((g) => [g.index, g.holders]));
  const unread = new Set(before.hidden);
  const brings = line.lacks
    .flatMap((index): Brought[] => {
      const copies = wild.copies[index];
      if (!copies) return [];
      const best = (holders.get(index) ?? [])
        .map(({ pet }) => ({ id: pet.id, average: costById(pet.id) }))
        .reduce<Brought['best']>((a, b) => (a && a.average <= b.average ? a : b), null);
      if (!best) return [{ index, copies, kind: unread.has(index) ? 'unsure' : 'new', best }];
      const cheaper = best.average - most >= CHEAPER_BY && most <= best.average * CHEAPER_SHARE;
      return [{ index, copies, kind: cheaper ? 'cheaper' : 'carrier', best }];
    })
    .sort(
      (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || genes[b.index].worth - genes[a.index].worth,
    );

  // The plan with it in the stable, around the same line. It is not captured to be released.
  const after = buildGuide(genes, [...stable, wild], {
    ...options,
    pinned: new Set([...(options.pinned ?? []), wild.id]),
    picked: { sire: line.sire?.id, dam: line.dam?.id },
  });
  const counts = after.uses.some((u) => u.member.pet.id === wild.id);
  const release = (counts && cheapest(after, wild.id)) || null;
  const replaces =
    release !== null && release.reason !== 'plan' && before.uses.some((u) => u.member.pet.id === release.member.pet.id);

  const fresh = new Set(brings.filter((b) => b.kind === 'new').map((b) => b.index));
  const usualCost = median(
    before.members.filter((m) => m.role !== 'line' && m.news.length > 0).map((m) => costById(m.pet.id)),
  );
  const own = wild.male ? line.sire : line.dam;
  const only = !stable.some((p) => p.male === wild.male);
  return {
    worth: fresh.size > 0 || (counts && brings.some((b) => b.kind === 'cheaper')),
    line,
    brings,
    alreadyInLine: line.open.filter((i) => (wild.copies[i] ?? 0) > 0),
    missing,
    stillMissing: missing.filter((i) => !fresh.has(i)),
    cost,
    usualCost,
    poorDonor:
      brings.length > 0 &&
      usualCost !== null &&
      cost.average >= usualCost * POOR_TIMES &&
      cost.average - usualCost >= CHEAPER_BY,
    hidden: wild.copies.filter((c) => c === null).length,
    hiddenMissing: missing.filter((i) => wild.copies[i] === null).length,
    inLine: only ? 'only' : own && betters(genes, classify(genes, line, wild), own) ? { better: own } : null,
    room: { counts, release, replaces },
  };
}

export interface AdviceWords {
  targetName: string;
  /** What a pair gives: one of them, and several. */
  foal: string;
  foals: string;
  nameOf: (petId: number) => string;
  /** A gene with its effect, e.g. `03H2 (Toughness +4)`. */
  gene: (index: number) => string;
  /** A gene id. */
  id: (index: number) => string;
  /** The room in the stable; null when its size is not known. */
  space?: StableSpace | null;
}

/** Genes named in a sentence before "and N more". */
const NAMED = 3;

function listed(indexes: readonly number[], word: (index: number) => string): string {
  const rest = indexes.length - NAMED;
  const names = (rest > 0 ? indexes.slice(0, NAMED) : indexes).map(word);
  if (rest > 0) return `${names.join(', ')} and ${rest} more`;
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '');
}

const genesText = (n: number) => pluralise(n, 'gene');
const number = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));

/** The verdict against the target, in plain words. */
export function verdictText(a: TargetAdvice, words: AdviceWords): { title: string; why: string } {
  const { targetName, nameOf, gene, id } = words;
  const of = (kind: Brought['kind']) => a.brings.filter((b) => b.kind === kind);
  const fresh = of('new').map((b) => b.index);
  const cheaper = of('cheaper');
  const parts: string[] = [];
  if (fresh.length > 0) {
    parts.push(
      `It has ${fresh.length} of the ${pluralise(a.missing.length, 'target gene')} that no stabled pet has: ${listed(fresh, gene)}.`,
    );
  }
  const [top] = cheaper;
  if (top?.best) {
    const upTo = a.cost.average + a.cost.hidden.length;
    const others = cheaper.length > 1 ? ` The same goes for ${genesText(cheaper.length - 1)} more.` : '';
    parts.push(
      `It is a cheaper donor of ${gene(top.index)} than ${nameOf(top.best.id)}: ${number(upTo)} kept ${upTo === 1 ? 'gene' : 'genes'} to recover against ${number(top.best.average)}.${others}`,
    );
  }
  if (a.worth) {
    return {
      title: `Worth capturing for ${targetName}`,
      why: parts.join(' '),
    };
  }
  if (a.inLine) {
    const role =
      a.inLine === 'only'
        ? 'it would be your only stabled pet of its gender'
        : `it would be a better line animal than ${nameOf(a.inLine.better.id)}: it has every kept gene, and target genes worth more are fixed`;
    return { title: `No new gene for ${targetName}`, why: `But ${role}.` };
  }
  if (cheaper.length > 0)
    parts.push('But the plan needs the pets that have it for other genes too, so it saves nothing.');
  else if (a.brings.length === 0) parts.push('It has no gene that your line lacks.');
  else if (of('carrier').length > 0) {
    parts.push(
      `The ${of('carrier').length === 1 ? 'gene' : genesText(of('carrier').length)} it has and your line lacks ${of('carrier').length === 1 ? 'is' : 'are'} in your stable already, at no clearly higher cost.`,
    );
  }
  if (of('unsure').length > 0) {
    parts.push(
      `Whether your stable has ${listed(
        of('unsure').map((b) => b.index),
        id,
      )} is not known, because a genome hides ${of('unsure').length === 1 ? 'it' : 'them'}.`,
    );
  }
  return { title: `Not needed for ${targetName}`, why: parts.join(' ') };
}

/** What bringing its genes in costs the line, and that this is expected. */
export function costText(a: TargetAdvice, words: AdviceWords): string {
  const { foal, foals } = words;
  const kept = a.line.kept.length;
  if (kept === 0) return `Your main line has no kept genes yet, so its ${foals} have nothing to get back.`;
  const { none, one, hidden, average } = a.cost;
  const unknown =
    hidden.length > 0 ? ` Its genome hides ${hidden.length} more of the kept genes, so it can be more.` : '';
  if (none.length + one.length === 0)
    return `It has two copies of every kept gene it shows, so nothing is to recover.${unknown}`;
  const each = [
    none.length > 0 ? `it has no copy of ${none.length}, so every ${foal} drops to one copy there` : '',
    one.length > 0 ? `it has one copy of ${one.length}, so half of the ${foals} drop there` : '',
  ].filter(Boolean);
  const drop = `Of your ${genesText(kept).replace('gene', 'kept gene')}, ${each.join(', and ')}. An average first ${foal} with your line has ${number(average)} to get back. This drop is expected: the next ${foals} with your line recover them.`;
  const poor =
    a.poorDonor && a.usualCost !== null
      ? ` That is much more than your stabled donors (${number(a.usualCost)} for the middle one), so it is a poor donor even though it has ${a.brings.length === 1 ? 'the gene' : 'the genes'}.`
      : '';
  return `${drop}${unknown}${poor}`;
}

/** The space it needs, and who can make it. This does not change whether it is worth a capture. */
export function roomText(a: TargetAdvice, words: AdviceWords): string {
  const { nameOf, id } = words;
  const { counts, release, replaces } = a.room;
  const stable = words.space ?? null;
  const free = stable !== null && stable.free > 0;
  const space = !stable
    ? 'It needs one empty space in your stable.'
    : free
      ? `It needs one empty space, and you have ${stable.free}.`
      : `It needs one empty space, and you have none, so ${stable.over > 0 ? `${stable.over + 1} pets` : 'a pet'} must go first.`;
  if (!counts) return `${space} The plan would not count on it, so that space is better kept for a ${words.foal}.`;
  // With a free space, a release is only worth naming when this animal makes it possible.
  if (free && !(release && replaces)) return space;
  if (!release) return `${space} No pet can be released for it: all are in your main line, starred or benched.`;
  const name = nameOf(release.member.pet.id);
  if (free) return `${space} With this animal, the plan does not need ${name} any more, so you can release it.`;
  const make = stable
    ? `${space} ${stable.over > 0 ? 'Start with' : 'Release'} ${name}:`
    : `${space} If you have none, release ${name}:`;
  if (replaces) return `${make} with this animal, the plan does not need it any more.`;
  const costs = [
    release.lost.length > 0 ? `loses ${listed(release.lost, id)}, which no other pet has` : '',
    release.restarts.length > 0 ? `means that ${listed(release.restarts, id)} must be brought in again` : '',
    release.pair ? 'breaks a pair to breed now' : '',
  ].filter(Boolean);
  if (costs.length === 0) return `${make} that costs the target nothing.`;
  return `${make} it is the cheapest one to release, but that ${costs.join(', and ')}.`;
}

/** Target genes its genome does not show, or an empty text. */
export function hiddenText(a: TargetAdvice): string {
  if (a.hidden === 0) return '';
  const missing = a.hiddenMissing > 0 ? `, ${a.hiddenMissing} of them among those that no stabled pet has` : '';
  return `${pluralise(a.hidden, 'target gene')} unknown: its genome hides ${a.hidden === 1 ? 'it' : 'them'}${missing}. ${a.hidden === 1 ? 'It counts' : 'They count'} neither as missing nor as present.`;
}

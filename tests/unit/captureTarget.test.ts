import { describe, expect, it } from 'vitest';
import { GeneType } from '#lib/types/index.js';
import type { GuideGene, GuideOptions, GuidePet } from '#lib/utils/breedingGuide.js';
import {
  type AdviceWords,
  costText,
  hiddenText,
  recoverCost,
  roomText,
  targetAdvice,
  targetCalls,
  verdictText,
} from '#lib/utils/captureTarget.js';

// Eight genes the line keeps, and four it lacks, the last ones worth more.
const IDS = ['01A1', '01A2', '01A3', '01A4', '01A5', '01A6', '01A7', '01A8', '02A1', '02A2', '02A3', '02A4'];
const GENES: GuideGene[] = IDS.map((gene, i) => ({ gene, target: GeneType.RECESSIVE, worth: i + 1 }));
/** Copies as digits, with ? for hidden. */
const pet = (id: number, sex: 'm' | 'f', copies: string): GuidePet => ({
  id,
  male: sex === 'm',
  copies: [...copies].map((c) => (c === '?' ? null : (Number(c) as 0 | 1 | 2))),
});
const SIRE = pet(1, 'm', '222222220000');
const DAM = pet(2, 'f', '222222220000');
const LINE = [SIRE, DAM];
const WILD = 99;
const wild = (copies: string, sex: 'm' | 'f' = 'm') => pet(WILD, sex, copies);
const advise = (copies: string, stable: GuidePet[] = LINE, options: GuideOptions = {}, sex: 'm' | 'f' = 'm') =>
  targetAdvice(GENES, wild(copies, sex), stable, options);
const kinds = (a: ReturnType<typeof advise>) => a.brings.map((b) => [IDS[b.index], b.kind]);
const words: AdviceWords = {
  targetName: 'Base',
  foal: 'foal',
  foals: 'foals',
  nameOf: (id) => `Pet ${id}`,
  id: (i) => IDS[i],
  gene: (i) => `${IDS[i]} (+${i + 1})`,
};

describe('worth capturing', () => {
  it('for genes that no stabled pet has, the most worth first', () => {
    const a = advise('222222000101');
    expect(a.worth).toBe(true);
    expect(kinds(a)).toEqual([
      ['02A4', 'new'],
      ['02A2', 'new'],
    ]);
    expect(a.missing.map((i) => IDS[i])).toEqual(['02A4', '02A3', '02A2', '02A1']);
    expect(a.stillMissing.map((i) => IDS[i])).toEqual(['02A3', '02A1']);
    const text = verdictText(a, words);
    expect(text.title).toBe('Worth capturing for Base');
    expect(text.why).toBe('It has 2 of the 4 target genes that no stabled pet has: 02A4 (+12) and 02A2 (+10).');
  });

  it('as a clearly cheaper donor, with both numbers', () => {
    const donor = pet(3, 'f', '000000002000');
    const a = advise('222222111000', [...LINE, donor]);
    expect(kinds(a)).toEqual([['02A1', 'cheaper']]);
    expect(a.worth).toBe(true);
    expect(verdictText(a, words).why).toBe(
      'It is a cheaper donor of 02A1 (+9) than Pet 3: 1 kept gene to recover against 8.',
    );
  });

  it('is not claimed for a cheaper donor that the plan would not use', () => {
    // Pet 3 stays for 02A4, which only it has, and gives 02A1 too.
    const donor = pet(3, 'f', '000000002002');
    const ready = pet(4, 'm', '222222222000');
    const other = pet(5, 'f', '222222222000');
    const a = advise('222222221000', [...LINE, donor, ready, other]);
    expect(a.worth).toBe(false);
    expect(a.room.kind).toBe('unused');
  });
});

describe('not needed', () => {
  it('when a stabled pet has the genes at no clearly higher cost', () => {
    const donor = pet(3, 'f', '000022221000');
    const a = advise('000022221000', [...LINE, donor]);
    expect(kinds(a)).toEqual([['02A1', 'carrier']]);
    expect(a.worth).toBe(false);
    const text = verdictText(a, words);
    expect(text.title).toBe('Not needed for Base');
    expect(text.why).toContain('The gene it has and your line lacks is in your stable already');
  });

  it('when it has no gene that the line lacks', () => {
    const a = advise('220022220000');
    expect(a.brings).toEqual([]);
    expect(verdictText(a, words).why).toBe('It has no gene that your line lacks.');
  });

  it('but says so when it would do better in the line than a pet there', () => {
    const stable = [pet(1, 'm', '222222210000'), pet(2, 'f', '222222210000')];
    const a = advise('222222220000', [...stable, pet(3, 'm', '222000020000')]);
    expect(a.worth).toBe(false);
    expect(verdictText(a, words)).toMatchObject({ title: 'No new gene for Base' });
    expect(verdictText(a, words).why).toContain('better line animal than Pet 1');
  });

  it('but says so when the stable has no other pet of its gender', () => {
    const a = advise('220022220000', [DAM]);
    expect(a.inLine).toBe('only');
    expect(verdictText(a, words).why).toContain('your only stabled pet of its gender');
  });
});

describe('cost', () => {
  it('counts kept genes with no copy and with one copy apart', () => {
    const a = advise('222110000001');
    expect(a.cost).toMatchObject({ average: 4, hidden: [] });
    expect([a.cost.none.length, a.cost.one.length]).toEqual([3, 2]);
    expect(costText(a, words)).toContain('no copy of 3');
    expect(costText(a, words)).toContain('one copy of 2');
    expect(costText(a, words)).toContain(
      'An average first foal with your line has 4 to get back. This drop is expected',
    );
  });

  it('calls an animal with far more to recover than the stabled donors a poor donor', () => {
    const donor = pet(3, 'f', '222222002000');
    const poor = advise('000000000001', [...LINE, donor]);
    expect(poor).toMatchObject({ worth: true, poorDonor: true, usualCost: 2 });
    expect(costText(poor, words)).toContain('it is a poor donor even though it has the gene');
    expect(advise('222222000001', [...LINE, donor]).poorDonor).toBe(false);
  });

  it('has nothing to recover without a line', () => {
    const a = advise('000000000001', []);
    expect(a).toMatchObject({ worth: true, usualCost: null, poorDonor: false });
    expect(costText(a, words)).toContain('no kept genes yet');
  });
});

describe('hidden genes', () => {
  it('are neither missing nor present', () => {
    const a = advise('2222220?00?1');
    expect(recoverCost(a.line, wild('2222220?00?1'))).toMatchObject({ none: [6], hidden: [7], average: 1 });
    expect(a).toMatchObject({ hidden: 2, hiddenMissing: 1 });
    // 02A3 is hidden in it, so it stays among the missing ones and is not brought.
    expect(kinds(a)).toEqual([['02A4', 'new']]);
    expect(a.stillMissing.map((i) => IDS[i])).toContain('02A3');
    expect(hiddenText(a)).toContain('2 target genes unknown');
    expect(hiddenText(a)).toContain('1 of them among those that no stabled pet has');
    expect(costText(a, words)).toContain('hides 1 more of the kept genes');
  });

  it('do not make it a cheaper donor when they could cost as much', () => {
    const donor = pet(3, 'f', '000000002000');
    expect(kinds(advise('22222???1000', [...LINE, donor]))).toEqual([['02A1', 'cheaper']]);
    expect(kinds(advise('2???????1000', [...LINE, donor]))).toEqual([['02A1', 'carrier']]);
  });

  it('do not make a gene new when a stabled pet hides it', () => {
    const a = advise('222222000001', [...LINE, pet(3, 'f', '22222222000?')]);
    expect(kinds(a)).toEqual([['02A4', 'unsure']]);
    expect(a.worth).toBe(false);
    expect(verdictText(a, words).why).toContain('Whether your stable has 02A4 is not known');
  });
});

describe('room', () => {
  const donor = (id: number, copies: string) => pet(id, 'f', copies);

  it('is free with no limit, and names a pet that can be released', () => {
    expect(advise('222222000001').room).toEqual({ kind: 'free', release: null });
    const a = advise('222222000001', [...LINE, donor(3, '000000000000')]);
    expect(roomText(a, words, undefined)).toContain('To make room, Pet 3 can be released');
  });

  it('names the pet whose place it takes when the slots are full', () => {
    // Pet 3 has 02A1 only, which is worth less and costs more to bring in.
    const a = advise('222222000001', [...LINE, donor(3, '000000001000')], { room: 3 });
    expect(a.room.kind).toBe('replaces');
    expect(roomText(a, words, 3)).toBe(
      'It takes the place of Pet 3 in the plan. No other pet in the plan has 02A1, so you would lose it.',
    );
    expect(targetCalls(a)).toBe(true);
  });

  it('never gives the place of a line, starred or benched pet', () => {
    const stable = [...LINE, donor(3, '000000001000')];
    for (const options of [{ room: 3, pinned: new Set([3]) }, { room: 3, busy: new Set([3]) }, { room: 2 }]) {
      const a = advise('222222000001', options.room === 2 ? LINE : stable, options);
      expect(a.room).toMatchObject({ kind: 'full', needs: (options.room ?? 0) + 1 });
      expect(roomText(a, words, options.room)).toContain(`With ${(options.room ?? 0) + 1} slots it would have a place`);
      expect(a.worth).toBe(true);
      expect(targetCalls(a)).toBe(false);
      expect(verdictText(a, words).title).toContain('but there is no room');
    }
  });

  it('has no place for an animal that matters less than the plan it would join', () => {
    const a = advise('000000000100', [...LINE, donor(3, '000002220001')], { room: 3 });
    expect(kinds(a)).toEqual([['02A2', 'new']]);
    expect(a.room).toEqual({ kind: 'full', behind: true, needs: 4 });
    expect(roomText(a, words, 3)).toContain('they go to pets that bring more for fewer genes to recover');
  });
});

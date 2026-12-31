import { describe, expect, it } from 'vitest';
import { GeneType } from '#lib/types/index.js';
import {
  averageFixed,
  buildGuide,
  classify,
  costWords,
  foalAdvice,
  type GuideGene,
  type GuidePet,
  guideGenes,
  guidePet,
  pickLine,
  planPlaces,
  suggestReleases,
} from '#lib/utils/breedingGuide.js';

// Four genes on chromosome 1 and three on chromosome 2, the last ones worth more.
const IDS = ['01A1', '01A2', '01A3', '01A4', '02A1', '02A2', '02A3'];
const GENES: GuideGene[] = IDS.map((gene, i) => ({ gene, target: GeneType.RECESSIVE, worth: i + 1 }));
/** Copies as digits, with ? for hidden. */
const pet = (id: number, sex: 'm' | 'f', copies: string): GuidePet => ({
  id,
  male: sex === 'm',
  copies: [...copies].map((c) => (c === '?' ? null : (Number(c) as 0 | 1 | 2))),
});
const guide = (pets: GuidePet[], options = {}) => buildGuide(GENES, pets, options);
const crosses = (pets: GuidePet[], options = {}) =>
  guide(pets, options).crosses.map((c) => [c.phase, c.sire.pet.id, c.dam.pet.id, c.gene === null ? null : IDS[c.gene]]);

const SIRE = pet(1, 'm', '2222000');
const DAM = pet(2, 'f', '2222000');

describe('guideGenes', () => {
  it('reads copies of the target version, and weighs every gene', () => {
    const genes = guideGenes(new Map([['01A1', GeneType.RECESSIVE]]), () => 0);
    expect(genes[0].worth).toBeGreaterThan(0);
    expect(guidePet(1, true, new Map([['01A1', GeneType.MIXED]]), genes).copies).toEqual([1]);
    expect(guidePet(1, true, new Map(), genes).copies).toEqual([null]);
  });
});

describe('planPlaces', () => {
  it('gives every animal the place that the plan and the releases say', () => {
    const donor = pet(3, 'f', '0000100');
    const plain = pet(4, 'm', '0000000');
    const foggy = pet(5, 'm', '000000?');
    const pets = [SIRE, DAM, donor, plain, foggy];
    expect([...planPlaces(guide(pets))]).toEqual([
      [1, 'used'],
      [2, 'used'],
      [3, 'used'],
      [4, 'go'],
      [5, 'out'],
    ]);
    // A better male than the one the player picked.
    const better = pet(6, 'm', '2222200');
    expect(planPlaces(guide([SIRE, DAM, better], { picked: { sire: 1, dam: 2 } })).get(6)).not.toBe('go');
  });
});

describe('a male clear on chromosome 1 and a female with one wanted gene on chromosome 2', () => {
  const male = pet(1, 'm', '2222000');
  const female = pet(2, 'f', '0100100');

  it('keeps the male as the line and brings the gene in, though chromosome 1 drops to one copy', () => {
    const { line, members, crosses: list } = guide([male, female]);
    expect([line.sire?.id, line.dam]).toEqual([1, null]);
    expect(line.kept).toEqual([0, 1, 2, 3]);
    expect(members[1]).toMatchObject({ role: 'donor', news: [4], one: [1], none: [0, 2, 3] });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ phase: 'bring', gene: 4, chance: 0.5 });
  });

  it('goes on to recover, then to fix', () => {
    // A daughter with the gene and one copy of all of chromosome 1.
    expect(crosses([male, female, pet(3, 'f', '1211100')])).toEqual([['recover', 1, 3, '02A1']]);
    // A son and a daughter with chromosome 1 back.
    const son = pet(4, 'm', '2222100');
    const daughter = pet(5, 'f', '2222100');
    expect(crosses([male, female, son, daughter])[0]).toEqual(['fix', 4, 5, '02A1']);
  });
});

describe('pickLine', () => {
  it('takes the best pair, or the animals the player picks', () => {
    const pets = [SIRE, DAM, pet(3, 'm', '2220000'), pet(4, 'f', '2220000')];
    expect(pickLine(GENES, pets)).toMatchObject({ sire: { id: 1 }, dam: { id: 2 }, kept: [0, 1, 2, 3], open: [] });
    expect(pickLine(GENES, pets, { sire: 3, dam: 4 })).toMatchObject({
      sire: { id: 3 },
      dam: { id: 4 },
      kept: [0, 1, 2],
    });
  });

  it('works with one gender, and with none', () => {
    expect(pickLine(GENES, [DAM])).toMatchObject({ sire: null, dam: { id: 2 } });
    expect(guide([])).toMatchObject({ crosses: [], news: [], spareLine: null });
    expect(guide([DAM]).crosses).toEqual([]);
  });
});

describe('classify', () => {
  it('reads the phase of an animal off its genome', () => {
    const line = pickLine(GENES, [SIRE, DAM], { sire: 1, dam: 2 });
    const role = (copies: string) => classify(GENES, line, pet(9, 'm', copies)).role;
    expect(role('2222000')).toBe('spare');
    expect(role('2222010')).toBe('ready');
    expect(role('2212010')).toBe('carrier');
    expect(role('2202010')).toBe('donor');
    expect(role('2212000')).toBe('none');
    expect(role('????010')).toBe('donor');
  });
});

describe('buildGuide', () => {
  const LINE = { picked: { sire: 1, dam: 2 } };

  it('fixes a gene when a male and a female have it and every kept gene', () => {
    const { crosses: list } = guide([SIRE, DAM, pet(3, 'm', '2222100'), pet(4, 'f', '2222200')], LINE);
    expect(list[0]).toMatchObject({ phase: 'fix', gene: 4, chance: 0.5 });
  });

  it('goes on with carriers before it starts on a new gene', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '0000002'), pet(4, 'f', '2111100')];
    expect(crosses(pets, LINE)).toEqual([['recover', 1, 4, '02A1']]);
  });

  it('starts with the most valuable gene and the donor that costs the least', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '0000012'), pet(4, 'f', '2200001'), pet(5, 'm', '0000100')];
    // The donor of the other gender takes the other line animal.
    expect(crosses(pets, LINE)).toEqual([
      ['bring', 1, 4, '02A3'],
      ['bring', 5, 2, '02A1'],
    ]);
    expect(crosses(pets, { ...LINE, pairs: 1 })).toHaveLength(1);
    expect(crosses(pets, { ...LINE, first: ['02A2'] })[0]).toEqual(['bring', 1, 3, '02A2']);
  });

  it('prefers a cheaper donor of a gene worth a little less', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '0000001'), pet(4, 'f', '2220010')];
    expect(crosses(pets, LINE)[0]).toEqual(['bring', 1, 4, '02A2']);
  });

  it('uses each animal once, and spares before the line', () => {
    const pets = [SIRE, DAM, pet(3, 'm', '2222000'), pet(4, 'f', '0000001'), pet(5, 'f', '0000010')];
    const list = crosses(pets, LINE);
    expect(list.slice(0, 2)).toEqual([
      ['bring', 3, 4, '02A3'],
      ['bring', 1, 5, '02A2'],
    ]);
    const animals = list.flatMap(([, sire, dam]) => [sire, dam]);
    expect(new Set(animals).size).toBe(animals.length);
  });

  it('breeds the line for spare animals when it is free, and offers it when it is not', () => {
    expect(crosses([SIRE, DAM], LINE)).toEqual([['line', 1, 2, null]]);
    const busy = guide([SIRE, DAM, pet(3, 'f', '0000001')], LINE);
    expect(busy.crosses.map((c) => c.phase)).toEqual(['bring']);
    expect(busy.spareLine).toMatchObject({ sire: { pet: { id: 1 } }, dam: { pet: { id: 2 } } });
  });

  it('tells genes nobody has from genes a genome hides', () => {
    const result = guide([SIRE, pet(2, 'f', '222200?'), pet(3, 'f', '0000100')], LINE);
    expect([result.news.map((g) => g.index), result.missing, result.hidden]).toEqual([[4], [5], [6]]);
  });
});

describe('foalAdvice', () => {
  const LINE = { picked: { sire: 1, dam: 2 } };
  const carrier = pet(3, 'f', '2111100');
  const judge = (foal: GuidePet) => foalAdvice(GENES, foal, [SIRE, DAM, carrier, foal], LINE);

  it('keeps a foal that still has the gene and recovered more', () => {
    const advice = judge(pet(9, 'f', '2212100'));
    expect(advice).toMatchObject({
      verdict: 'ahead',
      genes: [4],
      recovered: [1, 3],
      behind: [],
      other: { pet: { id: 3 } },
    });
  });

  it('does not keep one that recovered nothing, or lost the gene', () => {
    expect(judge(pet(9, 'f', '1111100'))).toMatchObject({ verdict: 'behind', behind: [0] });
    expect(judge(pet(9, 'f', '2212000')).verdict).toBe('none');
  });

  it('knows a finished carrier, a spare, a donor and a better line animal', () => {
    expect(judge(pet(9, 'f', '2222100')).verdict).toBe('ready');
    expect(judge(pet(9, 'f', '2222000')).verdict).toBe('spare');
    expect(judge(pet(9, 'f', '2000001'))).toMatchObject({ verdict: 'donor', genes: [6] });
    expect(judge(pet(9, 'f', '2222200'))).toMatchObject({ verdict: 'replaces', other: { pet: { id: 2 } } });
  });
});

describe('averageFixed', () => {
  it('adds the chances of two copies', () => {
    expect(averageFixed(pet(1, 'm', '2210000'), pet(2, 'f', '2110000'))).toBe(1.75);
  });
});

describe('making room', () => {
  const LINE = { picked: { sire: 1, dam: 2 } };
  const releases = (pets: GuidePet[], options = {}) =>
    guide(pets, { ...LINE, ...options }).releases.map((r) => [r.member.pet.id, r.reason]);

  it('lists what the plan does not use, with the reason, and never the line', () => {
    const pets = [
      SIRE,
      DAM,
      pet(3, 'm', '1111000'), // the male of the line has all of it
      pet(4, 'f', '2220010'), // the best donor of 02A2
      pet(5, 'm', '0000010'), // a worse one of the other gender
      pet(6, 'f', '2220001'), // the only donor of 02A3
    ];
    expect(releases(pets)).toEqual([
      [3, 'superseded'],
      [5, 'covered'],
    ]);
    expect(guide(pets, LINE).releases[1].by.map((m) => m.pet.id)).toEqual([4]);
    // The benched one stays, so its gene does too, and the donor of that gene has no pair of its own.
    expect(releases(pets, { pinned: new Set([3]), busy: new Set([5]) })).toEqual([[4, 'covered']]);
  });

  it('keeps every new gene in the stable when all of the list goes at once', () => {
    // Each of two identical donors makes the other one unnecessary, but not both.
    const pets = [SIRE, DAM, pet(3, 'f', '2220010'), pet(4, 'f', '2220010')];
    expect(releases(pets)).toEqual([[4, 'superseded']]);
  });

  it('does not judge a genome that hides a gene the plan lacks', () => {
    expect(releases([SIRE, DAM, pet(3, 'm', '111100?')])).toEqual([]);
  });

  it('says whether a kept foal takes a place or adds a pet', () => {
    const pets = [
      SIRE,
      DAM,
      pet(3, 'f', '2220011'), // two genes, so it stays after a foal has one
      pet(4, 'm', '0000100'),
      pet(5, 'm', '1111000'),
    ];
    const [first, second] = guide(pets, LINE).crosses;
    expect(first.room).toEqual({ replaces: false, stillFor: [5], adds: true });
    // The other donor has one gene, so a foal with it takes its place.
    expect(second.room).toEqual({ replaces: true, stillFor: [], adds: false });
  });

  it('ranks the plan after the free releases, by what the target loses', () => {
    const pets = [
      SIRE,
      DAM,
      pet(3, 'f', '2220010'), // the only one with 02A2
      pet(4, 'm', '0000100'), // the only one with 02A1, which is worth less
      pet(5, 'm', '1111000'), // nothing new
      pet(6, 'f', '0000100'), // 02A1 too, at the same cost, so the plan has one of the two
    ];
    const { releases: free, costly, crosses: list } = guide(pets, LINE);
    expect(free.map((r) => r.member.pet.id)).toEqual([5, 6]);
    expect(costly).toMatchObject([
      { member: { pet: { id: 4 } }, reason: 'plan', lost: [4] },
      { member: { pet: { id: 3 } }, reason: 'plan', lost: [5] },
    ]);
    expect(costly.map((r) => r.pair)).toEqual([4, 3].map((id) => list.find((c) => c.worker?.pet.id === id)));
    expect(costWords(costly[0])).toEqual(['loses 1 target gene', 'breaks a pair']);
    expect(costWords(free[0])).toEqual([]);
  });

  it('puts a gene that starts again before a gene that is lost', () => {
    // The carrier has 02A3 on its way, and a donor still has it. Only the other donor has 02A1.
    const pets = [SIRE, DAM, pet(3, 'f', '2211001'), pet(4, 'm', '0000101')];
    const { costly } = guide(pets, LINE);
    expect(costly).toMatchObject([
      { member: { pet: { id: 3 } }, lost: [], restarts: [6], by: [{ pet: { id: 4 } }] },
      // The last holder of 02A3 takes it along too.
      { member: { pet: { id: 4 } }, lost: [6, 4], restarts: [] },
    ]);
  });

  it('never ranks the line, a pinned animal or a benched one', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '2220010'), pet(4, 'f', '0000100'), pet(5, 'f', '0000001')];
    const { costly, releases: free } = guide(pets, { ...LINE, pinned: new Set([3]), busy: new Set([4]) });
    expect([...free, ...costly].map((r) => r.member.pet.id)).toEqual([5]);
  });

  it('loses no gene that a pinned animal outside the plan has', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '2220010'), pet(4, 'm', '0000010')];
    const { costly } = guide(pets, { ...LINE, pinned: new Set([4]) });
    expect(costly).toMatchObject([{ member: { pet: { id: 3 } }, lost: [], by: [{ pet: { id: 4 } }] }]);
  });

  it('keeps the line while its animals are busy', () => {
    const pets = [SIRE, DAM, pet(3, 'm', '1111000'), pet(4, 'f', '0000100')];
    const busy = buildGuide(GENES, pets, { busy: new Set([1, 2]) });
    expect([busy.line.sire?.id, busy.line.dam?.id, busy.crosses, busy.spareLine]).toEqual([1, 2, [], null]);
  });

  it('says who a kept foal makes unnecessary, or whom to release for it', () => {
    const judge = (foal: GuidePet, ...others: GuidePet[]) =>
      foalAdvice(GENES, foal, [SIRE, DAM, ...others, foal], LINE);
    const carrier = pet(3, 'f', '2111100');
    const idle = pet(4, 'm', '1111000');
    const ids = (list: { member: { pet: GuidePet } }[]) => list.map((r) => r.member.pet.id);

    const better = judge(pet(9, 'f', '2212100'), carrier, idle);
    expect([better.keep, ids(better.unneeded), better.makeRoom]).toEqual([true, [3], null]);
    const brother = judge(pet(9, 'm', '2212100'), carrier, idle);
    expect([brother.keep, brother.unneeded, brother.makeRoom?.member.pet.id]).toEqual([true, [], 4]);
    // With nobody free to go, it names the cheapest one, and what that costs.
    const alone = judge(pet(9, 'm', '2212100'), carrier);
    expect(alone.makeRoom).toMatchObject({ member: { pet: { id: 3 } }, lost: [], reason: 'plan' });
    const worse = judge(pet(9, 'f', '1111100'), carrier, idle);
    expect([worse.keep, worse.release?.reason, worse.unneeded]).toEqual([false, 'superseded', []]);
    const line = judge(pet(9, 'f', '2222200'), carrier);
    expect([line.keep, line.verdict]).toEqual([true, 'replaces']);
    // The old line animal stays as a spare.
    expect(ids(line.unneeded)).toEqual([3]);
  });
});

describe('suggestReleases', () => {
  const LINE = { picked: { sire: 1, dam: 2 } };
  const suggest = (pets: GuidePet[], spaces: number, options = {}) =>
    suggestReleases(GENES, guide(pets, LINE), spaces, options);
  const ids = (list: { member: { pet: GuidePet } }[]) => list.map((r) => r.member.pet.id);

  it('orders by cost, then by use as a donor, then by Quality', () => {
    const pets = [
      SIRE,
      DAM,
      pet(3, 'f', '2220010'), // the plan's donor
      pet(4, 'f', '2100010'), // the same gene, more to recover
      pet(5, 'm', '0000000'),
      pet(6, 'm', '0000000'), // equal to 5
      pet(7, 'm', '2222000'), // a spare for the line
    ];
    const order = (quality: Map<number, number>) => {
      const { suggested, after } = suggest(pets, 4, { quality });
      return ids([...suggested, ...after]);
    };
    expect(
      order(
        new Map([
          [5, 1],
          [6, 2],
        ]),
      ),
    ).toEqual([5, 6, 4, 7, 3]);
    expect(
      order(
        new Map([
          [5, 2],
          [6, 1],
        ]),
      ),
    ).toEqual([6, 5, 4, 7, 3]);
  });

  it('keeps enough of each gender for the pairs the spaces are for', () => {
    const males = [3, 4, 5, 6, 7].map((id) => pet(id, 'm', '0000000'));
    const { suggested, short, next } = suggest([SIRE, DAM, pet(8, 'f', '0000000'), ...males], 3);
    // Five stay, so two pairs are possible, and both females are needed for them.
    expect(ids(suggested)).toEqual([3, 4, 5]);
    expect(short).toEqual(['Female']);
    expect(next?.member.pet.male).toBe(true);
  });
});

describe('advice that must not cost a pet or a gene', () => {
  const LINE = { picked: { sire: 1, dam: 2 } };
  const released = (pets: GuidePet[], options = {}) => guide(pets, options).releases.map((r) => r.member.pet.id);

  it('keeps both parents of a second fix pair', () => {
    const pets = [
      SIRE,
      DAM,
      pet(3, 'm', '2222110'),
      pet(4, 'm', '2222100'),
      pet(5, 'f', '2222010'),
      pet(6, 'f', '2222100'),
    ];
    expect(crosses(pets, LINE).slice(0, 2)).toEqual([
      ['fix', 3, 5, '02A2'],
      ['fix', 4, 6, '02A1'],
    ]);
    expect(released(pets, LINE)).toEqual([]);
  });

  it('keeps a parent of a fix pair that alone has another new gene', () => {
    const pets = [SIRE, DAM, pet(3, 'm', '2222110'), pet(5, 'f', '2222100')];
    expect(guide(pets, LINE).crosses[0].room).toEqual({ replaces: false, stillFor: [5], adds: true });
  });

  it('keeps the only partner of a line of one', () => {
    const pets = [SIRE, pet(2, 'f', '0000100')];
    expect(guide(pets).crosses[0]).toMatchObject({ phase: 'bring', room: { adds: true } });
    // Its son with the gene does not make it unnecessary.
    expect(foalAdvice(GENES, pet(3, 'm', '1111100'), [...pets, pet(3, 'm', '1111100')]).unneeded).toEqual([]);
  });

  it('offers a better animal for a picked line, and never releases it', () => {
    const pets = [pet(1, 'm', '2222100'), pet(2, 'f', '2222100'), pet(3, 'm', '2222200')];
    const result = guide(pets, LINE);
    expect(result.upgrades).toMatchObject([{ member: { pet: { id: 3 } }, over: { pet: { id: 1 } } }]);
    expect([...result.releases, ...result.costly]).toEqual([]);
    expect(foalAdvice(GENES, pets[2], pets, LINE)).toMatchObject({ keep: true, verdict: 'replaces' });
    expect(guide(pets, { picked: { sire: 3, dam: 2 } }).upgrades).toEqual([]);
  });

  it('breeds an unfinished line in place of a parent when it has its spares', () => {
    const pets = [pet(1, 'm', '2222100'), pet(2, 'f', '2222120'), pet(3, 'm', '2222000'), pet(4, 'f', '2222000')];
    expect(guide(pets, LINE).crosses.find((c) => c.phase === 'line') ?? guide(pets, LINE).spareLine).toMatchObject({
      phase: 'line',
      room: { replaces: true, adds: false },
    });
  });

  it('keeps one spare of each gender, and then breeds no more', () => {
    const male = pet(3, 'm', '2222000');
    expect(foalAdvice(GENES, male, [SIRE, DAM, male], LINE)).toMatchObject({ keep: true, verdict: 'spare' });
    expect(crosses([SIRE, DAM, male], LINE)).toEqual([['line', 1, 2, null]]);
    const both = [SIRE, DAM, male, pet(4, 'f', '2222000')];
    expect([crosses(both, LINE), released(both, LINE)]).toEqual([[], []]);
    expect(released([...both, pet(5, 'm', '2222000')], LINE)).toEqual([5]);
  });

  it('needs an animal of each gender for every pair, and offers no more pairs than asked', () => {
    const males = [3, 4, 5, 6].map((id) => pet(id, 'm', '2222000'));
    const donors = ['0000100', '0000010', '0000001'].map((copies, i) => pet(10 + i, 'f', copies));
    for (const pairs of [1, 2, 3]) {
      const list = guide([SIRE, DAM, ...males, ...donors], { ...LINE, pairs }).crosses;
      expect(list).toHaveLength(pairs);
      expect(new Set(list.map((c) => c.sire.pet.id)).size).toBe(pairs);
      expect(new Set(list.map((c) => c.dam.pet.id)).size).toBe(pairs);
    }
  });

  it('calls an animal the only one of its gender only when it is', () => {
    const pets = [SIRE, pet(2, 'f', '0000100'), pet(3, 'f', '0000001')];
    expect(foalAdvice(GENES, pets[1], pets)).toMatchObject({ verdict: 'donor', genes: [4] });
    expect(foalAdvice(GENES, pets[1], pets.slice(0, 2)).verdict).toBe('first');
  });

  it('never releases a pet it breeds or says to keep, in any stable', () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    for (let round = 0; round < 1500; round++) {
      const pets = Array.from({ length: 2 + random(8) }, (_, i) =>
        pet(i + 1, random(2) ? 'm' : 'f', IDS.map((_, g) => '22221100?'[random(g < 4 ? 6 : 9)]).join('')),
      );
      const options = {
        picked: random(2) ? { sire: 1 + random(pets.length), dam: 1 + random(pets.length) } : {},
        pairs: 1 + random(6),
      };
      const result = guide(pets, options);
      const gone = new Set(result.releases.map((r) => r.member.pet.id));
      const bred = result.crosses.flatMap((c) => [c.sire.pet.id, c.dam.pet.id]);
      const story = JSON.stringify({ pets, options });
      expect(new Set(bred).size, story).toBe(bred.length);
      expect(
        bred.filter((id) => gone.has(id)),
        story,
      ).toEqual([]);
      // The free releases lose no gene, all together.
      const has = (list: GuidePet[], i: number) => list.some((p) => (p.copies[i] ?? 0) > 0);
      const left = pets.filter((p) => !gone.has(p.id));
      expect(
        IDS.filter((_, i) => has(pets, i) && !has(left, i)),
        story,
      ).toEqual([]);
      // Each other release loses exactly the genes that go with it, in this order.
      for (const c of result.costly) {
        left.splice(left.indexOf(c.member.pet), 1);
        const lost = IDS.flatMap((_, i) => ((c.member.pet.copies[i] ?? 0) > 0 && !has(left, i) ? [i] : []));
        expect([...c.lost].sort(), story).toEqual(lost);
      }
      for (const p of pets) {
        if (gone.has(p.id)) expect(foalAdvice(GENES, p, pets, options).keep, `${p.id} ${story}`).toBe(false);
      }
    }
  });
});

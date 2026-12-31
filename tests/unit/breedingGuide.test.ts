import { describe, expect, it } from 'vitest';
import { GeneType } from '#lib/types/index.js';
import {
  averageFixed,
  buildGuide,
  classify,
  foalAdvice,
  type GuideGene,
  type GuidePet,
  guideGenes,
  guidePet,
  pickLine,
  planPlaces,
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
    expect(planPlaces(guide(pets, { room: 2 })).get(3)).toBe('no-room');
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
    expect(crosses(pets, { ...LINE, slots: 1 })).toHaveLength(1);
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

describe('a stable with limited space', () => {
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
    expect(releases(pets, { pinned: new Set([3]), busy: new Set([5]) })).toEqual([]);
  });

  it('keeps every new gene in the stable when all of the list goes at once', () => {
    // Each of two identical donors makes the other one unnecessary, but not both.
    const pets = [SIRE, DAM, pet(3, 'f', '2220010'), pet(4, 'f', '2220010')];
    expect(releases(pets)).toEqual([[4, 'superseded']]);
  });

  it('does not judge a genome that hides a gene the plan lacks', () => {
    expect(releases([SIRE, DAM, pet(3, 'm', '111100?')])).toEqual([]);
  });

  it('names a different release for each foal that takes a slot', () => {
    const pets = [
      SIRE,
      DAM,
      pet(3, 'f', '2220011'), // two genes, so it stays after a foal has one
      pet(4, 'm', '0000100'),
      pet(5, 'm', '1111000'),
      pet(6, 'f', '1111000'),
    ];
    const [first, second] = guide(pets, LINE).crosses;
    expect(first.room).toMatchObject({
      replaces: false,
      stillFor: [5],
      slot: true,
      release: { member: { pet: { id: 5 } } },
    });
    // The other donor has one gene, so a foal with it takes its place.
    expect(second.room).toEqual({ replaces: true, stillFor: [], slot: false, release: null });
  });

  it('holds a new gene back when the slots are full, and says what would free one', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '2220011'), pet(4, 'f', '1000200')];
    const full = guide(pets, { ...LINE, room: 4, first: ['02A3'] });
    expect(full.crosses.map((c) => c.phase)).toEqual(['bring']);
    expect(full.crosses[0].gene).toBe(4);
    expect(full.held).toMatchObject([{ gene: 6, donor: { pet: { id: 3 } } }]);
    expect(guide(pets, { ...LINE, room: 5, first: ['02A3'] }).held).toEqual([]);
  });

  it('makes room for a foal under way with the least useful donor, and says what goes', () => {
    // The carrier has two new genes, so it stays after a foal has one of them.
    const pets = [SIRE, DAM, pet(3, 'f', '2221110'), pet(4, 'm', '0000001')];
    const [first] = guide(pets, { ...LINE, room: 4 }).crosses;
    expect(first).toMatchObject({ phase: 'recover', gene: 5 });
    expect(first.room).toMatchObject({ stillFor: [4], slot: true, release: { member: { pet: { id: 4 } }, lost: [6] } });
  });

  it('drops the least useful donor when the plan has too few slots, and says what is lost', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '2220010'), pet(4, 'f', '0000100')];
    const small = guide(pets, { ...LINE, room: 3 });
    expect(small.uses.map((u) => u.member.pet.id)).toEqual([1, 2, 3]);
    expect(small.releases).toMatchObject([{ member: { pet: { id: 4 } }, reason: 'room', lost: [4] }]);
    expect(guide(pets, { ...LINE, room: 1 }).uses).toHaveLength(2);
  });

  it('goes on with a carrier when full, and starts nothing new or spare', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '2111100'), pet(4, 'm', '2220010')];
    const full = guide(pets, { ...LINE, room: 3 });
    expect(full.crosses.map((c) => c.phase)).toEqual(['recover']);
    expect(full.crosses[0].room).toMatchObject({ replaces: true, slot: false });
    expect(full.spareLine).toBeNull();
    expect(guide([SIRE, DAM], { ...LINE, room: 2 }).crosses).toEqual([]);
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
    const worse = judge(pet(9, 'f', '1111100'), carrier, idle);
    expect([worse.keep, worse.release?.reason, worse.unneeded]).toEqual([false, 'superseded', []]);
    const line = judge(pet(9, 'f', '2222200'), carrier);
    expect([line.keep, line.verdict]).toEqual([true, 'replaces']);
    // The old line animal stays as a spare while there is a slot for it.
    expect(ids(line.unneeded)).toEqual([3]);
    const full = foalAdvice(GENES, pet(9, 'f', '2222200'), [SIRE, DAM, pet(9, 'f', '2222200')], { ...LINE, room: 2 });
    expect(ids(full.unneeded)).toEqual([2]);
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
    // With no slot for the second male, there is no second pair.
    const small = guide(pets, { ...LINE, room: 5 });
    expect(small.crosses.map((c) => c.sire.pet.id)).not.toContain(4);
    expect(small.releases.map((r) => r.member.pet.id)).toEqual([4]);
  });

  it('keeps a parent of a fix pair that alone has another new gene', () => {
    const pets = [SIRE, DAM, pet(3, 'm', '2222110'), pet(5, 'f', '2222100')];
    const room = (options = {}) => guide(pets, { ...LINE, ...options }).crosses[0].room;
    expect(room()).toMatchObject({ replaces: false, stillFor: [5], slot: true });
    expect(room({ room: 4 })).toMatchObject({ replaces: false, stillFor: [5], slot: false });
  });

  it('keeps the only partner of a line of one', () => {
    const pets = [SIRE, pet(2, 'f', '0000100')];
    expect(guide(pets).crosses[0]).toMatchObject({ phase: 'bring', room: { slot: true } });
    // Its son with the gene does not make it unnecessary.
    expect(foalAdvice(GENES, pet(3, 'm', '1111100'), [...pets, pet(3, 'm', '1111100')]).unneeded).toEqual([]);
  });

  it('offers a better animal for a picked line, and never releases it', () => {
    const pets = [pet(1, 'm', '2222100'), pet(2, 'f', '2222100'), pet(3, 'm', '2222200')];
    for (const room of [2, undefined]) {
      const result = guide(pets, { ...LINE, room });
      expect(result.upgrades).toMatchObject([{ member: { pet: { id: 3 } }, over: { pet: { id: 1 } } }]);
      expect(result.releases).toEqual([]);
    }
    expect(foalAdvice(GENES, pets[2], pets, LINE)).toMatchObject({ keep: true, verdict: 'replaces' });
    expect(guide(pets, { picked: { sire: 3, dam: 2 } }).upgrades).toEqual([]);
  });

  it('breeds an unfinished line when the slots are full, in place of a parent', () => {
    const pets = [pet(1, 'm', '2222100'), pet(2, 'f', '2222120')];
    expect(guide(pets, { ...LINE, room: 2 }).crosses).toMatchObject([
      { phase: 'line', room: { replaces: true, slot: false } },
    ]);
  });

  it('keeps one spare of each gender, and then breeds no more', () => {
    const male = pet(3, 'm', '2222000');
    expect(foalAdvice(GENES, male, [SIRE, DAM, male], LINE)).toMatchObject({ keep: true, verdict: 'spare' });
    expect(crosses([SIRE, DAM, male], LINE)).toEqual([['line', 1, 2, null]]);
    const both = [SIRE, DAM, male, pet(4, 'f', '2222000')];
    expect([crosses(both, LINE), released(both, LINE)]).toEqual([[], []]);
    expect(released([...both, pet(5, 'm', '2222000')], LINE)).toEqual([5]);
  });

  it('gives a pair to a gene that needs no slot when another waits for one', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '0000011'), pet(4, 'f', '0000100')];
    const one = guide(pets, { ...LINE, room: 4, slots: 1 });
    expect(one.crosses).toMatchObject([{ phase: 'bring', gene: 4 }]);
    expect(one.held).toEqual([]);
    expect(guide(pets, { ...LINE, room: 4, slots: 2 }).held).toMatchObject([{ gene: 6 }]);
  });

  it('names the donor that makes room even when its genome hides a gene', () => {
    const pets = [SIRE, DAM, pet(3, 'f', '1111001'), pet(4, 'f', '0000?10')];
    expect(guide(pets, { ...LINE, room: 4 }).crosses[0].room).toMatchObject({
      slot: true,
      release: { member: { pet: { id: 4 } } },
    });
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
        room: random(2) ? 2 + random(8) : undefined,
        slots: 1 + random(6),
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
      expect(result.uses.length, story).toBeLessThanOrEqual(Math.max(2, options.room ?? Number.POSITIVE_INFINITY));
      for (const p of pets) {
        if (gone.has(p.id)) expect(foalAdvice(GENES, p, pets, options).keep, `${p.id} ${story}`).toBe(false);
      }
    }
  });
});

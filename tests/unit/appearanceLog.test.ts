import { describe, expect, it } from 'vitest';
import {
  type GenomeSave,
  type HorseDescriptor,
  pairSaves,
  parseChatLog,
  parseDescriptorBody,
  parsePlayerLog,
  withFileTimeSaves,
} from '#lib/utils/appearanceLog.js';

const OWN_BODY =
  'breed=Kb, coatcolorh=44, coatsheen=78, hashorn=98, hasfeathering=1, legmarkings=3713, ' +
  'saddle=@eq-horse-saddle-high-0(armor=^horse-saddle-high)';
const OTHER_BODY = 'Breed=Pt;CoatColorH=84;HasHorn=53;@Saddle=@eq-horse-saddle-high-0(^Armor=horse-saddle-high)';

const login = (clock: string, utc: string) =>
  `[${clock}] Logged in as character Tester. Time UTC=${utc}. Timezone Offset 00:00:00`;
const ownLoad = (clock: string, body = OWN_BODY) => `[${clock}] Download appearance loop @Horse2(${body})`;

const at = (iso: string) => Date.parse(iso);

function descriptor(key: string, iso: string, breed = 'Kb'): HorseDescriptor {
  return { breed, params: {}, key, at: at(iso), line: 1 };
}

function save(file: string, iso: string): GenomeSave {
  return { file, at: at(iso), character: 'Tester' };
}

describe('parseDescriptorBody', () => {
  it('reads the comma form, lowercasing names and skipping tack', () => {
    expect(parseDescriptorBody(OWN_BODY)).toEqual({
      breed: 'Kb',
      params: { coatcolorh: 44, coatsheen: 78, hashorn: 98, hasfeathering: 1, legmarkings: 3713 },
    });
  });

  it("reads the semicolon form used inside another character's appearance", () => {
    expect(parseDescriptorBody(OTHER_BODY)).toEqual({ breed: 'Pt', params: { coatcolorh: 84, hashorn: 53 } });
  });

  it('returns null without a breed', () => {
    expect(parseDescriptorBody('coatcolorh=44, hashorn=98')).toBeNull();
  });
});

describe('parsePlayerLog', () => {
  it('dates descriptors from the login line and drops lines before it', () => {
    const log = [
      ownLoad('15:40:00'),
      login('15:42:58', '11/29/2026 15:42:58'),
      ownLoad('15:43:28'),
      'no timestamp on this line @Horse2(breed=Kb, hashorn=1)',
    ].join('\n');
    const out = parsePlayerLog(log);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ breed: 'Kb', at: at('2026-11-29T15:43:28Z'), line: 3 });
    expect(out[0].params.hashorn).toBe(98);
  });

  it("skips another character's mount on an appearance line", () => {
    const log = [
      login('10:00:00', '11/29/2026 10:00:00'),
      `[10:00:05] Appearance for Someone is being set. Old desc: @Base2-m(sex=m;Mount=@Horse2(${OTHER_BODY}))`,
    ].join('\n');
    expect(parsePlayerLog(log)).toEqual([]);
  });

  it('maps a bracket clock that is not UTC through the login anchor', () => {
    const log = [login('20:00:00', '11/29/2026 15:00:00'), ownLoad('20:10:00')].join('\n');
    expect(parsePlayerLog(log)[0].at).toBe(at('2026-11-29T15:10:00Z'));
  });

  it('rolls over midnight and re-anchors at the next login', () => {
    const log = [
      login('23:59:00', '11/29/2026 23:59:00'),
      ownLoad('00:01:00'),
      login('09:00:00', '12/01/2026 09:00:00'),
      ownLoad('09:00:30'),
    ].join('\n');
    expect(parsePlayerLog(log).map((d) => d.at)).toEqual([at('2026-11-30T00:01:00Z'), at('2026-12-01T09:00:30Z')]);
  });

  it('gives equal keys to equal looks whatever the field order', () => {
    const log = [
      login('10:00:00', '11/29/2026 10:00:00'),
      ownLoad('10:00:01', 'breed=Kb, hashorn=98, coatsheen=78'),
      ownLoad('10:00:02', 'breed=Kb, coatsheen=78, hashorn=98'),
    ].join('\n');
    const [a, b] = parsePlayerLog(log);
    expect(a.key).toBe(b.key);
  });
});

describe('parseChatLog', () => {
  it('reads saves with file name, character and UTC time', () => {
    const log = [
      '26-11-29 13:15:20\t**** Logged In As Tester. Server Arisetsu. Timezone Offset 02:00:00.',
      '26-11-29 14:57:02\t[Status] Saved genome to C:/Users/x/AppData/LocalLow/Elder Game/Project Gorgon/Reports/Genes_KbM1.txt',
      '26-11-29 14:58:00\t[Global] Someone: Saved genome to nowhere',
      '26-11-29 15:00:00\t[Status] Saved genome to C:\\Reports\\Genes_IlF2.txt',
    ].join('\n');
    expect(parseChatLog(log)).toEqual([
      { file: 'Genes_KbM1.txt', at: at('2026-11-29T12:57:02Z'), character: 'Tester' },
      { file: 'Genes_IlF2.txt', at: at('2026-11-29T13:00:00Z'), character: 'Tester' },
    ]);
  });

  it('handles a negative offset', () => {
    const log = [
      '26-11-29 08:00:00\t**** Logged In As Tester. Server S. Timezone Offset -05:00:00.',
      '26-11-29 08:30:00\t[Status] Saved genome to Genes_A.txt',
    ].join('\n');
    expect(parseChatLog(log)[0].at).toBe(at('2026-11-29T13:30:00Z'));
  });
});

describe('pairSaves', () => {
  it('pairs a save with the last view before it', () => {
    const views = [descriptor('a', '2026-11-29T10:00:00Z'), descriptor('b', '2026-11-29T10:01:00Z')];
    const [pair] = pairSaves(views, [save('Genes_B.txt', '2026-11-29T10:02:00Z')]);
    expect(pair).toMatchObject({ status: 'paired', gapMs: 60_000 });
    expect(pair.descriptor?.key).toBe('b');
  });

  it('measures from the first copy of one load', () => {
    const views = [descriptor('a', '2026-11-29T10:00:00Z'), descriptor('a', '2026-11-29T10:00:01Z')];
    const [pair] = pairSaves(views, [save('Genes_A.txt', '2026-11-29T10:01:00Z')]);
    expect(pair.gapMs).toBe(60_000);
  });

  it('treats a later reload of the same horse as a new view', () => {
    const views = [descriptor('a', '2026-11-29T10:00:00Z'), descriptor('a', '2026-11-29T10:30:00Z')];
    const [pair] = pairSaves(views, [save('Genes_A.txt', '2026-11-29T10:31:00Z')]);
    expect(pair).toMatchObject({ status: 'paired', gapMs: 60_000 });
  });

  it('reports a save with no earlier view', () => {
    const [pair] = pairSaves([descriptor('a', '2026-11-29T11:00:00Z')], [save('Genes_A.txt', '2026-11-29T10:00:00Z')]);
    expect(pair).toEqual({ save: pair.save, descriptor: null, gapMs: null, status: 'no-view' });
  });

  it('accepts a view stamped just after the save, within the skew', () => {
    const [pair] = pairSaves([descriptor('a', '2026-11-29T10:00:01Z')], [save('Genes_A.txt', '2026-11-29T10:00:00Z')]);
    expect(pair).toMatchObject({ status: 'paired', gapMs: -1_000 });
  });

  it('rejects a view older than the limit', () => {
    const [pair] = pairSaves([descriptor('a', '2026-11-29T10:00:00Z')], [save('Genes_A.txt', '2026-11-29T10:20:00Z')], {
      maxGapMs: 15 * 60_000,
    });
    expect(pair.status).toBe('too-old');
  });

  it('flags a second save that has no new view', () => {
    const pairs = pairSaves(
      [descriptor('a', '2026-11-29T10:00:00Z')],
      [save('Genes_B.txt', '2026-11-29T10:02:00Z'), save('Genes_A.txt', '2026-11-29T10:01:00Z')],
    );
    expect(pairs.map((p) => [p.save.file, p.status])).toEqual([
      ['Genes_A.txt', 'paired'],
      ['Genes_B.txt', 'reused'],
    ]);
  });

  it("rejects a view whose breed differs from the genome's", () => {
    const [pair] = pairSaves(
      [descriptor('a', '2026-11-29T10:00:00Z', 'Kb')],
      [save('Genes_A.txt', '2026-11-29T10:01:00Z')],
      { genomeBreeds: { 'Genes_A.txt': 'Il' } },
    );
    expect(pair.status).toBe('breed-mismatch');
  });
});

describe('withFileTimeSaves', () => {
  const chat: GenomeSave[] = [{ file: 'Genes_A.txt', at: 1_000, character: 'X' }];

  it('adds gene files the chat log missed, inside the window only', () => {
    const { saves, fromFileTime } = withFileTimeSaves(
      chat,
      [
        { file: 'Genes_A.txt', modifiedAt: 1_500 },
        { file: 'Genes_B.txt', modifiedAt: 2_000 },
        { file: 'Genes_Old.txt', modifiedAt: 10 },
        { file: 'Genes_Late.txt', modifiedAt: 9_000 },
      ],
      { from: 500, to: 5_000 },
    );
    expect(saves.map((s) => [s.file, s.at])).toEqual([
      ['Genes_A.txt', 1_000],
      ['Genes_B.txt', 2_000],
    ]);
    expect([...fromFileTime]).toEqual(['Genes_B.txt']);
  });
});

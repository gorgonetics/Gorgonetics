import { describe, expect, it } from 'vitest';
import {
  latestShareExtras,
  mergeShareExtras,
  parseDescriptorKey,
  readShareExtras,
  sameShareExtras,
} from '#lib/utils/shareExtras.js';

const HORSE = 'breed=Kb;bay=57;coatcolorh=68';
const BEE = 'species=beewasp;bodycolorh=63;bodycolors=1.06;scalelookup=-2';

describe('parseDescriptorKey', () => {
  it('reads horse and bee descriptors back', () => {
    expect(parseDescriptorKey(HORSE)).toEqual({ species: 'horse', breed: 'Kb', params: { bay: 57, coatcolorh: 68 } });
    expect(parseDescriptorKey(BEE)?.params).toEqual({ bodycolorh: 63, bodycolors: 1.06, scalelookup: -2 });
  });
  it('rejects anything else', () => {
    expect(parseDescriptorKey('hello')).toBeNull();
    expect(parseDescriptorKey('breed=Kb')).toBeNull();
    expect(parseDescriptorKey('breed=Kb;bay=x')).toBeNull();
  });
});

describe('readShareExtras', () => {
  it('drops malformed fields and cleans mutations', () => {
    expect(
      readShareExtras({
        appearance: { look: 'nope', status: 'confirmed' },
        mutations: ['35B4', 'bad', 7, '24G1', '35B4'],
        father: '  Dad ',
        mother: 'x'.repeat(101),
      }),
    ).toEqual({ mutations: ['24G1', '35B4'], father: 'Dad' });
  });
});

describe('mergeShareExtras', () => {
  const confirmed = { look: HORSE, status: 'confirmed' as const };
  const inferred = { look: BEE, status: 'inferred' as const };
  it('keeps a published confirmed look over a local inferred one', () => {
    expect(mergeShareExtras({ appearance: inferred }, { appearance: confirmed }).appearance).toBe(confirmed);
  });
  it('a local confirmed look replaces a published one', () => {
    expect(mergeShareExtras({ appearance: confirmed }, { appearance: inferred }).appearance).toBe(confirmed);
  });
  it('carries forward what is not known locally', () => {
    expect(mergeShareExtras({ father: 'A' }, { mutations: ['01A1'], mother: 'B', father: 'C' })).toEqual({
      father: 'A',
      mutations: ['01A1'],
      mother: 'B',
    });
  });
  it('sameShareExtras compares every field', () => {
    expect(sameShareExtras({ mutations: ['01A1'] }, { mutations: ['01A1'] })).toBe(true);
    expect(sameShareExtras({ mutations: [] }, {})).toBe(true);
    expect(sameShareExtras({ father: 'A' }, {})).toBe(false);
  });
});

describe('latestShareExtras', () => {
  it('takes each field from the newest entry carrying it', () => {
    expect(latestShareExtras([{ father: 'New' }, {}, { father: 'Old', mother: 'M' }])).toEqual({
      father: 'New',
      mother: 'M',
    });
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BEE_LOOK_KEYS,
  cleanLook,
  HORSE_LOOK_KEYS,
  latestShareExtras,
  mergeShareExtras,
  readShareExtras,
  sameShareExtras,
} from '#lib/utils/shareExtras.js';

describe('cleanLook', () => {
  const full = Object.fromEntries(HORSE_LOOK_KEYS.map((k) => [k, 1]));
  it('keeps known numeric parameters only', () => {
    expect(cleanLook({ species: 'horse', breed: 'Kb', status: 'confirmed', params: { ...full, wings: 1 } })).toEqual({
      species: 'horse',
      breed: 'Kb',
      status: 'confirmed',
      params: full,
    });
  });
  it('drops an incomplete look', () => {
    expect(
      cleanLook({ species: 'horse', breed: 'Kb', status: 'confirmed', params: { ...full, flaxen: '3' } }),
    ).toBeNull();
  });
  it('rejects a look without usable parameters, species or status', () => {
    expect(cleanLook({ species: 'horse', breed: 'Kb', status: 'confirmed', params: { wings: 1 } })).toBeNull();
    expect(cleanLook({ species: 'dragon', status: 'confirmed', params: { bay: 1 } })).toBeNull();
    expect(cleanLook({ species: 'beewasp', status: 'maybe', params: { bodycolorh: 1 } })).toBeNull();
    expect(cleanLook({ species: 'horse', status: 'confirmed', params: { bay: 1 } })).toBeNull();
  });
});

describe('look key lists match firestore.rules', () => {
  const rules = readFileSync('firestore.rules', 'utf8');
  it.each([
    ['isHorseLook', HORSE_LOOK_KEYS],
    ['isBeeLook', BEE_LOOK_KEYS],
  ])('%s', (fn, keys) => {
    const start = rules.indexOf(`function ${fn}(p)`);
    const body = rules.slice(start, rules.indexOf('    }', start));
    expect(body).toContain(`p.size() == ${keys.length}`);
    const list = body.slice(body.indexOf('hasAll([') + 8, body.indexOf('])'));
    expect(list.split(',').map((k) => k.trim().replace(/'/g, ''))).toEqual([...keys]);
    for (const k of keys) expect(body).toContain(`p.${k} is number`);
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
  const confirmed = { species: 'horse' as const, breed: 'Kb', status: 'confirmed' as const, params: { bay: 1 } };
  const inferred = { ...confirmed, status: 'inferred' as const, params: { bay: 2 } };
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

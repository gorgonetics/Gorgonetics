import { beforeEach, describe, expect, it } from 'vitest';
import { closeDatabase, getDb, initDatabase } from '#lib/services/database.js';
import { runMigrations } from '#lib/services/migrationService.js';
import { loadShareExtras, storeCommunityExtras } from '#lib/services/shareExtrasService.js';
import { HORSE_LOOK_KEYS } from '#lib/utils/shareExtras.js';

const HASH = 'a'.repeat(64);
const FULL = Object.fromEntries(HORSE_LOOK_KEYS.map((k) => [k, 5]));
const LOOK = { species: 'horse' as const, breed: 'Kb', status: 'confirmed' as const, params: FULL };

describe('shareExtrasService', () => {
  beforeEach(async () => {
    await closeDatabase();
    await initDatabase();
    await runMigrations();
  });

  it('stores a community entry and reads it back for sharing', async () => {
    await storeCommunityExtras(HASH, 'Kb F 36', {
      appearance: LOOK,
      mutations: ['31H1'],
      father: 'Dad',
      mother: 'Mum',
    });
    const looks = await getDb().select<{ source: string; params: string; descriptor_key: string }[]>(
      'SELECT * FROM appearance_observations WHERE content_hash = $hash',
      { hash: HASH },
    );
    expect(looks).toHaveLength(1);
    expect(looks[0].source).toBe('community');
    expect(JSON.parse(looks[0].params)).toEqual(FULL);
    expect(looks[0].descriptor_key.startsWith('breed=Kb;bay=5;coatcolorh=5;')).toBe(true);
    expect(await loadShareExtras(HASH)).toEqual({
      appearance: LOOK,
      mutations: ['31H1'],
      father: 'Dad',
      mother: 'Mum',
    });
  });

  it('does not overwrite what this app recorded itself', async () => {
    await storeCommunityExtras(HASH, 'P', { mutations: ['01A1'], father: 'Mine' });
    await storeCommunityExtras(HASH, 'P', { mutations: ['02B2'], father: 'Theirs' });
    const extras = await loadShareExtras(HASH);
    expect(extras.mutations).toEqual(['01A1']);
    expect(extras.father).toBe('Mine');
  });

  it('prefers a confirmed look over a newer inferred one', async () => {
    const db = getDb();
    const insert = (bay: number, status: string, viewed: string) =>
      db.execute(
        `INSERT INTO appearance_observations (content_hash, species, breed_code, params, descriptor_key, viewed_at, status, source, gap_ms, created_at)
         VALUES ($h, $sp, $b, $p, $k, $v, $st, $src, $g, $c)`,
        {
          h: HASH,
          sp: 'horse',
          b: 'Kb',
          p: JSON.stringify({ ...FULL, bay }),
          k: `breed=Kb;bay=${bay}`,
          v: viewed,
          st: status,
          src: 'manual',
          g: null,
          c: viewed,
        },
      );
    await insert(1, 'confirmed', '2026-12-01');
    await insert(2, 'inferred', '2026-12-10');
    expect((await loadShareExtras(HASH)).appearance).toEqual({
      species: 'horse',
      breed: 'Kb',
      status: 'confirmed',
      params: { ...FULL, bay: 1 },
    });
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import {
  deleteObservation,
  observationsFor,
  observedHashes,
  recordObservations,
} from '#lib/services/appearanceService.js';
import { closeDatabase, initDatabase } from '#lib/services/database.js';
import { runMigrations } from '#lib/services/migrationService.js';
import type { AppearanceObservation } from '#lib/utils/appearanceCapture.js';

function obs(hash: string, key: string, viewed: string): AppearanceObservation {
  return {
    content_hash: hash,
    species: 'horse',
    breed_code: 'Kb',
    params: { hashorn: 1 },
    descriptor_key: key,
    viewed_at: viewed,
    status: 'confirmed',
    source: 'manual',
    gap_ms: null,
  };
}

describe('appearance observations storage', () => {
  beforeEach(async () => {
    await closeDatabase();
    await initDatabase();
    await runMigrations();
  });

  it('stores each look once, lists a pet newest first, and removes one', async () => {
    const a = obs('h1', 'k1', '2026-12-12T20:00:00.000Z');
    const b = obs('h1', 'k2', '2026-12-12T20:05:00.000Z');
    expect(await recordObservations([a, b, a])).toBe(2);
    expect(await recordObservations([a])).toBe(0);
    await recordObservations([obs('h2', 'k3', '2026-12-12T20:01:00.000Z')]);

    const looks = await observationsFor('h1');
    expect(looks.map((o) => o.descriptor_key)).toEqual(['k2', 'k1']);
    expect(looks[0].params).toEqual({ hashorn: 1 });

    await deleteObservation(looks[0].id);
    expect((await observationsFor('h1')).map((o) => o.descriptor_key)).toEqual(['k1']);
    expect(await observedHashes()).toEqual(new Set(['h1', 'h2']));
  });

  it('confirms a look stored as inferred when the player confirms the same view', async () => {
    const inferred = { ...obs('h1', 'k1', '2026-12-12T20:00:00.000Z'), status: 'inferred' as const };
    expect(await recordObservations([inferred])).toBe(1);
    expect(await recordObservations([{ ...inferred, status: 'confirmed' }])).toBe(0);
    expect((await observationsFor('h1')).map((o) => o.status)).toEqual(['confirmed']);
    // An inferred copy never downgrades a confirmed look.
    await recordObservations([inferred]);
    expect((await observationsFor('h1')).map((o) => o.status)).toEqual(['confirmed']);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mutable test state shared between the hoisted mock factories and the cases.
const h = vi.hoisted(() => {
  function makeStore<T>(initial: T) {
    let value = initial;
    return {
      store: {
        subscribe(run: (v: T) => void) {
          run(value);
          return () => {};
        },
      },
      set(v: T) {
        value = v;
      },
    };
  }
  return {
    placeholder: false,
    settings: makeStore<Record<string, unknown>>({}),
    pets: makeStore<Array<Record<string, unknown>>>([]),
    selectCommunity: async (_sql?: string) => [] as Array<{ content_hash: string }>,
  };
});

vi.mock('#lib/firebase.js', () => ({
  get isPlaceholderConfig() {
    return h.placeholder;
  },
}));

vi.mock('#lib/stores/settings.js', () => ({
  settings: h.settings.store,
  settingsActions: { update: vi.fn(async () => {}) },
}));
vi.mock('#lib/stores/pets.js', () => ({ pets: h.pets.store }));
vi.mock('#lib/services/shareService.js', () => ({
  uploadPet: vi.fn(),
  uploadPets: vi.fn(),
  sanitizeTags: (tags: unknown) => (Array.isArray(tags) ? tags : []),
}));
vi.mock('#lib/services/database.js', () => ({ getDb: () => ({ select: h.selectCommunity }) }));
vi.mock('#lib/services/shareExtrasService.js', () => ({ loadShareExtras: vi.fn(async () => ({})) }));

import {
  AUTO_SHARE_ON_IMPORT,
  AUTO_SHARE_SYNCED,
  autoShareImportedPets,
  autoShareReadPet,
  summarizeAutoShare,
  sweepAutoShare,
} from '#lib/services/autoShare.js';
import { loadShareExtras } from '#lib/services/shareExtrasService.js';
import { uploadPet, uploadPets } from '#lib/services/shareService.js';
import { settingsActions } from '#lib/stores/settings.js';

const uploadPetsMock = vi.mocked(uploadPets);

function summary(over: Partial<Record<string, number>> = {}) {
  return { created: 0, alreadyShared: 0, skipped: 0, failed: 0, items: [], ...over } as never;
}

// Structured names (breed code + M/F + 7 attribute values; a BeeWasp's first
// word is ignored) parse into known-good attributes, so they clear the
// auto-share gate. Unstructured names are held back for a reviewed manual share.
const STRUCTURED_1 = { id: 1, name: 'Sb M 50 50 50 50 50 50 50', species: 'Horse', notes: 'private-1' };
const STRUCTURED_3 = { id: 3, name: 'Sb F 60 60 60 60 60 60 60', species: 'Horse', notes: 'private-3' };
const UNSTRUCTURED_2 = { id: 2, name: 'Just A Name', species: 'Horse', notes: '' };

describe('autoShareImportedPets', () => {
  beforeEach(() => {
    uploadPetsMock.mockReset();
    h.placeholder = false;
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true });
    h.pets.set([STRUCTURED_1, UNSTRUCTURED_2, STRUCTURED_3]);
  });

  it('shares gated (structured-name) imported pets with notes stripped', async () => {
    uploadPetsMock.mockResolvedValue(summary({ created: 2 }));
    const result = await autoShareImportedPets([1, 3]);

    expect(uploadPetsMock).toHaveBeenCalledTimes(1);
    // Both structured pets go, but notes are cleared (no per-pet review).
    expect(uploadPetsMock.mock.calls[0][0]).toEqual([
      { ...STRUCTURED_1, notes: '' },
      { ...STRUCTURED_3, notes: '' },
    ]);
    expect(result).toEqual(summary({ created: 2 }));
  });

  it('shares a structured BeeWasp', async () => {
    const bee = { id: 4, name: 'Bee F 60 60 60 60 60 60 60', species: 'BeeWasp', notes: '' };
    h.pets.set([bee, { id: 5, name: 'Buzzy', species: 'BeeWasp', notes: '' }]);
    uploadPetsMock.mockResolvedValue(summary({ created: 1 }));
    await autoShareImportedPets([4, 5]);
    expect(uploadPetsMock.mock.calls[0][0]).toEqual([bee]);
  });

  it('skips pets whose attributes are not known-good (unstructured name)', async () => {
    uploadPetsMock.mockResolvedValue(summary({ created: 1 }));
    const result = await autoShareImportedPets([1, 2]);

    expect(uploadPetsMock).toHaveBeenCalledTimes(1);
    // Only the structured pet 1 is published; the unstructured pet 2 is held back.
    expect(uploadPetsMock.mock.calls[0][0]).toEqual([{ ...STRUCTURED_1, notes: '' }]);
    expect(result).toEqual(summary({ created: 1 }));
  });

  it('returns null (no upload) when every requested pet fails the attribute gate', async () => {
    h.pets.set([UNSTRUCTURED_2, { id: 4, name: 'Buzz', species: 'BeeWasp', notes: '' }]);
    expect(await autoShareImportedPets([2, 4])).toBeNull();
    expect(uploadPetsMock).not.toHaveBeenCalled();
  });

  it('does nothing when the setting is off (default-safe)', async () => {
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: false });
    const result = await autoShareImportedPets([1, 2]);

    expect(uploadPetsMock).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('does nothing when the setting key is absent (unset = off)', async () => {
    h.settings.set({});
    expect(await autoShareImportedPets([1])).toBeNull();
    expect(uploadPetsMock).not.toHaveBeenCalled();
  });

  it('does not share when Firebase is not configured, even if enabled', async () => {
    h.placeholder = true;
    const result = await autoShareImportedPets([1, 2]);

    expect(uploadPetsMock).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it('returns null for an empty id list without touching the store', async () => {
    expect(await autoShareImportedPets([])).toBeNull();
    expect(uploadPetsMock).not.toHaveBeenCalled();
  });

  it('returns null when no imported id is present in the store', async () => {
    expect(await autoShareImportedPets([99])).toBeNull();
    expect(uploadPetsMock).not.toHaveBeenCalled();
  });

  it('swallows an unexpected uploadPets rejection (import must not fail)', async () => {
    uploadPetsMock.mockRejectedValue(new Error('network down'));
    expect(await autoShareImportedPets([1])).toBeNull();
  });
});

describe('summarizeAutoShare', () => {
  it('returns null when nothing notable happened', () => {
    expect(summarizeAutoShare(null)).toBeNull();
    expect(summarizeAutoShare(summary())).toBeNull();
  });

  it('summarizes created / already-shared / failed counts', () => {
    expect(summarizeAutoShare(summary({ created: 2, alreadyShared: 1, failed: 1 }))).toBe(
      '2 shared to community, 1 already shared, 1 failed to share',
    );
  });
});

describe('autoShareReadPet', () => {
  beforeEach(() => {
    uploadPetsMock.mockReset();
    vi.mocked(uploadPet).mockReset();
    h.placeholder = false;
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true });
    h.pets.set([STRUCTURED_1, UNSTRUCTURED_2]);
  });

  /** The options the read path hands to uploadPet for its one pet. */
  async function uploadOptions(petId: number) {
    uploadPetsMock.mockImplementation(async (list, opts) => {
      await opts?.upload?.(list[0] as never);
      return summary({ created: 1 });
    });
    await autoShareReadPet(petId);
    return vi.mocked(uploadPet).mock.calls[0][2];
  }

  it('shares a pet with a structured name like an import, first share included', async () => {
    expect(await uploadOptions(1)).toEqual({});
    expect(uploadPetsMock.mock.calls[0][0]).toEqual([{ ...STRUCTURED_1, notes: '' }]);
  });

  it('shares a plain-named pet whose attributes the read filled in, first share included', async () => {
    h.pets.set([{ ...UNSTRUCTURED_2, attributes_measured: true }]);
    expect(await uploadOptions(2)).toEqual({});
  });

  it('only corrects a pet without readings, keeping the published attributes', async () => {
    expect(await uploadOptions(2)).toEqual({ onlyIfShared: true, keepPublishedMetadata: true });
  });

  it('does nothing when the setting is off', async () => {
    h.settings.set({});
    expect(await autoShareReadPet(1)).toBeNull();
    expect(uploadPetsMock).not.toHaveBeenCalled();
  });

  it('runs reads one after another', async () => {
    let release: () => void = () => {};
    const order: string[] = [];
    uploadPetsMock
      .mockImplementationOnce(async () => {
        order.push('first start');
        await new Promise<void>((r) => {
          release = r;
        });
        order.push('first end');
        return summary();
      })
      .mockImplementationOnce(async () => {
        order.push('second start');
        return summary();
      });
    const first = autoShareReadPet(1);
    const second = autoShareReadPet(1);
    await vi.waitFor(() => expect(order).toEqual(['first start']));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first start', 'first end', 'second start']);
  });
});

describe('sweepAutoShare', () => {
  const A = { ...STRUCTURED_1, content_hash: 'hash-a', tags: [] };
  const B = { ...UNSTRUCTURED_2, content_hash: 'hash-b', tags: [], attributes_measured: true };
  const C = { id: 6, name: 'No Readings', species: 'Horse', notes: '', content_hash: 'hash-c', tags: [] };
  const updateMock = vi.mocked(settingsActions.update);

  /** Runs uploadPet for each listed pet, then reports `status` for all of them. */
  function uploadAll(status: 'created' | 'already-shared' | 'failed' = 'created') {
    uploadPetsMock.mockImplementation(async (list, opts) => {
      const items = [];
      for (const p of list) {
        await opts?.upload?.(p as never);
        items.push({
          petId: p.id,
          petName: p.name,
          status,
          ...(status === 'failed' ? {} : { contentHash: p.content_hash }),
        });
      }
      return summary({ items } as never);
    });
  }

  /** The fingerprints the last sweep stored. */
  function stored(): Record<string, string> {
    return updateMock.mock.calls.at(-1)?.[1] as Record<string, string>;
  }

  beforeEach(() => {
    uploadPetsMock.mockReset();
    vi.mocked(uploadPet).mockReset();
    updateMock.mockClear();
    vi.mocked(loadShareExtras).mockReset();
    vi.mocked(loadShareExtras).mockResolvedValue({});
    h.placeholder = false;
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true });
    h.pets.set([A, B, C]);
    h.selectCommunity = async () => [];
  });

  it('skips pets imported from the community catalogue', async () => {
    uploadAll();
    const queries: string[] = [];
    h.selectCommunity = async (sql?: string) => {
      queries.push(sql ?? '');
      return [{ content_hash: 'hash-b' }];
    };
    await sweepAutoShare();
    expect(queries[0]).toContain("LIKE 'community:%'");
    expect(uploadPetsMock.mock.calls[0][0].map((p) => p.id)).toEqual([1, 6]);
    expect(stored()).not.toHaveProperty('hash-b');
  });

  it('skips wild, demo and read-only pets', async () => {
    uploadAll();
    h.pets.set([
      A,
      { ...B, wild: true },
      { ...C, is_demo: true },
      { ...C, id: 7, content_hash: 'hash-d', readonly: true },
    ]);
    await sweepAutoShare();
    expect(uploadPetsMock.mock.calls[0][0].map((p) => p.id)).toEqual([1]);
  });

  it('checks every pet on the first sweep, each with the read-share options', async () => {
    uploadAll();
    await sweepAutoShare();
    expect(uploadPetsMock.mock.calls[0][0].map((p) => p.id)).toEqual([1, 2, 6]);
    expect(vi.mocked(uploadPet).mock.calls.map((c) => c[2])).toEqual([
      { extras: {} },
      { extras: {} },
      { onlyIfShared: true, keepPublishedMetadata: true, extras: {} },
    ]);
    expect(Object.keys(stored()).sort()).toEqual(['hash-a', 'hash-b', 'hash-c']);
  });

  it('skips pets unchanged since the last sweep and re-shares changed ones', async () => {
    uploadAll();
    await sweepAutoShare();
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true, [AUTO_SHARE_SYNCED]: stored() });
    uploadPetsMock.mockClear();

    expect(await sweepAutoShare()).toBeNull();
    expect(uploadPetsMock).not.toHaveBeenCalled();

    h.pets.set([{ ...A, intelligence: 70 }, B, C]);
    vi.mocked(loadShareExtras).mockImplementation(async (hash) =>
      hash === 'hash-c' ? { father: 'X', mother: 'Y' } : {},
    );
    await sweepAutoShare();
    expect(uploadPetsMock.mock.calls[0][0].map((p) => p.id)).toEqual([1, 6]);
  });

  it('keeps failed pets unrecorded so the next sweep retries them', async () => {
    uploadAll('failed');
    await sweepAutoShare();
    expect(stored()).toEqual({});
  });

  it('drops fingerprints of pets no longer in the collection', async () => {
    uploadAll();
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true, [AUTO_SHARE_SYNCED]: { gone: 'x' } });
    await sweepAutoShare();
    expect(stored()).not.toHaveProperty('gone');
  });

  it('strips notes from what it publishes', async () => {
    uploadAll();
    await sweepAutoShare();
    expect(uploadPetsMock.mock.calls[0][0].every((p) => p.notes === '')).toBe(true);
  });

  it('does nothing when auto-share is off', async () => {
    h.settings.set({});
    expect(await sweepAutoShare()).toBeNull();
    expect(uploadPetsMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('never rejects', async () => {
    uploadPetsMock.mockRejectedValue(new Error('boom'));
    expect(await sweepAutoShare()).toBeNull();
  });
});

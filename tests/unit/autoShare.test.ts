import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mutable test state shared between the hoisted mock factories and the cases.
const h = vi.hoisted(() => {
  function makeStore<T>(initial: T) {
    let value = initial;
    const subs = new Set<(v: T) => void>();
    return {
      store: {
        subscribe(run: (v: T) => void) {
          subs.add(run);
          run(value);
          return () => subs.delete(run);
        },
      },
      set(v: T) {
        value = v;
        for (const run of subs) run(v);
      },
      subscribers: () => subs.size,
    };
  }
  return {
    placeholder: false,
    settings: makeStore<Record<string, unknown>>({}),
    pets: makeStore<Array<Record<string, unknown>>>([]),
    /** Hashes the import ledger marks as community imports. */
    community: [] as string[],
    /** Stable-panel attributes by hash. */
    panels: {} as Record<string, Record<string, { value: number; capped?: boolean }>>,
    async select(sql: string, params?: { hash?: string }) {
      const hash = params?.hash;
      if (sql.includes('imported_files')) {
        return this.community.filter((c) => hash === undefined || c === hash).map((c) => ({ content_hash: c }));
      }
      if (sql.includes('stable_panel_reads')) {
        const attrs = hash ? this.panels[hash] : undefined;
        return attrs ? [{ attributes: JSON.stringify(attrs) }] : [];
      }
      throw new Error(`unexpected query: ${sql}`);
    },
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
  COMMUNITY_TAG: 'community',
  sanitizeTags: (tags: unknown) => (Array.isArray(tags) ? tags : []),
}));
vi.mock('#lib/services/database.js', () => ({
  getDb: () => ({ select: (sql: string, params?: { hash?: string }) => h.select(sql, params) }),
}));
vi.mock('#lib/services/shareExtrasService.js', () => ({ loadShareExtras: vi.fn(async () => ({})) }));

import {
  AUTO_SHARE_ON_IMPORT,
  AUTO_SHARE_SYNCED,
  autoShareChangedPets,
  autoShareImportedPets,
  autoShareReadPet,
  setSweepDelayForTests,
  summarizeAutoShare,
  sweepAutoShare,
  sweepAutoShareWhenPetsLoad,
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

const ALL_70 = Object.fromEntries(
  ['intelligence', 'toughness', 'friendliness', 'ruggedness', 'enthusiasm', 'virility', 'ferocity', 'temperament'].map(
    (k) => [k, 70],
  ),
);
/** A stable-panel read that agrees with ALL_70. */
const PANEL_70 = Object.fromEntries(Object.keys(ALL_70).map((k) => [k, { value: 70 }]));

function resetDb() {
  h.community = [];
  h.panels = {};
}

describe('autoShareReadPet', () => {
  beforeEach(() => {
    uploadPetsMock.mockReset();
    vi.mocked(uploadPet).mockReset();
    resetDb();
    h.placeholder = false;
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true });
    h.pets.set([
      { ...STRUCTURED_1, content_hash: 'hash-1', tags: [] },
      { ...UNSTRUCTURED_2, content_hash: 'hash-2', tags: [] },
    ]);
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
    expect(uploadPetsMock.mock.calls[0][0]).toEqual([{ ...STRUCTURED_1, content_hash: 'hash-1', tags: [], notes: '' }]);
  });

  it('shares a plain-named pet whose attributes the stable panel read, first share included', async () => {
    h.pets.set([{ ...UNSTRUCTURED_2, ...ALL_70, content_hash: 'hash-2', tags: [], attributes_measured: true }]);
    h.panels['hash-2'] = PANEL_70;
    expect(await uploadOptions(2)).toEqual({});
  });

  it('only corrects a pet with one hand-typed attribute and no panel read', async () => {
    h.pets.set([{ ...UNSTRUCTURED_2, intelligence: 80, content_hash: 'hash-2', tags: [], attributes_measured: true }]);
    expect(await uploadOptions(2)).toEqual({ onlyIfShared: true, keepPublishedMetadata: true });
  });

  it('only corrects a pet whose stored attributes disagree with the panel', async () => {
    h.pets.set([{ ...UNSTRUCTURED_2, ...ALL_70, intelligence: 60, content_hash: 'hash-2', tags: [] }]);
    h.panels['hash-2'] = PANEL_70;
    expect(await uploadOptions(2)).toEqual({ onlyIfShared: true, keepPublishedMetadata: true });
  });

  it("only corrects a pet whose panel read missed one of its species' attributes", async () => {
    h.pets.set([{ ...UNSTRUCTURED_2, ...ALL_70, content_hash: 'hash-2', tags: [] }]);
    const { virility: _missed, ...partial } = PANEL_70;
    h.panels['hash-2'] = partial;
    expect(await uploadOptions(2)).toEqual({ onlyIfShared: true, keepPublishedMetadata: true });
  });

  it('ignores the attribute a species does not have (no ferocity on a horse panel)', async () => {
    h.pets.set([{ ...UNSTRUCTURED_2, ...ALL_70, content_hash: 'hash-2', tags: [] }]);
    const { ferocity: _none, ...horsePanel } = PANEL_70;
    h.panels['hash-2'] = horsePanel;
    expect(await uploadOptions(2)).toEqual({});
  });

  it('accepts a capped "100+" panel value for a stored 100 or more', async () => {
    h.pets.set([{ ...UNSTRUCTURED_2, ...ALL_70, intelligence: 104, content_hash: 'hash-2', tags: [] }]);
    h.panels['hash-2'] = { ...PANEL_70, intelligence: { value: 100, capped: true } };
    expect(await uploadOptions(2)).toEqual({});
  });

  it('only corrects a pet without readings, keeping the published attributes', async () => {
    expect(await uploadOptions(2)).toEqual({ onlyIfShared: true, keepPublishedMetadata: true });
  });

  it("only corrects a community pet, even with a structured name, keeping the owner's name (ledger or tag)", async () => {
    const community = { onlyIfShared: true, keepPublishedMetadata: true, keepPublishedNames: true };
    h.community = ['hash-1'];
    expect(await uploadOptions(1)).toEqual(community);
    vi.mocked(uploadPet).mockReset();
    resetDb();
    h.pets.set([{ ...STRUCTURED_1, content_hash: 'hash-1', tags: ['community'] }]);
    expect(await uploadOptions(1)).toEqual(community);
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
  const B = { ...UNSTRUCTURED_2, ...ALL_70, content_hash: 'hash-b', tags: [], attributes_measured: true };
  const C = { id: 6, name: 'No Readings', species: 'Horse', notes: '', content_hash: 'hash-c', tags: [] };
  const updateMock = vi.mocked(settingsActions.update);

  /** Each uploadPets call runs uploadPet for its pet and reports `status`. */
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

  /** Ids of the pets the sweep uploaded, in order. */
  function uploaded(): number[] {
    return uploadPetsMock.mock.calls.flatMap((c) => c[0].map((p) => p.id));
  }

  /** The fingerprints the last sweep stored. */
  function stored(): Record<string, string> {
    return updateMock.mock.calls.at(-1)?.[1] as Record<string, string>;
  }

  beforeEach(() => {
    setSweepDelayForTests(0);
    uploadPetsMock.mockReset();
    vi.mocked(uploadPet).mockReset();
    updateMock.mockClear();
    vi.mocked(loadShareExtras).mockReset();
    vi.mocked(loadShareExtras).mockResolvedValue({});
    resetDb();
    h.panels['hash-b'] = PANEL_70;
    h.placeholder = false;
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true });
    h.pets.set([A, B, C]);
  });

  it('checks every pet on the first sweep, each with the read-share options', async () => {
    uploadAll();
    await sweepAutoShare();
    expect(uploaded()).toEqual([1, 2, 6]);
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
    expect(uploaded()).toEqual([1, 6]);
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
    expect(uploadPetsMock.mock.calls.every((c) => c[0].every((p) => p.notes === ''))).toBe(true);
  });

  it('skips pets the import ledger marks as from the community catalogue', async () => {
    uploadAll();
    h.community = ['hash-b'];
    await sweepAutoShare();
    expect(uploaded()).toEqual([1, 6]);
    expect(stored()).not.toHaveProperty('hash-b');
  });

  it('skips pets with the community tag when the ledger lost the mark', async () => {
    uploadAll();
    h.pets.set([A, { ...B, tags: ['community'] }, C]);
    await sweepAutoShare();
    expect(uploaded()).toEqual([1, 6]);
  });

  it('skips wild pets', async () => {
    uploadAll();
    h.pets.set([A, { ...B, wild: true }]);
    await sweepAutoShare();
    expect(uploaded()).toEqual([1]);
  });

  it('only corrects a pet with one hand-typed attribute', async () => {
    uploadAll();
    h.pets.set([{ ...C, intelligence: 80, attributes_measured: true }]);
    await sweepAutoShare();
    expect(vi.mocked(uploadPet).mock.calls[0][2]).toEqual({
      onlyIfShared: true,
      keepPublishedMetadata: true,
      extras: {},
    });
  });

  it('uploads each pet as it is when its turn comes, and stores that fingerprint', async () => {
    const seen: Array<Record<string, unknown>> = [];
    uploadPetsMock.mockImplementation(async (list) => {
      seen.push(list[0] as never);
      // While pet 1 uploads, the player edits pet 6 and deletes pet 2.
      if (list[0].id === 1) h.pets.set([A, { ...C, intelligence: 33 }]);
      return summary({
        items: [{ petId: list[0].id, petName: '', status: 'created', contentHash: list[0].content_hash }],
      } as never);
    });
    await sweepAutoShare();
    expect(seen.map((p) => p.id)).toEqual([1, 6]);
    expect(seen[1].intelligence).toBe(33);

    // The stored fingerprint is the edited one: nothing is due next time.
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true, [AUTO_SHARE_SYNCED]: stored() });
    uploadPetsMock.mockClear();
    await sweepAutoShare();
    expect(uploadPetsMock).not.toHaveBeenCalled();
  });

  it('stops before the next pet when auto-share is turned off', async () => {
    uploadPetsMock.mockImplementation(async (list) => {
      h.settings.set({});
      return summary({
        items: [{ petId: list[0].id, petName: '', status: 'created', contentHash: list[0].content_hash }],
      } as never);
    });
    await sweepAutoShare();
    expect(uploaded()).toEqual([1]);
  });

  it('passes a cancel check that follows the setting', async () => {
    uploadAll();
    await sweepAutoShare();
    const shouldCancel = uploadPetsMock.mock.calls[0][1]?.shouldCancel;
    expect(shouldCancel?.()).toBe(false);
    h.settings.set({});
    expect(shouldCancel?.()).toBe(true);
  });

  it('lets a read share run between swept pets', async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    uploadPetsMock.mockImplementation(async (list, opts) => {
      const id = list[0].id;
      const tag = opts?.shouldCancel ? `sweep ${id}` : `read ${id}`;
      order.push(tag);
      if (tag === 'sweep 1') {
        await new Promise<void>((r) => {
          release = r;
        });
      }
      return summary({
        items: [{ petId: id, petName: '', status: 'created', contentHash: list[0].content_hash }],
      } as never);
    });
    const sweep = sweepAutoShare();
    await vi.waitFor(() => expect(order).toEqual(['sweep 1']));
    const read = autoShareReadPet(6);
    release();
    await Promise.all([sweep, read]);
    expect(order.indexOf('read 6')).toBeLessThan(order.lastIndexOf('sweep 6'));
    expect(order.indexOf('read 6')).toBeGreaterThan(order.indexOf('sweep 1'));
  });

  it('runs one sweep at a time', async () => {
    uploadAll();
    const first = sweepAutoShare();
    expect(sweepAutoShare()).toBe(first);
    await first;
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

  describe('autoShareChangedPets', () => {
    it('re-shares an edited pet now and records only its fingerprint', async () => {
      uploadAll();
      h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true, [AUTO_SHARE_SYNCED]: { 'hash-b': 'kept' } });
      await autoShareChangedPets([1]);
      expect(uploaded()).toEqual([1]);
      expect(vi.mocked(uploadPet).mock.calls[0][2]).toEqual({ extras: {} });
      expect(Object.keys(stored()).sort()).toEqual(['hash-a', 'hash-b']);
      expect(stored()['hash-b']).toBe('kept');
    });

    it('re-shares after a rename or breed change, and skips an unchanged pet', async () => {
      uploadAll();
      await autoShareChangedPets([1]);
      h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true, [AUTO_SHARE_SYNCED]: stored() });
      uploadPetsMock.mockClear();

      await autoShareChangedPets([1]);
      expect(uploadPetsMock).not.toHaveBeenCalled();

      h.pets.set([{ ...A, name: 'Sb M 50 50 50 50 50 50 51' }, B, C]);
      await autoShareChangedPets([1]);
      h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true, [AUTO_SHARE_SYNCED]: stored() });
      h.pets.set([{ ...A, name: 'Sb M 50 50 50 50 50 50 51', breed: 'Kurbone' }, B, C]);
      await autoShareChangedPets([1]);
      expect(uploaded()).toEqual([1, 1]);
    });

    it('publishes a hand edit to a plain-named pet as a reviewed correction', async () => {
      uploadAll();
      await autoShareChangedPets([6]);
      expect(vi.mocked(uploadPet).mock.calls[0][2]).toEqual({ onlyIfShared: true, extras: {} });
    });

    it('skips community and wild pets', async () => {
      uploadAll();
      h.community = ['hash-a'];
      h.pets.set([A, { ...C, wild: true }]);
      await autoShareChangedPets([1, 6]);
      expect(uploadPetsMock).not.toHaveBeenCalled();
    });

    it('does nothing when auto-share is off', async () => {
      uploadAll();
      h.settings.set({});
      await autoShareChangedPets([1]);
      expect(uploadPetsMock).not.toHaveBeenCalled();
    });

    it('never rejects', async () => {
      uploadPetsMock.mockRejectedValue(new Error('boom'));
      await expect(autoShareChangedPets([1])).resolves.toBeUndefined();
    });
  });
});

describe('sweepAutoShareWhenPetsLoad', () => {
  beforeEach(() => {
    setSweepDelayForTests(0);
    uploadPetsMock.mockReset();
    resetDb();
    h.settings.set({ [AUTO_SHARE_ON_IMPORT]: true });
  });

  it('waits for a non-empty pet list, then sweeps once', async () => {
    uploadPetsMock.mockResolvedValue(summary());
    h.pets.set([]);
    sweepAutoShareWhenPetsLoad();
    await Promise.resolve();
    expect(uploadPetsMock).not.toHaveBeenCalled();

    h.pets.set([{ ...STRUCTURED_1, content_hash: 'hash-1', tags: [] }]);
    await vi.waitFor(() => expect(uploadPetsMock).toHaveBeenCalledTimes(1));
    h.pets.set([{ ...STRUCTURED_1, content_hash: 'hash-1', tags: [] }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(uploadPetsMock).toHaveBeenCalledTimes(1);
  });
});

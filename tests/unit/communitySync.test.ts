import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  let value: unknown[] = [];
  const subs = new Set<(v: typeof value) => void>();
  return {
    placeholder: false,
    community: [] as string[],
    settings: {} as Record<string, unknown>,
    pets: {
      store: {
        subscribe(run: (v: typeof value) => void) {
          subs.add(run);
          run(value);
          return () => subs.delete(run);
        },
      },
      set(v: typeof value) {
        value = v;
        for (const run of subs) run(v);
      },
    },
  };
});

vi.mock('#lib/firebase.js', () => ({
  get isPlaceholderConfig() {
    return h.placeholder;
  },
}));
vi.mock('#lib/stores/pets.js', () => ({ pets: h.pets.store, appState: { loadPets: vi.fn(async () => {}) } }));
vi.mock('#lib/stores/settings.js', () => ({
  settings: {
    subscribe(run: (v: Record<string, unknown>) => void) {
      run(h.settings);
      return () => {};
    },
  },
  settingsActions: {
    update: vi.fn(async (key: string, value: unknown) => {
      h.settings[key] = value;
    }),
  },
}));
vi.mock('#lib/services/petService.js', () => ({ updatePet: vi.fn(async () => true) }));
vi.mock('#lib/services/shareService.js', () => ({ listPets: vi.fn() }));
vi.mock('#lib/services/autoShare.js', () => ({
  communityLedger: async () => new Set(h.community),
  fromCommunity: (pet: { content_hash: string; tags?: string[] }, ledger: Set<string>) =>
    ledger.has(pet.content_hash) || (pet.tags ?? []).includes('community'),
}));

import {
  COMMUNITY_SYNCED_AT,
  communityUpdates,
  syncCommunityPets,
  syncCommunityPetsWhenPetsLoad,
} from '#lib/services/communitySync.js';
import { updatePet } from '#lib/services/petService.js';
import { listPets } from '#lib/services/shareService.js';
import { appState } from '#lib/stores/pets.js';
import { Gender, type Pet, type SharedPet } from '#lib/types/index.js';

const ATTRS = {
  intelligence: 60,
  toughness: 60,
  friendliness: 60,
  ruggedness: 60,
  enthusiasm: 60,
  virility: 60,
  ferocity: 60,
  temperament: 60,
};

function local(over: Partial<Pet> = {}): Pet {
  return {
    id: 1,
    name: 'Thunderr',
    breed: '',
    gender: Gender.MALE,
    content_hash: 'hash-1',
    tags: ['community'],
    ...Object.fromEntries(Object.keys(ATTRS).map((k) => [k, 50])),
    ...over,
  } as unknown as Pet;
}

function shared(over: Partial<SharedPet> = {}): SharedPet {
  return {
    contentHash: 'hash-1',
    name: 'Thunder',
    breed: 'Kurbone',
    gender: Gender.MALE,
    attributes: ATTRS,
    tags: [],
    ...over,
  } as unknown as SharedPet;
}

describe('communityUpdates', () => {
  it("takes the catalogue's name, breed and attributes", () => {
    expect(communityUpdates(local(), shared())).toEqual({
      name: 'Thunder',
      breed: 'Kurbone',
      attributes: ATTRS,
      attributes_measured: true,
    });
  });

  it('is null when the copy already matches, and ignores blank catalogue values', () => {
    expect(communityUpdates(local({ name: 'Thunder', breed: 'Kurbone', ...ATTRS }), shared())).toBeNull();
    expect(communityUpdates(local({ breed: 'Kurbone', ...ATTRS }), shared({ name: '', breed: '' }))).toBeNull();
    expect(
      communityUpdates(local({ name: 'Thunder', breed: 'Kurbone' }), shared({ attributes: undefined })),
    ).toBeNull();
  });
});

describe('syncCommunityPets', () => {
  beforeEach(() => {
    vi.mocked(updatePet).mockClear();
    vi.mocked(listPets).mockReset();
    vi.mocked(appState.loadPets).mockClear();
    h.placeholder = false;
    h.community = [];
    for (const k of Object.keys(h.settings)) delete h.settings[k];
  });

  it('updates only Community pets that differ, from a catalogue it is given', async () => {
    h.community = ['hash-3'];
    h.pets.set([
      local(),
      local({ id: 2, content_hash: 'hash-2', tags: [] }),
      local({ id: 3, content_hash: 'hash-3', tags: [], name: 'Thunder', breed: 'Kurbone', ...ATTRS }),
      local({ id: 4, content_hash: 'hash-4', wild: true }),
    ]);
    const catalogue = new Map(['hash-1', 'hash-2', 'hash-3', 'hash-4'].map((h) => [h, shared({ contentHash: h })]));
    expect(await syncCommunityPets(catalogue)).toBe(1);
    expect(vi.mocked(updatePet).mock.calls.map((c) => c[0])).toEqual([1]);
    expect(appState.loadPets).toHaveBeenCalledTimes(1);
    expect(listPets).not.toHaveBeenCalled();
    expect(typeof h.settings[COMMUNITY_SYNCED_AT]).toBe('number');
  });

  it('reads the whole catalogue when not given one, resolving corrections', async () => {
    h.pets.set([local()]);
    vi.mocked(listPets)
      .mockResolvedValueOnce({
        pets: [shared({ isCorrection: true, appVersion: '0.13.3' } as Partial<SharedPet>)],
        cursor: 'c',
      })
      .mockResolvedValueOnce({
        pets: [shared({ name: 'Thunderr', breed: '', isCorrection: false } as Partial<SharedPet>)],
        cursor: 'd',
      })
      .mockResolvedValueOnce({ pets: [], cursor: null });
    expect(await syncCommunityPets()).toBe(1);
    expect(vi.mocked(updatePet).mock.calls[0][1]).toMatchObject({ name: 'Thunder', breed: 'Kurbone' });
  });

  it('does not read the catalogue when there are no Community pets', async () => {
    h.pets.set([local({ tags: [] })]);
    expect(await syncCommunityPets()).toBe(0);
    expect(listPets).not.toHaveBeenCalled();
  });

  it('never rejects', async () => {
    h.pets.set([local()]);
    vi.mocked(listPets).mockRejectedValue(new Error('offline'));
    expect(await syncCommunityPets()).toBe(0);
  });

  it('syncs at startup only when the last sync is over a day old', async () => {
    h.pets.set([local()]);
    h.settings[COMMUNITY_SYNCED_AT] = Date.now();
    syncCommunityPetsWhenPetsLoad();
    await new Promise((r) => setTimeout(r, 0));
    expect(listPets).not.toHaveBeenCalled();

    h.settings[COMMUNITY_SYNCED_AT] = Date.now() - 25 * 60 * 60 * 1000;
    vi.mocked(listPets).mockResolvedValue({ pets: [], cursor: null });
    syncCommunityPetsWhenPetsLoad();
    await vi.waitFor(() => expect(listPets).toHaveBeenCalled());
  });
});

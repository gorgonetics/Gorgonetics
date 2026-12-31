import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { get } from 'svelte/store';
import { afterEach, describe, expect, it, vi } from 'vitest';
import StableOverWarning from '#lib/components/shared/StableOverWarning.svelte';
import StableSpaceLine from '#lib/components/shared/StableSpaceLine.svelte';
import { getMyPetsFilters, myPetsView } from '#lib/stores/mypets.svelte.js';
import { activeTab, pets } from '#lib/stores/pets.js';
import { settings } from '#lib/stores/settings.js';
import type { Pet } from '#lib/types/index.js';
import { filterPets } from '#lib/utils/petFilter.js';
import { parseStableSize, releasesNeeded, stableSpace } from '#lib/utils/stableSpace.js';

vi.mock('#lib/services/settingsService.js', async (original) => ({
  ...(await original<typeof import('#lib/services/settingsService.js')>()),
  setSetting: vi.fn(async () => {}),
}));

const stable = (count: number, away = 0) =>
  Array.from({ length: count + away }, (_, id) => ({
    id,
    // One stable for all species.
    species: id % 2 ? 'Horse' : 'BeeWasp',
    stabled: id < count,
  })) as unknown as Pet[];

describe('stableSpace', () => {
  it('is not known until the size is', () => {
    expect(stableSpace(null, stable(3))).toBeNull();
    for (const bad of [null, undefined, '', 0, -2, 2.5, 'x']) expect(parseStableSize(bad)).toBeNull();
    expect(parseStableSize('29')).toBe(29);
  });

  it('counts the stabled pets of all species, and no others', () => {
    expect(stableSpace(29, stable(24, 6))).toEqual({ size: 29, used: 24, free: 5, over: 0 });
  });

  it('is never below 0 when more pets are stabled than fit', () => {
    expect(stableSpace(20, stable(24))).toEqual({ size: 20, used: 24, free: 0, over: 4 });
  });

  it('asks for the releases that make the new pets fit', () => {
    const need = (size: number, arrivals: number) => {
      const space = stableSpace(size, stable(24));
      return space && releasesNeeded(space, arrivals);
    };
    expect([need(29, 2), need(29, 6), need(24, 2), need(20, 2), need(20, 0)]).toEqual([0, 1, 2, 6, 4]);
  });
});

describe('StableSpaceLine', () => {
  afterEach(() => {
    cleanup();
    settings.set({});
    pets.set([]);
  });
  const line = () => (screen.getByTestId('stable-space').textContent ?? '').replace(/\s+/g, ' ').trim();
  const input = () => screen.getByTestId('stable-size') as HTMLInputElement;

  it('asks for the size, then shows the free spaces and edits it in place', async () => {
    pets.set(stable(24));
    render(StableSpaceLine);
    expect(line()).toContain('Set your stable size');
    expect(input().value).toBe('');
    await fireEvent.change(input(), { target: { value: '29' } });
    expect(line()).toBe('5 of stable spaces free (24 stabled, all species).');
    expect(input().value).toBe('29');
    await fireEvent.change(input(), { target: { value: '20' } });
    // Too many pets: the warning takes the place of the line, with the size still editable.
    expect(screen.queryByTestId('stable-space')).toBeNull();
    expect(screen.getByTestId('stable-over').textContent).toContain('4 too many');
    await fireEvent.change(input(), { target: { value: '0' } });
    expect(input().value).toBe('20');
    await fireEvent.change(input(), { target: { value: '' } });
    expect(get(settings)['stable.size']).toBeNull();
  });

  it('warns only when more pets are marked stabled than the size', () => {
    pets.set(stable(24, 6));
    render(StableOverWarning);
    const warning = () => screen.queryByTestId('stable-over')?.textContent?.replace(/\s+/g, ' ') ?? null;
    expect(warning()).toBeNull();
    for (const [size, tooMany] of [
      [25, null],
      [24, null],
      [23, 1],
      [20, 4],
    ] as const) {
      settings.set({ 'stable.size': size });
      flushSync();
      if (tooMany === null) expect(warning()).toBeNull();
      else expect(warning()).toContain(`24 pets are marked stabled, but your stable size is : ${tooMany} too many`);
    }
  });

  it('shows every stabled pet in My Pets, whatever was filtered before', async () => {
    const all = stable(24, 6);
    pets.set(all);
    settings.set({ 'stable.size': 20 });
    activeTab.set('capture');
    Object.assign(myPetsView, { search: 'x', species: 'horse', breed: 'b', gender: 'Male', starredOnly: true });
    Object.assign(myPetsView, { petQualityOnly: true, wildOnly: true, tags: ['t'] });
    const onShow = vi.fn();
    render(StableOverWarning, { onShow });
    await fireEvent.click(screen.getByTestId('stable-over-show'));
    expect(get(activeTab)).toBe('mypets');
    expect(filterPets(all, getMyPetsFilters())).toHaveLength(24);
    expect(onShow).toHaveBeenCalledOnce();
    myPetsView.stabledOnly = false;
  });
});

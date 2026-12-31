import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import BreedingGuide from '#lib/components/breeding/BreedingGuide.svelte';
import FreeSlotsDialog from '#lib/components/mypets/FreeSlotsDialog.svelte';
import { closeDatabase, getDb, initDatabase } from '#lib/services/database.js';
import * as geneService from '#lib/services/geneService.js';
import { runMigrations } from '#lib/services/migrationService.js';
import * as petService from '#lib/services/petService.js';
import { getDefaultSettings } from '#lib/services/settingsService.js';
import { attributeMagnitudesFor } from '#lib/services/studyService.js';
import { createTargetGenome, setActiveTargetGenome } from '#lib/services/targetGenomeService.js';
import { pets as petStore } from '#lib/stores/pets.js';
import { settings } from '#lib/stores/settings.js';
import { Gender, GeneType, type Pet } from '#lib/types/index.js';

/**
 * The free-up-slots dialog.
 *
 * The contract worth protecting here is not the layout — it is that the
 * dialog never lets a player act on a set the arithmetic does not support.
 * Leave-one-out scores are not additive, so the list is an ordered sequence
 * and its total only holds if released in order.
 */

function genome(name: string, alleles: string) {
  return `[Overview]
Format=1.0
Character=Tester
Entity=${name}
Genome=BeeWasp

[Genes]
1=${alleles}
`;
}

async function upload(name: string, gender: Gender, alleles: string): Promise<Pet> {
  const r = await petService.uploadPet(genome(name, alleles), { name, gender });
  expect(r.status).toBe('success');
  return (await petService.getPet(r.pet_id as number)) as Pet;
}

/** `01A1`: recessive positive, dominant negative — the chromosome-01 shape. */
async function seedGenes() {
  await geneService.upsertGene('beewasp', '01', '01A1', {
    effectDominant: 'Toughness-',
    effectRecessive: 'Intelligence+',
  });
  geneService.clearGeneEffectsCache('beewasp');
}

/**
 * One irreplaceable founder plus six interchangeable animals, fully revealed
 * unless `hidden` names the ones studied too shallowly to show every gene.
 */
async function stable(hidden: readonly string[] = []): Promise<Pet[]> {
  await seedGenes();
  const rest = (name: string) => (hidden.includes(name) ? '??' : 'DD');
  return [
    await upload('Founder', Gender.FEMALE, `R${rest('Founder')}`),
    await upload('Dup1', Gender.MALE, `D${rest('Dup1')}`),
    await upload('Dup2', Gender.MALE, `D${rest('Dup2')}`),
    await upload('Dup3', Gender.FEMALE, `D${rest('Dup3')}`),
    await upload('Dup4', Gender.FEMALE, `D${rest('Dup4')}`),
    await upload('Dup5', Gender.MALE, `D${rest('Dup5')}`),
    await upload('Dup6', Gender.MALE, `D${rest('Dup6')}`),
  ];
}

beforeEach(async () => {
  await closeDatabase();
  await initDatabase();
  await runMigrations();
  geneService.clearGeneEffectsCache();
});

afterEach(() => {
  cleanup();
  settings.set(getDefaultSettings());
  petStore.set([]);
});

const noop = async () => {};
const items = (c: HTMLElement) =>
  [...c.querySelectorAll('[data-testid="free-slots-list"] li')].map((li) =>
    li.textContent?.replace(/\s+/g, ' ').trim(),
  );

describe('FreeSlotsDialog', () => {
  it('recommends the redundant animals and never the founder', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    const listed = items(container).join(' ');
    expect(listed).not.toContain('Founder');
    expect(listed).toContain('Dup');
  });

  it('says plainly when the release costs nothing', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-verdict"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="free-slots-verdict"]')?.textContent).toContain('nothing');
  });

  it('numbers the releases, because the order is what makes the total honest', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(1));
    const steps = [...container.querySelectorAll('[data-testid="free-slots-list"] .step')].map((s) =>
      s.textContent?.trim(),
    );
    expect(steps).toEqual(steps.map((_, i) => String(i + 1)));
  });

  it('releases exactly the listed ids, in the listed order', async () => {
    const pets = await stable();
    let released: number[] = [];
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: async (ids) => {
        released = ids;
      },
      onClose: noop,
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    const listedNames = items(container).map((t) => (t as string).replace(/^\d+\s+/, '').split(' ')[0]);
    await fireEvent.click(container.querySelector('[data-testid="free-slots-confirm"]') as HTMLElement);
    await waitFor(() => expect(released.length).toBe(listedNames.length));
    const byId = new Map(pets.map((p) => [p.id, p.name]));
    expect(released.map((id) => byId.get(id))).toEqual(listedNames);
  });

  it('clamps an over-large target to what the floor allows', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    const input = container.querySelector('[data-testid="free-slots-count"]') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: '99' } });
    // 7 animals, floor of 3 → at most 4 releases, and asking for more is
    // clamped rather than reported as a shortfall.
    await waitFor(() => expect(items(container).length).toBe(pets.length - 3));
    expect(container.querySelector('[data-testid="free-slots-shortfall"]')).toBeNull();
  });

  it('never reports nothing-releasable because the target was zero or blank', async () => {
    // `min="1"` on the input is advisory: `bind:value` hands over 0 for a
    // typed zero and null for a cleared field. Either would make the walk
    // return an empty list, which the UI would misreport as "every animal
    // holds something no other one does".
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    const input = container.querySelector('[data-testid="free-slots-count"]') as HTMLInputElement;
    for (const value of ['0', '', '-4']) {
      await fireEvent.input(input, { target: { value } });
      await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
      expect(container.querySelector('[data-testid="free-slots-none"]')).toBeNull();
    }
  });

  it('surfaces a failed release instead of closing on a lie', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: async () => {
        throw new Error('db down');
      },
      onClose: noop,
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    await fireEvent.click(container.querySelector('[data-testid="free-slots-confirm"]') as HTMLElement);
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-release-error"]')).toBeTruthy());
  });

  it('nudges the player to star the animal they ride', async () => {
    // The score has no view on riding, so the exemption has to be declared.
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-nopins"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="free-slots-nopins"]')?.textContent).toContain('Star');
  });

  it('excludes a starred animal from the recommendation', async () => {
    const pets = await stable();
    // Star a redundant animal — it would otherwise be released.
    await petService.updatePet(pets[1].id, { starred: true });
    const starred = (await petService.getPet(pets[1].id)) as Pet;
    const withStar = pets.map((p) => (p.id === starred.id ? starred : p));

    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets: withStar,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-pinned"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="free-slots-pinned"]')?.textContent).toContain('Dup1');
    expect(items(container).join(' ')).not.toContain('Dup1 ');
  });

  it('blames the exclusions, not the genetics, when nothing can be suggested', async () => {
    const pets = await stable();
    for (const p of pets) await petService.updatePet(p.id, { starred: true });
    const starred = await Promise.all(pets.map(async (p) => (await petService.getPet(p.id)) as Pet));
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets: starred,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-none"]')).toBeTruthy());
    const text = container.querySelector('[data-testid="free-slots-none"]')?.textContent ?? '';
    expect(text).toContain('starred');
    expect(text).not.toContain('no other one does');
  });

  it('says how many of each sex are left and the pairs they can form', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-after"]')).toBeTruthy());
    const text = container.querySelector('[data-testid="free-slots-after"]')?.textContent?.replace(/\s+/g, ' ') ?? '';
    expect(text).toMatch(/\d+ males?, \d+ females?/);
    expect(text).toContain('pair');
  });

  it('keeps the best animal by default and lets the player opt out', async () => {
    // The founder expresses the only positive, so it is the stable's best.
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-best"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="free-slots-best"]')?.textContent).toContain('Founder');

    await fireEvent.click(container.querySelector('[data-testid="free-slots-protect"]') as HTMLInputElement);
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-best"]')).toBeNull());
    // Still never released: the founder is irreplaceable on the score too.
    expect(items(container).join(' ')).not.toContain('Founder');
  });

  it('offers a clean-the-line release mode', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    const select = container.querySelector('[data-testid="free-slots-mode"]') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['potential', 'clean']);
    await fireEvent.change(select, { target: { value: 'clean' } });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
  });

  it('states that only attribute-bearing alleles are priced', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-scope"]')).toBeTruthy());
    expect(container.querySelector('[data-testid="free-slots-scope"]')?.textContent).toContain('selector');
  });

  it('does not claim everything is excluded when a starred pet also lacks a genome', async () => {
    // `pinned` and `unscored` overlap here; summing their lengths reached the
    // herd size and hid the real reason the list was short.
    const pets = await stable();
    const db = getDb();
    for (const p of pets.slice(0, 4)) {
      await petService.updatePet(p.id, { starred: true });
      await db.execute('UPDATE pets SET loci = $empty WHERE id = $id', { empty: '', id: p.id });
      await db.execute('UPDATE pets SET genome_text = $g WHERE id = $id', { g: '', id: p.id });
    }
    const refreshed = await Promise.all(pets.map(async (p) => (await petService.getPet(p.id)) as Pet));
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets: refreshed,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-loading"]')).toBeNull());
    expect(container.querySelector('[data-testid="free-slots-none"]')?.textContent ?? '').not.toContain(
      'Every stabled animal',
    );
  });

  it('cannot release a plan computed for different settings', async () => {
    // The body swaps to a loading message on a settings change, but the footer
    // button lives outside it — left enabled, it released the previous list.
    const pets = await stable();
    let released: number[] | null = null;
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: async (ids) => {
        released = ids;
      },
      onClose: noop,
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    const confirm = () => container.querySelector('[data-testid="free-slots-confirm"]') as HTMLButtonElement;
    expect(confirm().disabled).toBe(false);

    await fireEvent.input(container.querySelector('[data-testid="free-slots-count"]') as HTMLInputElement, {
      target: { value: '2' },
    });
    expect(container.querySelector('[data-testid="free-slots-loading"]')).toBeTruthy();
    expect(confirm().disabled).toBe(true);
    await fireEvent.click(confirm());
    expect(released).toBeNull();

    // Once the matching answer lands the button works again, on the new list.
    await waitFor(() => expect(items(container).length).toBe(2));
    await fireEvent.click(confirm());
    await waitFor(() => expect(released).not.toBeNull());
    expect(released as unknown as number[]).toHaveLength(2);
  });

  it('promises no deletion, because releasing only un-stables', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    expect(container.querySelector('.foot-note')?.textContent).toContain('Nothing is deleted');
  });
});

describe('hidden genes', () => {
  const confirm = (c: HTMLElement) => c.querySelector('[data-testid="free-slots-confirm"]') as HTMLButtonElement;

  it('says nothing when every genome is fully revealed', async () => {
    const pets = await stable();
    const { container } = render(FreeSlotsDialog, { species: 'beewasp', pets, onRelease: noop, onClose: noop });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    expect(container.querySelector('[data-testid="free-slots-hidden-warning"]')).toBeNull();
    expect(container.querySelector('[data-testid="free-slots-hidden-ack"]')).toBeNull();
    expect(confirm(container).disabled).toBe(false);
  });

  it('warns, flags the animal, and holds Release until the player acknowledges it', async () => {
    const pets = await stable(['Dup1', 'Dup2', 'Dup3', 'Dup4', 'Dup5', 'Dup6']);
    let released: number[] | null = null;
    const { container } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: async (ids) => {
        released = ids;
      },
      onClose: noop,
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    expect(container.querySelector('[data-testid="free-slots-hidden-warning"]')?.textContent).toContain(
      '6 of 7 animals have hidden genes',
    );
    expect(container.querySelectorAll('[data-testid="free-slots-hidden-tag"]').length).toBe(items(container).length);

    expect(confirm(container).disabled).toBe(true);
    await fireEvent.click(confirm(container));
    expect(released).toBeNull();

    const ack = container.querySelector('[data-testid="free-slots-hidden-ack"] input') as HTMLInputElement;
    await fireEvent.click(ack);
    expect(confirm(container).disabled).toBe(false);
    await fireEvent.click(confirm(container));
    await waitFor(() => expect(released).not.toBeNull());
  });

  it('reads hidden counts that arrive after the plan, and gates on them', async () => {
    // The startup backfill can reload the same animals with their hidden
    // counts filled in after the dialog computed its plan.
    const pets = await stable();
    const { container, rerender } = render(FreeSlotsDialog, {
      species: 'beewasp',
      pets,
      onRelease: noop,
      onClose: noop,
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    expect(confirm(container).disabled).toBe(false);

    await rerender({ pets: pets.map((p) => ({ ...p, unknown_genes: 2 })) });
    await waitFor(() => expect(container.querySelector('[data-testid="free-slots-hidden-ack"]')).toBeTruthy());
    expect(container.querySelectorAll('[data-testid="free-slots-hidden-tag"]').length).toBe(items(container).length);
    expect(container.querySelector('[data-testid="free-slots-hidden-ack"]')).toBeTruthy();
    expect(confirm(container).disabled).toBe(true);
  });

  it('asks again when the list changes', async () => {
    const pets = await stable(['Dup1', 'Dup2', 'Dup3', 'Dup4', 'Dup5', 'Dup6']);
    const { container } = render(FreeSlotsDialog, { species: 'beewasp', pets, onRelease: noop, onClose: noop });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    await fireEvent.click(container.querySelector('[data-testid="free-slots-hidden-ack"] input') as HTMLInputElement);
    expect(confirm(container).disabled).toBe(false);

    await fireEvent.input(container.querySelector('[data-testid="free-slots-count"]') as HTMLInputElement, {
      target: { value: '2' },
    });
    await waitFor(() => expect(items(container).length).toBe(2));
    expect(confirm(container).disabled).toBe(true);
  });
});

describe('with an active target genome', () => {
  /** A gene without an attribute effect, so that the Quality score sees nothing in its only holder. */
  async function stableWithDonor(): Promise<Pet[]> {
    await seedGenes();
    await geneService.upsertGene('beewasp', '01', '01A2', { effectDominant: 'None', effectRecessive: 'None' });
    geneService.clearGeneEffectsCache('beewasp');
    // The first of the equal animals is the first to be suggested.
    const donor = await upload('Donor', Gender.MALE, 'DRD');
    return [donor, ...(await stable())];
  }
  const aim = async (active: boolean) => {
    const id = await createTargetGenome({
      species: 'beewasp',
      name: 'Base',
      genes: new Map([
        ['01A1', 'R'],
        ['01A2', 'R'],
      ]),
    });
    if (active) await setActiveTargetGenome(id);
  };
  const open = async (pets: Pet[], count = 6) => {
    const { container } = render(FreeSlotsDialog, { species: 'beewasp', pets, onRelease: noop, onClose: noop });
    await fireEvent.input(container.querySelector('[data-testid="free-slots-count"]') as HTMLElement, {
      target: { value: String(count) },
    });
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    const read = (id: string) =>
      container.querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
    return { listed: items(container) as string[], read, container };
  };

  it('puts the only holder of a target gene last, and never the main line', async () => {
    const pets = await stableWithDonor();
    await aim(true);
    const few = await open(pets, 2);
    expect(few.listed).toHaveLength(2);
    expect(few.listed.join(' ')).not.toContain('Donor');
    expect(few.read('free-slots-target-verdict')).toContain('all 2 cost nothing');
    const kept = few.container.querySelector('[data-testid="free-slots-target"]');
    expect(kept?.querySelector('summary')?.textContent).toMatch(
      /never suggested because of your\s+active target "Base"/,
    );
    const labels = [...(kept?.querySelectorAll('li') ?? [])].map((li) => li.textContent?.trim());
    expect(labels).toContainEqual(expect.stringMatching(/^Founder\s+Main line$/));
    expect(labels.join()).not.toContain('Donor');
  });

  it('suggests as many as asked, and says what the target loses', async () => {
    const [donor, founder, ...rest] = await stableWithDonor();
    await aim(true);
    // Only one animal can go at no cost, so the second one has to be the donor.
    const starred = [rest[0], rest[1]].map((p) => ({ ...p, starred: true }));
    const { listed, read } = await open([donor, founder, ...starred, rest[2]], 2);
    expect(listed).toEqual([expect.stringMatching(/^1 Dup3 free$/), expect.stringContaining('2 Donor')]);
    expect(listed[1]).toContain('loses 1 target gene');
    expect(listed[1]).toContain('breaks a pair');
    expect(read('free-slots-target-verdict')).toContain('1 of these 2 costs nothing');
    expect(read('free-slots-target-verdict')).toContain('Releasing all of them loses 1 target gene');
  });

  it('starts at the releases that the pairs to breed now need, once the stable size is set', async () => {
    const pets = await stableWithDonor();
    await aim(true);
    petStore.set(pets);
    settings.set({ ...getDefaultSettings(), 'stable.size': pets.length + 6 });
    const { container } = render(FreeSlotsDialog, { species: 'beewasp', pets, onRelease: noop, onClose: noop });
    const at = (id: string) => container.querySelector(`[data-testid="${id}"]`);
    const count = at('free-slots-count') as HTMLInputElement;
    await waitFor(() => expect(at('free-slots-need')?.textContent).toContain('no release is needed'));
    expect(count.value).toBe('0');
    expect(at('free-slots-enough')).toBeTruthy();
    expect((at('free-slots-confirm') as HTMLButtonElement).disabled).toBe(true);
    // A full stable: one release for each pair.
    settings.set({ ...getDefaultSettings(), 'stable.size': pets.length });
    await waitFor(() => expect(Number(count.value)).toBeGreaterThan(0));
    await waitFor(() => expect(items(container)).toHaveLength(Number(count.value)));
    expect(at('free-slots-need')?.textContent).toContain(`${count.value} pet`);
    // The number stays the player's.
    await fireEvent.input(count, { target: { value: '2' } });
    await waitFor(() => expect(items(container)).toHaveLength(2));
    expect(count.value).toBe('2');
  });

  it('starts at six as before without a stable size, and without a target', async () => {
    const pets = await stableWithDonor();
    petStore.set(pets);
    settings.set({ ...getDefaultSettings(), 'stable.size': pets.length + 6 });
    const { container } = render(FreeSlotsDialog, { species: 'beewasp', pets, onRelease: noop, onClose: noop });
    const value = () => (container.querySelector('[data-testid="free-slots-count"]') as HTMLInputElement).value;
    await waitFor(() => expect(items(container).length).toBeGreaterThan(0));
    expect(value()).toBe('6');
    // Too many pets is a warning with or without a target.
    expect(container.querySelector('[data-testid="stable-over"]')).toBeNull();
    settings.set({ ...getDefaultSettings(), 'stable.size': pets.length - 1 });
    await waitFor(() =>
      expect(container.querySelector('[data-testid="stable-over"]')?.textContent).toContain('1 too many'),
    );
    cleanup();
    settings.set(getDefaultSettings());
    await aim(true);
    const { container: second } = render(FreeSlotsDialog, { species: 'beewasp', pets, onRelease: noop, onClose: noop });
    await waitFor(() =>
      expect(second.querySelector('[data-testid="stable-space"]')?.textContent).toContain('Set your'),
    );
    expect((second.querySelector('[data-testid="free-slots-count"]') as HTMLInputElement).value).toBe('6');
  });

  it('names the same pets in the same order as Next steps, for any number of spaces', async () => {
    // Most of these are equal, so every tie-break counts. The starred one is in neither list.
    const pets = (await stableWithDonor()).map((p) => (p.name === 'Dup2' ? { ...p, starred: true } : p));
    pets.push(await upload('Extra', Gender.FEMALE, 'xDD'), await upload('Carrier', Gender.FEMALE, 'xxD'));
    await aim(true);
    const genes = await geneService.getParsedGenesCached('beewasp');
    const { container: next } = render(BreedingGuide, {
      species: 'beewasp',
      targetName: 'Base',
      genes,
      scope: ['01A1', '01A2'],
      targets: new Map([
        ['01A1', GeneType.RECESSIVE],
        ['01A2', GeneType.RECESSIVE],
      ]),
      magnitudes: await attributeMagnitudesFor('beewasp'),
      sizesLoading: false,
      // Another order of the same pets must not matter.
      pets: [...pets].reverse(),
    } as never);
    const spaces = await waitFor(() => {
      const input = next.querySelector('[data-testid="guide-spaces"]');
      expect(input).toBeTruthy();
      return input as HTMLInputElement;
    });
    const { container } = render(FreeSlotsDialog, { species: 'beewasp', pets, onRelease: noop, onClose: noop });
    const count = container.querySelector('[data-testid="free-slots-count"]') as HTMLInputElement;
    const seen = new Set<string>();
    for (let n = 1; n <= pets.length; n++) {
      await fireEvent.change(spaces, { target: { value: String(n) } });
      await fireEvent.input(count, { target: { value: String(n) } });
      await waitFor(() => {
        const inDialog = [...container.querySelectorAll('[data-testid="free-slots-list"] .who')].map(
          (e) => e.textContent,
        );
        const inSteps = [...next.querySelectorAll('[data-testid="guide-release"] tbody tr')].map(
          (tr) => tr.children[1].textContent,
        );
        expect(inDialog.length).toBeGreaterThan(0);
        expect(inDialog).toEqual(inSteps);
        seen.add(inDialog.join());
      });
    }
    expect(seen.size).toBeGreaterThan(3);
    expect([...seen].join()).not.toContain('Dup2');
  });

  it('is as before when the target is not active', async () => {
    const pets = await stableWithDonor();
    await aim(false);
    const { listed, read } = await open(pets, 1);
    expect(listed.join(' ')).toContain('Donor');
    expect([read('free-slots-target'), read('free-slots-target-verdict')]).toEqual([null, null]);
  });
});

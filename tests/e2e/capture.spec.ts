import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { waitForAppReady } from './helpers.js';

const SAMPLE_HORSE = readFileSync(resolve('data/Genes_SampleHorse.txt'), 'utf-8');
const withEntity = (entity: string) => SAMPLE_HORSE.replace(/^Entity=.*$/m, `Entity=${entity}`);

/**
 * The Capture tab (#367): the latest wild import, with a capture-or-let-go
 * verdict per sex until the sex is set.
 */
test.describe('Capture tab', () => {
  test('says how to start before any wild horse is imported', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await page.locator('[data-testid="tab-capture"]').click();
    await expect(page.getByText('No wild horse imported yet')).toBeVisible();
  });

  test('gives a verdict for each sex, then one for the sex set', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    const imported = await page.evaluate(
      async ([wild]) => {
        const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
        const result = await appState.uploadPet(wild);
        await appState.loadPets();
        return result.status;
      },
      [withEntity('Wild Horse')],
    );
    expect(imported).toBe('success');

    await page.locator('[data-testid="tab-capture"]').click();
    const verdicts = page.locator('[data-testid="capture-verdict"]');
    await expect(verdicts).toHaveCount(2);
    await expect(page.locator('[data-testid="capture-wild"]')).toContainText('Wild Horse');

    await page.locator('[data-testid="capture-sex"]').getByRole('button', { name: 'Female' }).click();
    await expect(verdicts).toHaveCount(1);
    await expect(verdicts.first()).toHaveAttribute('data-sex', 'Female');
    await expect(verdicts.first()).toContainText(/Capture|Let go/);
    // Nothing pinned yet: only the parent comparison can call for a capture.
    await expect(page.locator('[data-testid="capture-why"]')).toContainText('No alleles pinned');
    await expect(page.locator('[data-testid="capture-breeding"]')).toContainText('As a parent its median foal');
  });

  test('shows nothing to decide once the last wild horse was captured', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await page.evaluate(
      async ([wild, captured]) => {
        const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
        await appState.uploadPet(wild);
        await appState.uploadPet(captured);
        await appState.loadPets();
      },
      [withEntity('Wild Horse'), withEntity('Kb F 40 80 70 70 70 70 70')],
    );
    await page.locator('[data-testid="tab-capture"]').click();
    await expect(page.getByText('No wild horse waiting')).toBeVisible();
    await expect(page.locator('[data-testid="capture-verdict"]')).toHaveCount(0);
  });

  test('pins an allele from the hunt list', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await page.evaluate(
      async ([wild]) => {
        const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
        await appState.uploadPet(wild);
        await appState.loadPets();
      },
      [withEntity('Wild Horse')],
    );
    await page.locator('[data-testid="tab-capture"]').click();
    const hunt = page.locator('[data-testid="capture-hunt"]');
    await hunt.locator('summary').click();
    const first = hunt.locator('[data-testid="capture-hunt-list"] li').first();
    const label = (await first.locator('.cv-chip').textContent())?.trim() ?? '';
    await first.locator('.cv-pin').click();
    await expect(page.locator('[data-testid="capture-pins"]')).toContainText(label.split(' · ')[0]);
  });

  test("projects the wild horse's attributes once its breed is known", async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    const id = await page.evaluate(
      async ([wild]) => {
        const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
        const result = await appState.uploadPet(wild);
        await appState.loadPets();
        return result.pet_id as number;
      },
      [withEntity('Wild Horse')],
    );
    await page.locator('[data-testid="tab-capture"]').click();
    const projection = page.locator('[data-testid="capture-projection"]');
    await expect(projection).toContainText('Set its breed');

    await page.evaluate(async (petId) => {
      const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
      await appState.updatePet(petId, { breed: 'Kurbone' });
      await appState.loadPets();
    }, id);
    const rows = projection.locator('[data-testid="capture-projection-table"] tbody tr');
    await expect(rows).toHaveCount(7);
    // The bundled published values give Kurbone bases, so some attribute projects to a number.
    await expect(
      projection.locator('[data-testid="capture-projected"]').filter({ hasText: /\d/ }).first(),
    ).toBeVisible();
  });

  test.describe('against the active target', () => {
    /** Import a wild horse, and make a target of every better gene active. The breed sets the scope. */
    async function wildAndTarget(page: Page, wild: string, breed: string | null = null) {
      await page.goto('/');
      await waitForAppReady(page);
      await page.evaluate(
        async ([content, scope]) => {
          const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
          const { getParsedGenesCached } = await import(
            /* @vite-ignore */ '/src/lib/services/geneService.ts' as string
          );
          const service = await import(/* @vite-ignore */ '/src/lib/services/targetGenomeService.ts' as string);
          const { bestTarget } = await import(/* @vite-ignore */ '/src/lib/utils/targetGenome.ts' as string);
          await appState.uploadPet(content);
          await appState.loadPets();
          const genes = bestTarget(await getParsedGenesCached('horse'), scope);
          const id = await service.createTargetGenome({ species: 'horse', name: 'Base', breed: scope, genes });
          await service.setActiveTargetGenome(id);
        },
        [wild, breed] as const,
      );
      await page.locator('[data-testid="tab-capture"]').click();
      await expect(page.getByTestId('capture-target')).toBeVisible();
    }
    /** Every gene recessive: it has each recessive target gene. */
    const RECESSIVE = withEntity('Wild Horse').replace(
      /^(\d+=)(.*)$/gm,
      (_, head: string, body: string) => head + body.replace(/[DRx]/g, 'R'),
    );

    test('calls for a capture that brings missing genes, and says what it costs', async ({ page }) => {
      await wildAndTarget(page, RECESSIVE);
      const verdicts = page.getByTestId('capture-target-verdict');
      await expect(verdicts).toHaveCount(2);
      await expect(verdicts.first()).toContainText(/Worth capturing for Base\. It has \d+ of the \d+ target genes/);
      await page.locator('[data-testid="capture-sex"]').getByRole('button', { name: 'Female' }).click();
      await expect(verdicts).toHaveCount(1);
      await expect(page.getByTestId('capture-verdict')).toHaveClass(/capture/);
      await expect(page.getByTestId('capture-cost')).toContainText('This drop is expected');
      await expect(page.getByTestId('capture-room')).toContainText('You set no slot limit for this target');

      // The grid marks as many new genes as the verdict counts, and nobody has one of them.
      const marked = page.locator('[data-testid="capture-grid"] [data-hint="new"]');
      const count = Number((await verdicts.first().innerText()).match(/It has (\d+) of/)?.[1]);
      await expect(marked).toHaveCount(count);
      await marked.first().click();
      await expect(page.getByTestId('capture-gene')).toContainText('None.');
      await expect(page.locator('[data-testid="capture-brings"] tbody tr').first()).toHaveAttribute('data-kind', 'new');
      await expect(page.getByTestId('capture-still-missing')).toBeVisible();
    });

    test('stays worth a capture when the slots of the target are full', async ({ page }) => {
      await wildAndTarget(page, RECESSIVE);
      await page.evaluate(async () => {
        const { settingsActions } = await import(/* @vite-ignore */ '/src/lib/stores/settings.ts' as string);
        await settingsActions.update('target.stableSlots', { horse: 2 });
      });
      await expect(page.getByTestId('capture-room').first()).toContainText('The 2 slots for this target are full');
      await expect(page.getByTestId('capture-target-verdict').first()).toContainText('Worth capturing for Base.');
      await expect(page.getByTestId('capture-verdict').first()).toContainText('Capture');
    });

    test('is not needed when the stable has all it carries', async ({ page }) => {
      // The sample horse is in the stable, so the same genes bring nothing new.
      await wildAndTarget(page, withEntity('Wild Horse'));
      await expect(page.getByTestId('capture-target-verdict').first()).toContainText('Not needed for Base');
      await expect(page.locator('[data-testid="capture-grid"] [data-hint="new"]')).toHaveCount(0);
    });

    test('counts hidden genes neither as missing nor as present', async ({ page }) => {
      const hidden = RECESSIVE.replace(
        /^(02=)(.*)$/m,
        (_, head: string, body: string) => head + body.replace(/R/g, '?'),
      );
      await wildAndTarget(page, hidden);
      await expect(page.getByTestId('capture-unknown')).toContainText('neither as missing nor as present');
      await expect(page.locator('[data-testid="capture-grid"] [data-hint="hidden"]').first()).toHaveText('?');
    });

    for (const width of [1200, 1400]) {
      test(`fits at ${width}px without sideways scrolling`, async ({ page }) => {
        await page.setViewportSize({ width, height: 850 });
        await wildAndTarget(page, RECESSIVE, 'Kurbone');
        for (const locator of [page.getByTestId('capture-grid'), page.locator('.cv-body')]) {
          expect(await locator.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
        }
      });
    }
  });

  test('shows nothing about a target when none is active', async ({ page }) => {
    await page.goto('/');
    await waitForAppReady(page);
    await page.evaluate(
      async ([wild]) => {
        const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
        const { createTargetGenome } = await import(
          /* @vite-ignore */ '/src/lib/services/targetGenomeService.ts' as string
        );
        await createTargetGenome({ species: 'horse', name: 'Idle', genes: new Map([['01A1', 'R']]) });
        await appState.uploadPet(wild);
        await appState.loadPets();
      },
      [withEntity('Wild Horse')],
    );
    await page.locator('[data-testid="tab-capture"]').click();
    await expect(page.locator('[data-testid="capture-verdict"]')).toHaveCount(2);
    await expect(page.getByTestId('capture-target-verdict')).toHaveCount(0);
    await expect(page.getByTestId('capture-target')).toHaveCount(0);
  });
});

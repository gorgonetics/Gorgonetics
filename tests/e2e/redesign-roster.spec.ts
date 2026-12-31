import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { gotoDestination, openFirstPet, waitForAppReady, waitForPets } from './helpers.js';

// The Roster — the Workspace's full attribute table when nothing is selected —
// absorbs the retired Stable tab. These cover the table itself: columns, sort,
// per-species columns, and search narrowing (ported from stable-table.spec).

async function openRoster(page: Page) {
  await page.goto('/');
  await waitForAppReady(page);
  await expect(page.locator('[data-testid="my-pets"]')).toBeVisible();
  await expect(page.locator('[data-testid="roster"]')).toBeVisible();
}

test.describe('Redesign — Roster table', () => {
  test('renders the table with the core columns and at least one row', async ({ page }) => {
    await openRoster(page);
    const headers = page.locator('[data-testid="roster"] thead th');
    await expect(headers.filter({ hasText: 'Name' })).toHaveCount(1);
    await expect(headers.filter({ hasText: 'Gender' })).toHaveCount(1);
    await expect(headers.filter({ hasText: '+ Genes' })).toHaveCount(1);
    await expect(page.locator('[data-testid="roster"] tbody tr').first()).toBeVisible();
  });

  test('selecting a species reveals that species attribute columns', async ({ page }) => {
    await openRoster(page);
    const headerCells = page.locator('[data-testid="roster"] thead th');
    // Narrow to horses; horse-specific attribute columns appear alongside Total.
    await page.locator('[data-testid="filter-species"] [data-species="horse"]').click();
    await expect(headerCells.filter({ hasText: 'Total' })).toHaveCount(1);
    // More than the four species-agnostic columns once attributes are shown.
    await expect.poll(() => headerCells.count()).toBeGreaterThan(5);
  });

  test('clicking a header toggles the sort direction', async ({ page }) => {
    await openRoster(page);
    // Name is the default sort column (ascending ▲); clicking flips it.
    const nameBtn = page.locator('[data-testid="roster"] thead th').filter({ hasText: 'Name' }).locator('.sort-btn');
    await expect(nameBtn).toContainText('▲');
    await nameBtn.click();
    await expect(nameBtn).toContainText('▼');
    await nameBtn.click();
    await expect(nameBtn).toContainText('▲');
  });

  test('search narrows the rows by pet name', async ({ page }) => {
    await openRoster(page);
    const rows = page.locator('[data-testid="roster"] tbody tr');
    const before = await rows.count();
    expect(before).toBeGreaterThan(1);

    const firstName = (await rows.first().locator('.name-btn').textContent())?.trim() ?? '';
    await page.locator('[data-testid="filter-search"]').fill(firstName);
    await expect(rows.first().locator('.name-btn')).toContainText(firstName);
    await expect.poll(() => rows.count()).toBeLessThanOrEqual(before);
  });
});

// The active target genome (#674) in My Pets.
test.describe('My Pets and the active target', () => {
  const SAMPLE_HORSE = readFileSync(resolve('data/Genes_SampleHorse.txt'), 'utf-8');
  const horse = (name: string) => SAMPLE_HORSE.replace(/^Entity=.*$/m, `Entity=${name}`);

  /** Save a horse target and make it active. */
  const aim = (page: Page, genes: Record<string, string>) =>
    page.evaluate(async (wanted) => {
      const service = await import(/* @vite-ignore */ '/src/lib/services/targetGenomeService.ts' as string);
      const id = await service.createTargetGenome({
        species: 'horse',
        name: 'Base',
        genes: new Map(Object.entries(wanted)),
      });
      await service.setActiveTargetGenome(id);
    }, genes);

  const header = (page: Page, name: string) =>
    page.locator('[data-testid="roster"] thead').getByRole('button', { name, exact: false });

  test('shows the target genes and the role only with an active target', async ({ page }) => {
    await page.goto('/');
    await waitForPets(page);
    await expect(header(page, 'Target genes')).toHaveCount(0);
    // The sample horse has 01A1 mixed, 01B1 dominant and 01B2 recessive.
    await aim(page, { '01A1': 'R', '01B1': 'R', '01B2': 'R' });
    await gotoDestination(page, 'Reference');
    await gotoDestination(page, 'My Pets');

    const row = page.locator('[data-testid="roster"] tbody tr').filter({ hasText: 'Sample Horse' });
    await expect(row.getByTestId('roster-target')).toHaveText(/1\/3\s+2 to go/);
    await expect(row.getByTestId('roster-target')).toHaveAttribute('title', /1 with one copy, 1 with none/);
    await expect(row.getByTestId('roster-target-role')).toHaveText(/\w+/);

    await header(page, 'Target genes').click();
    await expect(header(page, 'Target genes')).toContainText('▼');
    // The order survives a visit to another tab, though the target is read again.
    await gotoDestination(page, 'Reference');
    await gotoDestination(page, 'My Pets');
    await expect(header(page, 'Target genes')).toContainText('▼');

    // Bees have no active target.
    await page.locator('[data-testid="filter-species"] [data-species="beewasp"]').click();
    await expect(header(page, 'Target genes')).toHaveCount(0);
  });

  test('"Use as target" opens a new target and leaves the active one active', async ({ page }) => {
    await page.goto('/');
    await waitForPets(page);
    await aim(page, { '01A1': 'R' });
    await page.locator('[data-testid="filter-species"] [data-species="horse"]').click();
    const name = (await page.getByTestId('roster-open').first().textContent())?.trim() ?? '';
    await openFirstPet(page);
    await page.getByTestId('use-as-target-btn').click();

    const picker = page.getByTestId('target-picker');
    await expect(picker.locator('option:checked')).toHaveText(name);
    await expect(picker.locator('option')).toHaveText(['Base (active)', name]);
    await expect(page.locator('[data-testid="target-grid"] [data-target="R"]').first()).toBeVisible();
  });

  test('"Free up slots" does not suggest a pet that only the target needs', async ({ page }) => {
    await page.goto('/');
    await waitForPets(page);
    // 04A1 has no attribute effect, so nothing but a target gives its recessive version a worth.
    const keeper = horse('Keeper').replace(/^(04=\s*)D/m, '$1R');
    await page.evaluate(
      async (texts) => {
        const service = await import(/* @vite-ignore */ '/src/lib/services/petService.ts' as string);
        const { appState } = await import(/* @vite-ignore */ '/src/lib/stores/pets.ts' as string);
        for (const [i, text] of texts.entries()) {
          const { pet_id } = await service.uploadPet(text, { gender: i % 2 ? 'Female' : 'Male' });
          await service.updatePet(pet_id, { stabled: true });
        }
        await appState.loadPets();
      },
      [keeper, ...['Twin A', 'Twin B', 'Twin C', 'Twin D', 'Twin E'].map(horse)],
    );
    await page.locator('[data-testid="filter-species"] [data-species="horse"]').click();

    const list = page.getByTestId('free-slots-list');
    await page.getByTestId('mypets-free-slots').click();
    await page.getByTestId('free-slots-count').fill('3');
    // Equal pets tie for the best, and the first of them would be kept.
    await page.getByTestId('free-slots-protect').uncheck();
    await expect(list).toContainText('Keeper');
    await expect(page.getByTestId('free-slots-target')).toHaveCount(0);
    await page.getByRole('button', { name: 'Cancel' }).click();

    await aim(page, { '04A1': 'R', '04A2': 'D' });
    await page.getByTestId('mypets-free-slots').click();
    await page.getByTestId('free-slots-count').fill('3');
    // With a target it is off until the player asks, as Next steps has no such rule.
    await expect(page.getByTestId('free-slots-protect')).not.toBeChecked();
    await expect(list).toContainText('Twin');
    await expect(list).not.toContainText('Keeper');
    const kept = page.getByTestId('free-slots-target');
    await expect(kept).toContainText('never suggested because of your active target "Base"');
    await kept.locator('summary').click();
    await expect(kept.locator('li').filter({ hasText: 'Keeper' })).toBeVisible();
  });
});

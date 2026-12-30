import { expect, type Page, test } from '@playwright/test';
import { gotoDestination, waitForPets } from './helpers.js';

// The target genome editor (#674): the Target side of the Breed destination.

async function openTargets(page: Page, species = 'horse') {
  await page.goto('/');
  await waitForPets(page);
  await showTargets(page, species);
}

async function showTargets(page: Page, species: string) {
  await gotoDestination(page, 'Breed');
  await page.locator(`[data-testid="breed-species"] [data-species="${species}"]`).click();
  await page.locator('[data-testid="breed-mode"] [data-mode="target"]').click();
  await expect(page.getByTestId('target-view')).toBeVisible();
}

async function createTarget(page: Page, name = 'Base') {
  await page.getByRole('button', { name: 'Create target' }).click();
  await page.getByTestId('target-name-input').fill(name);
  await page.getByTestId('target-name-input').press('Enter');
  await expect(page.getByTestId('target-picker')).toContainText(`${name} (active)`);
  await expect(page.getByTestId('target-grid')).toBeVisible();
}

const cell = (page: Page, id: string) => page.locator(`[data-testid="target-grid"] [data-gene-id="${id}"]`);
const progress = (page: Page) => page.getByTestId('target-progress');

test.describe('Target genome editor', () => {
  test('starts empty, and a click steps a gene through better, other and any', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await expect(progress(page)).toHaveText('0 of 178 useful genes set to the better version');

    // 01A1 is Virility- / Temperament+, so recessive is the better version.
    const gene = cell(page, '01A1');
    await expect(gene).toHaveAttribute('data-target', 'any');
    await gene.click();
    await expect(gene).toHaveAttribute('data-target', 'R');
    await expect(gene).toHaveClass(/gene-positive gene-recessive/);
    await expect(progress(page)).toHaveText('1 of 178 useful genes set to the better version');
    await expect(page.getByTestId('target-gene-panel')).toContainText('Gene 01A1');
    await expect(gene).toHaveCSS('outline-style', 'solid');
    await expect(page.getByTestId('target-gene-panel')).toContainText('Temperament');

    await gene.click();
    await expect(gene).toHaveAttribute('data-target', 'D');
    await expect(gene).toHaveClass(/gene-negative gene-dominant/);
    await gene.click();
    await expect(gene).toHaveAttribute('data-target', 'any');

    await page.getByTestId('target-gene-panel').getByRole('button', { name: 'Recessive' }).click();
    await expect(gene).toHaveAttribute('data-target', 'R');
    // No target is ever mixed.
    await expect(page.locator('[data-testid="target-grid"] .gene-mixed')).toHaveCount(0);
  });

  test('a chromosome number sets its best genes, then clears them', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await page.getByRole('button', { name: 'Set the best genes of chromosome 01' }).click();
    const set = page.locator('[data-chromosome="01"] [data-target="R"]');
    await expect(set).toHaveCount(24);
    await page.getByRole('button', { name: 'Clear chromosome 01' }).click();
    await expect(set).toHaveCount(0);
  });

  test('starts from the best genes, undoes and redoes', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await page.getByTestId('target-start').selectOption('best');
    await expect(progress(page)).toHaveText('178 of 178 useful genes set to the better version');
    await page.getByTestId('target-undo').click();
    await expect(progress(page)).toHaveText(/^0 of 178/);
    await page.getByTestId('target-redo').click();
    await expect(progress(page)).toHaveText(/^178 of 178/);
    await cell(page, '01A1').focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(progress(page)).toHaveText(/^0 of 178/);
  });

  test('starts from a pet and shows the points gained over it', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await page.getByTestId('target-start').selectOption({ label: 'Sample Horse' });
    await expect(progress(page)).not.toHaveText(/^0 of/);
    await expect(page.locator('[data-testid="target-grid"] .gene-mixed')).toHaveCount(0);

    await page.getByTestId('target-compare').selectOption({ label: 'Sample Horse' });
    const row = page.locator('[data-testid="target-gains"] [data-attribute="temperament"] td').first();
    await expect(row).toBeVisible();
    await page.getByTestId('target-start').selectOption('empty');
    await expect(row).toHaveText('0');
    await page.getByTestId('target-start').selectOption('best');
    await expect(row).toHaveText(/^\s*\+\d+\s*$/);
  });

  test('a breed adds its chromosomes, and generic only removes them', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    const rows = page.locator('[data-testid="target-grid"] .chromosome-row');
    await expect(rows).toHaveCount(8);
    await page.getByTestId('target-scope').selectOption('Kurbone');
    await expect(rows).toHaveCount(12);
    await expect(progress(page)).toHaveText(/^66 of 244/);
    await page.getByTestId('target-scope').selectOption('');
    await expect(rows).toHaveCount(8);
    await expect(progress(page)).toHaveText(/^0 of 178/);
  });

  test('the attribute filter fades other genes', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await page.getByTestId('target-attributes').getByRole('button', { name: 'Temperament' }).click();
    await expect(cell(page, '01A1')).not.toHaveClass(/target-faded/);
    await expect(cell(page, '01A2')).toHaveClass(/target-faded/);
    await page.getByTestId('target-attributes').getByRole('button', { name: 'All' }).click();
    await expect(page.locator('.target-faded')).toHaveCount(0);
  });

  test('works for beewasps: best genes, a bee to start from, and points gained', async ({ page }) => {
    await openTargets(page, 'beewasp');
    await createTarget(page, 'Bees');
    // No beewasp gene belongs to a breed, so there is no scope to pick.
    await expect(page.getByTestId('target-scope')).toHaveCount(0);
    await expect(page.getByTestId('target-attributes')).toContainText('Ferocity');
    await page.getByTestId('target-start').selectOption({ label: 'Sample Fae Bee' });
    await expect(progress(page)).toHaveText(/^[1-9]\d* of 141/);
    await page.getByTestId('target-start').selectOption('best');
    await expect(progress(page)).toHaveText(/^141 of 141/);
    await page.getByTestId('target-compare').selectOption({ label: 'Sample Fae Bee' });
    const row = page.locator('[data-testid="target-gains"] [data-attribute="ferocity"] td').first();
    await expect(row).toHaveText(/^\s*\+\d+\s*$/);

    // Each species keeps its own targets.
    await page.locator('[data-testid="breed-species"] [data-species="horse"]').click();
    await expect(page.getByRole('button', { name: 'Create target' })).toBeVisible();
    await page.locator('[data-testid="breed-species"] [data-species="beewasp"]').click();
    await expect(progress(page)).toHaveText(/^141 of 141/);
  });

  test('offers only stabled pets', async ({ page }) => {
    await page.goto('/');
    await waitForPets(page);
    await page
      .locator('[data-testid="roster"] tbody tr', { hasText: 'Sample Horse' })
      .getByTestId('pet-edit-btn')
      .click();
    const editor = page.getByTestId('pet-editor');
    await editor.getByRole('button', { name: 'Stabled' }).click();
    await editor.locator('.btn-primary').click();
    await expect(editor).not.toBeVisible();

    await showTargets(page, 'horse');
    await createTarget(page);
    const start = page.getByTestId('target-start');
    await expect(start.locator('option', { hasText: 'Roach' })).toHaveCount(1);
    await expect(start.locator('option', { hasText: 'Sample Horse' })).toHaveCount(0);
    await expect(page.getByTestId('target-compare').locator('option')).toHaveText([
      'Compare with a stabled pet…',
      'Roach',
    ]);
  });

  // The browser build keeps its database in memory, so a page reload starts
  // from nothing. Leaving the tab unmounts the editor and reads the target
  // back from the database, which is the same read a restart makes.
  test('a target is read back after leaving the tab', async ({ page }) => {
    await openTargets(page);
    await createTarget(page, 'Kept');
    await cell(page, '01A1').click();
    await gotoDestination(page, 'My Pets');
    await expect(page.getByTestId('target-view')).toHaveCount(0);
    await gotoDestination(page, 'Breed');
    await expect(page.getByTestId('target-picker')).toContainText('Kept (active)');
    await expect(cell(page, '01A1')).toHaveAttribute('data-target', 'R');
  });

  test('several targets: switch, activate and delete', async ({ page }) => {
    await openTargets(page);
    await createTarget(page, 'First');
    await page.getByTestId('target-new').click();
    await page.getByTestId('target-name-input').press('Enter');
    const picker = page.getByTestId('target-picker');
    await expect(picker.locator('option:checked')).toHaveText('Target 2');
    await page.getByTestId('target-activate').click();
    await expect(picker.locator('option:checked')).toHaveText('Target 2 (active)');
    await page.getByTestId('target-delete').click();
    await page.getByTestId('target-delete-confirm').click();
    await expect(picker.locator('option')).toHaveText(['First']);
  });

  test('the keyboard moves between genes and changes them', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await cell(page, '01A1').focus();
    await page.keyboard.press('ArrowRight');
    await expect(cell(page, '01A2')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(cell(page, '01A2')).toHaveAttribute('data-target', 'R');
  });

  for (const width of [1200, 1400]) {
    test(`fits at ${width}px without sideways scrolling`, async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      await openTargets(page);
      await createTarget(page);
      await page.getByTestId('target-scope').selectOption('Kurbone');
      const overflow = await page.getByTestId('target-grid').evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});

test.describe('Pair progress', () => {
  const states = (page: Page, state: string) => page.locator(`[data-testid="progress-grid"] [data-state="${state}"]`);

  test('shows where the stabled pair stands on each target gene', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await page.locator('[data-view="progress"]').click();
    await expect(page.getByTestId('progress-advice')).toContainText('no genes yet');

    await page.locator('[data-view="edit"]').click();
    await page.getByTestId('target-start').selectOption('best');
    await page.locator('[data-view="progress"]').click();
    await expect(page.getByTestId('progress-sire').locator('option:checked')).toHaveText('Sample Horse');
    await expect(page.getByTestId('progress-dam').locator('option:checked')).toHaveText('Roach');
    await expect(page.getByTestId('progress-advice')).toContainText(/^Collect first: \d+ target genes are in neither/);

    // Every target gene is in one state, and the legend counts them.
    const counts = [];
    for (const state of ['done', 'both-can-pass', 'one-can-pass', 'in-stable', 'nobody', 'unknown']) {
      counts.push(await states(page, state).count());
    }
    expect(counts.reduce((a, b) => a + b, 0)).toBe(178);
    await expect(page.getByTestId('progress-legend')).toContainText(`${counts[0]} both breed true`);

    // The mark tells the state without its colour; points replace it on unfinished genes.
    const open = states(page, 'both-can-pass').first();
    await expect(open).toHaveText('2');
    await page.getByTestId('progress-points').check();
    await expect(states(page, 'done').first()).toHaveText('✓');
    await open.click();
    await expect(page.getByTestId('progress-gene')).toContainText('Both can pass it');
    await expect(page.getByTestId('progress-gene')).toContainText('Roach');

    await expect(page.getByTestId('progress-breed-next').locator('li').first()).toBeVisible();
    await expect(page.getByTestId('progress-bring-in')).toContainText('no stabled pet has it');
    await expect(page.getByTestId('progress-chromosomes').locator('tbody tr')).toHaveCount(7);
    await expect(page.getByTestId('progress-ranking').locator('tbody tr')).toHaveCount(1);
  });

  test('says what is missing when a species has no pair', async ({ page }) => {
    await openTargets(page, 'beewasp');
    await createTarget(page, 'Bees');
    await page.locator('[data-view="progress"]').click();
    await expect(page.getByTestId('pair-progress')).toContainText('You have 0 males and 1 female');
  });

  for (const width of [1200, 1400]) {
    test(`fits at ${width}px without sideways scrolling`, async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      await openTargets(page);
      await createTarget(page);
      await page.getByTestId('target-scope').selectOption('Kurbone');
      await page.locator('[data-view="progress"]').click();
      for (const id of ['progress-grid', 'pair-progress']) {
        const overflow = await page.getByTestId(id).evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow, id).toBeLessThanOrEqual(0);
      }
    });
  }
});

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

  test('the up and down arrows stay in the same column', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    // Chromosomes have different numbers of genes.
    await cell(page, '02A1').focus();
    await page.keyboard.press('ArrowUp');
    await expect(cell(page, '01A1')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(cell(page, '03A1')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(cell(page, '02A1')).toBeFocused();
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

test.describe('Next steps', () => {
  const cells = (page: Page, change: string) => page.locator(`[data-testid="progress-grid"] [data-change="${change}"]`);

  test('says what to breed next and shows a pair in detail', async ({ page }) => {
    await openTargets(page);
    await createTarget(page);
    await page.locator('[data-view="progress"]').click();
    await expect(page.getByTestId('breeding-guide')).toContainText('This target has no genes yet');

    await page.locator('[data-view="edit"]').click();
    await page.getByTestId('target-start').selectOption('best');
    await page.locator('[data-view="progress"]').click();

    // Kept, open, in other pets, in none and hidden add up to the whole target.
    const standing = page.getByTestId('guide-standing');
    const numbers = await standing.locator('li strong').allInnerTexts();
    expect(numbers.reduce((sum, n) => sum + Number(n), 0)).toBe(178);

    const pair = page.getByTestId('guide-pair');
    await expect(pair).toHaveCount(1);
    await expect(pair).toContainText('Sample Horse × Roach');
    await expect(page.getByTestId('guide-pets').locator('tbody tr')).toHaveCount(2);
    await expect(page.getByTestId('guide-missing')).toContainText('Not in your stable');

    // Every pet is in the plan, and the only pair needs one space. The line itself is never released.
    await expect(page.getByTestId('guide-room')).toContainText('This pair needs 1 empty space');
    await expect(page.getByTestId('guide-room')).toContainText('The plan counts on 2 of your 2 stabled pets');
    await expect(page.getByTestId('guide-place')).toBeVisible();
    await expect(page.getByTestId('guide-spaces')).toHaveValue('1');

    // The size is set and edited where the free spaces show, and pets of all species count.
    const guide = page.getByTestId('breeding-guide');
    const size = guide.getByTestId('stable-size');
    await expect(guide.getByTestId('stable-space')).toContainText('Set your stable size');
    await size.fill('29');
    await size.press('Tab');
    await expect(page.getByTestId('guide-room')).toContainText('so no release is needed');
    const used = Number((await guide.getByTestId('stable-space').innerText()).match(/\((\d+) stabled/)?.[1]);
    expect(used).toBeGreaterThan(2);
    await size.fill(String(used));
    await size.press('Tab');
    await expect(guide.getByTestId('stable-space')).toContainText('0 of');
    await expect(page.getByTestId('guide-room')).toContainText('Release 1 pet first');

    // More pets marked stabled than fit: the same warning in Next steps, Capture, My Pets and its dialog.
    await size.fill('1');
    await size.press('Tab');
    const over = page.getByTestId('stable-over');
    const tooMany = `${used} pets are marked stabled`;
    await expect(guide.getByTestId('stable-over')).toContainText(tooMany);
    await expect(guide.getByTestId('stable-over')).toContainText(`${used - 1} too many`);
    await page.getByTestId('tab-capture').click();
    await expect(over).toContainText(tooMany);
    await page.getByTestId('stable-over-show').click();
    await expect(page.getByTestId('my-pets')).toBeVisible();
    await expect(over).toContainText(tooMany);
    await expect(page.locator('[data-testid="roster"] tbody tr')).toHaveCount(used);
    // Correcting the size clears it.
    await page.getByTestId('stable-size').fill(String(used));
    await page.getByTestId('stable-size').press('Tab');
    await expect(over).toHaveCount(0);
    await page.getByTestId('tab-breed').click();
    await expect(guide.getByTestId('stable-space')).toContainText('0 of');

    await page.getByTestId('guide-check-pick').selectOption('Roach');
    await expect(page.getByTestId('guide-check-result')).toContainText('Keep');

    await pair.getByRole('button', { name: 'See every gene of this pair' }).click();
    // The lists hold the genes the grid marks, and change with the parent compared.
    for (const side of ['sire', 'dam']) {
      await page.locator(`[data-side="${side}"]`).click();
      const marked = await cells(page, 'gain').count();
      await expect(page.getByTestId('progress-gain').locator('h3')).toContainText(`can gain: ${marked} gene`);
      const risked = await cells(page, 'lose').count();
      await expect(page.getByTestId('progress-lose').locator('h3')).toContainText(`can lose: ${risked} gene`);
    }
    await cells(page, 'gain').first().click();
    await expect(page.getByTestId('progress-gene')).toContainText('A foal of this pair');
    await expect(page.getByTestId('progress-attributes').locator('tbody tr')).toHaveCount(7);
    await page.getByTestId('progress-back').click();
    await expect(pair).toBeVisible();
  });

  test('says what is missing when a species has no pair', async ({ page }) => {
    await openTargets(page, 'beewasp');
    await createTarget(page, 'Bees');
    await page.getByTestId('target-start').selectOption('best');
    await page.locator('[data-view="progress"]').click();
    await expect(page.getByTestId('guide-breed-now')).toContainText('You have 0 usable males and 1 usable female');
  });

  for (const width of [1200, 1400]) {
    test(`fits at ${width}px without sideways scrolling`, async ({ page }) => {
      await page.setViewportSize({ width, height: 850 });
      await openTargets(page);
      await createTarget(page);
      await page.getByTestId('target-scope').selectOption('Kurbone');
      await page.locator('[data-view="progress"]').click();
      expect(
        await page.getByTestId('breeding-guide').evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(0);
      await page.getByTestId('guide-pair').getByRole('button').click();
      for (const id of ['progress-grid', 'pair-progress']) {
        const overflow = await page.getByTestId(id).evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow, id).toBeLessThanOrEqual(0);
      }
    });
  }
});

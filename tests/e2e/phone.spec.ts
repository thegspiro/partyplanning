import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { CALLER } from './admin.ts';
import { addPasskeyDevice, signIn } from './helpers.ts';

test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

test('the menus open and close on a phone', async ({ page, browser }) => {
  await addPasskeyDevice(page);
  await signIn(page, CALLER);
  const main = page.getByRole('navigation', { name: 'Main' });
  const menu = page.getByRole('button', { name: 'Menu' });
  await expect(main).toBeHidden();
  await menu.tap();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await main.getByRole('link', { name: 'Parties' }).tap();
  await expect(page.getByRole('heading', { name: 'Parties', level: 1 })).toBeVisible();
  await expect(main).toBeHidden();

  await page.getByRole('link', { name: 'New party' }).tap();
  await page.getByLabel('Title').fill('Porch concert');
  await page.getByLabel('Starts').fill('2099-05-09T17:00');
  await page.getByRole('button', { name: 'Create party' }).tap();
  const pages = page.getByRole('navigation', { name: 'Party' });
  const pagesButton = page.getByRole('button', { name: 'All pages of this party' });
  await expect(pages).toBeHidden();
  await pagesButton.tap();
  await expect(pages.getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
  await pagesButton.tap();
  await expect(pages).toBeHidden();
  await pagesButton.tap();
  await pages.getByRole('link', { name: 'Guests' }).tap();
  await expect(page.getByRole('heading', { name: 'Guests', level: 1 })).toBeVisible();

  // Without JavaScript the links are simply there.
  const plain = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 390, height: 664 },
    storageState: await page.context().storageState(),
  });
  const plainPage = await plain.newPage();
  await plainPage.goto(page.url());
  await expect(plainPage.getByRole('navigation', { name: 'Party' })).toBeVisible();
  await expect(plainPage.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(plainPage.getByRole('button', { name: 'Menu' })).toBeHidden();
  await plain.close();
});

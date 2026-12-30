import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { CALLER, TEXTER } from './admin.ts';
import { addPasskeyDevice, expectPinned, expectUsable, signIn } from './helpers.ts';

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
  await expect(page.getByRole('heading', { name: 'Parties', level: 1, exact: true })).toBeVisible();
  await expect(main).toBeHidden();

  await page.getByRole('link', { name: 'New party' }).tap();
  await page.getByLabel('Title').fill('Porch concert');
  await page.getByLabel('Starts').fill('2099-05-09T17:00');
  await page.getByRole('button', { name: 'Create party' }).tap();
  const pages = page.getByRole('navigation', { name: 'Party' });
  await expect(pages).toBeHidden();
  // One button opens both menus.
  await menu.tap();
  await expect(main).toBeVisible();
  await expect(pages.getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(pages).toBeHidden();
  await menu.tap();
  await menu.tap();
  await expect(pages).toBeHidden();
  await menu.tap();
  await pages.getByRole('link', { name: 'Guests' }).tap();
  await expect(page.getByRole('heading', { name: 'Guests', level: 1 })).toBeVisible();
  await expect(pages).toBeHidden();
  await expect(menu).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('link', { name: 'Invite people' })).toBeInViewport({ ratio: 1 });

  // The home page shows the party as its envelope.
  await page.goto('/admin');
  await expectUsable(page);
  await page.getByRole('link', { name: /Porch concert.*Draft/ }).tap();
  await expect(page.getByRole('heading', { name: 'Porch concert', level: 1 })).toBeVisible();
  await page.getByRole('link', { name: 'All parties' }).tap();
  await expect(page.getByRole('heading', { name: 'Parties', level: 1, exact: true })).toBeVisible();
  await page.goto('/admin/parties/porch-concert/guests');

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

test('long forms keep their button in view, and guests see how to reply', async ({
  page,
  browser,
}) => {
  await addPasskeyDevice(page);
  await signIn(page, TEXTER);
  await page.goto('/admin/contacts/new');
  await page.getByLabel('First name').fill('Uma');
  await page.getByRole('button', { name: 'Add contact' }).click();
  await page.goto('/admin/parties/new');
  await expectPinned(
    page.getByRole('button', { name: 'Create party' }),
    page.getByLabel('What guests see of the guest list'),
  );
  // On a low screen, such as above a keyboard, the fields need the room.
  await page.setViewportSize({ width: 390, height: 400 });
  await page.evaluate('scrollTo(0, 0)');
  await expect(page.getByRole('button', { name: 'Create party' })).not.toBeInViewport();
  await page.setViewportSize({ width: 390, height: 664 });

  await page.getByLabel('Title').fill('Kite picnic');
  await page.getByLabel('Starts').fill('2099-05-16T12:00');
  await page.getByLabel('Plus-ones per invite').fill('2');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.goto('/admin/parties/kite-picnic/guests/add');
  await page.getByLabel('Uma').check();
  await page.getByRole('button', { name: 'Add invites' }).click();

  await page.goto('/admin/parties/kite-picnic/links');
  await expectUsable(page);
  const message = await page.getByLabel('Message', { exact: true }).inputValue();
  const link = /http\S+$/.exec(message)?.[0] ?? '';
  await page.goto('/admin/parties/kite-picnic/email');
  const invitation = page.getByRole('link', { name: 'Invitation', exact: true });
  await expectUsable(page);
  // The whole row can be tapped, not only its words.
  await invitation.click({ position: { x: 350, y: 22 } });
  await expect(page.getByLabel('Subject')).toBeVisible();

  // The pages of a party take its color.
  await page.goto('/admin/parties/kite-picnic/theme');
  await page.getByLabel('Envelope color').fill('#1f5f3a');
  await page.getByRole('button', { name: 'Save design' }).click();
  await page.goto('/admin/parties/kite-picnic/guests');
  await expectUsable(page);
  const header = page.getByRole('heading', { name: 'Guests', level: 1 }).locator('..');
  await expect(header).toHaveCSS('background-color', 'rgb(31, 95, 58)');

  const phone = await browser.newContext({
    viewport: { width: 390, height: 664 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });
  const guest = await phone.newPage();
  await guest.goto(link);
  await guest.getByRole('button', { name: 'Open your invitation' }).click();
  const title = guest.getByRole('heading', { name: 'Kite picnic' });
  const replyNow = guest.getByRole('link', { name: 'Reply now' });
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(replyNow).toBeInViewport({ ratio: 1 });
  await replyNow.click();
  await guest.getByLabel('Yes', { exact: true }).check();
  for (const person of await guest.locator('.coming').all()) await person.check();
  await expectPinned(
    guest.getByRole('button', { name: 'Send RSVP' }),
    guest.getByLabel('Message to the host'),
  );
  await expectUsable(guest);
  await phone.close();
});

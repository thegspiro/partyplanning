import { expect, test } from '@playwright/test';
import { WRITER } from './admin.ts';
import { addPasskeyDevice, expectUsable, signIn } from './helpers.ts';

test('a host is led through a party, and forms prevent mistakes', async ({ page }) => {
  await addPasskeyDevice(page);
  await signIn(page, WRITER);
  await page.goto('/admin/contacts/new');
  await page.getByLabel('First name').fill('Vera');
  await page.getByRole('button', { name: 'Add contact' }).click();

  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Lantern walk');
  await page.getByLabel('Starts').fill('2099-10-03T19:00');
  // Leaving would lose this, so the browser asks. Staying keeps it.
  const asked = page.waitForEvent('dialog');
  const leaving = page.getByRole('link', { name: 'Contacts' }).click();
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  await leaving;
  await expect(page.getByLabel('Title')).toHaveValue('Lantern walk');
  // A mistake is where typing goes on.
  await page.getByLabel('Ends').fill('2099-10-03T18:00');
  await page.getByRole('button', { name: 'Create party' }).click();
  await expect(page.getByLabel('Ends')).toBeFocused();
  await page.getByLabel('Ends').fill('');
  await page.getByRole('button', { name: 'Create party' }).click();

  // The overview leads from one step to the next.
  await expect(page.getByRole('heading', { name: 'Invite your first guests' })).toBeVisible();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Invite people' }).click();
  await page.getByLabel('Vera').check();
  await page.getByRole('button', { name: 'Add invites' }).click();
  const menu = page.getByRole('navigation', { name: 'Party' });
  await expect(menu.getByRole('link', { name: 'Guests' })).toHaveAttribute('aria-current', 'page');
  await menu.getByRole('link', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByRole('heading', { name: 'Send the invitations' })).toBeVisible();

  // What cannot be undone is asked first.
  await menu.getByRole('link', { name: 'Guests' }).click();
  await page.getByRole('link', { name: 'Vera' }).click();
  const url = await page.getByLabel('Personal link').inputValue();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByText('Copied.')).toBeVisible();
  expect(await page.evaluate('navigator.clipboard.readText()')).toBe(url);
  const revoke = page.getByRole('button', { name: 'Revoke invite' });
  await revoke.click();
  const question = page.getByRole('dialog', { name: /Its link stops working/ });
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await expectUsable(page);
  await page.keyboard.press('Escape');
  await expect(question).toBeHidden();
  await expect(page.getByText('This invite is revoked')).toBeHidden();
  await revoke.click();
  await question.getByRole('button', { name: 'Revoke invite' }).click();
  await expect(page.getByText('This invite is revoked')).toBeVisible();

  // A second click while the first is on its way sends nothing.
  await menu.getByRole('link', { name: 'Overview' }).click();
  await page.getByLabel('New note').fill('Bring more candles');
  let sends = 0;
  await page.route('**/notes', async (route) => {
    sends += 1;
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  await page.getByRole('button', { name: 'Add note' }).dblclick();
  await expect(page.locator('.note-body')).toHaveText(['Bring more candles']);
  expect(sends).toBe(1);
});

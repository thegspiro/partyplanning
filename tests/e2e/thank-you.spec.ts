import { expect, test } from '@playwright/test';
import { THANKER } from './admin.ts';
import { addPasskeyDevice, expectUsable, signIn } from './helpers.ts';

test('from who came to a thank-you note on its way', async ({ page }) => {
  await addPasskeyDevice(page);
  await signIn(page, THANKER);
  for (const name of ['Fay', 'Gus']) {
    await page.goto('/admin/contacts/new');
    await page.getByLabel('First name').fill(name);
    await page.getByLabel('Email').fill(`${name.toLowerCase()}@example.com`);
    await page.getByRole('button', { name: 'Add contact' }).click();
  }
  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Cider evening');
  await page.getByLabel('Starts').fill('2026-10-03T18:00');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.goto('/admin/parties/cider-evening/guests/add');
  await page.getByLabel('Fay').check();
  await page.getByLabel('Gus').check();
  await page.getByRole('button', { name: 'Add invites' }).click();

  await page.getByRole('link', { name: 'Attendance' }).click();
  await expectUsable(page);
  await page.getByLabel('People who came from Fay').fill('2');
  await page.getByLabel('People who came from Gus').fill('0');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Attendance saved');
  await expectUsable(page);

  await page.getByRole('link', { name: 'Write thank-you notes' }).click();
  await expect(page.getByLabel('Thank Fay')).toBeChecked();
  await expect(page.getByLabel('Thank Gus')).not.toBeChecked();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Message for everyone for Fay' }).click();
  await page
    .getByLabel('Note')
    .fill('Dear {{guest_first_name}},\n\nThank you for the **plum jam**. We finished it already!');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByRole('status')).toContainText('The note is saved');
  await expectUsable(page);

  await page.getByRole('link', { name: 'Back to thank-you notes' }).click();
  await page.getByRole('button', { name: 'Review and send' }).click();
  await expect(page.getByText('This sends 1 email.')).toBeVisible();
  await expect(page.getByText('Dear Fay,')).toBeVisible();
  await expect(page.getByText('To Fay (fay@example.com)')).toBeVisible();
  await expectUsable(page);
  await page.getByRole('button', { name: 'Send 1 email' }).click();
  await expect(page.getByRole('status')).toContainText('1 thank-you email is on the way');
  await expect(page.getByLabel('Thank Fay')).toBeHidden();
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('row', { name: 'Fay' })).toContainText('Sent', { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await expectUsable(page);
});

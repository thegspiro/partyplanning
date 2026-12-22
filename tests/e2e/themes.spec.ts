import { expect, test } from '@playwright/test';
import sharp from 'sharp';
import { DESIGNER } from './admin.ts';
import { addPasskeyDevice, expectUsable, signIn } from './helpers.ts';

test('an admin designs an invitation and a guest opens it', async ({ page, browser }) => {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  await addPasskeyDevice(page);
  await signIn(page, DESIGNER);
  await page.goto('/admin/contacts/new');
  await page.getByLabel('First name').fill('Dora');
  await page.getByRole('button', { name: 'Add contact' }).click();
  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Harvest supper');
  await page.getByLabel('Starts').fill('2099-10-03T18:00');
  await page.getByLabel('Venue').fill('The barn');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();

  await page.getByRole('link', { name: 'Invitation design' }).click();
  await expectUsable(page);
  await page.getByLabel('Envelope color').fill('#1f4d3a');
  await page.getByLabel('Card color').fill('#10231b');
  await page.getByLabel('Letters on the seal').fill('H&S');
  await page.getByLabel('Card picture').setInputFiles({
    name: 'leaves.png',
    mimeType: 'image/png',
    buffer: await sharp({
      create: { width: 600, height: 400, channels: 3, background: '#335544' },
    })
      .png()
      .toBuffer(),
  });
  await page.getByRole('button', { name: 'Save design' }).click();
  await expect(page.getByRole('status')).toContainText('Saved');
  await expect(page.getByRole('img', { name: 'Current card picture' })).toBeVisible();
  await expectUsable(page);

  // Preview: with motion, then by keyboard with reduced motion.
  await page.getByRole('link', { name: 'Preview the invitation' }).click();
  const title = page.getByRole('heading', { name: 'Harvest supper' });
  await expect(title).toBeHidden();
  await expect(page.getByText('Alex & Sam')).toBeVisible();
  await page.getByRole('button', { name: 'Open your invitation' }).press('Enter');
  await expect(title).toBeFocused();
  await expect(page.getByText('The barn')).toBeVisible();
  await expect(page).toHaveURL(/opening=1/);
  await expectUsable(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await expect(title).toBeHidden();
  await page.getByRole('button', { name: 'Open your invitation' }).click();
  await expect(title).toBeFocused();

  await page.goto('/admin/parties/harvest-supper/guests');
  await page.getByRole('link', { name: 'Invite people' }).click();
  await page.getByLabel('Dora').check();
  await page.getByRole('button', { name: 'Add invites' }).click();
  await page.getByRole('link', { name: 'Dora' }).click();
  const link = await page.getByLabel('Personal link').inputValue();

  // Without JavaScript the page itself comes up at once.
  const basic = await (await browser.newContext({ javaScriptEnabled: false })).newPage();
  await basic.goto(link);
  await expect(basic.getByRole('heading', { name: 'Harvest supper' })).toBeVisible();
  await expect(basic.getByRole('button', { name: 'Open your invitation' })).toBeHidden();

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(link);
  const reported = guest.waitForResponse((response) => response.url().endsWith('/viewed'));
  await guest.getByRole('button', { name: 'Skip animation' }).click();
  await expect(guest.getByRole('heading', { name: 'Harvest supper' })).toBeFocused();
  expect((await reported).status()).toBe(204);
  await guest.getByRole('link', { name: 'Reply now' }).click();
  await expectUsable(guest);
  await guest.goBack();
  await guest.getByRole('link', { name: 'Open the invitation again' }).click();
  await expect(guest.getByRole('button', { name: 'Open your invitation' })).toBeVisible();

  await page.goto('/admin/parties/harvest-supper/tracking');
  await expect(page.getByText('Not yet')).toHaveCount(1);
  expect(problems).toEqual([]);
});

import { expect, test, type Page } from '@playwright/test';
import { HOST } from './admin.ts';
import { addCamera, addPasskeyDevice, expectUsable, showToCamera, signIn } from './helpers.ts';

/** Waits until the party's Email page says that nothing is left to go out. */
async function emailsDelivered(page: Page, sent: number) {
  await expect(async () => {
    await page.goto('/admin/parties/lake-weekend/email');
    await expect(page.getByRole('cell', { name: /^Sent/ })).toHaveCount(sent, { timeout: 500 });
  }).toPass({ timeout: 15_000 });
}

// The features have tests of their own. This one is about using them together.
test('one party from a date poll to thank-you notes', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const party = '/admin/parties/lake-weekend';
  await addPasskeyDevice(page);
  await signIn(page, HOST);
  await page.goto('/admin/contacts/new');
  await page.getByLabel('First name').fill('Ida');
  await page.getByLabel('Email').fill('ida@example.com');
  await page.getByRole('button', { name: 'Add contact' }).click();

  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Lake weekend');
  await page.getByLabel('Starts').fill('2099-08-07T15:00');
  await page.getByLabel('Venue').fill('The boathouse');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.goto(`${party}/guests/add`);
  await page.getByLabel('Ida').check();
  await page.getByRole('button', { name: 'Add invites' }).click();
  await page.goto(`${party}/addresses`);
  await page.getByLabel('Ask guests for their mailing address').check();
  await page.getByRole('button', { name: 'Save' }).click();
  await expectUsable(page);

  // The vote is asked for by email.
  await page.goto(`${party}/dates`);
  await page.getByRole('button', { name: 'Add date' }).click();
  await page.getByLabel('Starts').fill('2099-08-14T15:00');
  await page.getByRole('button', { name: 'Add date' }).click();
  await page.getByRole('button', { name: 'Start the vote' }).click();
  await page.getByRole('link', { name: 'Ask by email' }).click();
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByRole('heading', { name: 'Or send it later' })).toBeVisible();
  await expectUsable(page);
  await page.getByRole('button', { name: 'Send to 1 person' }).click();
  await emailsDelivered(page, 1);
  await page.getByRole('link', { name: 'Reminders and alerts' }).click();
  await expect(page.getByText('no reminders are sent until you pick one')).toBeVisible();
  await expectUsable(page);

  await page.goto(`${party}/links?show=all`);
  const message = await page.getByLabel('Message', { exact: true }).inputValue();
  const link = /http\S+$/.exec(message)?.[0] ?? '';
  const guest = await (await browser.newContext()).newPage();
  await guest.goto(link);
  await guest.getByRole('button', { name: 'Open your invitation' }).press('Enter');
  // The address does not have to wait for the date.
  await guest.getByRole('link', { name: 'Add your address' }).click();
  await guest.getByLabel('Street address').fill('5 Pier Road');
  await guest.getByLabel('City').fill('Falls Church');
  await guest.getByLabel('State or region').fill('VA');
  await guest.getByLabel('ZIP or postal code').fill('22046');
  await expectUsable(guest);
  await guest.getByRole('button', { name: 'Send address' }).click();
  await expect(guest.getByRole('status')).toContainText('Your address was sent');
  await expectUsable(guest);
  await guest.getByRole('link', { name: 'Vote on the dates' }).click();
  await guest
    .getByRole('group', { name: /August 7/ })
    .getByLabel('No')
    .check();
  await guest
    .getByRole('group', { name: /August 14/ })
    .getByLabel('Yes')
    .check();
  await guest.getByRole('button', { name: 'Save my votes' }).click();
  await expect(guest.getByRole('status')).toContainText('Your votes are saved');

  await page.goto(`${party}/dates`);
  await page
    .getByRole('region', { name: /August 14/ })
    .getByRole('button', { name: 'Pick this date' })
    .click();
  await page.getByRole('link', { name: 'Email the invitation' }).click();
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.locator('.email-preview')).toContainText('Friday, August 14, 2099');
  await page.getByRole('button', { name: 'Send to 1 person' }).click();
  await emailsDelivered(page, 2);

  await guest.goto(link);
  await guest.getByRole('link', { name: 'Reply now' }).click();
  await guest.getByLabel('Yes', { exact: true }).check();
  await guest.getByRole('button', { name: 'Send RSVP' }).click();
  await expect(guest.getByRole('status')).toContainText('Your RSVP is saved');
  await expectUsable(guest);
  await emailsDelivered(page, 3);
  await page.goto(`${party}/addresses`);
  await expect(page.getByRole('row', { name: /Ida/ })).toContainText('5 Pier Road');
  await expect(page.getByRole('row', { name: /Ida/ })).toContainText('Yes');

  // At the door, the host scans the code on the guest's own page.
  await guest.goto(link);
  await guest.getByText('Show QR code').click();
  const code = guest.getByAltText('QR code of your personal invitation link');
  await expect(code).toBeVisible();
  const address = await code.getAttribute('src');
  await addCamera(page);
  await page.goto(`${party}/checkin`);
  await page.getByRole('button', { name: 'Scan codes with the camera' }).click();
  await showToCamera(page, address);
  await expect(page.getByRole('heading', { name: 'Ida' })).toBeVisible();
  await page.getByRole('button', { name: 'Check in', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Ida: 1 person here');
  await page.goto(`${party}/attendance`);
  await expect(page.getByLabel('People who came from Ida')).toHaveValue('1');

  // The day after.
  await page.goto(`${party}/photos`);
  await page.getByLabel('Identifier').fill('b'.repeat(32));
  await page.getByLabel('Secret key').fill('gallery-key');
  await page.getByRole('button', { name: 'Use this gallery' }).click();
  await page.goto(`${party}/edit`);
  await page.getByLabel('Starts').fill('2026-08-14T15:00');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'End party' }).click();
  await guest.goto(link);
  await expect(guest.getByRole('heading', { name: 'This event has ended' })).toBeVisible();
  await expect(guest.getByRole('link', { name: 'See the photos' })).toBeVisible();
  await guest.goto(`${link}/address`);
  await expect(guest.getByRole('heading', { name: 'This event has ended' })).toBeVisible();

  await page.goto(`${party}/email`);
  await expect(page.getByRole('link', { name: 'Photos', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Invitation', exact: true })).toHaveCount(0);
  await expectUsable(page);
  await page.getByRole('link', { name: 'Photos', exact: true }).click();
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByRole('heading', { name: 'Or send it later' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Send to 1 person' }).click();
  await emailsDelivered(page, 4);
  await page.goto(`${party}/thank-you`);
  await expect(page.getByLabel('Thank Ida')).toBeChecked();
  await page.getByRole('button', { name: 'Review and send' }).click();
  await page.getByRole('button', { name: 'Send ticked emails' }).click();
  await expect(page.getByRole('status')).toContainText('1 thank-you email is on the way');
  await emailsDelivered(page, 5);
  await page.goto(`${party}/tracking`);
  await expectUsable(page);
  await page.goto('/admin/audit');
  for (const text of ['Checked them in (1 person)', 'Sent thank-you notes (1 person)']) {
    await expect(page.getByRole('row', { name: text }).first()).toBeVisible();
  }
  await expectUsable(page);
});

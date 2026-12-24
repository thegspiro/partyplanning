import { expect, test } from '@playwright/test';
import { SENDER } from './admin.ts';
import { addPasskeyDevice, expectUsable, signIn } from './helpers.ts';

// One test, because the passkey is set up at the first sign-in.
test('an admin previews an invitation, sends it, and copies a link to send elsewhere', async ({
  page,
}) => {
  await addPasskeyDevice(page);
  await signIn(page, SENDER);
  await page.goto('/admin/contacts/new');
  await page.getByLabel('First name').fill('Zoë');
  await page.getByLabel('Email').fill('zoe@example.com');
  await page.getByRole('button', { name: 'Add contact' }).click();

  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Harvest supper');
  await page.getByLabel('Starts').fill('2099-09-21T18:30');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByRole('link', { name: 'Guests' }).click();
  await page.getByRole('link', { name: 'Invite people' }).click();
  await page.getByLabel('Zoë').check();
  await page.getByRole('button', { name: 'Add invites' }).click();

  await page.getByLabel('Party').getByRole('link', { name: 'Email' }).click();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Invitation', exact: true }).click();
  await expectUsable(page);
  await page.getByLabel('Subject').fill('Supper with {{guest_nmae}}');
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByText('{{guest_nmae}} does not mean anything')).toBeVisible();
  await page.getByLabel('Subject').fill('Supper with {{guest_first_name}}');
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByText('Supper with Zoë')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open your invitation' })).toBeVisible();
  await expectUsable(page);

  await page.getByRole('button', { name: 'Send to 1 person' }).click();
  await expect(page.getByText('Your emails are on their way')).toBeVisible();
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('cell', { name: /^Sent/ })).toBeVisible();
  }).toPass();
  await expectUsable(page);

  await page.getByRole('link', { name: 'RSVP confirmation' }).click();
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByText('Your reply: Yes, 1 person')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Send/ })).toHaveCount(0);
  await expectUsable(page);
  await page.getByRole('link', { name: /^Back to emails/ }).click();

  await page.getByRole('link', { name: 'Reminders and alerts' }).click();
  await page.getByLabel('Remind guests who are coming').selectOption('3 days before');
  await page.getByLabel(SENDER.name).selectOption('One daily summary');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Starts Friday, September 18, 2099 at 10:00 AM EDT')).toBeVisible();
  await expect(page.getByLabel(SENDER.name)).toHaveValue('daily');
  await expectUsable(page);
  await page.getByRole('link', { name: /^Back to emails/ }).click();

  await page.getByRole('link', { name: 'Party update' }).click();
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.getByLabel('When').fill('2099-09-22T10:00');
  await page.getByRole('button', { name: 'Send at this time' }).click();
  await expect(page.getByText('Choose a time before the party starts.')).toBeVisible();
  await expectUsable(page);
  await page.getByLabel('When').fill('2099-09-01T10:00');
  await page.getByRole('button', { name: 'Send at this time' }).click();
  await expect(page.getByText('Your email is planned')).toBeVisible();
  await expectUsable(page);
  await page.getByRole('link', { name: /^Change Party update/ }).click();
  await expect(page.getByLabel('When')).toHaveValue('2099-09-01T10:00');
  await expectUsable(page);
  await page.getByRole('link', { name: /^Back to emails/ }).click();
  await page.getByRole('button', { name: /^Stop Party update/ }).click();
  await expect(page.getByText('The planned email will not be sent.')).toBeVisible();

  await page.getByRole('link', { name: 'Tracking' }).click();
  await expect(page.getByRole('row', { name: /Zoë/ })).toContainText('By email');
  await expectUsable(page);

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('link', { name: 'Send links' }).click();
  await page.getByRole('link', { name: /^Everyone/ }).click();
  await expectUsable(page);
  await page.getByRole('button', { name: 'Copy message' }).click();
  await expect(page.getByText('Copied.')).toBeVisible();
  expect(await page.evaluate<string>('navigator.clipboard.readText()')).toMatch(
    /^Hi Zoë! .*http:\/\/localhost:\d+\/i\/[\w-]{22}$/s,
  );
  await page.getByRole('button', { name: 'Mark as sent' }).click();
  await expect(page.getByRole('button', { name: 'Mark as not sent' })).toBeVisible();

  // Once the party is over, the photos are what is left to tell guests about.
  const link = await page.evaluate<string>('navigator.clipboard.readText()');
  const inviteUrl = /http\S+$/.exec(link)?.[0] ?? '';
  await page.getByLabel('Party').getByRole('link', { name: 'Overview' }).click();
  await page.getByRole('link', { name: 'Manage photos' }).click();
  await page.getByLabel('Identifier').fill('a'.repeat(32));
  await page.getByLabel('Secret key').fill('gallery-key');
  await page.getByRole('button', { name: 'Use this gallery' }).click();
  await page.getByLabel('Party').getByRole('link', { name: 'Overview' }).click();
  // Photos open when the party starts.
  await page.getByRole('link', { name: 'Edit' }).click();
  await page.getByLabel('Starts').fill('2025-09-21T18:30');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'End party' }).click();
  await page.getByLabel('Party').getByRole('link', { name: 'Email' }).click();
  await page.getByRole('link', { name: 'Photos' }).click();
  await page.getByLabel('Every guest').check();
  await page.getByRole('button', { name: 'Preview' }).click();
  await expect(page.getByRole('link', { name: 'See the photos' })).toBeVisible();
  await expectUsable(page);
  await page.getByRole('button', { name: 'Send to 1 person' }).click();
  await expect(page.getByText('Your emails are on their way')).toBeVisible();
  await page.goto(inviteUrl);
  await expect(page.getByRole('heading', { name: 'This event has ended' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'See the photos' })).toHaveAttribute(
    'href',
    `${new URL(inviteUrl).pathname}/photos`,
  );
  await expectUsable(page);

  await expect(async () => {
    await page.goto('/admin/email');
    await expect(page.getByText('2 of at most 400')).toBeVisible();
  }).toPass();
  await expectUsable(page);
});

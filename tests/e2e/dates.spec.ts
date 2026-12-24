import { expect, test } from '@playwright/test';
import { PLANNER } from './admin.ts';
import { addPasskeyDevice, expectUsable, signIn } from './helpers.ts';

test('guests vote on the date and the admin picks it', async ({ page, browser }) => {
  await addPasskeyDevice(page);
  await signIn(page, PLANNER);
  for (const name of ['Maya', 'Noor']) {
    await page.goto('/admin/contacts/new');
    await page.getByLabel('First name').fill(name);
    await page.getByRole('button', { name: 'Add contact' }).click();
  }
  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Book club picnic');
  await page.getByLabel('Starts').fill('2099-05-01T15:00');
  await page.getByLabel('Venue').fill('Riverside park');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByRole('link', { name: 'Guests' }).click();
  await page.getByRole('link', { name: 'Invite people' }).click();
  await page.getByLabel('Maya').check();
  await page.getByLabel('Noor').check();
  await page.getByRole('button', { name: 'Add invites' }).click();

  await page.getByRole('link', { name: 'Date poll' }).click();
  await expectUsable(page);
  // The party's own date is filled in as the first idea.
  await page.getByRole('button', { name: 'Add date' }).click();
  await page.getByLabel('Starts').fill('2099-04-01T15:00');
  await page.getByLabel('Ends').fill('2099-04-01T14:00');
  await page.getByRole('button', { name: 'Add date' }).click();
  await expect(page.getByText('The end must be after the start.')).toBeVisible();
  await expectUsable(page);
  await page.getByLabel('Starts').fill('2099-05-02T15:00');
  await page.getByLabel('Ends').fill('2099-05-02T18:00');
  await page.getByRole('button', { name: 'Add date' }).click();
  await page.getByRole('button', { name: 'Start the vote' }).click();
  await expect(page.getByRole('status')).toContainText('Voting is open');

  await page.getByRole('link', { name: 'Ask by text or chat' }).click();
  await expect(page.getByRole('link', { name: 'No vote yet (2)' })).toBeVisible();
  await expectUsable(page);
  const message = await page.getByLabel('Message', { exact: true }).first().inputValue();
  expect(message).toContain('Which dates work for you?');
  const link = /http\S+$/.exec(message)?.[0] ?? '';

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(link);
  const envelope = guest.getByRole('button', { name: 'Open your invitation' });
  await expect(guest.locator('.opening-when')).toHaveText('Date to be decided');
  await expectUsable(guest);
  await envelope.press('Enter');
  await expect(guest.getByText('To be decided', { exact: true })).toBeVisible();
  await expect(guest.getByRole('link', { name: 'Reply now' })).toHaveCount(0);
  await expectUsable(guest);
  await guest.getByRole('link', { name: 'Vote on the dates' }).click();
  await guest.getByRole('group', { name: /May 1/ }).getByLabel('If needed').check();
  await guest.getByRole('group', { name: /May 2/ }).getByLabel('Yes').check();
  await expectUsable(guest);
  await guest.getByRole('button', { name: 'Save my votes' }).click();
  await expect(guest.getByRole('status')).toContainText('Your votes are saved');
  await expectUsable(guest);

  await page.getByRole('link', { name: 'Date poll' }).click();
  await expect(page.getByText('Still to vote: 1 of 2')).toBeVisible();
  const saturday = page.getByRole('region', { name: /May 2/ });
  await expect(saturday.getByText('Suits the most guests')).toBeVisible();
  await saturday.getByText('Who voted').click();
  await expectUsable(page);
  await saturday.getByRole('button', { name: 'Pick this date' }).click();
  await expect(page.getByRole('status')).toContainText('The date is set');
  await expectUsable(page);

  await guest.goto(link);
  const when = guest.getByRole('region', { name: 'When' });
  await expect(when.getByText('Saturday, May 2, 2099')).toBeVisible();
  await expect(guest.getByRole('link', { name: 'Add to calendar' })).toBeVisible();
  await guest.getByRole('link', { name: 'Reply now' }).click();
  await expect(guest.getByLabel('Yes', { exact: true })).toBeVisible();
});

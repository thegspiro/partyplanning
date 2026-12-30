import { expect, test, type Page } from '@playwright/test';
import { addPasskeyDevice, expectUsable, signIn } from './helpers.ts';

/** Fills in the party form with a party in the far future and turns it on. */
async function createParty(page: Page) {
  await page.goto('/admin/parties/new');
  await expectUsable(page);
  await page.getByLabel('Title').fill('Midsummer dinner');
  await page.getByLabel('Starts').fill('2099-06-21T18:30');
  await page.getByLabel('Venue').fill('Our garden');
  await page.getByLabel('Address (optional)').fill('1 Main St, Springfield');
  await page.getByLabel('Show the address and map link only').check();
  await page.getByLabel('Message to guests').fill('Bring a **blanket**.');
  await page.getByLabel('Plus-ones per invite').fill('2');
  await page.getByLabel('Maximum headcount').fill('2');
  await page.getByLabel('What guests see').selectOption('opted_in_names');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
}

test('from an invite to an RSVP and back to the admin', async ({ page, browser }) => {
  await addPasskeyDevice(page);
  await signIn(page);
  for (const name of ['Ana', 'Ben']) {
    await page.goto('/admin/contacts/new');
    await page.getByLabel('First name').fill(name);
    await page.getByRole('button', { name: 'Add contact' }).click();
  }
  await createParty(page);
  await expectUsable(page);

  await page.getByRole('link', { name: 'Extra details' }).click();
  await page.getByLabel('Parking', { exact: true }).last().fill('Use gate 4');
  await page.getByRole('group', { name: 'Parking' }).getByLabel('Only for guests').check();
  await expectUsable(page);
  await page.getByRole('button', { name: 'Save details' }).click();

  await page.getByRole('link', { name: 'RSVP questions' }).click();
  await page.getByLabel('Question', { exact: true }).fill('Any song requests?');
  await page.getByRole('button', { name: 'Add question' }).click();
  await expect(page.getByText('Any song requests?')).toBeVisible();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Edit Any song requests?' }).click();
  await expectUsable(page);

  await page.goBack();
  await page.getByRole('link', { name: 'Food', exact: true }).first().click();
  await page.getByLabel('How food is served').selectOption('plated');
  await page.getByLabel('Ask guests what they are bringing').check();
  await page.getByLabel('Show guests what others are bringing').check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByLabel('Course', { exact: true }).fill('Main course');
  await page.getByLabel('Options', { exact: false }).first().fill('Salmon\nMushroom pie');
  await expect(page.getByLabel('Ask each guest to choose')).toBeChecked();
  await page.getByRole('button', { name: 'Add course' }).click();
  await expect(page.getByText('Salmon · Mushroom pie')).toBeVisible();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Edit Main course' }).click();
  await expectUsable(page);

  await page.goBack();
  await page.getByRole('link', { name: 'Addresses' }).click();
  await page.getByLabel('Ask guests for their mailing address').check();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByLabel('Ask guests for their mailing address')).toBeChecked();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Guests' }).click();
  await page.getByRole('link', { name: 'Invite people' }).click();
  await expectUsable(page);
  await page.getByLabel('Ana').check();
  await page.getByLabel('Ben').check();
  await page.getByLabel('One invite for all of them').check();
  await page.getByLabel('Household name').fill('Ana and Ben');
  await page.getByLabel('Second tier').check();
  await page.getByRole('button', { name: 'Add invites' }).click();
  await expect(page.getByRole('status')).toContainText('Invites added to the second tier');
  await expectUsable(page);
  await page.getByLabel('Guess for Ana').selectOption('Likely');
  await page.getByLabel('Guess for Ben').selectOption('Maybe');
  await page.getByRole('button', { name: 'Save guesses' }).click();
  await expect(page.getByRole('status')).toContainText('Guesses saved');
  await expect(page.getByLabel('Guess for Ana')).toHaveValue('likely');
  await page.getByLabel('Select Ana and Ben').check();
  await page.getByRole('button', { name: 'Release selected' }).click();
  await expect(page.getByRole('status')).toContainText('Released');
  await expect(page.getByText('Plan for about 1 person')).toBeVisible();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Ana and Ben' }).click();
  await expectUsable(page);
  const link = await page.getByLabel('Personal link').inputValue();

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(link);
  const envelope = guest.getByRole('button', { name: 'Open your invitation' });
  await expect(envelope).toBeVisible();
  await expect(guest.getByText('Our garden')).toBeHidden();
  await expectUsable(guest);
  // It never stands still, which a click would wait for.
  await envelope.press('Enter');
  await expect(guest.getByRole('heading', { name: 'Midsummer dinner' })).toBeVisible();
  await expect(guest.getByText('Our garden')).toBeVisible();
  await expect(guest.getByText('You will see the address once you say yes.')).toBeVisible();
  await expect(guest.getByText('Use gate 4')).toBeHidden();
  await expect(envelope).toBeHidden();
  await expect(guest).toHaveURL(/\/party$/);
  await expectUsable(guest);
  await guest.getByRole('link', { name: 'Reply now' }).click();
  // Neither Back nor the link itself plays the opening a second time.
  await guest.goBack();
  await expect(guest.getByText('Our garden')).toBeVisible();
  await guest.goto(link);
  await expect(guest.getByText('Our garden')).toBeVisible();
  await guest.getByRole('link', { name: 'Reply now' }).click();

  await expect(guest.getByText('Only 2 places are left for you.')).toBeVisible();
  // Only what applies is on the page.
  await expect(guest.getByLabel('Main course').first()).toBeHidden();
  await guest.getByLabel('Yes', { exact: true }).check();
  await guest.getByLabel('Ana', { exact: true }).first().check();
  await guest.getByRole('group', { name: 'Ana' }).getByLabel('Main course').selectOption('Salmon');
  await guest.getByLabel('Guest 3 is coming').check();
  await guest.getByLabel('Their name').first().fill('Cleo');
  await expectUsable(guest);
  await guest.getByRole('button', { name: 'Send RSVP' }).click();
  await expect(guest.getByRole('alert')).toContainText('Not sent yet');
  await expectUsable(guest);
  await guest
    .getByRole('group', { name: 'Guest 3' })
    .getByLabel('Main course')
    .selectOption('Mushroom pie');
  await guest.getByLabel('What are you bringing?').fill('Elderflower cordial');
  await guest.getByLabel('Show my name on the guest list').check();
  await guest.getByRole('button', { name: 'Send RSVP' }).click();
  await expect(guest.getByRole('status')).toContainText('Your RSVP is saved');
  await expect(guest.getByText('Yes, 2 people')).toBeVisible();
  await expect(guest.getByText('1 Main St, Springfield')).toBeVisible();
  await expect(guest.getByText('Use gate 4')).toBeVisible();
  await expectUsable(guest);
  await expect(guest.getByRole('listitem').filter({ hasText: /^Cleo$/ })).toBeVisible();
  await expect(guest.getByText('Elderflower cordial (Ana, Cleo)')).toBeVisible();

  await guest.getByRole('link', { name: 'Add your address' }).click();
  await expectUsable(guest);
  await guest.getByLabel('Street address').fill('12 Elm Street');
  await guest.getByLabel('City').fill('Salem');
  await guest.getByRole('button', { name: 'Send address' }).click();
  await expect(guest.getByRole('alert')).toContainText('Not sent yet');
  await expectUsable(guest);
  await guest.getByLabel('State or region').fill('MA');
  await guest.getByLabel('ZIP or postal code').fill('01970');
  await guest.getByRole('button', { name: 'Send address' }).click();
  await expect(guest.getByRole('status')).toContainText('Your address was sent');
  await expect(guest.getByText('Your host has your address.')).toBeVisible();
  await expect(guest.getByText('12 Elm Street')).toHaveCount(0);
  await expectUsable(guest);

  await guest.getByRole('link', { name: 'Change your RSVP' }).click();
  await guest.getByLabel('No', { exact: true }).check();
  await expect(guest.getByLabel('Ana', { exact: true }).first()).toBeHidden();
  await guest.getByLabel('Yes', { exact: true }).check();
  await expect(guest.getByLabel('Their name').first()).toHaveValue('Cleo');

  await page.reload();
  await expect(page.getByText('Salmon')).toBeVisible();
  await page.goto('/admin/parties/midsummer-dinner/addresses');
  await expect(page.getByRole('row', { name: /Ana and Ben.*Salem, MA 01970.*Yes/ })).toBeVisible();
  await expectUsable(page);
  for (const name of ['Responses', 'Tracking']) {
    await page.goto('/admin/parties/midsummer-dinner');
    await page.getByRole('link', { name }).click();
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
    await expectUsable(page);
  }
  await page.goto('/admin/parties/midsummer-dinner/guests/qr-sheet');
  await expect(page.getByRole('img', { name: 'QR code for Ana and Ben' })).toBeVisible();
  await expectUsable(page);
});

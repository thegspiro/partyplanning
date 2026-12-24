import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { DECORATOR, DESIGNER } from './admin.ts';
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
  await page.getByLabel('Title').fill('Lantern supper');
  await page.getByLabel('Starts').fill('2099-10-03T18:00');
  await page.getByLabel('Venue').fill('The barn');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();

  await page.getByRole('link', { name: 'Invitation design' }).click();
  await expectUsable(page);
  const envelope = page.getByRole('group', { name: 'Envelope' });
  await envelope.getByLabel('Envelope color').fill('#1f4d3a');
  await envelope.getByLabel('Card color').fill('#10231b');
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
  const title = page.getByRole('heading', { name: 'Lantern supper' });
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

  await page.goto('/admin/parties/lantern-supper/guests');
  await page.getByRole('link', { name: 'Invite people' }).click();
  await page.getByLabel('Dora').check();
  await page.getByRole('button', { name: 'Add invites' }).click();
  await page.getByRole('link', { name: 'Dora' }).click();
  const link = await page.getByLabel('Personal link').inputValue();

  // Without JavaScript the page itself comes up at once.
  const basic = await (await browser.newContext({ javaScriptEnabled: false })).newPage();
  await basic.goto(link);
  await expect(basic.getByRole('heading', { name: 'Lantern supper' })).toBeVisible();
  await expect(basic.getByRole('button', { name: 'Open your invitation' })).toBeHidden();

  const guest = await (await browser.newContext()).newPage();
  await guest.goto(link);
  const reported = guest.waitForResponse((response) => response.url().endsWith('/viewed'));
  await guest.getByRole('button', { name: 'Skip animation' }).click();
  await expect(guest.getByRole('heading', { name: 'Lantern supper' })).toBeFocused();
  expect((await reported).status()).toBe(204);
  await guest.getByRole('link', { name: 'Reply now' }).click();
  await expectUsable(guest);
  await guest.goBack();
  await guest.getByRole('link', { name: 'Open the invitation again' }).click();
  await expect(guest.getByRole('button', { name: 'Open your invitation' })).toBeVisible();

  await page.goto('/admin/parties/lantern-supper/tracking');
  await expect(page.getByText('Not yet')).toHaveCount(2);
  expect(problems).toEqual([]);
});

/** Rubs over the whole foil, like a finger would. */
async function scratchFoil(page: Page) {
  const box = await page.locator('.ticket-foil').boundingBox();
  if (!box) throw new Error('no foil');
  await page.mouse.move(box.x + 5, box.y + 5);
  await page.mouse.down();
  for (let row = 0; row <= 5; row += 1) {
    const y = box.y + (box.height * (row + 0.5)) / 6;
    await page.mouse.move(box.x + (row % 2 ? 5 : box.width - 5), y, { steps: 12 });
  }
  await page.mouse.up();
}

test('every other design opens by tap, keyboard and with reduced motion', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(error.message));
  await addPasskeyDevice(page);
  await signIn(page, DECORATOR);
  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Costume ball');
  await page.getByLabel('Starts').fill('2099-10-31T19:00');
  await page.getByRole('button', { name: 'Create party' }).click();
  const title = page.getByRole('heading', { name: 'Costume ball' });

  for (const [name, own, button, taps] of [
    ['Scratch-off ticket', 'Foil color', 'Reveal without scratching', 1],
    ['Gift box', 'Ribbon color', 'Open your invitation', 1],
    ['Theater curtain', 'Words on the sign', 'Open your invitation', 1],
    ['Instant photo', 'Caption under the photo', 'Open your invitation', 4],
  ] as const) {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/admin/parties/costume-ball/theme');
    await page.getByRole('radio', { name }).check();
    await expect(page.getByLabel(own)).toBeVisible();
    await expect(page.getByLabel('Envelope color')).toBeHidden();
    await page.getByRole('button', { name: 'Save design' }).click();
    await expect(page.getByRole('status')).toContainText('Saved');
    await expectUsable(page);

    await page.getByRole('link', { name: 'Preview the invitation' }).click();
    const open = page.getByRole('button', { name: button });
    expect(await page.locator('.stage').boundingBox()).toMatchObject({ x: 0, y: 0 });
    for (let tap = 1; tap < taps; tap += 1) await open.press('Enter');
    await expect(page.locator('html')).not.toHaveClass(/is-open/);
    await open.press('Enter');
    await expect(title).toBeFocused();
    await expectUsable(page);

    await page.reload();
    if (name === 'Scratch-off ticket') await scratchFoil(page);
    // Playwright waits until a button stops moving, but guests tap a waving photo.
    else for (let tap = 0; tap < taps; tap += 1) await open.click({ force: true });
    await expect(title).toBeFocused();

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    await open.click();
    await expect(title).toBeFocused();
  }

  // A mistake in a design that is not picked would otherwise be impossible to find.
  await page.goto('/admin/parties/costume-ball/theme');
  await page.getByRole('radio', { name: 'Gift box' }).check();
  await page.getByLabel('Wrapping paper picture').setInputFiles({
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('not a picture'),
  });
  await page.getByRole('radio', { name: 'Envelope' }).check();
  await page.getByRole('button', { name: 'Save design' }).click();
  await expect(page.getByText('Choose a PNG, JPEG or WebP picture.')).toBeVisible();
  // The browser reports the refused form itself.
  expect(problems.filter((problem) => !problem.includes('422'))).toEqual([]);
});

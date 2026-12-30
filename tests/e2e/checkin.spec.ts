import { expect, test, type Page } from '@playwright/test';
import { GREETER } from './admin.ts';
import { addPasskeyDevice, expectUsable, signIn } from './helpers.ts';

test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

/** Gives the page a camera that sees whatever showToCamera holds up. */
const CAMERA = `
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  const context = canvas.getContext('2d');
  let picture = null;
  setInterval(() => {
    context.fillStyle = '#777';
    context.fillRect(0, 0, 640, 480);
    if (picture) context.drawImage(picture, 170, 90, 300, 300);
  }, 50);
  window.showToCamera = async (address) => {
    picture = null;
    if (!address) return;
    const image = new Image();
    image.src = address;
    await image.decode();
    picture = image;
  };
  navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(20);
`;

const show = (page: Page, address: string | null) =>
  page.evaluate(`window.showToCamera(${JSON.stringify(address)})`);

test('guests are let in by their code or by name', async ({ page }) => {
  await addPasskeyDevice(page);
  await signIn(page, GREETER);
  for (const name of ['Hal', 'Ivy']) {
    await page.goto('/admin/contacts/new');
    await page.getByLabel('First name').fill(name);
    await page.getByRole('button', { name: 'Add contact' }).click();
  }
  await page.goto('/admin/parties/new');
  await page.getByLabel('Title').fill('Harvest supper');
  await page.getByLabel('Starts').fill('2099-10-03T18:00');
  await page.getByRole('button', { name: 'Create party' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.goto('/admin/parties/harvest-supper/guests/add');
  await page.getByLabel('Hal').check();
  await page.getByLabel('Ivy').check();
  await page.getByRole('button', { name: 'Add invites' }).click();
  await page.getByRole('link', { name: 'Hal', exact: true }).click();
  const halsCode = await page.getByAltText('QR code of this link').getAttribute('src');

  await page.addInitScript(CAMERA);
  await page.goto('/admin/parties/harvest-supper/checkin');
  await expectUsable(page);
  await page.getByRole('button', { name: 'Scan codes with the camera' }).click();
  await expect(page.getByRole('button', { name: 'Turn the camera off' })).toBeVisible();
  await show(page, halsCode);
  await expect(page.getByRole('heading', { name: 'Hal' })).toBeVisible();
  const checkIn = page.getByRole('button', { name: 'Check in', exact: true });
  await expect(checkIn).toBeInViewport({ ratio: 1 });
  await expectUsable(page);
  await page.getByLabel('How many people are here').fill('0');
  await checkIn.click();
  await expect(page.getByText('Enter a whole number from 1 to 99.')).toBeVisible();
  await expect(page.getByLabel('How many people are here')).toBeFocused();
  await page.getByLabel('How many people are here').fill('2');
  await checkIn.click();
  await expect(page.getByRole('status')).toContainText('Hal: 2 people here');

  await expect(page.locator('#camera')).toBeInViewport({ ratio: 0.9 });

  // The camera still sees the code, which must not bring Hal up again.
  await page.waitForTimeout(1000);
  await expect(page.getByRole('status')).toBeVisible();
  await show(page, null);

  // By name, while the camera keeps running.
  await page.getByLabel('Find a guest by name').fill('iv');
  await page.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByRole('link', { name: 'Hal' })).toBeHidden();
  await page.getByRole('link', { name: 'Ivy' }).click();
  await checkIn.click();
  await expect(page.getByRole('status')).toContainText('Ivy: 1 person here');
  await expectUsable(page);

  // After a while out of view the code counts again, such as for someone who comes back.
  await page.waitForTimeout(3500);
  await show(page, halsCode);
  await expect(page.getByText('Already marked: 2 people here.')).toBeVisible();
  await expectUsable(page);
  await page.getByRole('button', { name: 'Not here after all' }).click();
  await expect(page.getByRole('status')).toContainText('not marked as here any more');
  await page.getByRole('button', { name: 'Turn the camera off' }).click();
  await expect(page.locator('#camera')).toBeHidden();

  await page.evaluate(
    `navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('', 'NotAllowedError'); }`,
  );
  await page.getByRole('button', { name: 'Scan codes with the camera' }).click();
  await expect(page.locator('#camera-problem')).toContainText('The camera is blocked');

  // What happened, and what to remember for the next party.
  await page.goto('/admin/audit');
  await expect(page.getByRole('row', { name: 'Checked them in (1 person)' })).toContainText('Ivy');
  await expectUsable(page);
  await page.getByLabel('About').selectOption('Parties');
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(page.getByText('Turned it on').first()).toBeVisible();
  await expect(page.getByText('Checked them in')).toBeHidden();
  await page.goto('/admin/parties/harvest-supper');
  await page.getByLabel('New note').fill('Two more tables outside');
  await page.getByRole('button', { name: 'Add note' }).click();
  await page.goto('/admin/notes?q=tables');
  await expect(page.getByText('Two more tables outside')).toBeVisible();
  await expectUsable(page);
  await page.getByRole('link', { name: 'Harvest supper' }).click();
  await expect(page.getByRole('heading', { name: 'Harvest supper', level: 1 })).toBeVisible();
});

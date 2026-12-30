import AxeBuilder from '@axe-core/playwright';
import { expect, type Locator, type Page } from '@playwright/test';
import { INVITER } from './admin.ts';

/** Gives the page a passkey device that approves every prompt. */
export async function addPasskeyDevice(page: Page) {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

/** What a phone cannot show or a finger can hardly hit. Checkboxes count with their label. */
const PHONE_PROBLEMS = `[
  ...[...document.querySelectorAll('.table-scroll')]
    .filter((table) => table.scrollWidth > table.clientWidth)
    .map((table) => 'cut off: ' + table.textContent.trim().slice(0, 40)),
  ...[...document.querySelectorAll('button, .button, .choices a, input, select, summary, .check, .checkbox')]
    .filter((control) => !control.matches('[type=checkbox], [type=radio]'))
    .filter((control) => control.checkVisibility() && control.getBoundingClientRect().height < 43.5)
    .map((control) => 'too small: ' + control.outerHTML.slice(0, 80)),
]`;

/** Checks accessibility, colors in light and dark mode included, and that the page fits a phone and can be used with a finger. */
export async function expectUsable(page: Page) {
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    const { violations } = await new AxeBuilder({ page }).analyze();
    const found = violations.map(({ id, nodes }) => [id, nodes.map(({ html }) => html)]);
    expect(found, `${colorScheme} mode`).toEqual([]);
  }
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 740 });
  const overflow = await page.evaluate<number>(
    'document.documentElement.scrollWidth - document.documentElement.clientWidth',
  );
  expect(overflow).toBe(0);
  expect(await page.evaluate<string[]>(PHONE_PROBLEMS)).toEqual([]);
  if (desktop) await page.setViewportSize(desktop);
}

/** Checks that the button of a long form is in view at its top, and does not hide the last field. */
export async function expectPinned(button: Locator, lastField: Locator) {
  const page = button.page();
  await page.evaluate('scrollTo(0, 0)');
  expect(
    await page.evaluate<number>('document.documentElement.scrollHeight / innerHeight'),
  ).toBeGreaterThan(2);
  await expect(button).toBeInViewport({ ratio: 1 });
  await lastField.focus();
  const bottom = 'document.activeElement.getBoundingClientRect().bottom';
  const top = 'document.querySelector(".save-bar").getBoundingClientRect().top';
  expect(await page.evaluate<number>(`${top} - ${bottom}`)).toBeGreaterThanOrEqual(0);
}

export async function enterPassword(page: Page, email: string, password: string) {
  await page.goto('/admin');
  await expect(page).toHaveURL('/admin/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
}

/** Signs in as an admin who has no passkey yet. Needs addPasskeyDevice first. */
export async function signIn(page: Page, admin = INVITER) {
  await enterPassword(page, admin.email, admin.password);
  await page.getByRole('button', { name: 'Create passkey' }).click();
  await page.getByRole('link', { name: 'I have saved them' }).click();
  await expect(page.getByText(`Welcome, ${admin.name}`)).toBeVisible();
}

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
  // On the prototype, because Safari's engine can make navigator.mediaDevices anew.
  MediaDevices.prototype.getUserMedia = async () => canvas.captureStream(20);
`;

/** Gives every page opened from now on a camera that sees what showToCamera holds up. */
export async function addCamera(page: Page) {
  await page.addInitScript(CAMERA);
}

/** Holds the picture at an address in front of the camera, or takes it away. */
export async function showToCamera(page: Page, address: string | null) {
  await page.evaluate(`window.showToCamera(${JSON.stringify(address)})`);
}

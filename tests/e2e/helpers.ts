import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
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

/** Checks accessibility, and that a phone does not have to scroll sideways. */
export async function expectUsable(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map(({ id, nodes }) => [id, nodes.map(({ html }) => html)])).toEqual([]);
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 740 });
  const overflow = await page.evaluate<number>(
    'document.documentElement.scrollWidth - document.documentElement.clientWidth',
  );
  expect(overflow).toBe(0);
  if (desktop) await page.setViewportSize(desktop);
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

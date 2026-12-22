import { readFile, rm } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN, RESET_EMAIL_FILE } from './admin.ts';

/** Gives the page a passkey device that approves every prompt. */
async function addPasskeyDevice(page: Page) {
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
async function expectUsable(page: Page) {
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

async function enterPassword(page: Page, email: string, password: string) {
  await page.goto('/admin');
  await expect(page).toHaveURL('/admin/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
}

test('admins can enrol, sign in, recover and invite each other', async ({ page, browser }) => {
  const problems: string[] = [];
  page.on('console', (message) => {
    // A refused form answers 4xx, which Chrome also reports in the console.
    if (message.type() === 'error' && !message.text().includes('status of 4')) {
      problems.push(message.text());
    }
  });
  await addPasskeyDevice(page);

  await page.goto('/admin/login');
  await expectUsable(page);
  await enterPassword(page, ADMIN.email, 'not the password');
  await expect(page.getByRole('alert')).toContainText('not right');

  await enterPassword(page, ADMIN.email, ADMIN.password);
  await expect(page.getByRole('heading', { name: 'Set up a passkey' })).toBeVisible();
  await expectUsable(page);
  await page.getByLabel('Name for this passkey').fill('Laptop');
  await page.getByRole('button', { name: 'Create passkey' }).click();

  await expect(page.getByRole('heading', { name: 'Save your recovery codes' })).toBeVisible();
  const codes = await page.getByRole('listitem').allTextContents();
  expect(codes).toHaveLength(10);
  await expectUsable(page);
  await page.getByRole('link', { name: 'I have saved them' }).click();
  await expect(page.getByText(`Welcome, ${ADMIN.name}`)).toBeVisible();
  await expectUsable(page);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await enterPassword(page, ADMIN.email, ADMIN.password);
  await expect(page.getByRole('heading', { name: 'Use your passkey' })).toBeVisible();
  await expectUsable(page);
  await page.getByRole('button', { name: 'Use passkey' }).click();
  await expect(page).toHaveURL('/admin');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await enterPassword(page, ADMIN.email, ADMIN.password);
  await page.getByRole('link', { name: 'recovery code' }).click();
  await expectUsable(page);
  await page.getByLabel('Recovery code').fill(codes[0]?.trim() ?? '');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('status')).toContainText('recovery code');
  await expect(page.getByText('You have 9 of 10 left')).toBeVisible();
  await expectUsable(page);

  // A forgotten password: the emailed link changes it, and the passkey is still needed.
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await rm(RESET_EMAIL_FILE, { force: true });
  await page.getByRole('link', { name: 'Forgot your password?' }).click();
  await expectUsable(page);
  await page.getByLabel('Email').fill(ADMIN.email);
  await page.getByRole('button', { name: 'Email me a link' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await expectUsable(page);
  const readLink = async () =>
    /<(http[^>]+)>/.exec(await readFile(RESET_EMAIL_FILE, 'utf8').catch(() => ''))?.[1] ?? '';
  await expect.poll(readLink).toContain('/admin/reset/');
  await page.goto(await readLink());
  await expectUsable(page);
  await page.getByLabel('Password', { exact: true }).fill('a brand new password');
  await page.getByLabel('Password again').fill('a brand new password');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Use your passkey' })).toBeVisible();
  await page.goto('/admin');
  await expect(page).toHaveURL('/admin/login/passkey');
  await page.getByRole('button', { name: 'Use passkey' }).click();
  await expect(page).toHaveURL('/admin');

  // Feature pages work behind the real session and CSRF check.
  await page.getByRole('link', { name: 'Parties' }).click();
  await expect(page.getByRole('heading', { name: 'Parties' })).toBeVisible();
  await expectUsable(page);

  await page.getByRole('link', { name: 'Tags' }).click();
  await page.getByLabel('Name').fill('Family');
  await page.getByRole('button', { name: 'Add tag' }).click();
  await expect(page.getByRole('link', { name: 'Edit Family' })).toBeVisible();

  await page.getByRole('link', { name: 'Admins' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Partner');
  await page.getByLabel('Email', { exact: true }).fill('partner@example.com');
  await expectUsable(page);
  await page.getByRole('button', { name: 'Create setup link' }).click();
  await expectUsable(page);
  const link = await page.getByLabel('Setup link').inputValue();

  const partner = await (await browser.newContext()).newPage();
  await addPasskeyDevice(partner);
  await partner.goto(link);
  await expectUsable(partner);
  await partner.getByLabel('Password', { exact: true }).fill('partner password');
  await partner.getByLabel('Password again').fill('partner password');
  await partner.getByRole('button', { name: 'Continue' }).click();
  await partner.getByRole('button', { name: 'Create passkey' }).click();
  await partner.getByRole('link', { name: 'I have saved them' }).click();
  await expect(partner.getByText('Welcome, Partner')).toBeVisible();

  expect(problems).toEqual([]);
});

test('a closed passkey prompt explains itself and can be retried', async ({ page }) => {
  await page.addInitScript({
    content: `navigator.credentials.get = () =>
      Promise.reject(new DOMException('dismissed', 'NotAllowedError'));`,
  });
  await enterPassword(page, 'partner@example.com', 'partner password');
  const button = page.getByRole('button', { name: 'Use passkey' });
  await button.click();
  await expect(page.getByText('closed or timed out')).toBeVisible();
  await expect(button).toBeEnabled();
});

import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { qrPng, qrSvg } from '../../src/invites/qr.ts';
import { hashToken, inviteLinks, isToken, redactTokens } from '../../src/invites/token.ts';

const links = inviteLinks('https://party.example.com', createSecretBox(randomBytes(32)));

test('a new link has 128 random bits and can be shown again', () => {
  const link = links.create();
  const url = links.url(link.sealed);
  expect(url).toMatch(/^https:\/\/party\.example\.com\/i\/[A-Za-z0-9_-]{22}$/);
  const token = url.slice(-22);
  expect(isToken(token)).toBe(true);
  expect(hashToken(token).equals(link.hash)).toBe(true);
  expect(links.url(links.create().sealed)).not.toBe(url);
});

test.each(['', 'short', 'a'.repeat(23), `${'a'.repeat(21)}/`, `${'a'.repeat(22)}\n`])(
  '%j is not a token',
  (value) => {
    expect(isToken(value)).toBe(false);
  },
);

test('logs keep only the first four characters of a token', () => {
  expect(redactTokens('/i/AbCdEfGhIjKlMnOpQrStUv/rsvp?x=1')).toBe('/i/AbCd…/rsvp?x=1');
  expect(redactTokens('/i/AbCdEfGhIjKlMnOpQrStUv')).toBe('/i/AbCd…');
  expect(redactTokens('/admin/parties/i-love-cake')).toBe('/admin/parties/i-love-cake');
});

test('QR codes come as SVG and PNG', async () => {
  const url = links.url(links.create().sealed);
  expect(await qrSvg(url)).toMatch(/^<svg .*<\/svg>\s*$/s);
  expect((await qrPng(url)).subarray(1, 4).toString()).toBe('PNG');
});

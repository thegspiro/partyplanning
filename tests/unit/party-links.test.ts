import { expect, test } from 'vitest';
import { mapUrl, slugify } from '../../src/parties/party.ts';

test('mapUrl searches for the encoded address', () => {
  expect(mapUrl({ address: '1 Main St, Apt #2 & Co', mapUrlOverride: null })).toBe(
    'https://www.google.com/maps/search/?api=1&query=1%20Main%20St%2C%20Apt%20%232%20%26%20Co',
  );
});

test('mapUrl prefers the override and is null without either', () => {
  expect(mapUrl({ address: 'x', mapUrlOverride: 'https://maps.example/p' })).toBe(
    'https://maps.example/p',
  );
  expect(mapUrl({ address: null, mapUrlOverride: null })).toBeNull();
});

test.each([
  ["Zoë's 40th: Party!", 'zoes-40th-party'],
  ['  --  ', 'party'],
  ['New!', 'new-party'],
  ['生日', 'party'],
  ['a'.repeat(100), 'a'.repeat(60)],
  [`${'a'.repeat(59)} b`, 'a'.repeat(59)],
])('slugify(%j)', (title, slug) => {
  expect(slugify(title)).toBe(slug);
});

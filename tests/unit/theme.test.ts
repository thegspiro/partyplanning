import { describe, expect, test } from 'vitest';
import { contrast, readableOn } from '../../src/themes/colors.ts';
import { THEME_KEYS, themeElements } from '../../src/themes/templates.ts';
import {
  DEFAULT_THEME,
  parseThemeForm,
  readTheme,
  themeCss,
  themeValues,
  usesImage,
} from '../../src/themes/theme.ts';

const PICTURE = `${'a1'.repeat(16)}.webp`;

/** What the form sends when nothing was changed. */
const untouched = Object.fromEntries([
  ['template', 'envelope'],
  ...themeElements('envelope').flatMap((element) =>
    element.kind === 'image' ? [] : [[element.key, element.fallback]],
  ),
]) as Record<string, string>;

function property(css: string, name: string): string {
  return new RegExp(`${name}: (.*);`).exec(css)?.[1] ?? '';
}

describe('templates', () => {
  test.each(THEME_KEYS)('%s has valid settings of its own', (key) => {
    const elements = themeElements(key);
    expect(new Set(elements.map((element) => element.key)).size).toBe(elements.length);
    for (const element of elements) {
      if (element.kind === 'choice') {
        expect(Object.keys(element.options)).toContain(element.fallback);
      } else if (element.kind === 'color') expect(element.fallback).toMatch(/^#[0-9a-f]{6}$/);
      else if (element.kind === 'text') {
        expect(element.fallback.length).toBeLessThanOrEqual(element.maxLength);
      }
    }
  });
});

describe('the design form', () => {
  test('keeps only what differs from the template', () => {
    expect(parseThemeForm(untouched)).toEqual({
      success: true,
      data: { theme: DEFAULT_THEME, removedImages: [] },
    });
    const changed = parseThemeForm({
      ...untouched,
      template: 'none',
      envelopeColor: '#ABCDEF',
      sealInitials: ' G&P ',
      remove_cardImage: 'on',
    });
    expect(changed).toMatchObject({
      data: {
        theme: { template: null, settings: { envelopeColor: '#abcdef', sealInitials: 'G&P' } },
        removedImages: ['cardImage'],
      },
    });
  });

  test.each([
    ['envelopeColor', 'red; } body { display: none'],
    ['envelopeColor', ''],
    ['sealInitials', 'ABCD'],
    ['liner', '../../secret'],
    ['lettering', 'Comic Sans'],
    ['template', 'scratch'],
  ])('refuses %s = %j', (key, value) => {
    const result = parseThemeForm({ ...untouched, [key]: value });
    expect(result.success ? [] : Object.keys(result.errors)).toEqual([key]);
  });

  test('refuses a picture name, which only an upload can set', () => {
    expect(parseThemeForm({ ...untouched, cardImage: PICTURE }).success).toBe(false);
  });
});

test('stored values that are not valid fall back to the template', () => {
  const theme = readTheme('envelope', {
    cardColor: 'url(https://evil.example)',
    cardImage: '../../../etc/passwd',
    linerImage: PICTURE,
    sealColor: '#112233',
    unknown: 'x',
  });
  expect(theme.settings).toEqual({ linerImage: PICTURE, sealColor: '#112233' });
  expect(themeValues(theme)['cardColor']).toBe('#fffaf2');
  expect(usesImage(theme, PICTURE)).toBe(true);
  expect(usesImage(theme, '#112233')).toBe(false);
  expect(readTheme('from-a-newer-release', null)).toEqual({ template: null, settings: {} });
});

describe('the stylesheet', () => {
  test('has the colors and pictures, and nothing an admin typed', () => {
    const css = themeCss(
      {
        template: 'envelope',
        settings: { envelopeColor: '#123456', cardImage: PICTURE, headline: '} * { color: red' },
      },
      '/i/token/theme',
    );
    expect(property(css, '--envelope')).toBe('#123456');
    expect(property(css, '--card-image')).toBe(`url("/i/token/theme/${PICTURE}")`);
    expect(css).not.toContain('red');
    expect(css).not.toContain('undefined');
  });

  test.each(['#000000', '#ffffff', '#777777', '#fffaf2', '#ff0000', '#0000ff', '#00ff00'])(
    'text is readable on a %s card whatever the accent',
    (cardColor) => {
      for (const accentColor of ['#ffffff', '#000000', '#808080', '#ffd700']) {
        const css = themeCss({ template: 'envelope', settings: { cardColor, accentColor } }, '/t');
        for (const name of ['--text', '--muted', '--accent', '--danger', '--success']) {
          expect(contrast(cardColor, property(css, name))).toBeGreaterThanOrEqual(4.5);
        }
        const accent = property(css, '--accent');
        expect(contrast(accent, property(css, '--on-accent'))).toBeGreaterThanOrEqual(4.5);
      }
    },
  );
});

test('contrast matches the WCAG extremes, and readableOn keeps a color that works', () => {
  expect(contrast('#000000', '#ffffff')).toBeCloseTo(21);
  expect(contrast('#777777', '#777777')).toBe(1);
  expect(readableOn('#ffffff', '#123456')).toBe('#123456');
  expect(readableOn('#ffffff', '#eeeeee')).toBe('#000000');
});

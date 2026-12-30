import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { contrast, darkCard, darkPage, readableOn } from '../../src/themes/colors.ts';
import { themeCss } from '../../src/themes/stylesheet.ts';
import { ALL_ELEMENTS, THEME_KEYS, THEME_TEMPLATES } from '../../src/themes/templates.ts';
import {
  DEFAULT_THEME,
  parseThemeForm,
  readTheme,
  themeValues,
  usesImage,
} from '../../src/themes/theme.ts';

const PICTURE = `${'a1'.repeat(16)}.webp`;

/** What the form sends when nothing was changed. */
const untouched = Object.fromEntries([
  ['template', 'envelope'],
  ...ALL_ELEMENTS.flatMap((element) =>
    element.kind === 'image' ? [] : [[element.key, element.fallback]],
  ),
]) as Record<string, string>;

function property(css: string, name: string): string {
  return new RegExp(`${name}: (.*);`).exec(css)?.[1] ?? '';
}

describe('templates', () => {
  test('have valid settings, and no two share a key', () => {
    expect(new Set(ALL_ELEMENTS.map(({ key }) => key)).size).toBe(ALL_ELEMENTS.length);
    for (const element of ALL_ELEMENTS) {
      if (element.kind === 'choice') {
        expect(Object.keys(element.options)).toContain(element.fallback);
      } else if (element.kind === 'color') expect(element.fallback).toMatch(/^#[0-9a-f]{6}$/);
      else if (element.kind === 'text') {
        expect(element.fallback.length).toBeLessThanOrEqual(element.maxLength);
      }
    }
  });

  test.each(THEME_KEYS)('%s has its files, and shows its settings when picked', (key) => {
    expect(existsSync(`views/themes/${key}.eta`)).toBe(true);
    expect(existsSync(`public/themes/${key}/theme.css`)).toBe(true);
    expect(readFileSync('public/admin.css', 'utf8')).toContain(`[data-template='${key}']`);
    const css = themeCss({ template: key, settings: {} }, '/t');
    for (const [, file = ''] of css.matchAll(/url\("\/assets\/([^"]+)"\)/g)) {
      expect(existsSync(`public/${file}`)).toBe(true);
    }
  });

  test.each(THEME_KEYS)('%s colors the party page, readable as designed', (key) => {
    const css = themeCss({ template: key, settings: {} }, '/t');
    const values = themeValues(DEFAULT_THEME);
    const { page } = THEME_TEMPLATES[key];
    expect(css).not.toContain('undefined');
    expect(property(css, '--background')).toBe(values[page.surface]);
    expect(property(css, '--surface')).toBe(values[page.card]);
    expect(property(css, '--accent')).toBe(values[page.accent]);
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
    ['template', 'flipbook'],
    ['scratchShare', '10'],
    ['curtainSign', 'x'.repeat(31)],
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

  test('has only the picked template, whose text is readable on any color', () => {
    const settings = { envelopeColor: '#123456', giftImage: PICTURE, photoImage: PICTURE };
    const gift = themeCss({ template: 'gift', settings }, '/t');
    expect(property(gift, '--paper')).toBe(`url("/t/${PICTURE}")`);
    expect(gift).not.toContain('#123456');
    expect(property(themeCss({ template: 'photo', settings }, '/t'), '--photo')).toContain(PICTURE);
    for (const color of ['#000000', '#777777', '#ffffff']) {
      const photo = themeCss({ template: 'photo', settings: { photoFrame: color } }, '/t');
      expect(contrast(color, property(photo, '--on-frame'))).toBeGreaterThanOrEqual(4.5);
      const scratch = themeCss({ template: 'scratch', settings: { scratchFoil: color } }, '/t');
      expect(contrast(color, property(scratch, '--on-foil'))).toBeGreaterThanOrEqual(4.5);
      const curtain = themeCss({ template: 'curtain', settings: { curtainLights: color } }, '/t');
      expect(contrast('#1b1416', property(curtain, '--on-sign'))).toBeGreaterThanOrEqual(4.5);
    }
  });

  test.each(['#000000', '#ffffff', '#777777', '#fffaf2', '#ff0000', '#0000ff', '#00ff00'])(
    'text is readable on a %s card whatever the accent',
    (cardColor) => {
      for (const accentColor of ['#ffffff', '#000000', '#808080', '#ffd700']) {
        const settings = { cardColor, accentColor, surfaceColor: cardColor };
        const css = themeCss({ template: 'envelope', settings }, '/t');
        const [light = '', dark = ''] = css.split('@media (prefers-color-scheme: dark)');
        expect(property(light, '--surface')).toBe(cardColor);
        // Dark enough for white text, with room to spare.
        expect(contrast('#ffffff', property(dark, '--surface'))).toBeGreaterThanOrEqual(10);
        expect(property(dark, 'color-scheme')).toBe('dark');
        for (const mode of [light, dark]) {
          const card = property(mode, '--surface');
          for (const name of ['--text', '--muted', '--accent', '--danger', '--success']) {
            expect(contrast(card, property(mode, name))).toBeGreaterThanOrEqual(4.5);
          }
          const accent = property(mode, '--accent');
          expect(contrast(accent, property(mode, '--on-accent'))).toBeGreaterThanOrEqual(4.5);
          const behind = property(mode, '--background');
          expect(contrast(behind, property(mode, '--on-background'))).toBeGreaterThanOrEqual(4.5);
        }
      }
    },
  );

  test('dark mode leaves a dark card and what guests open as they are', () => {
    const settings = { cardColor: '#10231b', envelopeColor: '#f7d9e3' };
    const [, dark = ''] = themeCss({ template: 'envelope', settings }, '/t').split('@media');
    expect(property(dark, '--surface')).toBe('#10231b');
    expect(dark).not.toContain('--envelope');
    expect(dark).not.toContain('--cover');
  });

  test('dark mode keeps the top of the page in the full color, and the card in front', () => {
    const settings = { accentColor: '#8a3b2f' };
    const [, dark = ''] = themeCss({ template: 'envelope', settings }, '/t').split('@media');
    expect(contrast(property(dark, '--cover'), '#ffffff')).toBeGreaterThanOrEqual(7);
    expect(contrast(darkCard('#ffffff'), darkPage('#ffffff'))).toBeGreaterThan(1.15);
  });
});

test('contrast matches the WCAG extremes, and readableOn keeps a color that works', () => {
  expect(contrast('#000000', '#ffffff')).toBeCloseTo(21);
  expect(contrast('#777777', '#777777')).toBe(1);
  expect(readableOn('#ffffff', '#123456')).toBe('#123456');
  expect(readableOn('#ffffff', '#eeeeee')).toBe('#000000');
});

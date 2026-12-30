import { describe, expect, test } from 'vitest';
import { contrast } from '../../src/themes/colors.ts';
import { coverCss, headerColor, partyColor, partyCover } from '../../src/themes/cover.ts';
import { THEME_TEMPLATES } from '../../src/themes/templates.ts';
import type { Theme } from '../../src/themes/theme.ts';

const PLAIN: Theme = { template: null, settings: {} };
const COLORS = ['#000000', '#ffffff', '#ffff00', '#0000ff', '#808080', '#b5533c', '#7a2e52'];
const templates = Object.keys(THEME_TEMPLATES) as (keyof typeof THEME_TEMPLATES)[];

describe('party covers', () => {
  test.each(templates)('%s names settings that hold colors', (template) => {
    const { color, seal } = partyCover({ theme: { template, settings: {} }, title: 'Party' });
    expect(color).toMatch(/^#[0-9a-f]{6}$/);
    expect(seal).toMatch(/^#[0-9a-f]{6}$/);
  });

  test("takes the design's own colors, and the app's without a design", () => {
    const theme: Theme = { template: 'envelope', settings: { envelopeColor: '#123456' } };
    expect(partyColor(theme)).toBe('#123456');
    expect(partyColor(PLAIN)).toBe('#7a2e52');
  });

  test.each([
    [{ template: 'envelope', settings: { sealInitials: 'A&S' } }, 'Party', 'A&S'],
    [{ template: 'envelope', settings: {} }, ' garden party', 'G'],
    [PLAIN, 'élan', 'É'],
    [PLAIN, '🎉 Party', '🎉'],
    [PLAIN, '', ''],
  ] as [Theme, string, string][])('letters on the seal: %j %s', (theme, title, letters) => {
    expect(partyCover({ theme, title }).letters).toBe(letters);
  });

  test.each(COLORS)('text stays easy to read with %s', (color) => {
    expect(contrast(headerColor(color), '#ffffff')).toBeGreaterThanOrEqual(7);
    const settings = { envelopeColor: color, sealColor: color };
    const cover = partyCover({ theme: { template: 'envelope', settings }, title: 'Party' });
    const text = cover.lightText ? '#ffffff' : '#000000';
    expect(contrast(cover.color, text)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(cover.flap, text)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(cover.seal, cover.onSeal)).toBeGreaterThanOrEqual(4.5);

    const css = coverCss(color);
    const [, dark = ''] = /--accent: light-dark\(\S+, (\S+)\);/.exec(css) ?? [];
    const [, onDark = ''] = /--on-accent: light-dark\(\S+, (\S+)\);/.exec(css) ?? [];
    expect(contrast(dark, '#252428')).toBeGreaterThanOrEqual(6);
    expect(contrast(dark, onDark)).toBeGreaterThanOrEqual(4.5);
  });
});

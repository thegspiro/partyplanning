import { z } from 'zod';
import { cleanLine, parseForm, type FormResult } from '../http/forms.ts';
import { mix, readableOn } from './colors.ts';
import { THEME_KEYS, themeElements, type ThemeElement, type ThemeKey } from './templates.ts';

/** A party's invitation theme. */
export interface Theme {
  /** Null for the plain page without an opening. */
  template: ThemeKey | null;
  /** What an admin changed. Kept while the template is off, so it can be turned back on. */
  settings: Record<string, string>;
}

/** What a new party starts with. */
export const DEFAULT_THEME: Theme = { template: 'envelope', settings: {} };

/** The template whose settings a theme holds. The only one there is until a second is added. */
const SETTINGS_TEMPLATE: ThemeKey = 'envelope';

const COLOR = /^#[0-9a-f]{6}$/;
export const IMAGE_NAME = /^[0-9a-f]{32}\.webp$/;

/** Checks one submitted or stored value. Blank means the template's own. */
function elementSchema(element: ThemeElement) {
  switch (element.kind) {
    case 'color':
      return z.string({ error: 'Choose a color.' }).toLowerCase().regex(COLOR, 'Choose a color.');
    case 'text':
      return z
        .string({ error: 'Enter some text.' })
        .transform(cleanLine)
        .pipe(z.string().max(element.maxLength, `Use at most ${element.maxLength} characters.`));
    case 'choice':
      return z.enum(Object.keys(element.options), { error: 'Choose one of the options.' });
    case 'image':
      return z.string().regex(IMAGE_NAME);
  }
}

/** Reads the stored columns. A value that this release does not know is left out. */
export function readTheme(template: unknown, settings: unknown): Theme {
  const stored = (settings ?? {}) as Record<string, unknown>;
  const known: Theme['settings'] = {};
  for (const element of themeElements(SETTINGS_TEMPLATE)) {
    const value = elementSchema(element).safeParse(stored[element.key]);
    if (value.success && value.data !== '') known[element.key] = value.data;
  }
  return { template: THEME_KEYS.find((key) => key === template) ?? null, settings: known };
}

export interface ThemeForm {
  /** Everything but the pictures. */
  theme: Theme;
  /** Keys of the pictures to take away. */
  removedImages: string[];
}

export const removeBox = (key: string) => `remove_${key}`;

const tick = z.literal('on').optional();

const themeForm = z.strictObject({
  ...Object.fromEntries(
    themeElements(SETTINGS_TEMPLATE).map((element) =>
      element.kind === 'image'
        ? [removeBox(element.key), tick]
        : [element.key, elementSchema(element)],
    ),
  ),
  template: z.enum(['none', ...THEME_KEYS], { error: 'Choose one of the options.' }),
});

export function parseThemeForm(fields: Record<string, unknown>): FormResult<ThemeForm> {
  const form = parseForm(themeForm, fields);
  if (!form.success) return form;
  const { template } = form.data;
  const values = form.data as Record<string, string | undefined>;
  const settings: Theme['settings'] = {};
  const removedImages: string[] = [];
  for (const element of themeElements(SETTINGS_TEMPLATE)) {
    if (element.kind === 'image') {
      if (values[removeBox(element.key)] === 'on') removedImages.push(element.key);
      continue;
    }
    const value = values[element.key] ?? '';
    if (value !== '' && value !== element.fallback) settings[element.key] = value;
  }
  return {
    success: true,
    data: {
      theme: { template: THEME_KEYS.find((key) => key === template) ?? null, settings },
      removedImages,
    },
  };
}

/** Every setting, with the template's own value where nothing was chosen. */
export function themeValues({ settings }: Theme): Record<string, string> {
  return Object.fromEntries(
    themeElements(SETTINGS_TEMPLATE).map((element) => [
      element.key,
      settings[element.key] ?? (element.kind === 'image' ? '' : element.fallback),
    ]),
  );
}

/** Whether a picture belongs to this theme. */
export function usesImage({ settings }: Theme, name: string): boolean {
  return IMAGE_NAME.test(name) && Object.values(settings).includes(name);
}

const SERIF = "Georgia, 'Times New Roman', serif";
const CLASSIC = `'Playfair Display', ${SERIF}`;
const SCRIPT = `'Great Vibes', ${CLASSIC}`;
/** Headline font, its size compared to the others, and the font of small accents. */
const LETTERING: Record<string, readonly [string, string, string]> = {
  classic: [CLASSIC, '1', SCRIPT],
  script: [SCRIPT, '1.3', CLASSIC],
  plain: [SERIF, '1', SERIF],
};

/**
 * The stylesheet with a theme's own colors, fonts and pictures. Each value is a checked color, a
 * constant from the code or the address of a checked file name, so nothing an admin typed gets
 * into CSS. Text colors are adjusted until they are easy to read.
 */
export function themeCss(theme: Theme, imagePath: string): string {
  const values = themeValues(theme);
  const value = (key: string) => values[key] ?? '';
  const image = (key: string) => (value(key) === '' ? null : `url("${imagePath}/${value(key)}")`);
  const card = value('cardColor');
  const surface = value('surfaceColor');
  const envelope = value('envelopeColor');
  const text = readableOn(card, '#2b2420');
  const accent = readableOn(card, value('accentColor'), text);
  const envelopeFront = mix(envelope, '#ffffff', 0.1);
  const [heading, headingScale, accentFont] =
    LETTERING[value('lettering')] ?? LETTERING['classic'] ?? [];
  const pattern =
    value('liner') === 'none' ? 'none' : `url("/assets/themes/envelope/${value('liner')}.svg")`;
  const properties = {
    'color-scheme': text === '#ffffff' ? 'dark' : 'light',
    '--background': surface,
    '--surface': card,
    '--text': text,
    '--muted': readableOn(card, mix(text, card, 0.25), text),
    '--border': mix(card, text, 0.2),
    '--accent': accent,
    '--on-accent': readableOn(accent, '#ffffff', '#2b2420'),
    '--danger': readableOn(card, '#a3231c', '#ff9d94'),
    '--success': readableOn(card, '#1f6b3a', '#8fd9a8'),
    '--on-background': readableOn(surface, '#2b2420'),
    '--decoration': value('accentColor'),
    '--font-heading': heading,
    '--heading-scale': headingScale,
    '--font-accent': accentFont,
    '--card-image': image('cardImage') ?? 'none',
    '--envelope': envelope,
    '--envelope-front': envelopeFront,
    '--on-envelope': readableOn(
      envelopeFront,
      mix(envelope, '#ffffff', 0.75),
      mix(envelope, '#000000', 0.75),
    ),
    '--seal': value('sealColor'),
    '--liner': image('linerImage') ?? pattern,
    '--liner-size': image('linerImage') ? 'cover' : '44px 44px',
  };
  const lines = Object.entries(properties).map(([name, content]) => `  ${name}: ${content};`);
  return `:root {\n${lines.join('\n')}\n}\n`;
}

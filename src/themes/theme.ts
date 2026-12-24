import { z } from 'zod';
import { cleanLine, parseForm, type FormResult } from '../http/forms.ts';
import { ALL_ELEMENTS, THEME_KEYS, type ThemeElement, type ThemeKey } from './templates.ts';

/** A party's invitation theme. */
export interface Theme {
  /** Null for the plain page without an opening. */
  template: ThemeKey | null;
  /** What an admin changed, for every template, so that switching back brings a look back. */
  settings: Record<string, string>;
}

/** What a new party starts with. */
export const DEFAULT_THEME: Theme = { template: 'envelope', settings: {} };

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
  for (const element of ALL_ELEMENTS) {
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
    ALL_ELEMENTS.map((element) =>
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
  for (const element of ALL_ELEMENTS) {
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

/** Every setting of every template, with the template's own value where nothing was chosen. */
export function themeValues({ settings }: Theme): Record<string, string> {
  return Object.fromEntries(
    ALL_ELEMENTS.map((element) => [
      element.key,
      settings[element.key] ?? (element.kind === 'image' ? '' : element.fallback),
    ]),
  );
}

/** Whether a picture belongs to this theme. */
export function usesImage({ settings }: Theme, name: string): boolean {
  return IMAGE_NAME.test(name) && Object.values(settings).includes(name);
}

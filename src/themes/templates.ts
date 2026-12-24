/** What admins can change about a template. The theme page shows one control for each. */
export type ThemeElement = { key: string; label: string; hint?: string } & (
  | { kind: 'color'; fallback: string }
  | { kind: 'text'; maxLength: number; fallback: string }
  | { kind: 'choice'; options: Readonly<Record<string, string>>; fallback: string }
  | { kind: 'image' }
);

export interface ThemeTemplate {
  name: string;
  elements: readonly ThemeElement[];
}

/**
 * A template also has the view views/themes/<key>.eta, with what guests open, and the stylesheet
 * public/themes/<key>/theme.css. Every template needs the colors, eyebrow, headline, lettering
 * and cardImage below, because the party page uses them.
 */
export const THEME_TEMPLATES = {
  envelope: {
    name: 'Envelope',
    elements: [
      {
        key: 'eyebrow',
        label: 'Small line above the headline',
        kind: 'text',
        maxLength: 40,
        fallback: 'You’re invited',
      },
      {
        key: 'headline',
        label: 'Headline',
        hint: 'Leave blank to use the party’s title.',
        kind: 'text',
        maxLength: 60,
        fallback: '',
      },
      {
        key: 'lettering',
        label: 'Lettering',
        kind: 'choice',
        options: {
          classic: 'Classic headline, handwritten accents',
          script: 'Handwritten headline, classic accents',
          plain: 'Simple',
        },
        fallback: 'classic',
      },
      { key: 'envelopeColor', label: 'Envelope color', kind: 'color', fallback: '#b5523b' },
      {
        key: 'liner',
        label: 'Envelope lining',
        kind: 'choice',
        options: { leaves: 'Leaves', stripes: 'Stripes', dots: 'Dots', none: 'No pattern' },
        fallback: 'leaves',
      },
      {
        key: 'linerImage',
        label: 'Lining picture',
        hint: 'Used instead of the pattern. PNG, JPEG or WebP, up to 10 MB.',
        kind: 'image',
      },
      { key: 'sealColor', label: 'Wax seal color', kind: 'color', fallback: '#6e1b28' },
      {
        key: 'sealInitials',
        label: 'Letters on the seal',
        hint: 'Up to 3 characters, such as G&P. Leave blank for a plain seal.',
        kind: 'text',
        maxLength: 3,
        fallback: '',
      },
      { key: 'surfaceColor', label: 'Background color', kind: 'color', fallback: '#e8dfd3' },
      { key: 'cardColor', label: 'Card color', kind: 'color', fallback: '#fffaf2' },
      {
        key: 'cardImage',
        label: 'Card picture',
        hint: 'Shown faintly behind the text of the card and the party page. PNG, JPEG or WebP, up to 10 MB.',
        kind: 'image',
      },
      {
        key: 'accentColor',
        label: 'Headline and button color',
        hint: 'If it is hard to read on the card color, a darker or lighter one is used instead.',
        kind: 'color',
        fallback: '#8a3b2f',
      },
      {
        key: 'flourish',
        label: 'When it opens',
        kind: 'choice',
        options: { confetti: 'A little confetti', none: 'No confetti' },
        fallback: 'confetti',
      },
    ],
  },
} as const satisfies Record<string, ThemeTemplate>;

export type ThemeKey = keyof typeof THEME_TEMPLATES;
export const THEME_KEYS = Object.keys(THEME_TEMPLATES) as ThemeKey[];

export function themeElements(key: ThemeKey): readonly ThemeElement[] {
  return THEME_TEMPLATES[key].elements;
}

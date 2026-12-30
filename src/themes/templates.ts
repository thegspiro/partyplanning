/** What admins can change about a template. The theme page shows one control for each. */
export type ThemeElement = { key: string; label: string; hint?: string } & (
  | { kind: 'color'; fallback: string }
  | { kind: 'text'; maxLength: number; fallback: string }
  | { kind: 'choice'; options: Readonly<Record<string, string>>; fallback: string }
  | { kind: 'image' }
);

export interface ThemeTemplate {
  name: string;
  /** Keys of the template's elements that color the party page too. */
  page: { surface: string; card: string; accent: string };
  /** Keys of the elements that color the party on admin pages. */
  cover: { color: string; seal: string };
  elements: readonly ThemeElement[];
}

/** What every template and its party page use, so it stays when an admin picks another one. */
export const SHARED_ELEMENTS: readonly ThemeElement[] = [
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
  {
    key: 'cardImage',
    label: 'Card picture',
    hint: 'Shown faintly behind the text of the card and the party page. PNG, JPEG or WebP, up to 10 MB.',
    kind: 'image',
  },
  {
    key: 'flourish',
    label: 'When it opens',
    kind: 'choice',
    options: { confetti: 'A little confetti', none: 'No confetti' },
    fallback: 'confetti',
  },
];

const ACCENT = {
  label: 'Headline and button color',
  hint: 'If it is hard to read on the card color, a darker or lighter one is used instead.',
  kind: 'color',
} as const;

/**
 * A template also has the view views/themes/<key>.eta, with what guests open, the stylesheet
 * public/themes/<key>/theme.css, its own properties in stylesheet.ts, and a line in
 * public/admin.css that shows its elements. Element keys are stored, so they never change, and
 * no two templates share one: each keeps its settings while another is picked.
 */
export const THEME_TEMPLATES = {
  envelope: {
    name: 'Envelope',
    page: { surface: 'surfaceColor', card: 'cardColor', accent: 'accentColor' },
    cover: { color: 'envelopeColor', seal: 'sealColor' },
    elements: [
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
      { key: 'accentColor', ...ACCENT, fallback: '#8a3b2f' },
    ],
  },
  scratch: {
    name: 'Scratch-off ticket',
    page: { surface: 'scratchSurface', card: 'scratchCard', accent: 'scratchAccent' },
    cover: { color: 'scratchSurface', seal: 'scratchFoil' },
    elements: [
      {
        key: 'scratchAdmit',
        label: 'Word before the guests’ names',
        hint: 'At the top of the ticket, such as Admit Alex & Sam.',
        kind: 'text',
        maxLength: 20,
        fallback: 'Admit',
      },
      {
        key: 'scratchTeaser',
        label: 'Line above the foil',
        kind: 'text',
        maxLength: 40,
        fallback: 'Something’s coming…',
      },
      { key: 'scratchFoil', label: 'Foil color', kind: 'color', fallback: '#b9bec7' },
      {
        key: 'scratchImage',
        label: 'Foil picture',
        hint: 'What guests scratch away, instead of the plain foil. PNG, JPEG or WebP, up to 10 MB.',
        kind: 'image',
      },
      {
        key: 'scratchShare',
        label: 'How much to scratch',
        hint: 'The rest of the foil then disappears by itself.',
        kind: 'choice',
        options: { '40': 'A little (40%)', '50': 'Half', '60': 'Most of it (60%)' },
        fallback: '50',
      },
      { key: 'scratchSurface', label: 'Background color', kind: 'color', fallback: '#1f2a44' },
      { key: 'scratchCard', label: 'Ticket and card color', kind: 'color', fallback: '#fdf6e7' },
      { key: 'scratchAccent', ...ACCENT, fallback: '#c2412d' },
    ],
  },
  gift: {
    name: 'Gift box',
    page: { surface: 'giftSurface', card: 'giftCard', accent: 'giftAccent' },
    cover: { color: 'giftBox', seal: 'giftRibbon' },
    elements: [
      { key: 'giftBox', label: 'Box color', kind: 'color', fallback: '#2e6b5e' },
      {
        key: 'giftPaper',
        label: 'Wrapping paper',
        kind: 'choice',
        options: { dots: 'Dots', stripes: 'Stripes', none: 'No pattern' },
        fallback: 'dots',
      },
      {
        key: 'giftImage',
        label: 'Wrapping paper picture',
        hint: 'Used instead of the pattern. PNG, JPEG or WebP, up to 10 MB.',
        kind: 'image',
      },
      { key: 'giftRibbon', label: 'Ribbon color', kind: 'color', fallback: '#d8a43a' },
      {
        key: 'giftTag',
        label: 'Word before the guests’ names',
        hint: 'On the gift tag, such as For Alex & Sam.',
        kind: 'text',
        maxLength: 20,
        fallback: 'For',
      },
      { key: 'giftSurface', label: 'Background color', kind: 'color', fallback: '#f2e9e4' },
      { key: 'giftCard', label: 'Card color', kind: 'color', fallback: '#fffaf2' },
      { key: 'giftAccent', ...ACCENT, fallback: '#2e6b5e' },
    ],
  },
  curtain: {
    name: 'Theater curtain',
    page: { surface: 'curtainSurface', card: 'curtainCard', accent: 'curtainAccent' },
    cover: { color: 'curtainColor', seal: 'curtainLights' },
    elements: [
      { key: 'curtainColor', label: 'Curtain color', kind: 'color', fallback: '#8e1b2c' },
      {
        key: 'curtainSign',
        label: 'Words on the sign',
        kind: 'text',
        maxLength: 30,
        fallback: 'Tonight only',
      },
      {
        key: 'curtainStarring',
        label: 'Word before the guests’ names',
        hint: 'On the sign, such as Starring Alex & Sam.',
        kind: 'text',
        maxLength: 20,
        fallback: 'Starring',
      },
      { key: 'curtainLights', label: 'Sign lights color', kind: 'color', fallback: '#f4c64e' },
      { key: 'curtainSurface', label: 'Background color', kind: 'color', fallback: '#120d10' },
      { key: 'curtainCard', label: 'Card color', kind: 'color', fallback: '#fff8ee' },
      { key: 'curtainAccent', ...ACCENT, fallback: '#8e1b2c' },
    ],
  },
  photo: {
    name: 'Instant photo',
    page: { surface: 'photoSurface', card: 'photoCard', accent: 'photoAccent' },
    cover: { color: 'photoAccent', seal: 'photoFrame' },
    elements: [
      {
        key: 'photoImage',
        label: 'Photo',
        hint: 'Develops as guests tap to wave it, cropped to a square. Without one, a drawing of a house at dusk is shown. PNG, JPEG or WebP, up to 10 MB.',
        kind: 'image',
      },
      {
        key: 'photoCaption',
        label: 'Caption under the photo',
        kind: 'text',
        maxLength: 40,
        fallback: 'You’re invited!',
      },
      { key: 'photoFrame', label: 'Frame color', kind: 'color', fallback: '#fbfaf6' },
      { key: 'photoSurface', label: 'Background color', kind: 'color', fallback: '#2a2522' },
      { key: 'photoCard', label: 'Card color', kind: 'color', fallback: '#fbf7ef' },
      { key: 'photoAccent', ...ACCENT, fallback: '#6b4a7a' },
    ],
  },
} as const satisfies Record<string, ThemeTemplate>;

export type ThemeKey = keyof typeof THEME_TEMPLATES;
export const THEME_KEYS = Object.keys(THEME_TEMPLATES) as ThemeKey[];

/** Everything a party's theme can store: the shared elements and those of every template. */
export const ALL_ELEMENTS: readonly ThemeElement[] = [
  ...SHARED_ELEMENTS,
  ...THEME_KEYS.flatMap((key): readonly ThemeElement[] => THEME_TEMPLATES[key].elements),
];

import { darkCard, darkPage, mix, readableOn } from './colors.ts';
import { headerColor } from './cover.ts';
import { THEME_TEMPLATES, type ThemeKey } from './templates.ts';
import { themeValues, type Theme } from './theme.ts';

const SERIF = "Georgia, 'Times New Roman', serif";
const CLASSIC = `'Playfair Display', ${SERIF}`;
const SCRIPT = `'Great Vibes', ${CLASSIC}`;
/** Headline font, its size compared to the others, and the font of small accents. */
const LETTERING: Record<string, readonly [string, string, string]> = {
  classic: [CLASSIC, '1', SCRIPT],
  script: [SCRIPT, '1.3', CLASSIC],
  plain: [SERIF, '1', SERIF],
};

/** The dark board of the curtain's sign. Also in public/themes/curtain/theme.css. */
const SIGN = '#1b1416';

interface Settings {
  value: (key: string) => string;
  /** The CSS address of a chosen picture. */
  image: (key: string) => string | null;
}

/** An uploaded picture fills its place. A pattern that comes with a template is repeated. */
function pattern(
  { value, image }: Settings,
  keys: { image: string; choice: string },
  path: string,
) {
  const picture = image(keys.image);
  if (picture !== null) return { picture, size: 'cover' };
  const choice = value(keys.choice);
  return { picture: choice === 'none' ? 'none' : `url("${path}/${choice}.svg")`, size: null };
}

/** What only the template's own stylesheet uses. */
const OPENING_PROPERTIES: Record<ThemeKey, (settings: Settings) => Record<string, string>> = {
  envelope(settings) {
    const envelope = settings.value('envelopeColor');
    const front = mix(envelope, '#ffffff', 0.1);
    const liner = pattern(
      settings,
      { image: 'linerImage', choice: 'liner' },
      '/assets/themes/envelope',
    );
    return {
      '--envelope': envelope,
      '--envelope-front': front,
      '--on-envelope': readableOn(
        front,
        mix(envelope, '#ffffff', 0.75),
        mix(envelope, '#000000', 0.75),
      ),
      '--seal': settings.value('sealColor'),
      '--liner': liner.picture,
      '--liner-size': liner.size ?? '44px 44px',
    };
  },
  scratch({ value }) {
    const foil = value('scratchFoil');
    return { '--foil': foil, '--on-foil': readableOn(foil, '#2b2b33') };
  },
  gift(settings) {
    const paper = pattern(
      settings,
      { image: 'giftImage', choice: 'giftPaper' },
      '/assets/themes/gift',
    );
    return {
      '--box': settings.value('giftBox'),
      '--ribbon': settings.value('giftRibbon'),
      '--paper': paper.picture,
      '--paper-size': paper.size ?? '36px 36px',
    };
  },
  curtain({ value }) {
    const lights = value('curtainLights');
    return {
      '--curtain': value('curtainColor'),
      '--lights': lights,
      '--on-sign': readableOn(SIGN, lights, '#fff6dc'),
    };
  },
  photo({ value, image }) {
    const frame = value('photoFrame');
    return {
      '--frame': frame,
      '--on-frame': readableOn(frame, '#2d2a6e'),
      '--photo': image('photoImage') ?? 'url("/assets/themes/photo/house.svg")',
    };
  },
};

/** The colors of the party page: its background, the card on it and what is written on both. */
function pageColors(surface: string, card: string, chosenAccent: string, ink: string) {
  const text = readableOn(card, ink);
  const lighter = [0.15, 0.3, 0.45, 0.6, 0.75].map((share) => mix(chosenAccent, '#ffffff', share));
  const accent = readableOn(card, chosenAccent, ...lighter, text);
  return {
    '--background': surface,
    '--surface': card,
    '--text': text,
    '--muted': readableOn(card, mix(text, card, 0.25), text),
    '--border': mix(card, text, 0.2),
    '--accent': accent,
    '--on-accent': readableOn(accent, '#ffffff', '#2b2420'),
    '--danger': readableOn(card, '#a3231c', '#ff9d94'),
    '--success': readableOn(card, '#1f6b3a', '#8fd9a8'),
    '--on-background': readableOn(surface, ink),
  };
}

function rule(properties: Record<string, string | undefined>): string {
  const lines = Object.entries(properties).map(([name, content]) => `  ${name}: ${content};`);
  return `:root {\n${lines.join('\n')}\n}\n`;
}

/**
 * The stylesheet with a theme's own colors, fonts and pictures. Each value is a checked color, a
 * constant from the code or the address of a checked file name, so nothing an admin typed gets
 * into CSS. Text colors are adjusted until they are easy to read. On a device in dark mode the
 * party page and the card turn dark, and what guests open, such as the envelope, keeps its colors.
 */
export function themeCss(theme: Theme, imagePath: string): string {
  const values = themeValues(theme);
  const value = (key: string) => values[key] ?? '';
  const image = (key: string) => (value(key) === '' ? null : `url("${imagePath}/${value(key)}")`);
  const template = theme.template ?? 'envelope';
  const { page } = THEME_TEMPLATES[template];
  const card = value(page.card);
  const surface = value(page.surface);
  const [heading, headingScale, accentFont] =
    LETTERING[value('lettering')] ?? LETTERING['classic'] ?? [];
  const colors = pageColors(surface, card, value(page.accent), '#2b2420');
  const nightCard = darkCard(card);
  const dark = {
    ...pageColors(darkPage(surface), nightCard, value(page.accent), '#f3ece8'),
    // The top of the page keeps the full color, which would be too dark for text on the card.
    ...(nightCard !== card && {
      '--cover': headerColor(value(page.accent)),
      '--on-cover': '#ffffff',
    }),
  };
  const properties = {
    'color-scheme': colors['--text'] === '#ffffff' ? 'dark' : 'light',
    ...colors,
    '--decoration': value(page.accent),
    '--font-heading': heading,
    '--heading-scale': headingScale,
    '--font-accent': accentFont,
    '--card-image': image('cardImage') ?? 'none',
    ...OPENING_PROPERTIES[template]({ value, image }),
  };
  return `${rule(properties)}@media (prefers-color-scheme: dark) {
${rule({ 'color-scheme': 'dark', ...dark })}}
`;
}

import { contrast, mix, readableOn } from './colors.ts';
import { THEME_TEMPLATES } from './templates.ts';
import { themeValues, type Theme } from './theme.ts';

/** The app's own color, for a party without a design. Also --accent in public/admin.css. */
const PLAIN = { color: '#7a2e52', seal: '#d8a43a' };
/** Behind text on admin pages in dark mode. Also --surface in public/admin.css. */
const DARK_SURFACE = '#252428';

/** How admin pages show a party: as the envelope or box that its guests get. */
export interface PartyCover {
  color: string;
  flap: string;
  /** Whether light text is easy to read on both. */
  lightText: boolean;
  seal: string;
  onSeal: string;
  letters: string;
}

export function partyColor(theme: Theme): string {
  if (theme.template === null) return PLAIN.color;
  return themeValues(theme)[THEME_TEMPLATES[theme.template].cover.color] ?? PLAIN.color;
}

function firstLetter(title: string): string {
  const [first] = new Intl.Segmenter('en').segment(title.trim());
  return first?.segment.toUpperCase() ?? '';
}

export function partyCover({ theme, title }: { theme: Theme; title: string }): PartyCover {
  const values = themeValues(theme);
  const color = partyColor(theme);
  const lightText = readableOn(color) === '#ffffff';
  const seal = (theme.template && values[THEME_TEMPLATES[theme.template].cover.seal]) ?? PLAIN.seal;
  const initials = theme.template === 'envelope' ? (values['sealInitials'] ?? '') : '';
  return {
    color,
    // Away from the text color, so the text stays as easy to read where it lies on the flap.
    flap: mix(color, lightText ? '#000000' : '#ffffff', 0.15),
    lightText,
    seal,
    onSeal: readableOn(seal),
    letters: initials || firstLetter(title),
  };
}

/** The color moved toward another one until it stands out from `background`. */
function until(color: string, toward: string, background: string, ratio: number): string {
  const shares = Array.from({ length: 21 }, (_, step) => step / 20);
  const mixed = shares.map((share) => mix(color, toward, share));
  return mixed.find((candidate) => contrast(candidate, background) >= ratio) ?? toward;
}

/** The party's color, dark enough for white text and for text on a white page. */
export function headerColor(color: string): string {
  return until(color, '#000000', '#ffffff', 7);
}

/** The party's color, light enough for text on a dark page. */
export function lightColor(color: string): string {
  return until(color, '#ffffff', DARK_SURFACE, 6);
}

/** Colors an admin page after a party. Works on a validated #rrggbb color only. */
export function coverCss(color: string): string {
  const header = headerColor(color);
  const light = lightColor(color);
  return `:root {
  --header: ${header};
  --accent: light-dark(${header}, ${light});
  --on-accent: light-dark(#ffffff, ${readableOn(light, '#1b1a1d')});
}
`;
}

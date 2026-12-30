/** Works on validated #rrggbb colors only. */
function channels(hex: string): number[] {
  return [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
}

/** WCAG 2 relative luminance. */
function luminance(hex: string): number {
  const [red = 0, green = 0, blue = 0] = channels(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** WCAG 2 contrast ratio, from 1 to 21. */
export function contrast(first: string, second: string): number {
  const [light = 0, dark = 0] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** `share` of the way from one color to another. */
export function mix(from: string, to: string, share: number): string {
  const target = channels(to);
  return `#${channels(from)
    .map((channel, index) => Math.round(channel + ((target[index] ?? 0) - channel) * share))
    .map((channel) => channel.toString(16).padStart(2, '0'))
    .join('')}`;
}

/** What light colors are turned toward in dark mode. */
const NIGHT = '#151113';

/** What a card becomes in dark mode. A dark one stays, and a light one keeps some of its tint. */
export function darkCard(card: string): string {
  return contrast(card, '#ffffff') >= 10 ? card : mix(card, NIGHT, 0.88);
}

/** What the page behind the card becomes: darker than the card, so that the card stands out. */
export function darkPage(surface: string): string {
  return contrast(surface, '#ffffff') >= 10 ? surface : mix(surface, NIGHT, 0.96);
}

/** The first color that is easy to read on a background. White or black always is. */
export function readableOn(background: string, ...preferred: string[]): string {
  return [...preferred, '#ffffff'].find((color) => contrast(background, color) >= 4.5) ?? '#000000';
}

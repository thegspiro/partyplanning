import type { FastifyReply } from 'fastify';
import { RequestError } from '../http/errors.ts';
import type { ThemeImages } from './images.ts';
import { themeCss } from './stylesheet.ts';
import { usesImage, type Theme } from './theme.ts';

export const THEME_STYLESHEET = 'theme.css';

/** Sends a theme's stylesheet or one of its pictures. `path` is the address they are both under. */
export async function sendThemeFile(
  reply: FastifyReply,
  images: ThemeImages,
  { theme, file, path }: { theme: Theme; file: string; path: string },
): Promise<FastifyReply> {
  if (file === THEME_STYLESHEET) {
    return reply.type('text/css; charset=utf-8').send(themeCss(theme, path));
  }
  if (!usesImage(theme, file)) throw new RequestError(404, 'This picture does not exist.');
  const picture = await images.read(file);
  // A changed picture gets a new name, so browsers can keep this one.
  return reply
    .type('image/webp')
    .header('cache-control', 'private, max-age=31536000, immutable')
    .send(picture);
}

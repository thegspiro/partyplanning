import { randomBytes } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { RequestError } from '../http/errors.ts';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_SIDE = 2400;
/** Guards against small files that unpack into enormous pictures. */
const MAX_PIXELS = 64_000_000;

/** A picture the admin has to replace. */
export class ThemeImageError extends Error {
  override name = 'ThemeImageError';
}

/** Goes by the content, because names and types in an upload can say anything. */
function isSupported(file: Buffer): boolean {
  return (
    file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
    file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
    (file.toString('latin1', 0, 4) === 'RIFF' && file.toString('latin1', 8, 12) === 'WEBP')
  );
}

export interface ThemeImages {
  /** Re-encodes a picture, which drops its metadata, and returns its new random name. */
  save: (file: Buffer) => Promise<string>;
  read: (name: string) => Promise<Buffer>;
  /** For a picture that was saved but never became part of a theme. */
  discard: (name: string) => Promise<void>;
}

/**
 * Pictures in themes, in one folder for all parties. A picture that was replaced stays there:
 * a copied party may still use it, and so does the database after an older backup is restored.
 */
export function themeImages(uploadDir: string): ThemeImages {
  const folder = join(uploadDir, 'themes');
  return {
    async save(file) {
      if (!isSupported(file)) throw new ThemeImageError('Choose a PNG, JPEG or WebP picture.');
      let picture: Buffer;
      try {
        picture = await sharp(file, { limitInputPixels: MAX_PIXELS })
          .autoOrient()
          .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer();
      } catch {
        throw new ThemeImageError('This picture is damaged or too large. Try another one.');
      }
      const name = `${randomBytes(16).toString('hex')}.webp`;
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, name), picture, { flag: 'wx' });
      return name;
    },
    async read(name) {
      try {
        return await readFile(join(folder, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        throw new RequestError(404, 'This picture does not exist.');
      }
    },
    discard: (name) => unlink(join(folder, name)),
  };
}

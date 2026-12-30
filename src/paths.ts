import { fileURLToPath } from 'node:url';

/** These resolve to the same folders from src/ in development and dist/ in the image. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));
export const VIEWS_DIR = fileURLToPath(new URL('../views', import.meta.url));
export const ASSETS_DIR = fileURLToPath(new URL('../public', import.meta.url));

/** The library that reads QR codes, which the check-in page loads in the browser. */
export const QR_READER_DIR = fileURLToPath(new URL('.', import.meta.resolve('qr/decode.js')));

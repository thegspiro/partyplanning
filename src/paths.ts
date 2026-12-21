import { fileURLToPath } from 'node:url';

/** Resolves to the same folder from src/ in development and dist/ in the image. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

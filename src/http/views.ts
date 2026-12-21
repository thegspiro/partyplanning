import { Eta } from 'eta';
import { VIEWS_DIR } from '../paths.ts';

// Eta escapes every `<%= %>`. `<%~ %>` does not, so use it only for includes and layouts.
const eta = new Eta({ views: VIEWS_DIR, cache: process.env['NODE_ENV'] === 'production' });

/** Renders views/<name>.eta. Inside a view the data is called `it`. */
export function renderView(name: string, data: object): string {
  return eta.render(name, data);
}

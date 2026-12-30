import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { cleanLine, idText, parseQuery } from '../http/forms.ts';
import { utcToLocal } from '../party-time.ts';
import { searchNotes } from './repository.ts';

const PAGE_SIZE = 50;
const MAX_SEARCH = 200;

const query = z.object({
  q: z.string().max(MAX_SEARCH).default('').transform(cleanLine),
  /** Shows the notes written before this one. */
  before: idText.optional(),
});

/** Every note for next time, from all parties, to look through before planning the next one. */
export function notesPage(pool: Pool): AdminPages {
  return {
    path: '/notes',
    navLabel: 'Notes',
    register: (app) => {
      app.get('/', async (request, reply) => {
        const { q: search, before } = parseQuery(query, request.query);
        // One more than fits, to know whether there are older ones.
        const found = await searchNotes(pool, search, before ?? null, PAGE_SIZE + 1);
        const notes = found.slice(0, PAGE_SIZE);
        const last = notes.at(-1);
        const older = new URLSearchParams({
          ...(search !== '' && { q: search }),
          before: String(last?.id),
        });
        return reply.adminView('admin/notes', {
          title: 'Notes',
          search,
          maxSearch: MAX_SEARCH,
          isFirstPage: before === undefined,
          notes: notes.map(({ createdAt, timezone, ...note }) => ({
            ...note,
            written: utcToLocal(createdAt, timezone).slice(0, 10),
          })),
          olderLink: found.length > PAGE_SIZE ? `/admin/notes?${older.toString()}` : null,
        });
      });
    },
  };
}

import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import { idText, parseQuery } from '../http/forms.ts';
import { formatPartyTime } from '../party-time.ts';
import { AREAS, listActivity, type Area } from './activity.ts';
import { listAdmins } from './admins.ts';
import type { AdminPages } from './area.ts';

const PAGE_SIZE = 100;

/** Forms send a blank value for "everyone" and "everything". */
const blank = z.literal('').transform(() => undefined);
const query = z.object({
  admin: idText.or(blank).optional(),
  area: z
    .enum(Object.keys(AREAS) as [Area, ...Area[]])
    .or(blank)
    .optional(),
  /** Shows what happened before this entry. */
  before: idText.optional(),
});

/** What admins did, from the audit log. */
export function activityPage(pool: Pool, timezone: string): AdminPages {
  return {
    path: '/audit',
    navLabel: 'Activity',
    register: (app) => {
      app.get('/', async (request, reply) => {
        const { admin, area, before } = parseQuery(query, request.query);
        const filter = { adminId: admin ?? null, area: area ?? null, beforeId: before ?? null };
        // One more than fits, to know whether there are older ones.
        const found = await listActivity(pool, filter, PAGE_SIZE + 1);
        const shown = found.slice(0, PAGE_SIZE);
        const older = new URLSearchParams({
          ...(admin !== undefined && { admin: String(admin) }),
          ...(area !== undefined && { area }),
          before: String(shown.at(-1)?.id),
        });
        const entries = shown.map(({ at, ...entry }) => ({
          ...entry,
          ...formatPartyTime(at, null, timezone),
        }));
        return reply.adminView('admin/activity', {
          title: 'Activity',
          filter,
          areas: Object.entries(AREAS),
          admins: await listAdmins(pool),
          days: [...Map.groupBy(entries, ({ date }) => date)],
          olderLink: found.length > PAGE_SIZE ? `/admin/audit?${older.toString()}` : null,
        });
      });
    },
  };
}

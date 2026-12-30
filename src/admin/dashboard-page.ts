import type { Pool } from 'mysql2/promise';
import type { AdminPages } from './area.ts';
import { currentAdmin } from './auth.ts';
import { countUnusedRecoveryCodes } from './recovery-codes.ts';
import { listUpcomingParties } from '../parties/repository.ts';
import { formatPartyTime } from '../party-time.ts';
import { partyCover } from '../themes/cover.ts';

const FEW_CODES = 3;

import type { EmailProblems } from '../email/messages.ts';

export type FailedGalleries = () => Promise<{ slug: string; title: string }[]>;

export interface DashboardProblems {
  /** Lists the parties whose photo gallery could not be created. */
  failedGalleries?: FailedGalleries;
  emailProblems?: () => Promise<EmailProblems>;
}

export function dashboardPage(
  pool: Pool,
  { failedGalleries, emailProblems }: DashboardProblems = {},
): AdminPages {
  return {
    path: '',
    navLabel: 'Home',
    register: (app) => {
      app.get('/', async (request, reply) => {
        const codesLeft = await countUnusedRecoveryCodes(pool, currentAdmin(request).id);
        const upcoming = await listUpcomingParties(pool);
        return reply.adminView('admin/dashboard', {
          title: 'Your parties',
          theme: upcoming[0]?.party.theme ?? null,
          parties: upcoming.map(({ party, coming }) => ({
            slug: party.slug,
            title: party.title,
            date: party.dateVoteOpen
              ? 'Guests are voting on the date'
              : formatPartyTime(party.startsAt, party.endsAt, party.timezone).date,
            status: party.status === 'draft' ? 'Draft' : `${coming} coming`,
            cover: partyCover(party),
          })),
          codesLeft: codesLeft <= FEW_CODES ? codesLeft : null,
          failedGalleries: (await failedGalleries?.()) ?? [],
          emailProblems: (await emailProblems?.()) ?? { failed: [], waiting: null },
        });
      });
    },
  };
}

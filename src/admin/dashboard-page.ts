import type { Pool } from 'mysql2/promise';
import type { AdminPages } from './area.ts';
import { currentAdmin } from './auth.ts';
import { countUnusedRecoveryCodes } from './recovery-codes.ts';

const FEW_CODES = 3;

export type FailedGalleries = () => Promise<{ slug: string; title: string }[]>;

/** failedGalleries lists the parties whose photo gallery could not be created. */
export function dashboardPage(pool: Pool, failedGalleries?: FailedGalleries): AdminPages {
  return {
    path: '',
    navLabel: 'Home',
    register: (app) => {
      app.get('/', async (request, reply) => {
        const codesLeft = await countUnusedRecoveryCodes(pool, currentAdmin(request).id);
        return reply.adminView('admin/dashboard', {
          title: 'Home',
          codesLeft: codesLeft <= FEW_CODES ? codesLeft : null,
          failedGalleries: (await failedGalleries?.()) ?? [],
        });
      });
    },
  };
}

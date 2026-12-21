import type { Connection, Pool } from 'mysql2/promise';
import { RequestError } from '../http/errors.ts';
import type { Party } from './party.ts';
import { findParty } from './repository.ts';

export const ARCHIVED = 'This party is archived. Restore it before changing it.';

/** The party an admin address names, or a 404 page. */
export async function requireParty(database: Pool | Connection, slug: string): Promise<Party> {
  const party = await findParty(database, slug);
  if (party === null) throw new RequestError(404, 'This party does not exist.');
  return party;
}

/** Like requireParty, but refuses an archived party. For everything that changes one. */
export async function requireOpenParty(database: Pool | Connection, slug: string): Promise<Party> {
  const party = await requireParty(database, slug);
  if (party.archivedAt !== null) throw new RequestError(409, ARCHIVED);
  return party;
}

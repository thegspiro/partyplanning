import type { FastifyInstance } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { clientIpResolver } from '../http/client-ip.ts';
import { rateLimit } from '../http/rate-limit.ts';
import { hashToken, isToken } from '../invites/token.ts';

/** One transparent pixel. */
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const FILE = /^(.+)\.gif$/;

/** The picture in each email to a guest, which shows that the email was probably opened. */
export function emailTracking(pool: Pool, trustedProxies: readonly string[]) {
  const resolveIp = clientIpResolver(trustedProxies);
  const limit = rateLimit(120, 60_000);
  return (app: FastifyInstance): Promise<void> => {
    app.get<{ Params: { file: string } }>('/t/o/:file', async (request, reply) => {
      const token = FILE.exec(request.params.file)?.[1] ?? '';
      const { ip } = resolveIp(request.ip, request.headers['cf-connecting-ip']);
      if (request.method === 'GET' && isToken(token) && limit.use(ip)) {
        try {
          await pool.execute(
            `INSERT INTO invite_events (invite_id, email_message_id, type, occurred_at, user_agent)
             SELECT invite_id, id, 'email_opened', UTC_TIMESTAMP(3), ? FROM email_messages
              WHERE open_token_hash = ? AND invite_id IS NOT NULL`,
            [request.headers['user-agent']?.slice(0, 255) ?? null, hashToken(token)],
          );
        } catch (error) {
          // The guest is looking at the email, so the picture must work whatever happens.
          request.log.error({ err: error }, 'could not record an opened email');
        }
      }
      // The same answer whatever the token is, so nobody can test for real ones.
      return reply.type('image/gif').header('cache-control', 'no-store').send(PIXEL);
    });
    return Promise.resolve();
  };
}

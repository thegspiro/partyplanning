import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Connection, Pool } from 'mysql2/promise';
import { clientIpResolver, ipPrefix } from '../http/client-ip.ts';
import { csrfToken, csrfTokenMatches, randomToken } from '../security/tokens.ts';
import { recordAudit } from './audit.ts';
import type { AdminAuth } from './auth.ts';
import {
  createSession,
  findSession,
  SESSION_SECONDS,
  type Session,
  type SessionStage,
} from './sessions.ts';

// The __Host- prefix makes browsers insist on Secure, Path=/ and no Domain.
const SESSION_COOKIE = '__Host-party_admin';
const VISITOR_COOKIE = '__Host-party_csrf';
const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' } as const;

export interface SessionAuthOptions {
  pool: Pool;
  baseUrl: URL;
  secretKey: Buffer;
  trustedProxies: readonly string[];
}

export interface SessionAuth extends AdminAuth {
  /** The visitor's session at any stage. Reads the database once per request. */
  session: (request: FastifyRequest) => Promise<Session | null>;
  /** Gives a signed-out visitor something to bind CSRF tokens to. */
  prepareVisitor: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /** Stores a session and sets its cookie. */
  startSession: (
    connection: Connection | Pool,
    request: FastifyRequest,
    reply: FastifyReply,
    session: { adminId: number; stage: SessionStage },
  ) => Promise<void>;
  clearCookie: (reply: FastifyReply) => void;
  /** The visitor's network, for limiting and session records. */
  network: (request: FastifyRequest) => string;
}

class ForgedRequestError extends Error {
  override name = 'ForgedRequestError';
  statusCode = 403;

  constructor() {
    super('This page is out of date. Go back, reload it and try again.');
  }
}

/** The page that a visitor with this session has to go to next. */
export function nextStep(session: Session | null): string {
  if (!session) return '/admin/login';
  if (session.stage === 'full') return '/admin';
  return session.mustEnrollPasskey ? '/admin/enroll' : '/admin/login/passkey';
}

export function sessionAuth(options: SessionAuthOptions): SessionAuth {
  const { pool, baseUrl, secretKey } = options;
  const resolveIp = clientIpResolver(options.trustedProxies);
  const sessions = new WeakMap<FastifyRequest, Promise<Session | null>>();
  const visitorSeeds = new WeakMap<FastifyRequest, string>();
  const warnedProxies = new Set<string>();

  function session(request: FastifyRequest): Promise<Session | null> {
    let found = sessions.get(request);
    if (!found) {
      const token = request.cookies[SESSION_COOKIE];
      found = token === undefined ? Promise.resolve(null) : findSession(pool, token);
      sessions.set(request, found);
    }
    return found;
  }

  /** Signed-in pages use the session's secret, the others a random cookie. */
  async function seed(request: FastifyRequest): Promise<string | undefined> {
    return (await session(request))?.csrfSecret ?? request.cookies[VISITOR_COOKIE];
  }

  return {
    session,
    recordAudit,

    async requireAdmin(request, reply) {
      const current = await session(request);
      if (current?.stage !== 'full') return reply.redirect(nextStep(current), 303);
      request.admin = current.admin;
      visitorSeeds.set(request, current.csrfSecret);
    },

    async prepareVisitor(request, reply) {
      let current = await seed(request);
      if (current === undefined) {
        current = randomToken();
        reply.setCookie(VISITOR_COOKIE, current, COOKIE_OPTIONS);
      }
      visitorSeeds.set(request, current);
    },

    csrfToken(request) {
      const current = visitorSeeds.get(request);
      if (current === undefined) throw new Error('No CSRF seed; the route is missing a hook');
      return csrfToken(secretKey, current);
    },

    async verifyCsrf(request) {
      if (request.method === 'GET' || request.method === 'HEAD') return;
      const expected = await seed(request);
      if (
        request.headers.origin !== baseUrl.origin ||
        expected === undefined ||
        !csrfTokenMatches(secretKey, expected, submittedToken(request))
      ) {
        throw new ForgedRequestError();
      }
    },

    async startSession(connection, request, reply, { adminId, stage }) {
      const token = await createSession(connection, {
        adminId,
        stage,
        ipPrefix: network(request),
        userAgent: request.headers['user-agent'] ?? '',
      });
      reply.setCookie(SESSION_COOKIE, token, {
        ...COOKIE_OPTIONS,
        maxAge: SESSION_SECONDS[stage],
      });
    },

    clearCookie(reply) {
      reply.clearCookie(SESSION_COOKIE, COOKIE_OPTIONS);
    },

    network,
  };

  function network(request: FastifyRequest): string {
    const peer = request.ip;
    const { ip, ignoredHeader } = resolveIp(peer, request.headers['cf-connecting-ip']);
    if (ignoredHeader && !warnedProxies.has(peer) && warnedProxies.size < 100) {
      warnedProxies.add(peer);
      request.log.warn(
        { peer },
        'ignoring CF-Connecting-IP; if this address is your Cloudflare tunnel, add it to TRUSTED_PROXY_CIDRS',
      );
    }
    return ipPrefix(ip);
  }
}

/** From the header (scripts), a form field, or a multipart field. */
function submittedToken(request: FastifyRequest): unknown {
  const header = request.headers['x-csrf-token'];
  if (header !== undefined) return header;
  const { body } = request;
  if (typeof body !== 'object' || body === null || !('_csrf' in body)) return undefined;
  const field = body._csrf;
  return typeof field === 'object' && field !== null && 'value' in field ? field.value : field;
}

import type { FastifyRequest } from 'fastify';

/** Setup, reset and invite links work like passwords, so logs keep only their first characters. The
 * same goes for the pictures in emails, which tell guests apart. */
export function redactUrl(url: string): string {
  return url.replace(/^(\/(?:admin\/(?:setup|reset)|i|t\/o)\/[^/?]{4})[^/?]*/, '$1…');
}

/** The same fields that Fastify logs by default, with the URL redacted. */
export const logSerializers = {
  req: (request: FastifyRequest) => ({
    method: request.method,
    url: redactUrl(request.url),
    host: request.host,
    remoteAddress: request.ip,
  }),
};

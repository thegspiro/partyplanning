import type { FastifyRequest } from 'fastify';

/** Setup and reset links are secret until they are used, so logs keep only their first characters. */
export function redactUrl(url: string): string {
  return url.replace(/^(\/admin\/(?:setup|reset)\/[^/?]{4})[^/?]*/, '$1…');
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

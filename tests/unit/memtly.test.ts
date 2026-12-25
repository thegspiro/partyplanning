import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { galleryUrl, memtlyClient, MemtlyError } from '../../src/integrations/memtly/client.ts';

// The happy path runs against the real, pinned Memtly in tests/contract. These cover answers
// that a healthy Memtly does not give.

let server: Server | undefined;

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) {
    await new Promise((resolve) => {
      running.close(resolve);
      running.closeAllConnections();
    });
  }
});

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

const json =
  (body: unknown): Answer =>
  (_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  };
const loginPage: Answer = (_request, response) => {
  response.setHeader('set-cookie', 'antiforgery=1; path=/');
  response.end('<input name="__RequestVerificationToken" type="hidden" value="token" />');
};
const redirect =
  (location: string): Answer =>
  (_request, response) => {
    response.writeHead(302, { location }).end();
  };

const healthy: Record<string, Answer> = {
  'GET /Account/Login': loginPage,
  'POST /Account/Login': json({ success: true, mfa: false, pending_activation: false }),
  'POST /Account/AddGallery': json({ success: true }),
  'GET /Gallery': (_request, response) => response.end('gallery'),
};

async function clientFor(answers: Record<string, Answer>, timeoutMs = 2000) {
  const all = { ...healthy, ...answers };
  const started = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://memtly');
    const answer = all[`${request.method ?? ''} ${pathname}`];
    if (answer) answer(request, response);
    else response.writeHead(404).end();
  });
  server = started;
  await new Promise<void>((resolve) => started.listen(0, '127.0.0.1', resolve));
  const { port } = started.address() as AddressInfo;
  return memtlyClient({
    internalUrl: new URL(`http://127.0.0.1:${port}`),
    user: 'party-app',
    password: 'p&ssword',
    timeoutMs,
  });
}

const gallery = { name: 'Summer party', identifier: 'a'.repeat(32), key: 'topsecretkey' };

async function failure(answers: Record<string, Answer>, timeoutMs?: number): Promise<string> {
  const client = await clientFor(answers, timeoutMs);
  const error: unknown = await client.createGallery(gallery).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(MemtlyError);
  const { message } = error as MemtlyError;
  expect(message).not.toContain(gallery.key);
  expect(message).not.toContain('p&ssword');
  return message;
}

describe('createGallery', () => {
  test('finishes when Memtly accepts everything', async () => {
    const client = await clientFor({});
    await expect(client.createGallery(gallery)).resolves.toBeUndefined();
  });

  test('accepts a gallery that an earlier attempt already made', async () => {
    const client = await clientFor({
      'POST /Account/AddGallery': json({ success: false, message: 'Name already exists' }),
    });
    await expect(client.createGallery(gallery)).resolves.toBeUndefined();
  });

  test('passes on why Memtly refused when the gallery does not open', async () => {
    const message = await failure({
      'POST /Account/AddGallery': json({ success: false, message: 'Name already exists' }),
      'GET /Gallery': redirect('/Error?Reason=402'),
    });
    expect(message).toContain('Name already exists');
  });

  test('reports a wrong password', async () => {
    expect(
      await failure({ 'POST /Account/Login': json({ success: false, mfa: false }) }),
    ).toContain('user name or password');
  });

  test('reports an account that asks for a code', async () => {
    expect(await failure({ 'POST /Account/Login': json({ success: true, mfa: true }) })).toContain(
      'two-factor',
    );
  });

  test('reports an account that is not activated', async () => {
    expect(
      await failure({
        'POST /Account/Login': json({ success: true, mfa: false, pending_activation: true }),
      }),
    ).toContain('not activated');
  });

  test('reports an account that may not create galleries', async () => {
    expect(await failure({ 'POST /Account/AddGallery': redirect('/Error?Reason=1') })).toContain(
      'Admin',
    );
  });

  test('reports a changed login page', async () => {
    expect(
      await failure({ 'GET /Account/Login': (_request, response) => response.end('<p>New!</p>') }),
    ).toContain('not the version');
  });

  test('reports an answer that is not JSON', async () => {
    expect(
      await failure({ 'POST /Account/AddGallery': (_request, response) => response.end('<p>') }),
    ).toContain('not the version');
  });

  test('reports a Memtly that is failing', async () => {
    expect(
      await failure({
        'GET /Account/Login': (_request, response) => response.writeHead(500).end(),
      }),
    ).toContain('500');
  });

  test('gives up on a Memtly that never answers', async () => {
    expect(await failure({ 'GET /Account/Login': () => undefined }, 50)).toContain(
      'did not answer',
    );
  });

  test('reports a Memtly that is not running', async () => {
    const client = memtlyClient({
      internalUrl: new URL('http://127.0.0.1:1'),
      user: 'party-app',
      password: 'x',
    });
    await expect(client.createGallery(gallery)).rejects.toThrow('could not be reached');
  });

  test('stays signed in while creating, then checks the link as a guest', async () => {
    const seen: string[] = [];
    const client = await clientFor({
      'POST /Account/Login': (request, response) => {
        seen.push(request.headers.cookie ?? '');
        response.setHeader('set-cookie', ['session=2; path=/; httponly', 'auth=3']);
        json({ success: true, mfa: false })(request, response);
      },
      'POST /Account/AddGallery': (request, response) => {
        seen.push(request.headers.cookie ?? '');
        json({ success: true })(request, response);
      },
      'GET /Gallery': (request, response) => {
        seen.push(request.headers.cookie ?? 'none');
        response.end();
      },
    });
    await client.createGallery(gallery);
    // The last request has none, so it sees what a guest sees.
    expect(seen).toEqual(['antiforgery=1', 'antiforgery=1; session=2; auth=3', 'none']);
  });
});

describe('acceptsKey', () => {
  const encrypted = (key: string) =>
    redirect(`/Gallery?identifier=abc&enc=true&key=${encodeURIComponent(key)}`);

  test.each([
    ['a/b+c==', true],
    ['/abc==', false],
    ['abc/', false],
  ])('for a key that Memtly turns into %s is %s', async (key, accepted) => {
    const client = await clientFor({ 'GET /Gallery': encrypted(key) });
    expect(await client.acceptsKey(gallery)).toBe(accepted);
  });

  test('is true when Memtly does not encrypt keys', async () => {
    const client = await clientFor({});
    expect(await client.acceptsKey(gallery)).toBe(true);
  });
});

test('galleryUrl builds the guest link', () => {
  expect(galleryUrl(new URL('https://memtly.example.com'), 'abc', 'k+y&')).toBe(
    'https://memtly.example.com/Gallery?identifier=abc&key=k%2By%26',
  );
});

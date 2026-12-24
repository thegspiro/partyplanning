import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, test } from 'vitest';
import { galleryUrl, memtlyClient } from '../../src/integrations/memtly/client.ts';

// Runs the adapter against the Memtly image that docker-compose.yml pins. tests/contract/run.sh
// starts it. A Memtly upgrade must not be merged until these pass.

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set; run tests/contract/run.sh`);
  return value;
}

const internalUrl = new URL(required('MEMTLY_TEST_URL'));
const service = {
  internalUrl,
  user: 'party-app',
  password: `Aa1!${randomBytes(24).toString('hex')}`,
};
const client = memtlyClient(service);

/** A gallery that does not exist yet, with a key that Memtly can use or, if asked, cannot. */
async function gallery(name: string, { usable }: { usable: boolean } = { usable: true }) {
  const identifier = randomBytes(16).toString('hex');
  for (let tried = 0; tried < 2000; tried += 1) {
    const key = randomBytes(24).toString('hex');
    if ((await client.acceptsKey({ identifier, key })) === usable) return { name, identifier, key };
  }
  throw new Error(`No ${usable ? 'usable' : 'unusable'} key found`);
}

/** Where a guest without any cookies ends up after following redirects. */
async function visit(identifier: string, key: string): Promise<{ path: string; html: string }> {
  const response = await fetch(galleryUrl(internalUrl, identifier, key));
  return { path: new URL(response.url).pathname, html: await response.text() };
}

/** Does what the README tells the owner to do by hand: adds the service account. */
beforeAll(async () => {
  const page = await fetch(new URL('/Account/Login', internalUrl));
  const cookies = new Map<string, string>();
  const keep = (response: Response) => {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';');
      cookies.set(pair.slice(0, pair.indexOf('=')), pair);
    }
  };
  const post = async (path: string, form: Record<string, string>) => {
    const response = await fetch(new URL(path, internalUrl), {
      method: 'POST',
      headers: { cookie: [...cookies.values()].join('; ') },
      body: new URLSearchParams(form),
    });
    keep(response);
    expect(await response.json()).toMatchObject({ success: true });
  };
  keep(page);
  const token = /__RequestVerificationToken"[^>]*value="([^"]+)"/.exec(await page.text())?.[1];
  await post('/Account/Login', {
    Username: 'admin',
    Password: required('MEMTLY_TEST_ADMIN_PASSWORD'),
    __RequestVerificationToken: token ?? '',
  });
  await post('/Account/AddUser', {
    Username: service.user,
    Firstname: 'Party',
    Lastname: 'App',
    Email: 'party-app@example.com',
    Password: service.password,
    CPassword: service.password,
    Level: 'Admin',
    Tier: 'None',
  });
});

describe('the pinned Memtly', () => {
  test('creates a gallery that opens with the guest link', async () => {
    const wanted = await gallery('Zoë’s party & friends');
    await client.createGallery(wanted);
    const { path, html } = await visit(wanted.identifier, wanted.key);
    expect(path).toBe('/Gallery');
    expect(html).toContain(wanted.identifier);
  });

  test('keeps out guests with a wrong key', async () => {
    const wanted = await gallery('Locked');
    await client.createGallery(wanted);
    expect((await visit(wanted.identifier, 'wrong')).path).toBe('/Error');
  });

  // If this fails, Memtly may have fixed its links, and acceptsKey is no longer needed.
  test('cannot open a gallery whose key acceptsKey refuses', async () => {
    const wanted = await gallery('Unlucky', { usable: false });
    await expect(client.createGallery(wanted)).rejects.toThrow('does not open');
  }, 60_000);

  test('accepts the same request twice', async () => {
    const wanted = await gallery('Twice');
    await client.createGallery(wanted);
    await expect(client.createGallery(wanted)).resolves.toBeUndefined();
  });

  test('reports a name that another gallery has', async () => {
    await client.createGallery(await gallery('Taken'));
    await expect(client.createGallery(await gallery('Taken'))).rejects.toThrow('already exists');
  });

  test('takes a name of 100 characters', async () => {
    await expect(client.createGallery(await gallery('n'.repeat(100)))).resolves.toBeUndefined();
  });

  test('reports a wrong service password', async () => {
    const wrong = memtlyClient({ ...service, password: 'wrong' });
    await expect(wrong.createGallery(await gallery('Never'))).rejects.toThrow(
      'user name or password',
    );
  });

  test('does not let visitors register', async () => {
    const page = await (await fetch(new URL('/Account/Login', internalUrl))).text();
    expect(page).not.toContain('/Account/Register');
  });
});

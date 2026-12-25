import { z } from 'zod';

// Memtly has no API, so this fills in its web forms the way a browser does. Everything the app
// knows about Memtly's pages is in this file, and tests/contract checks it against the version
// that docker-compose.yml pins.

const DEFAULT_TIMEOUT_MS = 15_000;
/** The guest link redirects once, to replace the key with an encrypted one. */
const MAX_REDIRECTS = 3;

export interface GalleryRequest {
  /** At most 100 characters. Unique among the service account's galleries. */
  name: string;
  /** 32 lowercase letters or digits. Chosen by the caller, so that a retry is safe. */
  identifier: string;
  /** What guests need to open the gallery. */
  key: string;
}

export interface MemtlyClient {
  /**
   * Whether a gallery with this key would open. Ask before creating it. Memtly turns the key in a
   * link into Base64 and later drops slashes from its ends, so about 1 key in 64 never works.
   */
  acceptsKey: (gallery: Pick<GalleryRequest, 'identifier' | 'key'>) => Promise<boolean>;
  /** Creates the gallery, or accepts it if it is already there, and checks that it opens. */
  createGallery: (gallery: GalleryRequest) => Promise<void>;
}

export interface MemtlyClientOptions {
  /** Where the app reaches Memtly, which is not where guests do. */
  internalUrl: URL;
  user: string;
  password: string;
  timeoutMs?: number;
}

/** The message is meant for admins and never holds a password or key. */
export class MemtlyError extends Error {
  override name = 'MemtlyError';
}

const UNEXPECTED =
  'Memtly answered in an unexpected way. This is probably not the version this app was tested with.';

const loginAnswer = z.object({
  success: z.boolean(),
  mfa: z.boolean().default(false),
  pending_activation: z.boolean().default(false),
});
const createAnswer = z.object({ success: z.boolean(), message: z.string().optional() });

/** The link a guest opens. */
export function galleryUrl(publicUrl: URL, identifier: string, key: string): string {
  const url = new URL('/Gallery', publicUrl);
  url.search = new URLSearchParams({ identifier, key }).toString();
  return url.href;
}

export function memtlyClient(options: MemtlyClientOptions): MemtlyClient {
  const { internalUrl, user, password, timeoutMs = DEFAULT_TIMEOUT_MS } = options;

  async function request(url: URL, init: RequestInit = {}): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      throw new MemtlyError(
        timedOut ? 'Memtly did not answer in time.' : 'Memtly could not be reached.',
        { cause: error },
      );
    }
    if (response.status >= 500) {
      throw new MemtlyError(`Memtly had a problem of its own (error ${response.status}).`);
    }
    return response;
  }

  /** Signs in and returns a function that posts forms in that session. */
  async function signIn() {
    const cookies = new Map<string, string>();
    const keepCookies = (response: Response) => {
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';', 1)[0] ?? '';
        cookies.set(pair.split('=', 1)[0] ?? '', pair);
      }
    };
    const post = async (path: string, form: Record<string, string>): Promise<Response> => {
      const response = await request(new URL(path, internalUrl), {
        method: 'POST',
        headers: { cookie: [...cookies.values()].join('; ') },
        body: new URLSearchParams(form),
      });
      keepCookies(response);
      return response;
    };

    const page = await request(new URL('/Account/Login', internalUrl));
    keepCookies(page);
    const token = /name="__RequestVerificationToken"[^>]*\svalue="([^"]+)"/.exec(
      await bodyText(page),
    )?.[1];
    if (token === undefined) throw new MemtlyError(UNEXPECTED);

    const answer = await jsonAnswer(
      loginAnswer,
      await post('/Account/Login', {
        Username: user,
        Password: password,
        __RequestVerificationToken: token,
      }),
    );
    if (answer.mfa) {
      throw new MemtlyError(
        'Memtly asked for a two-factor code. Turn that off for the service account.',
      );
    }
    if (answer.pending_activation) {
      throw new MemtlyError('The Memtly service account is not activated.');
    }
    if (!answer.success) {
      throw new MemtlyError(
        'Memtly did not accept the service account. Its user name or password is wrong, or it is locked.',
      );
    }
    return post;
  }

  /** Opens the guest link without a session, to see what a guest sees. */
  async function opensForGuests({ identifier, key }: GalleryRequest): Promise<boolean> {
    let url = new URL(galleryUrl(internalUrl, identifier, key));
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await request(url);
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (location === null) return response.ok;
      url = new URL(location, url);
      if (url.origin !== internalUrl.origin || url.pathname !== '/Gallery') return false;
    }
    return false;
  }

  return {
    acceptsKey: async ({ identifier, key }) => {
      // Memtly encrypts the key and redirects before it looks at the gallery, which need not exist.
      const url = new URL(galleryUrl(internalUrl, identifier, key));
      const response = await request(url);
      await response.body?.cancel();
      const location = response.headers.get('location');
      const encrypted = location === null ? null : new URL(location, url).searchParams.get('key');
      return encrypted === null || !/^\/|\/$/.test(encrypted);
    },

    createGallery: async (gallery) => {
      const post = await signIn();
      const response = await post('/Account/AddGallery', {
        Name: gallery.name,
        Identifier: gallery.identifier,
        SecretKey: gallery.key,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new MemtlyError(
          'The Memtly service account may not create galleries. Give it the Admin level.',
        );
      }
      const answer = await jsonAnswer(createAnswer, response);
      // Memtly also refuses a gallery that an earlier, interrupted attempt created. Then the
      // link works, which is all that matters.
      if (await opensForGuests(gallery)) return;
      throw new MemtlyError(
        answer.success
          ? 'Memtly created the gallery, but its guest link does not open.'
          : `Memtly refused to create the gallery: ${answer.message ?? 'no reason given'}`,
      );
    },
  };
}

async function bodyText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    throw new MemtlyError('Memtly stopped answering.', { cause: error });
  }
}

async function jsonAnswer<T extends z.ZodType>(
  schema: T,
  response: Response,
): Promise<z.output<T>> {
  const text = await bodyText(response);
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    throw new MemtlyError(UNEXPECTED, { cause: error });
  }
}

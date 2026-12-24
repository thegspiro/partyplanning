import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

/** Keeps cookies and submits forms with the CSRF token of the page they are on. */
export class Browser {
  readonly cookies = new Map<string, string>();
  private csrf = '';
  private readonly app: FastifyInstance;
  private readonly origin: string;
  private readonly headers: Record<string, string>;

  constructor(app: FastifyInstance, origin: string, headers: Record<string, string> = {}) {
    this.app = app;
    this.origin = origin;
    this.headers = headers;
  }

  async get(url: string): Promise<LightMyRequestResponse> {
    return this.remember(
      await this.app.inject({ url, headers: { ...this.headers, cookie: this.cookieHeader() } }),
    );
  }

  /** Loads the page first when a test has not, so the token and cookie are fresh. */
  async submit(
    url: string,
    fields: Record<string, string> = {},
    headers: Record<string, string> = {},
  ): Promise<LightMyRequestResponse> {
    return this.remember(
      await this.app.inject({
        method: 'POST',
        url,
        headers: {
          ...this.headers,
          cookie: this.cookieHeader(),
          origin: this.origin,
          'content-type': 'application/x-www-form-urlencoded',
          ...headers,
        },
        payload: new URLSearchParams({ _csrf: this.csrf, ...fields }).toString(),
      }),
    );
  }

  /** What the passkey script does to get its options. */
  async postJson<T>(url: string): Promise<T> {
    const response = await this.app.inject({
      method: 'POST',
      url,
      headers: {
        ...this.headers,
        cookie: this.cookieHeader(),
        origin: this.origin,
        'x-csrf-token': this.csrf,
      },
    });
    if (response.statusCode !== 200) throw new Error(`${url} answered ${response.statusCode}`);
    return response.json<T>();
  }

  private cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  private remember(response: LightMyRequestResponse): LightMyRequestResponse {
    for (const cookie of response.cookies) {
      if (cookie.value === '') this.cookies.delete(cookie.name);
      else this.cookies.set(cookie.name, cookie.value);
    }
    this.csrf = /name="_csrf" value="([^"]+)"/.exec(response.body)?.[1] ?? this.csrf;
    return response;
  }
}

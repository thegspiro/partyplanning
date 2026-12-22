import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError, loadConfig, loadDatabaseConfig } from '../../src/config.ts';

const valid = {
  DB_HOST: 'db',
  DB_PORT: '3306',
  DB_NAME: 'party',
  DB_USER: 'party',
  DB_PASSWORD: 's3cret',
  APP_BASE_URL: 'https://party.example.com',
  APP_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
  APP_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64'),
};

function secretFile(content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'party-config-')), 'secret');
  writeFileSync(path, content);
  return path;
}

function messageFrom(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.message;
    throw error;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig', () => {
  test('applies the documented defaults', () => {
    expect(loadConfig(valid)).toEqual({
      port: 3000,
      logLevel: 'info',
      baseUrl: new URL('https://party.example.com'),
      secretKey: Buffer.alloc(32, 7),
      encryptionKey: Buffer.alloc(32, 8),
      trustedProxies: [],
      defaultTimezone: 'America/New_York',
      uploadDir: '/data/uploads',
      db: { host: 'db', port: 3306, name: 'party', user: 'party', password: 's3cret' },
      memtly: null,
      email: null,
    });
  });

  test('reads overrides', () => {
    const config = loadConfig({ ...valid, APP_PORT: '8080', LOG_LEVEL: 'debug' });
    expect(config.port).toBe(8080);
    expect(config.logLevel).toBe('debug');
  });

  test('names every missing required variable at once', () => {
    const message = messageFrom({});
    for (const name of [
      'APP_BASE_URL',
      'APP_SECRET_KEY',
      'APP_ENCRYPTION_KEY',
      'DB_HOST',
      'DB_PORT',
      'DB_NAME',
      'DB_USER',
      'DB_PASSWORD',
    ]) {
      expect(message).toContain(name);
    }
  });

  test('treats an empty value as missing', () => {
    expect(messageFrom({ ...valid, DB_HOST: '' })).toContain('DB_HOST');
  });

  test.each(['0', '65536', 'abc', '30.5', '1e3', ' '])('rejects port %j', (port) => {
    expect(messageFrom({ ...valid, APP_PORT: port })).toContain('APP_PORT');
  });

  test('rejects an unknown log level', () => {
    expect(messageFrom({ ...valid, LOG_LEVEL: 'loud' })).toContain('LOG_LEVEL');
  });

  test('reads the default time zone and rejects one that does not exist', () => {
    const config = loadConfig({ ...valid, APP_TIMEZONE_DEFAULT: 'Europe/Paris' });
    expect(config.defaultTimezone).toBe('Europe/Paris');
    expect(messageFrom({ ...valid, APP_TIMEZONE_DEFAULT: 'Mars/Olympus' })).toContain(
      'APP_TIMEZONE_DEFAULT',
    );
  });

  test('reads a secret from its _FILE variant without the trailing newline', () => {
    const config = loadConfig({
      ...valid,
      DB_PASSWORD: '',
      DB_PASSWORD_FILE: secretFile('from file \n'),
    });
    expect(config.db.password).toBe('from file ');
  });

  test('rejects a secret set both directly and through a file', () => {
    const message = messageFrom({ ...valid, DB_PASSWORD_FILE: secretFile('other') });
    expect(message).toContain('DB_PASSWORD_FILE');
  });

  test('reports an unreadable secret file by variable name', () => {
    expect(
      messageFrom({ ...valid, DB_PASSWORD: '', DB_PASSWORD_FILE: '/nonexistent/secret' }),
    ).toContain('DB_PASSWORD_FILE');
  });

  test('never includes secret values in the error', () => {
    expect(messageFrom({ ...valid, DB_PORT: 'bad' })).not.toContain('s3cret');
  });

  test.each([
    'party.example.com',
    'http://party.example.com',
    'https://party.example.com/app',
    'https://party.example.com?x=1',
    'https://user:pw@party.example.com',
    'https://192.168.1.10',
  ])('rejects base URL %j', (url) => {
    expect(messageFrom({ ...valid, APP_BASE_URL: url })).toContain('APP_BASE_URL');
  });

  test('allows plain http only for localhost', () => {
    const config = loadConfig({ ...valid, APP_BASE_URL: 'http://localhost:3000/' });
    expect(config.baseUrl.origin).toBe('http://localhost:3000');
  });

  test.each([Buffer.alloc(31).toString('base64'), 'not base64!'.repeat(6)])(
    'rejects secret key %j',
    (key) => {
      const message = messageFrom({ ...valid, APP_SECRET_KEY: key });
      expect(message).toContain('APP_SECRET_KEY');
      expect(message).not.toContain(key);
    },
  );

  test.each([31, 33])('rejects an encryption key of %i bytes', (length) => {
    const key = Buffer.alloc(length).toString('base64');
    expect(messageFrom({ ...valid, APP_ENCRYPTION_KEY: key })).toContain('APP_ENCRYPTION_KEY');
  });

  test('reads trusted proxies as a comma-separated list', () => {
    const config = loadConfig({ ...valid, TRUSTED_PROXY_CIDRS: '172.18.0.1/32, fd00::/8' });
    expect(config.trustedProxies).toEqual(['172.18.0.1/32', 'fd00::/8']);
  });

  test.each(['172.18.0.1', '172.18.0.1/33', 'nonsense/8', '10.0.0.0/8,'])(
    'rejects trusted proxies %j',
    (value) => {
      expect(messageFrom({ ...valid, TRUSTED_PROXY_CIDRS: value })).toContain(
        'TRUSTED_PROXY_CIDRS',
      );
    },
  );
});

describe('Memtly settings', () => {
  const memtly = {
    MEMTLY_PUBLIC_URL: 'https://memtly.example.com',
    MEMTLY_INTERNAL_URL: 'http://memtly:5000',
    MEMTLY_SERVICE_USER: 'party-app',
    MEMTLY_SERVICE_PASSWORD: 'pa55',
  };

  test('are read together', () => {
    expect(loadConfig({ ...valid, ...memtly }).memtly).toEqual({
      publicUrl: new URL('https://memtly.example.com'),
      service: { internalUrl: new URL('http://memtly:5000'), user: 'party-app', password: 'pa55' },
    });
  });

  test('allow only the address, for galleries entered by hand', () => {
    const config = loadConfig({ ...valid, ...memtly, MEMTLY_SERVICE_USER: '' });
    expect(config.memtly).toEqual({
      publicUrl: new URL('https://memtly.example.com'),
      service: null,
    });
  });

  test('turn photos off without the address', () => {
    const { memtly: off } = loadConfig({
      ...valid,
      ...memtly,
      MEMTLY_PUBLIC_URL: '',
      MEMTLY_SERVICE_USER: '',
    });
    expect(off).toBeNull();
  });

  test.each(['MEMTLY_PUBLIC_URL', 'MEMTLY_INTERNAL_URL', 'MEMTLY_SERVICE_PASSWORD'])(
    'need %s when there is a service account',
    (name) => {
      expect(messageFrom({ ...valid, ...memtly, [name]: '' })).toContain(name);
    },
  );

  test.each([
    ['MEMTLY_PUBLIC_URL', 'http://memtly.example.com'],
    ['MEMTLY_PUBLIC_URL', 'https://example.com/memtly'],
    ['MEMTLY_INTERNAL_URL', 'memtly:5000'],
    ['MEMTLY_INTERNAL_URL', 'http://user:pw@memtly:5000'],
  ])('reject %s %j', (name, value) => {
    expect(messageFrom({ ...valid, ...memtly, [name]: value })).toContain(name);
  });
});

describe('loadDatabaseConfig', () => {
  test('needs only the database settings, so the CLI works without the rest', () => {
    const databaseOnly = { ...valid, APP_BASE_URL: '', APP_SECRET_KEY: '', APP_ENCRYPTION_KEY: '' };
    expect(loadDatabaseConfig(databaseOnly).name).toBe('party');
  });
});

describe('email settings', () => {
  const email = { SMTP_USER: 'host@example.com', SMTP_PASSWORD: 'abcd efgh ijkl mnop' };

  test('are off without SMTP_USER, even with an empty password file', () => {
    const path = secretFile('');
    expect(loadConfig({ ...valid, SMTP_PASSWORD_FILE: path }).email).toBeNull();
    expect(() =>
      loadConfig({ ...valid, SMTP_USER: 'host@example.com', SMTP_PASSWORD_FILE: path }),
    ).toThrow('SMTP_PASSWORD is required with SMTP_USER');
  });

  test('default to Gmail and drop the spaces Google shows in app passwords', () => {
    expect(loadConfig({ ...valid, ...email }).email).toEqual({
      host: 'smtp.gmail.com',
      port: 465,
      user: 'host@example.com',
      password: 'abcdefghijklmnop',
      from: { name: '', address: 'host@example.com' },
      dailyLimit: 400,
    });
  });

  test('keep the password as it is for other servers', () => {
    const config = loadConfig({
      ...valid,
      ...email,
      SMTP_HOST: 'mail.example.com',
      SMTP_PORT: '587',
    });
    expect(config.email).toMatchObject({ port: 587, password: 'abcd efgh ijkl mnop' });
  });

  test.each([
    [
      '"Our Parties" <parties@example.com>',
      { name: 'Our Parties', address: 'parties@example.com' },
    ],
    ['Our Parties <parties@example.com>', { name: 'Our Parties', address: 'parties@example.com' }],
    ['parties@example.com', { name: '', address: 'parties@example.com' }],
  ])('read MAIL_FROM %s', (MAIL_FROM, from) => {
    expect(loadConfig({ ...valid, ...email, MAIL_FROM }).email?.from).toEqual(from);
  });

  test.each([
    ['MAIL_FROM', 'Our Parties'],
    ['SMTP_USER', 'host'],
    ['EMAIL_DAILY_LIMIT', '0'],
  ])('refuse %s=%s', (name, value) => {
    expect(() => loadConfig({ ...valid, ...email, [name]: value })).toThrow(name);
  });
});

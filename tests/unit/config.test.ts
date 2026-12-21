import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.ts';

const valid = {
  DB_HOST: 'db',
  DB_PORT: '3306',
  DB_NAME: 'party',
  DB_USER: 'party',
  DB_PASSWORD: 's3cret',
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
      defaultTimezone: 'America/New_York',
      db: { host: 'db', port: 3306, name: 'party', user: 'party', password: 's3cret' },
    });
  });

  test('reads overrides', () => {
    const config = loadConfig({ ...valid, APP_PORT: '8080', LOG_LEVEL: 'debug' });
    expect(config.port).toBe(8080);
    expect(config.logLevel).toBe('debug');
  });

  test('names every missing required variable at once', () => {
    const message = messageFrom({});
    for (const name of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) {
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
});

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { z } from 'zod';
import { isTimeZone } from './party-time.ts';

export interface DatabaseConfig {
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
}

export interface MemtlyConfig {
  /** Where guests reach Memtly. */
  publicUrl: URL;
  /** Null when galleries are only entered by hand. */
  service: { internalUrl: URL; user: string; password: string } | null;
}

export interface Config {
  port: number;
  logLevel: LogLevel;
  /** Public address. Its origin is checked on every form, and its host is the passkey domain. */
  baseUrl: URL;
  /** Signs CSRF tokens. */
  secretKey: Buffer;
  /** 32 bytes, for AES-256-GCM encryption of stored secrets such as invite links. */
  encryptionKey: Buffer;
  /** CIDR ranges that may name the client in CF-Connecting-IP. */
  trustedProxies: string[];
  /** Time zone a new party starts with. */
  defaultTimezone: string;
  db: DatabaseConfig;
  /** Null turns photo galleries off. */
  memtly: MemtlyConfig | null;
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Variables that may also be given as NAME_FILE, the path of a file holding the value. */
const SECRETS = [
  'DB_PASSWORD',
  'APP_SECRET_KEY',
  'APP_ENCRYPTION_KEY',
  'MEMTLY_SERVICE_PASSWORD',
] as const;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const required = z.string({ error: 'is required' });
const port = z
  .string({ error: 'is required' })
  .regex(/^\d{1,5}$/, 'must be a port number')
  .transform(Number)
  .refine((value) => value >= 1 && value <= 65535, 'must be between 1 and 65535');

const baseUrl = required.transform((value, context) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url?.protocol === 'http:' && url.hostname === 'localhost';
  if (!url || (url.protocol !== 'https:' && !local)) {
    context.addIssue('must be an https:// address');
    return z.NEVER;
  }
  if (url.href !== `${url.origin}/`) {
    context.addIssue('must be only the scheme and host, such as https://party.example.com');
    return z.NEVER;
  }
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) {
    context.addIssue('must use a hostname, because passkeys do not work with IP addresses');
    return z.NEVER;
  }
  return url;
});

const memtlyPublicUrl = z.string().transform((value, context) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== 'https:' || url.href !== `${url.origin}/`) {
    context.addIssue('must be only https:// and a hostname, such as https://memtly.example.com');
    return z.NEVER;
  }
  return url;
});
const memtlyInternalUrl = z.string().transform((value, context) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) {
    context.addIssue('must be only a scheme, host and port, such as http://memtly:5000');
    return z.NEVER;
  }
  return url;
});

const base64Key = required
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'must be base64')
  .transform((value) => Buffer.from(value, 'base64'));
const secretKey = base64Key.refine((key) => key.length >= 32, 'must be at least 32 bytes');
const encryptionKey = base64Key.refine((key) => key.length === 32, 'must be exactly 32 bytes');

const cidrList = z
  .string()
  .transform((value) => value.split(',').map((part) => part.trim()))
  .refine((parts) => parts.every(isCidr), 'must be a comma-separated list such as 172.18.0.1/32');

function isCidr(value: string): boolean {
  const [, address = '', bits = ''] = /^([^/]+)\/(\d{1,3})$/.exec(value) ?? [];
  const family = isIP(address);
  return family !== 0 && Number(bits) <= (family === 4 ? 32 : 128);
}

const databaseSchema = z.object({
  DB_HOST: required,
  DB_PORT: port,
  DB_NAME: required,
  DB_USER: required,
  DB_PASSWORD: required,
});

const schema = databaseSchema.extend({
  APP_PORT: port.default(3000),
  LOG_LEVEL: z
    .enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(', ')}` })
    .default('info'),
  APP_BASE_URL: baseUrl,
  APP_SECRET_KEY: secretKey,
  APP_ENCRYPTION_KEY: encryptionKey,
  TRUSTED_PROXY_CIDRS: cidrList.default([]),
  APP_TIMEZONE_DEFAULT: z
    .string()
    .refine(isTimeZone, 'must be an IANA time zone such as America/New_York')
    .default('America/New_York'),
  MEMTLY_PUBLIC_URL: memtlyPublicUrl.optional(),
  MEMTLY_INTERNAL_URL: memtlyInternalUrl.optional(),
  MEMTLY_SERVICE_USER: z.string().optional(),
  MEMTLY_SERVICE_PASSWORD: z.string().optional(),
});

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = parseEnvironment(schema, env);
  return {
    port: parsed.APP_PORT,
    logLevel: parsed.LOG_LEVEL,
    baseUrl: parsed.APP_BASE_URL,
    secretKey: parsed.APP_SECRET_KEY,
    encryptionKey: parsed.APP_ENCRYPTION_KEY,
    trustedProxies: parsed.TRUSTED_PROXY_CIDRS,
    defaultTimezone: parsed.APP_TIMEZONE_DEFAULT,
    db: databaseConfig(parsed),
    memtly: memtlyConfig(parsed),
  };
}

/** The service account's user name switches automatic galleries on, and then needs the rest. */
function memtlyConfig(parsed: z.output<typeof schema>): MemtlyConfig | null {
  const {
    MEMTLY_PUBLIC_URL: publicUrl,
    MEMTLY_INTERNAL_URL: internalUrl,
    MEMTLY_SERVICE_USER: user,
    MEMTLY_SERVICE_PASSWORD: password,
  } = parsed;
  if (user === undefined) return publicUrl === undefined ? null : { publicUrl, service: null };
  if (publicUrl === undefined || internalUrl === undefined || password === undefined) {
    const missing = Object.entries({
      MEMTLY_PUBLIC_URL: publicUrl,
      MEMTLY_INTERNAL_URL: internalUrl,
      MEMTLY_SERVICE_PASSWORD: password,
    }).flatMap(([name, value]) => (value === undefined ? [name] : []));
    throw configError(missing.map((name) => `${name} is required with MEMTLY_SERVICE_USER`));
  }
  return { publicUrl, service: { internalUrl, user, password } };
}

/** For the command line, which should work even when the web settings are wrong. */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv): DatabaseConfig {
  return databaseConfig(parseEnvironment(databaseSchema, env));
}

function databaseConfig(parsed: z.output<typeof databaseSchema>): DatabaseConfig {
  return {
    host: parsed.DB_HOST,
    port: parsed.DB_PORT,
    name: parsed.DB_NAME,
    user: parsed.DB_USER,
    password: parsed.DB_PASSWORD,
  };
}

/** Validates the environment. Error messages name variables, never their values. */
function parseEnvironment<T extends z.ZodObject>(wanted: T, env: NodeJS.ProcessEnv): z.output<T> {
  // Compose passes unset variables through as empty strings, so empty means missing.
  const values = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const problems: string[] = [];
  const unreadable = new Set<string>();

  for (const name of SECRETS) {
    const fileVariable = `${name}_FILE`;
    const path = values[fileVariable];
    if (path === undefined || !(name in wanted.shape)) continue;
    if (values[name] !== undefined) {
      problems.push(`${name} and ${fileVariable} are both set; use only one`);
      continue;
    }
    try {
      const content = readFileSync(path, 'utf8').replace(/\r?\n$/, '');
      if (content === '') throw new Error('empty');
      values[name] = content;
    } catch {
      unreadable.add(name);
      problems.push(`${fileVariable} must point to a readable, non-empty file`);
    }
  }

  const result = wanted.safeParse(values);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const name = String(issue.path[0]);
      if (!unreadable.has(name)) problems.push(`${name} ${issue.message}`);
    }
  }
  if (!result.success || problems.length > 0) {
    throw configError(problems);
  }
  return result.data;
}

function configError(problems: readonly string[]): ConfigError {
  return new ConfigError(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
}

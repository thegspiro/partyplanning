import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { isTimeZone } from './party-time.ts';

export interface DatabaseConfig {
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
}

export interface Config {
  port: number;
  logLevel: LogLevel;
  /** Time zone a new party starts with. */
  defaultTimezone: string;
  db: DatabaseConfig;
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Variables that may also be given as NAME_FILE, the path of a file holding the value. */
const SECRETS = ['DB_PASSWORD'] as const;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const required = z.string({ error: 'is required' });
const port = z
  .string({ error: 'is required' })
  .regex(/^\d{1,5}$/, 'must be a port number')
  .transform(Number)
  .refine((value) => value >= 1 && value <= 65535, 'must be between 1 and 65535');

const schema = z.object({
  APP_PORT: port.default(3000),
  LOG_LEVEL: z
    .enum(LOG_LEVELS, { error: `must be one of ${LOG_LEVELS.join(', ')}` })
    .default('info'),
  APP_TIMEZONE_DEFAULT: z
    .string()
    .refine(isTimeZone, 'must be an IANA time zone such as America/New_York')
    .default('America/New_York'),
  DB_HOST: required,
  DB_PORT: port,
  DB_NAME: required,
  DB_USER: required,
  DB_PASSWORD: required,
});

/** Reads and validates the environment. Error messages name variables, never their values. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // Compose passes unset variables through as empty strings, so empty means missing.
  const values = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
  const problems: string[] = [];
  const unreadable = new Set<string>();

  for (const name of SECRETS) {
    const fileVariable = `${name}_FILE`;
    const path = values[fileVariable];
    if (path === undefined) continue;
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

  const result = schema.safeParse(values);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const name = String(issue.path[0]);
      if (!unreadable.has(name)) problems.push(`${name} ${issue.message}`);
    }
  }
  if (!result.success || problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }

  const parsed = result.data;
  return {
    port: parsed.APP_PORT,
    logLevel: parsed.LOG_LEVEL,
    defaultTimezone: parsed.APP_TIMEZONE_DEFAULT,
    db: {
      host: parsed.DB_HOST,
      port: parsed.DB_PORT,
      name: parsed.DB_NAME,
      user: parsed.DB_USER,
      password: parsed.DB_PASSWORD,
    },
  };
}

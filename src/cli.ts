import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import mysql, { type Connection } from 'mysql2/promise';
import {
  createAdminCommand,
  resetPasskeysCommand,
  resetPasswordCommand,
} from './admin/cli-commands.ts';
import { loadConfig, loadDatabaseConfig, parseEncryptionKey } from './config.ts';
import { rotateEncryptionKey } from './crypto/rotate-key.ts';
import { createSecretBox } from './crypto/secret-box.ts';
import { connectionOptions } from './db/connection.ts';
import { loadMigrations } from './db/migration-files.ts';
import { migrate, migrationStatus } from './db/migrator.ts';
import { reportFailure, type NightlyStep } from './email/failure-report.ts';
import { smtpMailer } from './email/mailer.ts';
import { createOutbox } from './email/outbox.ts';
import { MIGRATIONS_DIR } from './paths.ts';

const USAGE = `Usage: node dist/cli.js <command>

  migrate                          Apply pending database migrations
  migrate --status                 List applied and pending migrations without changing anything
  migrate --dry-run                List what would be applied without changing anything
  create-admin                     Ask for an email, name and password, and create an admin
  reset-password --email <email>   Ask for a new password; the passkeys stay
  reset-passkeys --email <email>   Remove an admin's passkeys, recovery codes and sessions
  rotate-encryption-key            Encrypt stored secrets with the new key on stdin; stop the app first
  report-failure backup|update     Email the admins that a nightly step failed, with the text on stdin
`;

type Command = (connection: Connection) => Promise<void>;
/** Decides for itself whether it needs the database. */
type Standalone = { standalone: () => Promise<void> };
type MigrateMode = 'apply' | 'status' | 'dry-run';

/** Returns null when the arguments are not valid. */
function parseCommand(args: string[]): Command | Standalone | null {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        status: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        email: { type: 'string' },
      },
    });
    const { status, 'dry-run': dryRun, email } = values;
    const flags = Object.keys(values).length;
    switch (positionals.join(' ')) {
      case 'migrate':
        if (flags > 1 || email !== undefined) return null;
        return (connection) =>
          runMigrate(connection, status ? 'status' : dryRun ? 'dry-run' : 'apply');
      case 'create-admin':
        if (flags > 0) return null;
        return async (connection) => {
          print(await createAdminCommand(connection));
        };
      case 'reset-passkeys':
        if (flags > 1 || email === undefined) return null;
        return async (connection) => {
          print(await resetPasskeysCommand(connection, email));
        };
      case 'reset-password':
        if (flags > 1 || email === undefined) return null;
        return async (connection) => {
          print(await resetPasswordCommand(connection, email));
        };
      case 'rotate-encryption-key':
        if (flags > 0) return null;
        return async (connection) => {
          print(
            await rotateEncryptionKey(
              connection,
              loadConfig(process.env).encryptionKey,
              parseEncryptionKey(await text(process.stdin)),
            ),
          );
        };
      case 'report-failure backup':
      case 'report-failure update':
        if (flags > 0) return null;
        return {
          standalone: async () => {
            print(await reportFailureCommand(positionals[1] as NightlyStep));
          },
        };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function runMigrate(connection: Connection, mode: MigrateMode): Promise<void> {
  const migrations = await loadMigrations(MIGRATIONS_DIR);
  if (mode === 'apply') {
    const applied = await migrate(connection, migrations, {
      onApplied: ({ label }, durationMs) => {
        print(`applied ${label} (${durationMs} ms)`);
      },
    });
    if (applied.length === 0) print('database is up to date');
    return;
  }

  const { applied, pending, unknown } = await migrationStatus(connection, migrations);
  if (mode === 'status') {
    for (const { label } of applied) print(`applied ${label}`);
    for (const { label } of pending) print(`pending ${label}`);
    for (const version of unknown) print(`applied by a newer release: version ${version}`);
  } else {
    for (const { label } of pending) print(`would apply ${label}`);
  }
  if (pending.length === 0) print('database is up to date');
}

async function reportFailureCommand(step: NightlyStep): Promise<string> {
  const { email, encryptionKey, baseUrl, db } = loadConfig(process.env);
  const output = await text(process.stdin);
  if (!email) return 'email is not set up, so nobody was told';
  const mailer = smtpMailer(email);
  let connection: Connection | null = null;
  try {
    return await reportFailure({
      step,
      output,
      connect: async () => (connection = await mysql.createConnection(connectionOptions(db))),
      outbox: createOutbox({ secrets: createSecretBox(encryptionKey), enabled: true }),
      mailer,
      from: email.from.address,
      baseUrl,
    });
  } finally {
    mailer.close();
    await (connection as Connection | null)?.end();
  }
}

async function run(command: Command | Standalone): Promise<void> {
  if ('standalone' in command) return command.standalone();
  const connection = await mysql.createConnection(
    connectionOptions(loadDatabaseConfig(process.env)),
  );
  try {
    await command(connection);
  } finally {
    // Ending the connection also rolls back a transaction that did not finish.
    await connection.end();
  }
}

const command = parseCommand(process.argv.slice(2));
if (command === null) {
  process.stderr.write(USAGE);
  process.exitCode = 2;
} else {
  try {
    await run(command);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

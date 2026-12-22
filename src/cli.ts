import { parseArgs } from 'node:util';
import mysql, { type Connection } from 'mysql2/promise';
import {
  createAdminCommand,
  resetPasskeysCommand,
  resetPasswordCommand,
} from './admin/cli-commands.ts';
import { loadDatabaseConfig } from './config.ts';
import { connectionOptions } from './db/connection.ts';
import { loadMigrations } from './db/migration-files.ts';
import { migrate, migrationStatus } from './db/migrator.ts';
import { MIGRATIONS_DIR } from './paths.ts';

const USAGE = `Usage: node dist/cli.js <command>

  migrate                          Apply pending database migrations
  migrate --status                 List applied and pending migrations without changing anything
  migrate --dry-run                List what would be applied without changing anything
  create-admin                     Ask for an email, name and password, and create an admin
  reset-password --email <email>   Ask for a new password; the passkeys stay
  reset-passkeys --email <email>   Remove an admin's passkeys, recovery codes and sessions
`;

type Command = (connection: Connection) => Promise<void>;
type MigrateMode = 'apply' | 'status' | 'dry-run';

/** Returns null when the arguments are not valid. */
function parseCommand(args: string[]): Command | null {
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

async function run(command: Command): Promise<void> {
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

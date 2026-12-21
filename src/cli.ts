import { parseArgs } from 'node:util';
import mysql from 'mysql2/promise';
import { loadConfig } from './config.ts';
import { connectionOptions } from './db/connection.ts';
import { loadMigrations } from './db/migration-files.ts';
import { migrate, migrationStatus } from './db/migrator.ts';
import { MIGRATIONS_DIR } from './paths.ts';

const USAGE = `Usage: node dist/cli.js migrate [--status | --dry-run]

  migrate             Apply pending database migrations
  migrate --status    List applied and pending migrations without changing anything
  migrate --dry-run   List what would be applied without changing anything
`;

type Mode = 'apply' | 'status' | 'dry-run';

/** Returns null when the arguments are not valid. */
function parseMode(args: string[]): Mode | null {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { status: { type: 'boolean' }, 'dry-run': { type: 'boolean' } },
    });
    if (positionals.length !== 1 || positionals[0] !== 'migrate') return null;
    if (values.status && values['dry-run']) return null;
    if (values.status) return 'status';
    return values['dry-run'] ? 'dry-run' : 'apply';
  } catch {
    return null;
  }
}

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function runMigrate(mode: Mode): Promise<void> {
  const config = loadConfig(process.env);
  const migrations = await loadMigrations(MIGRATIONS_DIR);
  const connection = await mysql.createConnection(connectionOptions(config.db));
  try {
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
  } finally {
    await connection.end();
  }
}

const mode = parseMode(process.argv.slice(2));
if (mode === null) {
  process.stderr.write(USAGE);
  process.exitCode = 2;
} else {
  try {
    await runMigrate(mode);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseAddColumn, parseAddConstraint, splitStatements } from './sql.ts';

export interface Migration {
  version: number;
  name: string;
  /** File name without the suffix, for example 0001_create_app_settings. */
  label: string;
  /** SHA-256 of the up script. */
  checksum: string;
  up: string[];
  down: string[];
}

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.(up|down)\.sql$/;

/** Loads and checks every migration, so a bad file is found before anything runs. */
export async function loadMigrations(directory: string): Promise<Migration[]> {
  const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort();
  const labels = new Set<string>();
  for (const file of files) {
    if (!FILE_NAME.test(file)) {
      throw new Error(`${file} is not named NNNN_description.up.sql or NNNN_description.down.sql`);
    }
    labels.add(file.replace(/\.(up|down)\.sql$/, ''));
  }

  const migrations: Migration[] = [];
  for (const label of labels) {
    for (const file of [`${label}.up.sql`, `${label}.down.sql`]) {
      if (!files.includes(file)) throw new Error(`Missing migration file ${file}`);
    }
    const version = label.slice(0, 4);
    if (migrations.at(-1)?.version === Number(version)) {
      throw new Error(`More than one migration has version ${version}`);
    }
    const upSql = await readFile(join(directory, `${label}.up.sql`), 'utf8');
    const downSql = await readFile(join(directory, `${label}.down.sql`), 'utf8');
    migrations.push({
      version: Number(version),
      name: label.slice(5),
      label,
      checksum: createHash('sha256').update(upSql).digest('hex'),
      up: parse(`${label}.up.sql`, upSql),
      down: parse(`${label}.down.sql`, downSql),
    });
  }
  return migrations;
}

function parse(file: string, sql: string): string[] {
  try {
    const statements = splitStatements(sql);
    if (statements.length === 0) throw new Error('contains no statements');
    statements.forEach(parseAddColumn);
    statements.forEach(parseAddConstraint);
    return statements;
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

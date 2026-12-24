/**
 * Splits a migration file into statements, dropping comments. Understands quotes,
 * backticks and comments, but not DELIMITER (stored programs are not supported).
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let position = 0;

  const finish = () => {
    const statement = current.trim();
    if (/^DELIMITER\b/i.test(statement)) {
      throw new Error('DELIMITER is not supported in migrations');
    }
    if (statement !== '') statements.push(statement);
    current = '';
  };

  while (position < sql.length) {
    const char = sql.charAt(position);
    if (char === "'" || char === '"' || char === '`') {
      const end = endOfQuoted(sql, position);
      current += sql.slice(position, end);
      position = end;
    } else if (char === '#' || /^--(\s|$)/.test(sql.slice(position, position + 3))) {
      const newline = sql.indexOf('\n', position);
      position = newline === -1 ? sql.length : newline;
    } else if (sql.startsWith('/*', position)) {
      if (/^[!+]/.test(sql.charAt(position + 2))) {
        throw new Error('Executable comments and optimizer hints are not supported in migrations');
      }
      const end = sql.indexOf('*/', position + 2);
      if (end === -1) throw new Error('Unterminated comment');
      current += ' ';
      position = end + 2;
    } else if (char === ';') {
      finish();
      position += 1;
    } else {
      current += char;
      position += 1;
    }
  }
  finish();
  return statements;
}

/** Index just past the closing quote. A doubled quote reads as two adjacent quoted runs. */
function endOfQuoted(sql: string, start: number): number {
  const quote = sql.charAt(start);
  for (let index = start + 1; index < sql.length; index += 1) {
    const char = sql.charAt(index);
    if (char === '\\' && quote !== '`') index += 1;
    else if (char === quote) return index + 1;
  }
  throw new Error(`Unterminated ${quote} quote`);
}

const ADD_COLUMN = /^ALTER\s+TABLE\s+(?:`(\w+)`|(\w+))\s+ADD\s+COLUMN\s+(?:`(\w+)`|(\w+))\s/i;

/** Recognises `ALTER TABLE t ADD COLUMN c ...` so the runner can skip a column that exists. */
export function parseAddColumn(statement: string): { table: string; column: string } | null {
  const match = ADD_COLUMN.exec(statement);
  const table = match?.[1] ?? match?.[2];
  const column = match?.[3] ?? match?.[4];
  if (table === undefined || column === undefined) return null;
  if (hasTopLevelComma(statement)) {
    throw new Error(`Add only one column per statement (${table}.${column})`);
  }
  return { table, column };
}

const ADD_CONSTRAINT =
  /^ALTER\s+TABLE\s+(?:`(\w+)`|(\w+))\s+ADD\s+CONSTRAINT\s+(?:`(\w+)`|(\w+))\s/i;

/** The same for `ALTER TABLE t ADD CONSTRAINT c ...`. */
export function parseAddConstraint(
  statement: string,
): { table: string; constraint: string } | null {
  const match = ADD_CONSTRAINT.exec(statement);
  const table = match?.[1] ?? match?.[2];
  const constraint = match?.[3] ?? match?.[4];
  if (table === undefined || constraint === undefined) return null;
  if (hasTopLevelComma(statement)) {
    throw new Error(`Add only one constraint per statement (${table}.${constraint})`);
  }
  return { table, constraint };
}

function hasTopLevelComma(statement: string): boolean {
  let depth = 0;
  let index = 0;
  while (index < statement.length) {
    const char = statement.charAt(index);
    if (char === "'" || char === '"' || char === '`') {
      index = endOfQuoted(statement, index);
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (char === ',' && depth === 0) return true;
    index += 1;
  }
  return false;
}

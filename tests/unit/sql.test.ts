import { describe, expect, test } from 'vitest';
import { parseAddColumn, parseAddConstraint, splitStatements } from '../../src/db/sql.ts';

describe('splitStatements', () => {
  test('splits on semicolons and drops empty statements', () => {
    expect(splitStatements('SELECT 1;\n\n;SELECT 2')).toEqual(['SELECT 1', 'SELECT 2']);
  });

  test('ignores semicolons inside quotes and identifiers', () => {
    const sql = `INSERT INTO t VALUES ('a;b', "c;d", 'it''s;', 'x\\';y'); SELECT \`odd;name\` FROM t;`;
    expect(splitStatements(sql)).toEqual([
      `INSERT INTO t VALUES ('a;b', "c;d", 'it''s;', 'x\\';y')`,
      'SELECT `odd;name` FROM t',
    ]);
  });

  test('strips comments, including ones that contain semicolons or quotes', () => {
    const sql = "-- it's; here\nSELECT 1; # another; one\n/* block; 'x */ SELECT 2;";
    expect(splitStatements(sql)).toEqual(['SELECT 1', 'SELECT 2']);
  });

  test('keeps a double dash that is not a comment', () => {
    expect(splitStatements('SELECT 5--1;')).toEqual(['SELECT 5--1']);
  });

  test.each(["SELECT 'open", 'SELECT `open', 'SELECT 1 /* open'])(
    'rejects unterminated %j',
    (sql) => {
      expect(() => splitStatements(sql)).toThrow(/unterminated/i);
    },
  );

  test('rejects executable comments, which would be dropped silently', () => {
    expect(() => splitStatements('/*!40101 SET NAMES utf8 */;')).toThrow(/executable comment/i);
  });

  test('rejects DELIMITER, which only the mysql client understands', () => {
    expect(() => splitStatements('DELIMITER //\nSELECT 1//')).toThrow(/DELIMITER/);
  });
});

describe('parseAddColumn', () => {
  test.each([
    ['ALTER TABLE parties ADD COLUMN notes TEXT NULL', 'parties', 'notes'],
    ['alter table `parties`\n  add column `notes` text', 'parties', 'notes'],
    ["ALTER TABLE a ADD COLUMN b ENUM('x','y') DEFAULT 'x' COMMENT 'p, q' AFTER c", 'a', 'b'],
    ['ALTER TABLE a ADD COLUMN b DECIMAL(10,2) NULL', 'a', 'b'],
  ])('finds the table and column in %j', (sql, table, column) => {
    expect(parseAddColumn(sql)).toEqual({ table, column });
  });

  test.each([
    'CREATE TABLE a (b INT)',
    'ALTER TABLE a DROP COLUMN b',
    'ALTER TABLE a ADD INDEX i (b)',
  ])('returns null for %j', (sql) => {
    expect(parseAddColumn(sql)).toBeNull();
  });

  test('rejects a column addition combined with another change', () => {
    expect(() =>
      parseAddColumn('ALTER TABLE a ADD COLUMN b INT NULL, ADD COLUMN c INT NULL'),
    ).toThrow(/one column per statement/i);
  });
});

describe('parseAddConstraint', () => {
  test('finds the table and constraint', () => {
    const sql =
      'ALTER TABLE a ADD CONSTRAINT fk_a_b FOREIGN KEY (b_id, c) REFERENCES b (id, c) ON DELETE CASCADE';
    expect(parseAddConstraint(sql)).toEqual({ table: 'a', constraint: 'fk_a_b' });
  });

  test('returns null for other statements', () => {
    expect(parseAddConstraint('ALTER TABLE a DROP FOREIGN KEY fk_a_b')).toBeNull();
    expect(parseAddConstraint('ALTER TABLE a ADD COLUMN b INT')).toBeNull();
  });

  test('rejects a constraint combined with another change', () => {
    expect(() =>
      parseAddConstraint('ALTER TABLE a ADD CONSTRAINT x UNIQUE (b), ADD COLUMN c INT'),
    ).toThrow(/one constraint per statement/i);
  });
});

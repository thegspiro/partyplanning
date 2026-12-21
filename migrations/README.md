# Migrations

Each change is a pair of plain SQL files, `NNNN_description.up.sql` and
`NNNN_description.down.sql`. `node dist/cli.js migrate` applies the up scripts in order.

- **One logical change per file.** MySQL cannot roll back schema changes, so a failed
  migration is fixed and run again from its first statement.
- **Safe to re-run.** Use `CREATE TABLE IF NOT EXISTS` and `DROP ... IF EXISTS`. The runner
  skips `ALTER TABLE t ADD COLUMN c ...` and `ALTER TABLE t ADD CONSTRAINT c ...` when they
  are already there; write one per statement, with the word `COLUMN` or `CONSTRAINT`.
- **Usable by the previous release.** Add columns as nullable or with a default. Never
  rename or drop something in the release that stops using it. Image rollback relies on this.
- **Never edit an applied file.** The runner stores a checksum and refuses to continue.
- `DELIMITER`, stored programs and `/*! ... */` comments are not supported.

Down scripts are never run automatically. To undo the newest migration, back up the
database, run its down script, then delete its row from `schema_migrations`.

#!/bin/sh
# Replaces the database, and optionally the uploaded files, with a backup.
# Usage: scripts/restore.sh [--with-uploads] <party-YYYYMMDD-HHMMSS.sql.gz>
set -eu
# shellcheck source=scripts/lib.sh
. "$(dirname -- "$0")/lib.sh"

with_uploads=''
if [ "${1:-}" = --with-uploads ]; then
  with_uploads=1
  shift
fi
[ "$#" -eq 1 ] || die 'usage: scripts/restore.sh [--with-uploads] <backup.sql.gz>'
[ -f "$1" ] || die "no such file: $1"
backup=$(CDPATH='' cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")
start

verify_dump "$backup" || die "$backup is not a complete database backup"
question="This replaces the database with $backup."
if [ -n "$with_uploads" ]; then
  uploads=${backup%.sql.gz}.uploads.tar.gz
  verify_archive "$uploads" || die "$uploads is missing or damaged"
  question="This replaces the database and all uploaded files with $backup and $uploads."
fi
confirm restore "$question"

docker compose stop app </dev/null
saved=$(new_backup party-pre-restore).sql.gz
dump_database "$saved" ||
  die 'could not save the current database; the app is stopped and the data is unchanged'
load_database "$backup" || die "the restore failed; the app is stopped. The old data is in $saved"
# Only now, because the backup being restored can itself be the oldest of these.
prune 2 "$BACKUP_DIR"/party-pre-restore-*.sql.gz
if [ -n "$with_uploads" ]; then
  load_uploads "$uploads" || die 'restoring the uploads failed; the app is stopped'
fi
# An older backup can be missing changes that this release needs.
migrate || die 'the migration failed; the app is stopped'
start_app || die 'the app did not become ready; check: docker compose logs app'
log "restored $backup; the replaced database is in $saved"

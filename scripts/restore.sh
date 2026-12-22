#!/bin/sh
# Replaces the database, and optionally the uploaded files and Memtly's data, with a backup.
# Usage: scripts/restore.sh [--with-uploads] [--with-memtly] <party-YYYYMMDD-HHMMSS.sql.gz>
set -eu
# shellcheck source=scripts/lib.sh
. "$(dirname -- "$0")/lib.sh"

with_uploads=''
with_memtly=''
while :; do
  case ${1:-} in
    --with-uploads) with_uploads=1 ;;
    --with-memtly) with_memtly=1 ;;
    *) break ;;
  esac
  shift
done
[ "$#" -eq 1 ] ||
  die 'usage: scripts/restore.sh [--with-uploads] [--with-memtly] <backup.sql.gz>'
[ -f "$1" ] || die "no such file: $1"
backup=$(CDPATH='' cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")
start

verify_dump "$backup" || die "$backup is not a complete database backup"
question="This replaces the database with $backup."
memtly=${backup%.sql.gz}.memtly.tar.gz
if [ -n "$with_uploads" ]; then
  uploads=${backup%.sql.gz}.uploads.tar.gz
  verify_archive "$uploads" || die "$uploads is missing or damaged"
  question="$question
It also replaces all uploaded files with $uploads."
fi
if [ -n "$with_memtly" ]; then
  verify_archive "$memtly" ||
    die "$memtly is missing or damaged; only the newest $BACKUP_MEMTLY_KEEP Memtly backups are kept"
  memtly_exists || die 'Memtly has not been started yet; run: docker compose up -d'
  question="$question
It also replaces all photos and everything else in Memtly with $memtly."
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
if [ -n "$with_memtly" ]; then
  docker compose stop memtly </dev/null
  load_memtly "$memtly" ||
    die 'restoring Memtly failed; the app and Memtly are stopped. Run this again to retry'
  start_memtly || die 'Memtly did not start; check: docker compose logs memtly'
fi
# An older backup can be missing changes that this release needs.
migrate || die 'the migration failed; the app is stopped'
start_app || die 'the app did not become ready; check: docker compose logs app'
log "restored $backup; the replaced database is in $saved"

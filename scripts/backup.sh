#!/bin/sh
# Backs up the database, uploaded files and Memtly's photos to BACKUP_DIR and removes old
# backups.
# Usage: scripts/backup.sh
set -eu
# shellcheck source=scripts/lib.sh
. "$(dirname -- "$0")/lib.sh"
start

name=$(new_backup party)
dump_database "$name.sql.gz" || die 'the database backup failed'
archive_uploads "$name.uploads.tar.gz" || die 'the uploads backup failed'

date_pattern='[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]'
# shellcheck disable=SC2086 # the pattern has to expand
prune "$BACKUP_KEEP" "$BACKUP_DIR"/party-$date_pattern.sql.gz
# shellcheck disable=SC2086 # the pattern has to expand
prune "$BACKUP_KEEP" "$BACKUP_DIR"/party-$date_pattern.uploads.tar.gz

size=$(file_size "$name.sql.gz" "$name.uploads.tar.gz")
log "backup finished: $name.sql.gz and uploads ($size KB)"

memtly_size=0
if [ "$BACKUP_MEMTLY" = 1 ] && memtly_exists; then
  memtly_stopped=''
  # Runs on every exit from here on, including a signal, so Memtly is never left stopped.
  resume_memtly() {
    status=$?
    trap - EXIT
    if [ -n "$memtly_stopped" ] && ! start_memtly; then
      die 'Memtly did not start again after its backup; check: docker compose logs memtly'
    fi
    exit "$status"
  }
  trap resume_memtly EXIT
  trap 'exit 1' HUP INT TERM
  if memtly_is_running; then
    memtly_stopped=1
    docker compose stop memtly </dev/null || die 'could not stop Memtly for its backup'
  fi
  archive_memtly "$name.memtly.tar.gz" || die 'the Memtly backup failed'
  # shellcheck disable=SC2086 # the pattern has to expand
  prune "$BACKUP_MEMTLY_KEEP" "$BACKUP_DIR"/party-$date_pattern.memtly.tar.gz
  memtly_size=$(file_size "$name.memtly.tar.gz")
  log "Memtly backup finished: $name.memtly.tar.gz ($memtly_size KB)"
fi

free=$(df -Pk "$BACKUP_DIR" | awk 'NR == 2 { print $4 }')
if [ "$free" -lt $((size * 3 + memtly_size)) ]; then
  log "WARNING: only $free KB free in $BACKUP_DIR, which is not enough for the next few backups"
fi

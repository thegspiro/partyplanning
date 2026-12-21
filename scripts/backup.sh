#!/bin/sh
# Backs up the database and uploaded files to BACKUP_DIR and removes old backups.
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

size=$(du -ck "$name.sql.gz" "$name.uploads.tar.gz" | tail -n 1 | cut -f 1)
free=$(df -Pk "$BACKUP_DIR" | awk 'NR == 2 { print $4 }')
log "backup finished: $name.sql.gz and uploads ($size KB)"
if [ "$free" -lt $((size * 3)) ]; then
  log "WARNING: only $free KB free in $BACKUP_DIR, less than three more backups"
fi

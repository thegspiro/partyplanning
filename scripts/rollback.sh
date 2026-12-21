#!/bin/sh
# Goes back to the release that ran before the last update.
# Usage: scripts/rollback.sh [--with-db <backup.sql.gz>]
set -eu
# shellcheck source=scripts/lib.sh
. "$(dirname -- "$0")/lib.sh"

backup=''
case ${1:-} in
  '') ;;
  --with-db)
    [ "$#" -eq 2 ] || die 'usage: scripts/rollback.sh [--with-db <backup.sql.gz>]'
    backup=$(CDPATH='' cd -- "$(dirname -- "$2")" && pwd)/$(basename -- "$2")
    ;;
  *) die 'usage: scripts/rollback.sh [--with-db <backup.sql.gz>]' ;;
esac
start

container=$(app_container)
[ -n "$container" ] || die 'the app has not been started yet'
current=$(docker inspect --format '{{.Image}}' "$container")
image=$(docker inspect --format '{{.Config.Image}}' "$container")
previous=$(docker image inspect --format '{{.Id}}' partyplanning:previous 2>/dev/null) ||
  die 'there is no previous release to go back to'
[ "$previous" != "$current" ] || die 'the previous release is already running'

if [ -n "$backup" ]; then
  verify_dump "$backup" || die "$backup is not a complete database backup"
  confirm rollback "This replaces the database with $backup."
fi

# Stops the next nightly update from installing the same release again.
printf '%s\n' "$current" >"$failed_marker"
docker tag partyplanning:previous "$image"
if [ -n "$backup" ]; then
  docker compose stop app </dev/null
  dump_database "$(new_backup party-pre-restore).sql.gz" ||
    die 'could not save the current database; the app is stopped and the data is unchanged'
  load_database "$backup" || die 'the restore failed; the app is stopped'
  # Only now, because the backup being restored can itself be the oldest of these.
  prune 2 "$BACKUP_DIR"/party-pre-restore-*.sql.gz
  migrate || die 'the migration failed; the app is stopped'
fi
start_app || die 'the previous release did not become ready; check: docker compose logs app'
log "rolled back to $previous; $current will not be installed again"

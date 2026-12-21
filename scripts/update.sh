#!/bin/sh
# Installs the newest image built from the main branch, if there is one. Puts the old release
# back when the new one fails to migrate or start.
# Usage: scripts/update.sh
set -eu
# shellcheck source=scripts/lib.sh
. "$(dirname -- "$0")/lib.sh"
start

if [ -e "$deploy_dir/UPDATE_PAUSED" ]; then
  log 'updates are paused; delete UPDATE_PAUSED in the deploy folder to resume'
  exit 0
fi
if ! app_is_running; then
  log 'the app is not running; skipping the update'
  exit 0
fi

container=$(app_container)
old=$(docker inspect --format '{{.Image}}' "$container")
image=$(docker inspect --format '{{.Config.Image}}' "$container")

# Name the running image before pulling, so Docker keeps it when the tag moves on.
docker tag "$old" partyplanning:running ||
  die "Docker no longer has the running image, so an update could not be undone; run 'docker compose up -d' first"
if ! docker compose pull --quiet app </dev/null; then
  docker tag "$old" "$image"
  docker image rm partyplanning:running >/dev/null
  die 'could not download the image; the app was not touched'
fi
new=$(docker image inspect --format '{{.Id}}' "$image")

if [ "$new" = "$old" ]; then
  docker image rm partyplanning:running >/dev/null
  log 'already up to date'
  exit 0
fi
if [ "$(cat "$failed_marker" 2>/dev/null)" = "$new" ]; then
  docker tag "$old" "$image"
  docker image rm partyplanning:running >/dev/null
  log "skipping $new, which failed before; delete $failed_marker to try it again"
  exit 0
fi

dump=$(new_backup party-pre-update).sql.gz
finished=''
restore_database=''

# Runs on every exit from here on, including a signal, so the app is never left stopped.
put_back() {
  status=$?
  trap - EXIT
  if [ -n "$finished" ]; then exit "$status"; fi
  printf '%s\n' "$new" >"$failed_marker"
  docker tag partyplanning:running "$image"
  if [ -n "$restore_database" ]; then
    docker compose stop app </dev/null || true
    load_database "$dump" ||
      die "could not restore $dump; the app is stopped. Run scripts/restore.sh $dump"
    log 'restored the database from just before the update'
  fi
  start_app || die 'the previous release did not become ready; check: docker compose logs app'
  docker image rm partyplanning:running >/dev/null
  log "ERROR: the update to $new failed; the previous release is running again" >&2
  exit 1
}
trap put_back EXIT
trap 'exit 1' HUP INT TERM

log "updating from $old to $new"
docker compose stop app </dev/null
# The app is stopped, so nothing can be written between this dump and the migration.
dump_database "$dump" || die 'the backup before the update failed'
prune 2 "$BACKUP_DIR"/party-pre-update-*.sql.gz

restore_database=1
migrate || die 'the migration failed'
restore_database=''

# From here on only the image goes back. Migrations always leave a schema that the previous
# release can use, and guests may already have written new data.
start_app || die "the new release was not ready within $READY_TIMEOUT seconds"

finished=1
# Only a successful update moves this, so a failed one never costs the rollback target.
docker tag partyplanning:running partyplanning:previous
docker image rm partyplanning:running >/dev/null
rm -f -- "$failed_marker"
log "updated to $new"
docker image prune --force \
  --filter label=org.opencontainers.image.source=https://github.com/thegspiro/partyplanning \
  >/dev/null || log 'WARNING: could not remove old images'

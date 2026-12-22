#!/bin/sh
# Backs up, then updates, and emails the admins when either fails. Does nothing outside the
# 3 AM hour in US Eastern time, so on a server set to another timezone it can simply be
# scheduled every hour.
# Usage: scripts/nightly.sh [--now]
set -eu
# shellcheck source=scripts/lib.sh
. "$(dirname -- "$0")/lib.sh"

case ${1:-} in
  --now) ;;
  '')
    # Without timezone data, date would quietly use UTC.
    [ -e /usr/share/zoneinfo/America/New_York ] || die 'this host has no timezone data'
    [ "$(TZ=America/New_York date +%H)" = 03 ] || exit 0
    ;;
  *) die 'usage: scripts/nightly.sh [--now]' ;;
esac

# What this run says, including the scripts below, for the email when it fails.
PARTY_RUN_LOG=$(mktemp)
export PARTY_RUN_LOG
step=backup

report() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ] && [ "$(setting NOTIFY_ON_FAILURE)" != 0 ]; then
    # In a container of its own, because the app may be stopped.
    if told=$(timeout 180 docker compose run --rm --no-deps -T app \
      node dist/cli.js report-failure "$step" <"$PARTY_RUN_LOG"); then
      log "$told"
    else
      log 'WARNING: could not email the admins about this'
    fi
  fi
  rm -f -- "$PARTY_RUN_LOG"
  exit "$status"
}
trap report EXIT
trap 'exit 1' HUP INT TERM

start
folder=$(dirname -- "$0")
# start changed the folder, so use the absolute path when $0 was relative.
case $folder in
  /*) ;;
  *) folder=$deploy_dir/scripts ;;
esac
"$folder/backup.sh" || die 'skipping the update because the backup failed'
step=update
"$folder/update.sh"

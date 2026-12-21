#!/bin/sh
# Backs up, then updates. Does nothing outside the 3 AM hour in US Eastern time, so on a
# server set to another timezone it can simply be scheduled every hour.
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

start
folder=$(dirname -- "$0")
# start changed the folder, so use the absolute path when $0 was relative.
case $folder in
  /*) ;;
  *) folder=$deploy_dir/scripts ;;
esac
"$folder/backup.sh" || die 'skipping the update because the backup failed'
"$folder/update.sh"

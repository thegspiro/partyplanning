#!/bin/sh
# Starts the Memtly image that docker-compose.yml pins, with the same settings, and runs the
# contract tests against it.
# Usage: tests/contract/run.sh
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d)
port=18200

compose() {
  docker compose -p party-contract -f "$work/docker-compose.yml" "$@"
}

cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then compose logs --tail 50 memtly || true; fi
  compose down --volumes --timeout 5 >/dev/null 2>&1 || true
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

cp "$repo/docker-compose.yml" "$work/"
sed -e "s/^MEMTLY_HOST_PORT=.*/MEMTLY_HOST_PORT=$port/" \
  -e 's/^HOST_BIND_ADDRESS=.*/HOST_BIND_ADDRESS=127.0.0.1/' "$repo/.env.example" >"$work/.env"
"$repo/tests/compose/secrets.sh" "$work/secrets"

compose up --detach --wait memtly
MEMTLY_TEST_URL=http://127.0.0.1:$port
MEMTLY_TEST_ADMIN_PASSWORD=$(cat "$work/secrets/memtly_admin_password")
export MEMTLY_TEST_URL MEMTLY_TEST_ADMIN_PASSWORD
cd "$repo"
npm run test:contract

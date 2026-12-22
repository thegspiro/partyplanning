#!/bin/sh
# Starts the real compose files with a locally built image and checks both tunnel modes.
# Usage: docker build -t ghcr.io/thegspiro/partyplanning:main . && tests/compose/smoke.sh
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d)
project=party-smoke
tunnel_network=party-smoke-tunnel
image=ghcr.io/thegspiro/partyplanning:main
port=18095
memtly_port=18098

published() {
  docker compose -p "$project" -f "$work/docker-compose.yml" "$@"
}

tunnelled() {
  docker compose -p "$project" -f "$work/docker-compose.yml" \
    -f "$work/docker-compose.tunnel-network.yml" "$@"
}

cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then published logs --tail 50 || true; fi
  published down --volumes --timeout 10 >/dev/null 2>&1 || true
  docker network rm "$tunnel_network" >/dev/null 2>&1 || true
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

expect() {
  if [ "$2" != "$3" ]; then fail "$1: expected '$2', got '$3'"; fi
  echo "ok: $1"
}

http_status() {
  curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$@"
}

cp "$repo/docker-compose.yml" "$repo/docker-compose.tunnel-network.yml" "$work/"
sed -e "s/^APP_HOST_PORT=.*/APP_HOST_PORT=$port/" \
  -e "s/^MEMTLY_HOST_PORT=.*/MEMTLY_HOST_PORT=$memtly_port/" \
  -e 's/^HOST_BIND_ADDRESS=.*/HOST_BIND_ADDRESS=127.0.0.1/' \
  "$repo/.env.example" >"$work/.env"
echo "TUNNEL_NETWORK=$tunnel_network" >>"$work/.env"
"$repo/tests/compose/secrets.sh" "$work/secrets"

echo '== Published ports =='
published up --detach --wait
url="http://127.0.0.1:$port"
expect 'healthz before migrating' 200 "$(http_status "$url/healthz")"
expect 'readyz before migrating' 503 "$(http_status "$url/readyz")"
published run --rm app node dist/cli.js migrate
expect 'readyz after migrating' 200 "$(http_status "$url/readyz")"
expect 'login page' 200 "$(http_status "$url/admin/login")"
expect 'stylesheet' 200 "$(http_status "$url/assets/admin.css")"
expect 'readyz through Cloudflare' 404 \
  "$(http_status --header 'CF-Connecting-IP: 203.0.113.7' "$url/readyz")"
expect 'app user' node "$(published exec -T app id -un)"
if published exec -T app touch /app/probe 2>/dev/null; then fail 'root filesystem is writable'; fi
published exec -T app touch /data/probe || fail '/data is not writable'
expect 'published database ports' '' "$(docker port "$(published ps --quiet db)")"

expect 'Memtly login page' 200 \
  "$(http_status "http://127.0.0.1:$memtly_port/Account/Login")"
expect 'Memtly from the app' 200 "$(published exec -T app node -e \
  "fetch('http://memtly:5000/Account/Login').then((r) => console.log(r.status))")"

# Compose lets a shell variable win over .env; the app must follow, not only the port mapping.
APP_PORT=3100 published up --detach --wait
expect 'healthz with APP_PORT set in the shell' 200 "$(http_status "$url/healthz")"

echo '== Tunnel network =='
docker network create "$tunnel_network" >/dev/null
tunnelled up --detach --wait
expect 'published app ports' '' "$(docker port party-app)"
expect 'published Memtly ports' '' "$(docker port party-memtly)"
expect 'Memtly from the tunnel network' 200 "$(docker run --rm --network "$tunnel_network" \
  "$image" node -e "fetch('http://party-memtly:5000/').then((r) => console.log(r.status))")"
expect 'readyz from the tunnel network' 200 "$(docker run --rm --network "$tunnel_network" \
  "$image" node -e "fetch('http://party-app:3000/readyz').then((r) => console.log(r.status))")"

tunnelled stop app
expect 'exit code after a clean stop' 0 "$(docker inspect --format '{{.State.ExitCode}}' party-app)"
echo 'All compose checks passed'

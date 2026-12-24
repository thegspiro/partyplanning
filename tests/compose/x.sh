#!/bin/sh
# Runs the host scripts against a disposable Compose project and a local registry, including
# a migration that fails and a release that never becomes healthy.
# Usage: docker build -t ghcr.io/thegspiro/partyplanning:main . && tests/compose/scripts.sh
set -eu

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d)
base=ghcr.io/thegspiro/partyplanning:main
registry=localhost:15000
image=$registry/partyplanning:main
next=$registry/partyplanning:next
manifest_types='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json'
backups=$work/backups
export COMPOSE_PROJECT_NAME=party-scripts-test

# shellcheck disable=SC2016 # backquotes are SQL
keys='SELECT `key` FROM app_settings'

compose() {
  (cd "$work/deploy" && docker compose "$@")
}

cleanup() {
  status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then
    cat "$work/output" "$backups/update.log" 2>/dev/null || true
    compose logs --tail 30 app || true
  fi
  compose down --volumes --timeout 5 >/dev/null 2>&1 || true
  docker rm -f party-test-registry >/dev/null 2>&1 || true
  docker image rm "$image" "$next" partyplanning:previous >/dev/null 2>&1 || true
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

expect_log() {
  grep -q -- "$2" "$work/output" || fail "$1: no '$2' in the output"
  echo "ok: $1"
}

# Runs a script, keeps its output, and prints its exit status.
run() {
  script=$1
  shift
  if "$work/deploy/scripts/$script" "$@" >"$work/output" 2>&1; then echo 0; else echo $?; fi
}

sql() {
  # shellcheck disable=SC2016 # expanded inside the container
  printf '%s\n' "$1" | compose exec -T db sh -c \
    'MYSQL_PWD=$(cat /run/secrets/db_root_password) exec mysql -N -uroot "$MYSQL_DATABASE"'
}

memtly_health() {
  docker inspect --format '{{.State.Status}} {{.State.Health.Status}}' party-memtly
}

running_image() {
  docker inspect --format '{{.Image}}' party-app
}

image_id() {
  docker image inspect --format '{{.Id}}' "$1"
}

ready() {
  compose exec -T app node -e \
    "fetch('http://127.0.0.1:3000/readyz').then((r) => console.log(r.status))"
}

# Publishes a release built from the app image plus the Dockerfile lines on stdin. It is
# pushed as "next" and moved to "main" inside the registry, so the local "main" tag stays put
# and the script really has to pull.
publish() {
  { echo "FROM $base"; cat; } >"$work/release/Dockerfile"
  docker build --quiet --tag "$next" "$work/release" >/dev/null
  docker push --quiet "$next" >/dev/null
  manifests=http://$registry/v2/partyplanning/manifests
  type=$(curl --fail --silent --head --header "Accept: $manifest_types" "$manifests/next" |
    tr -d '\r' | sed -n 's/^[Cc]ontent-[Tt]ype: //p')
  curl --fail --silent --header "Accept: $manifest_types" "$manifests/next" \
    --output "$work/manifest"
  curl --fail --silent --request PUT --header "Content-Type: $type" \
    --data-binary "@$work/manifest" "$manifests/main"
}

count() {
  find "$backups" -name "$1" | wc -l | tr -d ' '
}

mkdir -p "$work/deploy" "$work/release" "$work/shim"
cp -R "$repo/scripts" "$work/deploy/"
sed "s#ghcr.io/thegspiro/partyplanning:main#$image#" "$repo/docker-compose.yml" \
  >"$work/deploy/docker-compose.yml"
cp "$repo/docker-compose.tunnel-network.yml" "$work/deploy/"
sed -e 's/^APP_HOST_PORT=.*/APP_HOST_PORT=18096/' \
  -e 's/^MEMTLY_HOST_PORT=.*/MEMTLY_HOST_PORT=18097/' \
  -e 's/^HOST_BIND_ADDRESS=.*/HOST_BIND_ADDRESS=127.0.0.1/' \
  -e "s#^BACKUP_DIR=.*#BACKUP_DIR=$backups#" -e 's/^BACKUP_KEEP=.*/BACKUP_KEEP=2/' \
  -e 's/^BACKUP_MEMTLY_KEEP=.*/BACKUP_MEMTLY_KEEP=1/' \
  "$repo/.env.example" >"$work/deploy/.env"
"$repo/tests/compose/secrets.sh" "$work/deploy/secrets"

docker run --detach --name party-test-registry --publish 127.0.0.1:15000:5000 \
  registry:3 >/dev/null
tries=0
until docker tag "$base" "$image" && docker push --quiet "$image" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 20 ]; then fail 'the test registry did not start'; fi
  sleep 1
done
compose up --detach --wait 2>&1 | tail -15
compose run --rm -T app node dist/cli.js migrate >/dev/null 2>&1
sql "INSERT INTO app_settings VALUES ('kept', '1', UTC_TIMESTAMP(3))"
compose exec -T app sh -c 'echo photo > /data/photo.txt'
compose exec -T memtly sh -c 'echo snap > /app/uploads/snap.txt'
first=$(running_image)

echo '== Backup =='
expect 'backup succeeds' 0 "$(run backup.sh)"
expect 'one database backup' 1 "$(count 'party-*.sql.gz')"
expect 'one uploads backup' 1 "$(count 'party-*.uploads.tar.gz')"
expect 'one Memtly backup' 1 "$(count 'party-*.memtly.tar.gz')"
expect 'with its database and photos' 2 \
  "$(tar -tzf "$backups"/party-*.memtly.tar.gz | grep -c -e '^config/memtly.db$' -e snap.txt)"
expect 'Memtly runs again' 'running healthy' "$(memtly_health)"
expect 'no partial files' 0 "$(count '*.partial')"
expect 'backups are private' 0 "$(find "$backups" -type f -perm /077 | wc -l | tr -d ' ')"
touch "$backups/party-20200101-030000.sql.gz" "$backups/party-20200102-030000.sql.gz" \
  "$backups/party-20200101-030000.uploads.tar.gz" "$backups/party-notes.sql.gz" \
  "$backups/party-20200101-030000.memtly.tar.gz"
expect 'second backup succeeds' 0 "$(run backup.sh)"
expect 'only the newest BACKUP_KEEP remain' 0 "$(count 'party-2020*')"
expect 'files with other names are left alone' 1 "$(count 'party-notes.sql.gz')"
expect 'only the newest BACKUP_MEMTLY_KEEP Memtly backups remain' 1 \
  "$(count 'party-*.memtly.tar.gz')"

echo '== Memtly backup settings and failures =='
rm "$backups"/party-2*.memtly.tar.gz
expect 'a backup without Memtly succeeds' 0 "$(BACKUP_MEMTLY=0 run backup.sh)"
expect 'and leaves Memtly out' 0 "$(count 'party-*.memtly.tar.gz')"
expect 'a wrong setting is refused' 1 "$(BACKUP_MEMTLY=yes run backup.sh)"
expect_log 'and explained' 'BACKUP_MEMTLY must be 0 or 1'
mkdir "$work/broken"
# shellcheck disable=SC2016 # written to the stand-in docker script as is
printf '#!/bin/sh\ncase "$*" in *"--entrypoint tar"*) exit 1 ;; esac\nexec %s "$@"\n' \
  "$(command -v docker)" >"$work/broken/docker"
chmod +x "$work/broken/docker"
expect 'a failing Memtly backup is reported' 1 "$(PATH=$work/broken:$PATH run backup.sh)"
expect_log 'and explained' 'the Memtly backup failed'
expect 'Memtly still runs again' 'running healthy' "$(memtly_health)"
expect 'and nothing partial is left' 0 "$(count '*.partial')"
compose stop memtly >/dev/null 2>&1
expect 'a stopped Memtly is backed up too' 0 "$(run backup.sh)"
expect 'to one file' 1 "$(count 'party-*.memtly.tar.gz')"
expect 'and stays stopped' exited "$(docker inspect --format '{{.State.Status}}' party-memtly)"
compose up --detach --wait memtly >/dev/null 2>&1

echo '== Nightly schedule =='
# shellcheck disable=SC2016 # written to the stand-in date script as is
printf '#!/bin/sh\nif [ "$1" = +%%H ]; then echo "$FAKE_HOUR"; else exec /bin/date "$@"; fi\n' \
  >"$work/shim/date"
chmod +x "$work/shim/date"
real_path=$PATH
PATH=$work/shim:$PATH
export PATH FAKE_HOUR=04
before=$(count 'party-2*.sql.gz')
rm -f "$backups"/party-2*
expect 'nightly at 4 AM Eastern exits quietly' 0 "$(run nightly.sh)"
expect 'and does nothing' 0 "$(count 'party-2*.sql.gz')"
FAKE_HOUR=03
expect 'nightly at 3 AM Eastern succeeds' 0 "$(run nightly.sh)"
expect 'and backs up' 1 "$(count 'party-2*.sql.gz')"
expect 'there were backups to begin with' 2 "$before"
PATH=$real_path
expect_log 'without a new release it stops there' 'already up to date'
expect 'the app was not replaced' "$first" "$(running_image)"

echo '== Failure emails =='
expect 'a failing nightly backup is reported' 1 \
  "$(PATH=$work/broken:$PATH run nightly.sh --now)"
expect_log 'and there is no email to send yet' 'email is not set up, so nobody was told'
expect 'the log has it too' 1 "$(tail -n 1 "$backups/update.log" | grep -c 'nobody was told')"
sql "INSERT INTO admins (email, display_name, password_hash, created_at, updated_at)
  VALUES ('admin@example.com', 'Admin', 'x', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))"
cp "$work/deploy/.env" "$work/env.before"
echo 'SMTP_USER=parties@example.com' >>"$work/deploy/.env"
echo 'SMTP_HOST=mail.invalid' >>"$work/deploy/.env"
printf secret >"$work/deploy/secrets/smtp_password"
queued="SELECT COUNT(*) FROM email_messages WHERE to_address = 'admin@example.com'"
expect 'turning it off works' 1 \
  "$(NOTIFY_ON_FAILURE=0 PATH=$work/broken:$PATH run nightly.sh --now)"
expect 'and queues nothing' 0 "$(sql "$queued")"
expect 'a failing backup is still reported' 1 "$(PATH=$work/broken:$PATH run nightly.sh --now)"
expect_log 'and the email is left to the app while the mail server is away' \
  'the app will keep trying to email admin@example.com'
expect 'which has it' 1 "$(sql "$queued")"
expect 'a wrong setting is reported as well' 1 "$(BACKUP_KEEP=none run nightly.sh --now)"
expect 'by email' 2 "$(sql "$queued")"
expect 'a good night sends nothing' 0 "$(run nightly.sh --now)"
expect 'as before' 2 "$(sql "$queued")"
mv "$work/env.before" "$work/deploy/.env"
: >"$work/deploy/secrets/smtp_password"
sql 'DELETE FROM jobs; DELETE FROM email_messages; DELETE FROM admins'

echo '== Good release =='
cat >"$work/release/9001_good.up.sql" <<'SQL'
CREATE TABLE IF NOT EXISTS release_two (id INT PRIMARY KEY);
SQL
echo 'DROP TABLE IF EXISTS release_two;' >"$work/release/9001_good.down.sql"
publish <<'DOCKERFILE'
COPY 9001_good.*.sql ./migrations/
DOCKERFILE
touch "$work/deploy/UPDATE_PAUSED"
expect 'a paused update succeeds' 0 "$(run update.sh)"
expect 'and changes nothing' "$first" "$(running_image)"
rm "$work/deploy/UPDATE_PAUSED"
expect 'nightly update succeeds' 0 "$(run nightly.sh --now)"
second=$(running_image)
if [ "$first" = "$second" ]; then fail 'the new image is not running'; fi
expect 'the new release is ready' 200 "$(ready)"
expect 'its migration ran' release_two "$(sql "SHOW TABLES LIKE 'release_two'")"
expect 'the old image is kept for rollback' "$first" "$(image_id partyplanning:previous)"

echo '== Release with a failing migration =='
cat >"$work/release/9002_bad.up.sql" <<'SQL'
CREATE TABLE half_done (id INT PRIMARY KEY);
DELETE FROM app_settings;
SELECT * FROM missing_table;
SQL
echo 'DROP TABLE IF EXISTS half_done;' >"$work/release/9002_bad.down.sql"
publish <<'DOCKERFILE'
COPY 9001_good.*.sql 9002_bad.*.sql ./migrations/
DOCKERFILE
expect 'the update reports failure' 1 "$(run update.sh)"
expect_log 'because of the migration' 'the migration failed'
expect 'the old release runs again' "$second" "$(running_image)"
expect 'and is ready' 200 "$(ready)"
expect 'the half-finished change is gone' '' "$(sql "SHOW TABLES LIKE 'half_done'")"
expect 'deleted data is back' kept "$(sql "$keys")"
expect 'the next night succeeds' 0 "$(run update.sh)"
expect_log 'by skipping the release that failed' 'failed before'

echo '== Release that never becomes healthy =='
publish <<'DOCKERFILE'
COPY 9001_good.*.sql ./migrations/
CMD ["node", "-e", "setInterval(() => {}, 1000)"]
DOCKERFILE
READY_TIMEOUT=10
export READY_TIMEOUT
expect 'the update reports failure' 1 "$(run update.sh)"
unset READY_TIMEOUT
expect_log 'because it was not ready' 'was not ready within 10 seconds'
expect 'the old release runs again' "$second" "$(running_image)"
expect 'and is ready' 200 "$(ready)"

echo '== Release that accepts requests but never answers =='
publish <<'DOCKERFILE'
COPY 9001_good.*.sql ./migrations/
CMD ["node", "-e", "require('node:http').createServer(() => {}).listen(3000, '0.0.0.0')"]
DOCKERFILE
READY_TIMEOUT=5
export READY_TIMEOUT
started=$(date +%s)
expect 'the update reports failure' 1 "$(run update.sh)"
unset READY_TIMEOUT
if [ $(($(date +%s) - started)) -gt 60 ]; then fail 'the hung release delayed the rollback'; fi
expect 'the old release runs again' "$second" "$(running_image)"

echo '== Registry unreachable =='
docker stop --time 1 party-test-registry >/dev/null
expect 'the update reports failure' 1 "$(run update.sh)"
expect_log 'because of the download' 'could not download the image'
expect 'the app keeps running' 200 "$(ready)"
docker start party-test-registry >/dev/null

echo '== Manual rollback =='
expect 'rollback succeeds' 0 "$(run rollback.sh)"
expect 'the previous image runs' "$first" "$(running_image)"
expect 'and is ready on the newer schema' 200 "$(ready)"

echo '== Restore =='
expect 'a fresh backup succeeds' 0 "$(run backup.sh)"
newest=$(find "$backups" -name 'party-2*.sql.gz' | sort | tail -n 1)
sql 'DELETE FROM app_settings'
compose exec -T app rm /data/photo.txt
compose exec -T memtly sh -c 'rm /app/uploads/snap.txt; echo new > /app/uploads/new.txt'
echo no >"$work/answer"
expect 'restore stops without confirmation' 1 "$(run restore.sh "$newest" <"$work/answer")"
expect 'and restores nothing' '' "$(sql "$keys")"
echo restore >"$work/answer"
expect 'confirmed restore succeeds' 0 \
  "$(run restore.sh --with-uploads --with-memtly "$newest" <"$work/answer")"
expect 'the data is back' kept "$(sql "$keys")"
expect 'the uploads are back' photo "$(compose exec -T app cat /data/photo.txt)"
expect 'the Memtly photos are back' snap.txt \
  "$(compose exec -T memtly sh -c 'cd /app/uploads && ls -- *.txt')"
expect 'Memtly runs' 'running healthy' "$(memtly_health)"
expect 'the app is ready' 200 "$(ready)"
echo 'not a backup' | gzip >"$backups/party-20300101-000000.sql.gz"
expect 'a damaged backup is refused' 1 \
  "$(run restore.sh "$backups/party-20300101-000000.sql.gz" <"$work/answer")"
expect 'and the data is untouched' kept "$(sql "$keys")"

expect 'another backup succeeds' 0 "$(run backup.sh)"
older=$(find "$backups" -name 'party-pre-restore-*.sql.gz' | sort | head -n 1)
cp "$older" "$backups/party-pre-restore-20200101-000000.sql.gz"
older=$backups/party-pre-restore-20200101-000000.sql.gz
expect 'the oldest saved copy can itself be restored' 0 "$(run restore.sh "$older" <"$work/answer")"
expect 'and its data is used' '' "$(sql "$keys")"

echo '== Settings =='
moved=$work/elsewhere
expect 'BACKUP_DIR from the environment wins' 0 "$(BACKUP_DIR=$moved run backup.sh)"
expect 'and is used' 1 "$(find "$moved" -name 'party-2*.sql.gz' | wc -l | tr -d ' ')"
sed -i.bak 's/^DB_HOST=.*/DB_HOST=mysql.example.com/' "$work/deploy/.env"
expect 'a database outside Compose is refused' 1 "$(run backup.sh)"
expect_log 'and explains why' 'DB_HOST'
mv "$work/deploy/.env.bak" "$work/deploy/.env"

echo '== Wrong Compose files =='
sed -i.bak '/^COMPOSE_FILE=/d' "$work/deploy/.env"
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel-network.yml' >>"$work/deploy/.env"
echo 'TUNNEL_NETWORK=bridge' >>"$work/deploy/.env"
expect 'the update refuses to switch tunnel modes' 1 "$(run update.sh)"
expect_log 'and explains why' 'COMPOSE_FILE'
mv "$work/deploy/.env.bak" "$work/deploy/.env"

echo 'All script checks passed'

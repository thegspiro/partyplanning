# shellcheck shell=sh
# Shared by the host scripts. Not meant to be run directly.

# Cron often starts with a very short PATH.
PATH=$PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

# Backups hold guests' personal details.
umask 077

# Set once BACKUP_DIR has been checked and exists.
log_file=''

log() {
  line="$(date '+%Y-%m-%d %H:%M:%S %Z') $*"
  printf '%s\n' "$line"
  if [ -n "$log_file" ]; then printf '%s\n' "$line" >>"$log_file"; fi
  if [ -n "${PARTY_RUN_LOG:-}" ]; then printf '%s\n' "$line" >>"$PARTY_RUN_LOG"; fi
}

die() {
  log "ERROR: $*" >&2
  exit 1
}

# Prints one setting: the environment wins, then .env. The file is never executed.
setting() {
  if printenv "$1"; then return; fi
  file_setting "$1"
}

file_setting() {
  if [ -f "$deploy_dir/.env" ]; then
    sed -n "s/^$1=//p" "$deploy_dir/.env" | tail -n 1 | tr -d '\r' |
      sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
  fi
}

# Finds the deploy folder, reads the settings, and takes the lock. Call this first.
start() {
  deploy_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
  compose_path=$(setting COMPOSE_FILE_PATH)
  if [ -n "$compose_path" ]; then deploy_dir=$(dirname -- "$compose_path"); fi
  cd -- "$deploy_dir" || die "cannot open the deploy folder $deploy_dir"
  [ -f .env ] || die "no .env in $deploy_dir; keep the scripts folder next to docker-compose.yml"

  backup_dir=$(setting BACKUP_DIR)
  case $backup_dir in
    '') die 'set BACKUP_DIR in .env' ;;
    *[!A-Za-z0-9._/\ -]*) die 'BACKUP_DIR contains unsupported characters' ;;
    /?*) ;;
    *) die 'BACKUP_DIR must be an absolute path' ;;
  esac
  mkdir -p -- "$backup_dir" || die "cannot create BACKUP_DIR $backup_dir"
  BACKUP_DIR=$backup_dir
  log_file=$BACKUP_DIR/update.log

  BACKUP_KEEP=$(setting BACKUP_KEEP)
  BACKUP_KEEP=${BACKUP_KEEP:-14}
  if ! is_number "$BACKUP_KEEP" || [ "$BACKUP_KEEP" -lt 1 ]; then
    die 'BACKUP_KEEP must be 1 or more'
  fi

  BACKUP_MEMTLY=$(setting BACKUP_MEMTLY)
  BACKUP_MEMTLY=${BACKUP_MEMTLY:-1}
  case $BACKUP_MEMTLY in
    0 | 1) ;;
    *) die 'BACKUP_MEMTLY must be 0 or 1' ;;
  esac
  BACKUP_MEMTLY_KEEP=$(setting BACKUP_MEMTLY_KEEP)
  BACKUP_MEMTLY_KEEP=${BACKUP_MEMTLY_KEEP:-2}
  if ! is_number "$BACKUP_MEMTLY_KEEP" || [ "$BACKUP_MEMTLY_KEEP" -lt 1 ]; then
    die 'BACKUP_MEMTLY_KEEP must be 1 or more'
  fi

  # The dumps come from the db service, so they would miss a database anywhere else. Compose
  # gives the app the value in .env, whatever the environment says.
  db_host=$(file_setting DB_HOST)
  [ "$db_host" = db ] ||
    die "these scripts only work with the bundled database, but DB_HOST in .env is '$db_host'"

  READY_TIMEOUT=${READY_TIMEOUT:-90}
  is_number "$READY_TIMEOUT" || die 'READY_TIMEOUT must be a number of seconds'
  # shellcheck disable=SC2034 # used by update.sh and rollback.sh
  failed_marker=$BACKUP_DIR/.failed-image

  # nightly.sh runs the other scripts while it holds the lock.
  if [ "${PARTY_LOCK_HELD:-}" != 1 ]; then
    exec 9>"$deploy_dir/.scripts.lock"
    flock -n 9 || die 'another backup, update or restore is running'
    PARTY_LOCK_HELD=1
    export PARTY_LOCK_HELD
  fi

  docker compose version >/dev/null 2>&1 || die 'docker compose is not available'
  check_project
}

is_number() {
  case $1 in
    '' | *[!0-9]*) return 1 ;;
  esac
}

# The scripts recreate the app container, so they must use the project and the Compose files
# it was started with. Otherwise an update could publish a port in tunnel-network mode.
check_project() {
  actual=$(docker inspect --format \
    '{{index .Config.Labels "com.docker.compose.project.config_files"}}' party-app 2>/dev/null) ||
    return 0
  [ -n "$(docker compose ps --all --quiet app)" ] ||
    die "party-app belongs to a different Compose project; start it with 'docker compose up -d' in $deploy_dir"

  expected=$(setting COMPOSE_FILE)
  if [ -z "$expected" ]; then
    expected=docker-compose.yml
    if [ -f docker-compose.override.yml ]; then
      expected=$expected:docker-compose.override.yml
    fi
  fi
  if [ "$(file_names , "$actual")" != "$(file_names : "$expected")" ]; then
    die "party-app was started with other Compose files ($actual); set COMPOSE_FILE in .env to match"
  fi
}

# file_names SEPARATOR LIST: prints the list's file names without folders, one per line.
file_names() {
  printf '%s\n' "$2" | tr "$1" '\n' | sed 's#.*/##'
}

app_container() {
  docker compose ps --all --quiet app
}

app_is_running() {
  [ -n "$(docker compose ps --status running --quiet app)" ]
}

# --- Database and uploads ---

# dump_database FILE: writes a verified, compressed dump, or leaves nothing behind.
dump_database() {
  # shellcheck disable=SC2016 # expanded inside the container
  if docker compose exec -T db sh -c 'MYSQL_PWD=$(cat /run/secrets/db_root_password) \
    exec mysqldump --user=root --single-transaction --routines --triggers --events \
    --no-tablespaces --set-gtid-purged=OFF "$MYSQL_DATABASE"' </dev/null |
    gzip >"$1.partial" && verify_dump "$1.partial"; then
    mv -- "$1.partial" "$1"
  else
    rm -f -- "$1.partial"
    return 1
  fi
}

# mysqldump writes this marker last, so it also proves that the dump was not cut short.
verify_dump() {
  gzip -t "$1" 2>/dev/null && gzip -dc "$1" | tail -n 1 | grep -q '^-- Dump completed'
}

# Replaces the whole database, so nothing created after the dump is left over.
load_database() {
  verify_dump "$1" || return 1
  # shellcheck disable=SC2016 # expanded inside the container
  docker compose exec -T db sh -c 'MYSQL_PWD=$(cat /run/secrets/db_root_password) \
    exec mysql --user=root --execute "DROP DATABASE IF EXISTS \`$MYSQL_DATABASE\`;
    CREATE DATABASE \`$MYSQL_DATABASE\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci"' \
    </dev/null || return 1
  # shellcheck disable=SC2016 # expanded inside the container
  gzip -dc "$1" | docker compose exec -T db sh -c \
    'MYSQL_PWD=$(cat /run/secrets/db_root_password) exec mysql --user=root "$MYSQL_DATABASE"'
}

archive_uploads() {
  if docker compose run --rm --no-deps -T app tar -C /data -czf - . \
    </dev/null >"$1.partial" && verify_archive "$1.partial"; then
    mv -- "$1.partial" "$1"
  else
    rm -f -- "$1.partial"
    return 1
  fi
}

verify_archive() {
  tar -tzf "$1" >/dev/null 2>&1
}

load_uploads() {
  verify_archive "$1" || return 1
  docker compose run --rm --no-deps -T app sh -c \
    'find /data -mindepth 1 -delete && tar -C /data -xzf -' <"$1"
}

# --- Memtly ---

# Everything Memtly keeps, below /app in its container. Matches the volumes in docker-compose.yml.
memtly_folders='config uploads thumbnails custom_resources'

# False too when an older docker-compose.yml has no Memtly.
memtly_exists() {
  [ -n "$(docker compose ps --all --quiet memtly 2>/dev/null)" ]
}

memtly_is_running() {
  [ -n "$(docker compose ps --status running --quiet memtly)" ]
}

# archive_memtly FILE: Memtly has to be stopped, because its database is a file.
archive_memtly() {
  # shellcheck disable=SC2086 # a list of folders
  if docker compose run --rm --no-deps -T --entrypoint tar memtly \
    -C /app -czf - $memtly_folders </dev/null >"$1.partial" && verify_archive "$1.partial"; then
    mv -- "$1.partial" "$1"
  else
    rm -f -- "$1.partial"
    return 1
  fi
}

# load_memtly FILE: Memtly has to be stopped.
load_memtly() {
  verify_archive "$1" || return 1
  docker compose run --rm --no-deps -T --entrypoint sh memtly -c \
    "cd /app && find $memtly_folders -mindepth 1 -delete && tar -xzf -" <"$1"
}

# Starts the stopped container again and waits until it answers. Tries twice.
start_memtly() {
  start_memtly_once || start_memtly_once
}

start_memtly_once() {
  docker compose start memtly </dev/null || return 1
  deadline=$(($(date +%s) + READY_TIMEOUT))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    health=$(docker inspect --format '{{.State.Health.Status}}' party-memtly 2>/dev/null) || health=''
    if [ "$health" = healthy ]; then return 0; fi
    sleep 2
  done
  return 1
}

# file_size FILE...: prints the total in KB.
file_size() {
  du -ck "$@" | tail -n 1 | cut -f 1
}

# prune KEEP FILE...: deletes the oldest files, given in name (and so date) order.
prune() {
  keep=$1
  shift
  while [ "$#" -gt "$keep" ]; do
    rm -f -- "$1"
    shift
  done
}

# new_backup PREFIX: prints an unused path, without a suffix, named after the current time.
new_backup() {
  while :; do
    path=$BACKUP_DIR/$1-$(date +%Y%m%d-%H%M%S)
    [ -e "$path.sql.gz" ] || break
    sleep 1
  done
  printf '%s\n' "$path"
}

# --- App container ---

# start_app: starts whatever image the Compose file's tag points at locally, and waits.
start_app() {
  docker compose up --detach --no-deps --pull never app </dev/null || return 1
  deadline=$(($(date +%s) + READY_TIMEOUT))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    # Two limits, because a hung release must not hold up going back to the old one.
    # shellcheck disable=SC2016 # JavaScript, not shell
    if timeout 15 docker compose exec -T app node -e \
      'fetch(`http://127.0.0.1:${process.env.APP_PORT || 3000}/readyz`, { signal: AbortSignal.timeout(5000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' \
      </dev/null >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

migrate() {
  docker compose run --rm --no-deps -T app node dist/cli.js migrate </dev/null
}

# confirm WORD QUESTION
confirm() {
  printf '%s\nType "%s" to continue: ' "$2" "$1"
  read -r answer || answer=''
  [ "$answer" = "$1" ] || die 'not confirmed; nothing was changed'
}

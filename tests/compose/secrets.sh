#!/bin/sh
# Creates throwaway secrets for a test deployment, as README.md describes for a real one.
# Usage: tests/compose/secrets.sh FOLDER
set -eu

mkdir -m 700 "$1"
cd "$1"
for name in db_password db_root_password memtly_encryption_key; do
  od -An -N24 -tx1 /dev/urandom | tr -d ' \n' >"$name"
done
for name in app_secret_key app_encryption_key; do
  head -c 32 /dev/urandom | base64 >"$name"
done
for name in memtly_admin_password memtly_service_password; do
  printf 'Aa1!%s' "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')" >"$name"
done
# Empty while email is not set up.
: >smtp_password
chmod 644 ./*

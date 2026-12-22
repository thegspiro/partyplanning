# partyplanning

Self-hosted party invitations and RSVPs. The full design is in [docs/DESIGN.md](docs/DESIGN.md).

**Status: in progress.** Admins can sign in with a password and a passkey, manage their accounts and
contacts, and prepare parties. Guests cannot open a party until invites are built.

## Deploy with Docker Compose

Needs Docker Compose 2.24.4 or newer (`docker compose version`). On Unraid, use the Compose
Manager plugin and a folder such as `/mnt/user/appdata/party`.

1. Copy `docker-compose.yml`, `docker-compose.tunnel-network.yml`, `.env.example` and the
   `scripts` folder into an empty folder, then rename `.env.example` to `.env` and adjust it.

2. Create the passwords and the app's two keys in that folder:

   ```sh
   mkdir -m 700 secrets
   openssl rand -hex 24 > secrets/db_password
   openssl rand -hex 24 > secrets/db_root_password
   openssl rand -base64 32 > secrets/app_secret_key
   openssl rand -base64 32 > secrets/app_encryption_key
   chmod 644 secrets/*
   ```

   The files are readable by the non-root users inside the containers. The `700` folder keeps
   other users on the host out. MySQL reads its two files only on its first start, so changing
   them later does not change the passwords. Keep a copy of `app_encryption_key` outside the
   server: later phases use it for invite links, which cannot be read back without it.

3. Start it and create the tables:

   ```sh
   docker compose up -d --wait
   docker compose run --rm app node dist/cli.js migrate
   ```

4. Check it from the host. The answer should be `{"status":"ready"}`:

   ```sh
   curl http://127.0.0.1:1993/readyz
   ```

The image is built by GitHub Actions on every push to `main`. GitHub creates the package as
private, so after the first build its owner has to set it to public once, under the package's
**Package settings → Change visibility**.

### Create the first admin

```sh
docker compose exec app node dist/cli.js create-admin
```

Then open `/admin` on the address in `APP_BASE_URL`. The first sign-in sets up a passkey and
shows ten recovery codes, once. Passkeys work only on that address, not on the server's IP
address. Invite other admins from the **Admins** page.

If an admin loses every passkey and recovery code, this lets them set up a new passkey at their
next sign-in:

```sh
docker compose exec app node dist/cli.js reset-passkeys --email name@example.com
```

If an admin forgets their password, **Forgot your password?** on the sign-in page emails them a
link. It does not replace the passkey, so an admin who has not set one up yet cannot use it. For
them, or when the server cannot send email, set a new password on the server:

```sh
docker compose exec app node dist/cli.js reset-password --email name@example.com
```

Once the tunnel works, set `TRUSTED_PROXY_CIDRS` as described in `.env.example`.

### Connect the Cloudflare tunnel

|                  | Published ports (default)                 | Tunnel network                                 |
| ---------------- | ----------------------------------------- | ---------------------------------------------- |
| Tunnel points at | `http://<host>:1993`                      | `http://party-app:3000`                        |
| Reachable on LAN | Yes, unless `HOST_BIND_ADDRESS=127.0.0.1` | No                                             |
| Needs            | Nothing extra                             | cloudflared as a container on a Docker network |

For tunnel-network mode, set two values in `.env`, then run `docker compose up -d --wait`:

- `TUNNEL_NETWORK`: the network cloudflared is on (`docker network ls`).
- `COMPOSE_FILE=docker-compose.yml:docker-compose.tunnel-network.yml`: makes every
  `docker compose` command and the nightly update use both files.

`/healthz` and `/readyz` answer 404 through Cloudflare on purpose. Use
`/admin/login` to check the tunnel; Cloudflare's own 502 page means it cannot reach the app.

### Health checks and migrations

- `/healthz`: the process is up.
- `/readyz`: the database answers and has every migration this release needs. Otherwise it
  returns 503 with `database_unavailable` or `migrations_pending`.
- `node dist/cli.js migrate --status` and `--dry-run` change nothing. See
  [migrations/README.md](migrations/README.md) for how to write a migration.

### Nightly backup and update

At 3 AM US Eastern, `scripts/nightly.sh` backs up the database and uploaded files to
`BACKUP_DIR`, then installs the newest image if GitHub has published one. GitHub publishes an
image for a change on `main` only after every test passes. Set `BACKUP_DIR` in `.env` first,
and try it once by hand:

```sh
/mnt/user/appdata/party/scripts/nightly.sh --now
```

To schedule it on Unraid, install the **User Scripts** plugin, add a script with the lines
below, choose **Custom** and enter `0 3 * * *`:

```sh
#!/bin/bash
/mnt/user/appdata/party/scripts/nightly.sh
```

`0 3 * * *` is right when the server's timezone is US Eastern. For any other timezone use
`0 * * * *`: the script exits at once unless it is the 3 AM hour in New York, which also takes
care of daylight saving time. On other Linux hosts, put the same line in root's crontab.

What an update does:

1. Downloads the image. If nothing is new, it stops there and the app is not touched.
2. Stops the app, saves the database again, and applies the new release's migrations. If they
   fail, it restores that copy and starts the old release.
3. Starts the new release. If it is not ready within 90 seconds, it starts the old release.
   The database keeps the new changes, which the old release can work with.

A release that failed is not tried again; the next one is. Everything is logged to
`BACKUP_DIR/update.log`. There is no failure email yet, so look there after merging something.
A failed run also exits with an error, which cron and other schedulers can report.

| To                                        | Do this                                              |
| ----------------------------------------- | ---------------------------------------------------- |
| Pause updates, for example around a party | `touch UPDATE_PAUSED` in the deploy folder           |
| Go back to the previous release           | `scripts/rollback.sh`                                |
| Restore a backup (asks first)             | `scripts/restore.sh --with-uploads <party-….sql.gz>` |

Only the app image updates itself. When a release changes `docker-compose.yml`, `.env` or the
scripts, its notes say so and those files need copying by hand. Backups do not include `.env`
or `secrets/`, so keep a copy of both somewhere safe.

### Databases outside Compose

Do not point the app at a database across an untrusted network yet. It connects without TLS,
which is fine on the private Compose network but not beyond it. AWS RDS needs a verified-TLS
setting that has not been added.

## Develop

Needs Node.js 24 and Docker.

```sh
npm ci
npm run lint && npm run format:check && npm run typecheck
npm run test:unit

docker run -d --name party-test-db -e MYSQL_ROOT_PASSWORD=test -p 127.0.0.1:33306:3306 mysql:8.4
export TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=33306 TEST_DB_USER=root TEST_DB_PASSWORD=test
npm run test:integration

docker build -t ghcr.io/thegspiro/partyplanning:main .
tests/compose/smoke.sh
tests/compose/scripts.sh

npx playwright install chromium
npm run test:e2e
```

The integration tests create and drop their own databases named `party_test_*`.

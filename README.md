# partyplanning

Self-hosted party invitations and RSVPs. The full design is in [docs/DESIGN.md](docs/DESIGN.md).

**Status: in progress.** The app starts, connects to MySQL, runs migrations and answers health
checks. The contact and party pages are built, but `/admin` stays off until admin sign-in is connected, and
guests cannot open a party until invites are built.

## Deploy with Docker Compose

Needs Docker Compose 2.24.4 or newer (`docker compose version`). On Unraid, use the Compose
Manager plugin and a folder such as `/mnt/user/appdata/party`.

1. Copy `docker-compose.yml`, `docker-compose.tunnel-network.yml` and `.env.example` into an
   empty folder, then rename `.env.example` to `.env` and adjust it.

2. Create the two database passwords in that folder:

   ```sh
   mkdir -m 700 secrets
   openssl rand -hex 24 > secrets/db_password
   openssl rand -hex 24 > secrets/db_root_password
   chmod 644 secrets/*
   ```

   The files are readable by the non-root users inside the containers. The `700` folder keeps
   other users on the host out. MySQL reads these files only on its first start, so changing
   them later does not change the passwords.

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

### Connect the Cloudflare tunnel

|                  | Published ports (default)                 | Tunnel network                                 |
| ---------------- | ----------------------------------------- | ---------------------------------------------- |
| Tunnel points at | `http://<host>:1993`                      | `http://party-app:3000`                        |
| Reachable on LAN | Yes, unless `HOST_BIND_ADDRESS=127.0.0.1` | No                                             |
| Needs            | Nothing extra                             | cloudflared as a container on a Docker network |

For tunnel-network mode, set `TUNNEL_NETWORK` in `.env` to the network cloudflared is on
(`docker network ls`) and start with both files:

```sh
docker compose -f docker-compose.yml -f docker-compose.tunnel-network.yml up -d --wait
```

`/healthz` and `/readyz` answer 404 through Cloudflare on purpose. To check the tunnel, open
`/ended`, which shows "This event has ended". Until sign-in is connected, most other addresses
return a 404 from the app; Cloudflare's own 502 page means the tunnel cannot reach it.

### Health checks and migrations

- `/healthz`: the process is up.
- `/readyz`: the database answers and has every migration this release needs. Otherwise it
  returns 503 with `database_unavailable` or `migrations_pending`.
- `node dist/cli.js migrate --status` and `--dry-run` change nothing. See
  [migrations/README.md](migrations/README.md) for how to write a migration.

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
```

The integration tests create and drop their own databases named `party_test_*`.

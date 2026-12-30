# partyplanning

Self-hosted party invitations and RSVPs. The full design is in [docs/DESIGN.md](docs/DESIGN.md).

**Status: in progress.** Admins can sign in, manage contacts and parties, and invite guests with
personal links by email, by a text or chat message they send themselves, or as QR codes. Guests open an
animated envelope, gift box or other design, see the party page and reply; each party's **Invitation
design** page sets its colors, pictures and wording.

## Deploy with Docker Compose

Needs Docker Compose 2.24.4 or newer (`docker compose version`). On Unraid, use the Compose
Manager plugin and a folder such as `/mnt/user/appdata/party`.

1. Copy `docker-compose.yml`, `docker-compose.tunnel-network.yml`, `.env.example` and the
   `scripts` folder into an empty folder, then rename `.env.example` to `.env` and adjust it.

2. Create the passwords and keys in that folder:

   ```sh
   mkdir -m 700 secrets
   openssl rand -hex 24 > secrets/db_password
   openssl rand -hex 24 > secrets/db_root_password
   openssl rand -base64 32 > secrets/app_secret_key
   openssl rand -base64 32 > secrets/app_encryption_key
   openssl rand -hex 32 > secrets/memtly_encryption_key
   printf 'Aa1!%s' "$(openssl rand -hex 24)" > secrets/memtly_admin_password
   printf 'Aa1!%s' "$(openssl rand -hex 24)" > secrets/memtly_service_password
   : > secrets/smtp_password
   chmod 644 secrets/*
   ```

   The files are readable by the non-root users inside the containers. The `700` folder keeps
   other users on the host out. MySQL reads its two files only on its first start, so changing
   them later does not change the passwords. Keep a copy of `app_encryption_key` outside the
   server: neither invite links nor the keys of photo galleries can be read back without it, though
   links already sent keep working. Never change `memtly_encryption_key`: every Memtly password
   depends on it.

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

Once the tunnel works, set `TRUSTED_PROXY_CIDRS` as described in `.env.example`. Do this before
sending invites: without it, all guests count as one visitor and share one limit of 60 pages a
minute.

### Let guests in at the door

Each party has a **Check-in** page. On a phone, press **Scan codes with the camera** and hold it over
the QR code from the bottom of a guest's party page, or over a printed one, then confirm how many
people came. Guests without their code are found by name. The camera only works on the `https` address
of the site. What you enter is also on the **Attendance** page and decides who is suggested for a
thank-you note.

### Set up photo galleries

[Memtly](https://github.com/Memtly/Memtly.Community) runs next to the app and holds the photos.
The app creates one gallery for each new party. To let it do that:

1. Point a second hostname, such as `memtly.example.com`, at Memtly (see the tunnel table below)
   and set it as `MEMTLY_PUBLIC_URL` in `.env`.
2. Open that address, sign in as `admin` with the password in `secrets/memtly_admin_password`,
   and turn on two-factor sign-in for yourself.
3. Under **Users**, add a user named `party-app` with the level **Admin** and the password in
   `secrets/memtly_service_password`. Leave two-factor off for this one, because the app cannot
   answer it. Memtly only lets admins create galleries.
4. Set `MEMTLY_SERVICE_USER=party-app` in `.env` and run `docker compose up -d`.
5. In Cloudflare Zero Trust, add an Access application for the path `Account` on Memtly's
   hostname that only lets you in. Guests do not need those pages, and it keeps strangers from
   Memtly's sign-in form.

Each party's **Photos** page shows whether its gallery is ready, can try again, and takes the
identifier and key of a gallery you made in Memtly yourself. Parties from before this setup get a
gallery from the same page. Memtly holds back guests' photos until you approve them under
**Reviews**, unless you change that in its settings.

Guests find the gallery on their party page from the moment the party starts, and still do after you
end it.
To tell them about the photos, write the **Photos** email on the party's **Email** page.

Memtly has no official way for other programs to use it, so its version is pinned and does not
update at night.

### Set up email

Invitations and reminders go out through a Gmail account. The file `secrets/smtp_password` has to
exist, but may stay empty until you want email.

1. Turn on 2-Step Verification for the Gmail account, then create an
   [app password](https://myaccount.google.com/apppasswords) for it.
2. Put the app password in `secrets/smtp_password`. Your normal Gmail password does not work.
3. Set `SMTP_USER` in `.env` to the Gmail address, and `MAIL_FROM` to the name guests should see.
4. Run `docker compose up -d`, then open **Email** in the admin pages and send yourself a test.
   After changing only the password file later, run `docker compose restart app`.

Each party has an **Email** page where you write to its guests, see a preview, and see what became
of every email. Emails go out one at a time, two seconds apart, and stop at `EMAIL_DAILY_LIMIT` in 24
hours; the rest follow when there is room again. If Gmail does not accept the password or its own
limit is reached, everything waits and the admin home page says why. The app cannot see addresses
that bounce: Gmail reports those to the account's inbox.

Guests also get a confirmation by email after they reply. Its wording is on the same page, under
**RSVP confirmation**.

An email can also be planned: under its preview, choose a date and time in the party's time zone. It
goes to everyone who is in the chosen group at that time, and the party has to be on by then. Until
it goes out you can change or stop it on the **Email** page. If it could not be sent, for example
because the server was off for more than a day, the admin who planned it gets an email.

**Reminders and alerts**, on the same page, is what the app sends on its own. Everything starts
turned off, for each party:

- a reminder to guests who have not replied, some days before replies are due;
- a reminder to guests who are coming, some days before the party;
- an email to each admin who wants one when guests reply, or one summary a day at 8 AM.

For guests who prefer a text message or an app such as Signal, the party's **Send links** page has
a message with each guest's link to share or copy. You send it from your own phone, so this needs
no setup, and the page keeps track of who you marked as sent.

### Let guests vote on the date

If a party's date is not settled, open its **Date poll** page, suggest 2 to 10 dates and start the
vote. Guests vote through their own link. Until you pick a date they see "To be decided", and
RSVPs, the calendar button and the photo gallery wait. The **Email** and **Send links** pages have
a message that asks guests to vote. After you pick a date, tell your guests from the same pages.

### Connect the Cloudflare tunnel

|                  | Published ports (default)                 | Tunnel network                                 |
| ---------------- | ----------------------------------------- | ---------------------------------------------- |
| Tunnel points at | `http://<host>:1993`                      | `http://party-app:3000`                        |
| Memtly's address | `http://<host>:8096`                      | `http://party-memtly:5000`                     |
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

At 3 AM US Eastern, `scripts/nightly.sh` backs up the database, uploaded files and Memtly's
photos to `BACKUP_DIR`, then installs the newest image if GitHub has published one. GitHub publishes an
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

Memtly stops while its photos are copied, so galleries are unavailable for that time. Each copy
holds every photo, so only the newest `BACKUP_MEMTLY_KEEP` (2) are kept. A photo deleted by
mistake can therefore be recovered for about two nights. `BACKUP_MEMTLY=0` leaves Memtly out.

What an update does:

1. Downloads the image. If nothing is new, it stops there and the app is not touched.
2. Stops the app, saves the database again, and applies the new release's migrations. If they
   fail, it restores that copy and starts the old release.
3. Starts the new release. If it is not ready within 90 seconds, it starts the old release.
   The database keeps the new changes, which the old release can work with.

A release that failed is not tried again; the next one is. Everything is logged to
`BACKUP_DIR/update.log`. Once email is set up, every admin gets an email when the nightly backup or
update fails, with what went wrong. If the database is down as well, it goes to the sending Gmail
account instead. `NOTIFY_ON_FAILURE=0` in `.env` turns this off. No email can report that the
server itself was off.

| To                                        | Do this                                              |
| ----------------------------------------- | ---------------------------------------------------- |
| Pause updates, for example around a party | `touch UPDATE_PAUSED` in the deploy folder           |
| Go back to the previous release           | `scripts/rollback.sh`                                |
| Restore a backup (asks first)             | `scripts/restore.sh --with-uploads <party-….sql.gz>` |
| Restore Memtly's photos as well           | add `--with-memtly`                                  |

Only the app image updates itself. When a release changes `docker-compose.yml`, `.env` or the
scripts, its notes say so and those files need copying by hand. Backups do not include `.env`
or `secrets/`, so keep a copy of both somewhere safe.

### Change the encryption key

Only needed if somebody else may have seen `secrets/app_encryption_key`. Links and QR codes that
guests already have keep working. Do this in the deploy folder, not around 3 AM:

```sh
scripts/backup.sh
openssl rand -base64 32 > secrets/app_encryption_key.new
chmod 644 secrets/app_encryption_key.new
docker compose stop app
docker compose run --rm -T app node dist/cli.js rotate-encryption-key < secrets/app_encryption_key.new
```

When it says that everything is encrypted with the new key, put that key in place and start the app:

```sh
mv secrets/app_encryption_key secrets/app_encryption_key.old
mv secrets/app_encryption_key.new secrets/app_encryption_key
docker compose up -d --wait --force-recreate app
```

If the command fails, nothing has changed: start the app again with `docker compose up -d`. Backups
from before the change need the old key, so keep that file for as long as you keep them, and store a
copy of the new one outside the server.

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
tests/contract/run.sh

npx playwright install chromium
npm run test:e2e
```

`tests/contract/run.sh` checks the app against the Memtly version in `docker-compose.yml`. To
upgrade Memtly, change the version there in a pull request; it must pass before merging.

The integration tests create and drop their own databases named `party_test_*`.

# Party Planning Platform — Design

Status: **Approved design, revision 2** (owner's answers to the open questions
applied). Phases 0 to 8 (§11) are built, except the parts marked there. All open
questions are answered.
Library and version choices are proposals; each is listed so it can be
accepted or swapped.
Section 13 records every decision.

---

## 1. Goals and non-goals

### Goals

- Self-hosted party invitation and RSVP platform for a small number of admins
  (initially two).
- Runs in Docker on Unraid behind a Cloudflare tunnel, and stays portable to any
  Linux Docker host and AWS (EC2 + Docker, or ECS with RDS MySQL).
- Many parties, each with its own theme, RSVP form, rules, guest list and
  follow-up.
- Per-guest invite links and QR codes with tracking (link opened, invite viewed,
  RSVP made, email opened).
- Email-only communication through Gmail SMTP.
- Photo sharing through a self-hosted Memtly.Community container.
- Safe unattended operation: nightly backups and nightly auto-update with
  backup-first and rollback.

### Non-goals (for v1)

- SMS or any non-email channel.
- Public sign-up. Guests never create accounts; their invite link is their
  identity.
- A JavaScript frontend framework. Pages are server-rendered HTML and CSS.
- Multi-tenant hosting for other households.
- Horizontal scaling. One app container is assumed (see §4.4).

---

## 2. Architecture overview

```
                Internet
                   │
          Cloudflare edge (TLS)
                   │  tunnel
          ┌────────┴─────────┐
          │   cloudflared    │  (existing tunnel on the host, not in compose)
          └───┬──────────┬───┘
   party.example.com     memtly.example.com
     → HOST:APP_HOST_PORT  → HOST:MEMTLY_HOST_PORT
              │                    │
     ┌────────▼────────┐   ┌───────▼────────┐
     │  app (Node/TS)  │──▶│ memtly (pinned)│   internal network calls
     │  HTTP + jobs    │   └───────┬────────┘   (service account)
     └───┬─────────┬───┘           │
         │         │          memtly data volume
   ┌─────▼───┐  ┌──▼────────────┐
   │ MySQL   │  │ /data volume  │  uploads (theme images)
   │ 8.4 LTS │  └───────────────┘
   └─────────┘
         ▲
   host cron: scripts/nightly.sh (backup → update check → migrate → restart)
         │
     BACKUP_DIR (own setting, host path)
```

### 2.1 Components

| Component | Language | Responsibility |
|---|---|---|
| `app` container | TypeScript on Node.js 24 LTS | Guest pages, admin pages, JSON endpoints for beacons, background job runner (email queue, Memtly provisioning), CLI (migrate, create-admin, reset-password, reset-passkeys). |
| `db` container | MySQL 8.4 LTS | All application data. |
| `memtly` container | Memtly.Community, version pinned by tag **and** digest | Photo galleries. |
| `cloudflared` | Cloudflare | Tunnel ingress. Already runs on the Unraid host and routes each public hostname to a host port, as for the owner's other apps. Not part of this compose project. |
| `scripts/*.sh` | POSIX sh | Nightly backup, update, rollback, restore. Run by host cron (Unraid User Scripts plugin, Linux cron, or a systemd timer). |
| GitHub Actions | YAML | Test, build, and push the image to GHCR. |

No Python component is proposed. Every requirement fits in the Node service and
shell scripts. If a later need appears (for example image processing beyond
what the Node library handles), it would be proposed separately.

### 2.2 Proposed dependencies (for approval)

Kept deliberately small. Each one is well maintained and widely used.

| Need | Proposed package | Why |
|---|---|---|
| HTTP server | `fastify` | Fast, schema-first, good plugin set for the items below. |
| Cookies, forms, uploads, static | `@fastify/cookie`, `@fastify/formbody`, `@fastify/multipart`, `@fastify/static` | Official plugins. Rate limits use a small in-memory counter, `src/http/rate-limit.ts`, because the invalid-link limit has to be checked without being counted. |
| HTML templates | `eta` | Small, auto-escapes by default, no client runtime. |
| MySQL | `mysql2` (promise API, prepared statements) | No ORM; hand-written parameterized SQL in a repository layer. |
| Input validation | `zod` | One schema per route and per RSVP field type. |
| Password hashing | `@node-rs/argon2` (argon2id) | Current best practice; prebuilt binaries, no compiler in image. |
| Passkeys | `@simplewebauthn/server` | Maintained WebAuthn library. Browser side uses the native `navigator.credentials` API in a small vanilla script. |
| Email | `nodemailer` | Standard SMTP client. |
| QR codes | `qrcode` | SVG and PNG output. |
| Reading QR codes | `qr` | No dependencies. Runs in the browser on the check-in page; only its two reader files are served. |
| CSV | `csv-parse`, `csv-stringify` | Streaming, handles quoting and BOMs. |
| Markdown | `markdown-it` | Party messages and email bodies, with raw HTML disabled. |
| Images | `sharp` | Re-encode and resize uploaded theme images, strip metadata. |
| Logging | `pino` | JSON logs to stdout. |
| Tests | `vitest`, `@playwright/test` | Unit and integration, end-to-end. |

### 2.3 Frontend approach

- Server-rendered HTML with one shared stylesheet for admin and one per theme
  template for guests.
- Pages work without JavaScript wherever possible (RSVP form, admin CRUD).
- Small vanilla JavaScript files (no framework, no build step beyond copying)
  are needed for three things only: the theme reveal animation (opening it,
  the scratch-off canvas, waving the instant photo), the passkey ceremony (WebAuthn requires JS),
  and the "invite viewed" beacon. Approved by the owner (Q9), limited to
  these uses.
- A few more small files only make pages easier to use, which all work without
  them: the menu on phones, sharing and copying invite links, and `forms.js`
  (asks before something cannot be undone or unsaved changes are lost, and stops
  a form from being sent twice).
- All scripts are external files served from the same origin, so the Content
  Security Policy can forbid inline script.
- The reveal respects `prefers-reduced-motion` and always offers a "Skip"
  control, so the invite stays accessible.

---

## 3. Configuration

All secrets and environment-specific values come from environment variables.
Every secret also accepts a `*_FILE` variant (path to a file containing the
value) so Docker secrets and AWS Secrets Manager mounts work unchanged. The app
refuses to start if a required value is missing or malformed, and never logs
secret values.

| Variable | Required | Example | Purpose |
|---|---|---|---|
| `APP_BASE_URL` | yes | `https://party.example.com` | The configurable hostname. Used for links, QR codes, WebAuthn RP ID, cookie domain, and Origin checks. Admin lives at `/admin` on the same host. |
| `APP_PORT` | no (default `3000`) | `3000` | Listen port inside the container. |
| `APP_TIMEZONE_DEFAULT` | no (default `America/New_York`) | | Default timezone for new parties. |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` | yes | `db`, `3306`, `party`, `party` | MySQL connection. |
| `DB_PASSWORD` / `DB_PASSWORD_FILE` | yes | | MySQL password. |
| `APP_SECRET_KEY` / `_FILE` | yes | 32+ random bytes, base64 | HMAC key for session and CSRF tokens. |
| `APP_ENCRYPTION_KEY` / `_FILE` | yes | 32 random bytes, base64 | AES-256-GCM key for stored secrets (invite tokens, Memtly gallery keys, email texts). |
| `SMTP_HOST`, `SMTP_PORT` | no (defaults `smtp.gmail.com`, `465`) | | Gmail SMTP. |
| `SMTP_USER` | no | the Gmail address | Email is off if unset, so an update never needs it. |
| `SMTP_PASSWORD` / `_FILE` | with `SMTP_USER` | Gmail app password | An empty file counts as unset. |
| `MAIL_FROM` | no (default `SMTP_USER`) | `"Our Parties" <user@gmail.com>` | Must match the Gmail account or a verified alias. |
| `EMAIL_DAILY_LIMIT` | no (default `400`) | | Emails to guests in 24 hours before the rest wait. |
| `MEMTLY_INTERNAL_URL` | with a service user | `http://memtly:5000` | Where the app calls Memtly. |
| `MEMTLY_PUBLIC_URL` | no | `https://memtly.example.com` | Base for guest gallery links. Memtly gets its own hostname (Q3). Photo features are off if unset. |
| `MEMTLY_SERVICE_USER`, `MEMTLY_SERVICE_PASSWORD` / `_FILE` | no | | Memtly service account. If unset, galleries are only entered by hand. |
| `TRUSTED_PROXY_CIDRS` | no | `172.17.0.1/32` | Only requests from these addresses may set the client IP via `CF-Connecting-IP` / `X-Forwarded-For`. Set to the address cloudflared's traffic arrives from (the Docker bridge gateway or the host's LAN IP, depending on how cloudflared runs). |
| `UPLOAD_DIR` | no (default `/data/uploads`) | | Theme image storage inside the container. |
| `LOG_LEVEL` | no (default `info`) | | |

Host-side settings, read by the shell scripts from `/path/to/deploy/.env`:

| Variable | Example | Purpose |
|---|---|---|
| `BACKUP_DIR` | `/mnt/user/backups/party` | Backup destination, its own setting as requested. |
| `BACKUP_KEEP` | `14` | Nightly backups to keep. |
| `BACKUP_MEMTLY` | `1` | Include the Memtly volume (photos and data) in the nightly backup. |
| `BACKUP_MEMTLY_KEEP` | `2` | Memtly tarballs to keep. Separate from `BACKUP_KEEP` because each one holds the whole photo library. |
| `COMPOSE_FILE_PATH` | `/mnt/user/appdata/party/docker-compose.yml` | Optional. Finds the deploy folder when `scripts/` is not inside it. Which files are used comes from Docker Compose's own `COMPOSE_FILE`, so a nightly update keeps the tunnel mode. |
| `NOTIFY_ON_FAILURE` | `1` | Email admins when backup or update fails (uses the app CLI, so no extra mail setup). On unless `0`. |
| `APP_HOST_PORT` | `1993` | Host port published for the app; the tunnel's `party.` hostname points here. |
| `MEMTLY_HOST_PORT` | `8096` | Host port published for Memtly; the tunnel's `memtly.` hostname points here. |
| `HOST_BIND_ADDRESS` | `0.0.0.0` | Address the ports are published on (published-ports mode only). Set to `127.0.0.1` when cloudflared runs with host networking, so the ports are not reachable from the LAN. |
| `TUNNEL_NETWORK` | `cloudflared_net` | Tunnel-network mode only: name of the existing Docker network the cloudflared container is on. |

---

## 4. Domain and data model

### 4.1 Conventions

- MySQL 8.4, InnoDB, `utf8mb4` / `utf8mb4_0900_ai_ci`.
- Primary keys `BIGINT UNSIGNED AUTO_INCREMENT`. Internal IDs never appear in
  guest URLs; guests only see random tokens.
- All timestamps `DATETIME(3)` in UTC. Each party stores an IANA timezone for
  display and `.ics` generation.
- Foreign keys enforced. Deletes of parent rows that hold history (parties,
  contacts) are soft deletes (`archived_at`), so tracking history survives.
- Flexible per-party structures (theme settings, RSVP field options) are JSON
  columns validated by zod in the app before every write.

### 4.2 Tables

**Admin and security**

- `admins` — `id, email (unique), display_name, password_hash, must_enroll_passkey BOOL, disabled_at, created_at, updated_at`.
- `admin_passkeys` — `id, admin_id, credential_id (unique, VARBINARY), public_key, sign_count, transports JSON, nickname, created_at, last_used_at`.
- `admin_recovery_codes` — `id, admin_id, batch_id, code_hash, used_at, created_at`. Approved (Q8). Regenerating creates a new batch and deletes the old batch's unused codes.
- `admin_sessions` — `id (random 32 bytes, stored as SHA-256), admin_id, stage ENUM('password_ok','full'), csrf_secret, created_at, last_seen_at, expires_at, ip_prefix, user_agent`.
- `admin_password_resets` — `id, admin_id, token_hash, expires_at` (one row per open reset link).
- `login_attempts` — `id, email, ip_prefix, succeeded BOOL, created_at` (lockout and audit; pruned after 90 days).
- `audit_log` — `id, admin_id, action, entity_type, entity_id, details JSON, created_at`.

**Contacts**

- `contacts` — `id, first_name, last_name, display_name, email (unique when not null), notes TEXT, default_dietary TEXT, default_accessibility TEXT, address_line1, address_line2, city, region, postal_code, country, address_from_guest BOOL, address_updated_at NULL, archived_at, created_at, updated_at`.
  - The mailing address is for printed cards. A guest can send it through their
    link when the party asks (`parties.ask_mailing_address`), and it stays on
    the contact for later parties. Guest pages say whether an address is saved
    but never show it, because an invitation link can be passed on.
  - An address is always replaced as a whole. `address_updated_at` lets the
    contact form notice an address that arrived while it was open.
- `tags` — `id, name (unique), color`.
- `contact_tags` — `contact_id, tag_id` (PK both).
- `contact_imports` — `id, admin_id, filename, row_count, created, updated, skipped, errors JSON, created_at` (CSV import history).

**Parties**

- `parties` — `id, slug (unique, used in admin URLs, never changes), title, description_md, starts_at, ends_at NULL, timezone, venue_name, address, map_url_override, status ENUM('draft','active','ended'), rsvp_deadline_at NULL, rsvp_locked BOOL, allow_rsvp_edits BOOL, default_plus_ones TINYINT, plus_one_names ENUM('required','optional','count_only'), guest_list_visibility ENUM('hidden','count_only','opted_in_names','all_attending_names'), theme_template VARCHAR, theme_settings JSON, ics_uid CHAR(36) NULL (random, never changes), ics_sequence INT, memtly_gallery_id, memtly_gallery_key_enc, memtly_status ENUM('disabled','pending','ready','failed'), memtly_error, created_by, created_at, updated_at, archived_at`.
  - "On/off" is `status`: `active` is on, `ended` is off and every guest URL
    for the party renders the "This event has ended" page, except the photos
    link (§6.8), which that page also offers once the photos are open. `draft` is not yet
    visible to guests.
  - `address_after_yes` hides the address and map link, on the page and in the
    calendar file, until a guest says yes. `offer_maybe` and `yes_label`,
    `maybe_label`, `no_label` (NULL = usual word) set the replies guests can
    give. Yes and no are always offered.
  - `max_headcount SMALLINT NULL` is the most people who can say yes; NULL
    means no maximum.
  - `serving_style ENUM('plated','buffet','potluck','mixed') NULL` and
    `show_potluck BOOL` are set on the Food page.
  - `ask_mailing_address BOOL` is set on the Addresses page.
  - `date_vote_open BOOL`: guests are voting on the date, and `starts_at` and
    `ends_at` are placeholders that no guest may see. Anything that depends on
    the date has to check it (`hasStarted` in `src/parties/party.ts` does).
- `party_date_options` — `id, party_id, starts_at, ends_at NULL, created_at`. The dates guests can vote on.
- `party_date_votes` — `(invite_id, option_id) PK, answer ENUM('yes','if_needed','no'), updated_at`. One vote per invite.
- `party_details` — `party_id, kind ENUM('dress_code','schedule','parking','hotels','kids','gift_registry','rain_plan','host_contact'), body_md TEXT, after_yes BOOL` (PK `party_id, kind`). Optional information on the party page; `after_yes` shows it only to guests who said yes.
- `party_admin_notes` — `id, party_id, admin_id, body TEXT, created_at, updated_at`. Notes to keep for future parties ("ran out of ice", "start music earlier"). Listed on a cross-party "Notes" page as well as on each party.

**RSVP form**

- `rsvp_fields` — `id, party_id, purpose ENUM('course','potluck','question'), field_key, label, help_text, type ENUM('text','textarea','select','multiselect','checkbox','number','yes_no'), options JSON, required BOOL, scope ENUM('invite','each_attendee'), sort_order, is_builtin BOOL, is_hidden BOOL, created_at`. Questions are hidden, never deleted, and their type and scope are fixed once created, so saved answers keep their meaning.
  - New parties are seeded with built-in fields: **Food allergies / dietary
    needs** and **Accessibility needs**, both `scope = each_attendee`, so each
    plus-one gets their own answer. Built-ins can be relabelled, reordered, or
    hidden but not given a different meaning.
  - Menu courses are `select` questions with `purpose = 'course'`. Their
    `options.ask` says whether guests choose; a course is asked only with two
    or more options, and is otherwise `is_hidden` and only shown on the party
    page. The potluck sign-up is one question with `purpose = 'potluck'`. Both
    are managed on the Food page and left out of the RSVP questions page. A
    course can be removed only while nobody has chosen from it.
  - `scope = invite` is for one-answer-per-invite questions ("Will you need
    parking?").

**Invites, RSVPs and tracking**

- `invites` — `id, party_id, kind ENUM('individual','household'), household_name NULL, token_hash (unique, SHA-256), token_enc (AES-GCM, so the link and QR can be shown again), plus_ones_override TINYINT NULL, personal_message, status ENUM('not_sent','sent','opened','responded'), created_at, revoked_at`.
  - Allowed plus-ones = `plus_ones_override` if set, else
    `parties.default_plus_ones`. Plus-ones are extra people beyond the
    invite's members.
  - `tier TINYINT` (1 or 2) and `released_at NULL`: a second-tier invite is
    held back until an admin releases it. Until then its link gives the same
    404 as an unknown one, nobody can reply to it, and it is left out of
    responses, tracking and the QR sheet. Emails (Phase 6) must skip it too.
- `invite_members` — `invite_id, party_id, contact_id, is_primary BOOL`
  (PK `invite_id, contact_id`). `party_id` is copied from the invite, with a
  composite foreign key to `invites (id, party_id)` (backed by a unique key on those two columns in `invites`) so it cannot drift, and a
  unique key on `(party_id, contact_id)` so a contact is never invited twice
  to one party.
  - `guess ENUM('likely','maybe','unlikely') NULL` is what admins think about
    whether this person will come, one shared guess for all admins. Guests
    never see it. The Guests page adds the guesses up with the replies to
    estimate the headcount; once an invite has a reply, only the reply counts.
  - Households are the admin's choice per invite (Q1). An `individual` invite
    has exactly one member. A `household` invite has two or more members who
    share one link and one RSVP, and each member answers the per-attendee
    questions. Invite emails go to every member who has an email address,
    each with its own open-tracking pixel.
- `rsvps` — `id, invite_id (unique), response ENUM('yes','no','maybe'), attendee_count, announce_attendance BOOL, message_to_host, first_submitted_at, updated_at, version INT`.
  - `version` gives optimistic locking so two tabs cannot silently overwrite
    each other.
- `rsvp_attendees` — `id, rsvp_id, contact_id NULL, is_plus_one BOOL, name NULL, attending BOOL, sort_order`. Invite members carry `contact_id` (a household RSVP can say one member comes and one does not); plus-ones have none. Whether plus-one names are required, optional, or not asked (count only) is the admin's choice per party via `parties.plus_one_names` (Q2). With `count_only`, plus-ones still get a row each so per-attendee questions (allergies, accessibility) can be answered as "Guest 2", "Guest 3".
- `rsvp_answers` — `id, rsvp_id, attendee_id NULL, field_id, value JSON`. `attendee_id` is set for `each_attendee` fields.
- `rsvp_history` — `id, rsvp_id, snapshot JSON, changed_at, changed_by ENUM('guest','admin'), admin_id NULL`. Every save adds a row with the whole RSVP as saved, so earlier versions stay and admins can see what changed and who changed it.
- `invite_events` — `id, invite_id, email_message_id NULL, type ENUM('link_opened','invite_viewed','rsvp_submitted','rsvp_updated','email_opened','gallery_link_clicked'), occurred_at, user_agent (truncated to 255)`. No IP addresses are stored.
- `attendance` — `invite_id (PK), attended_count, checked_in_at, checked_in_by`. Records who actually came, entered after the party or at the door. No row means not marked yet; 0 means nobody came.
- `thank_you_notes` — `invite_id (PK), body_md, updated_at, updated_by`. A thank-you message written for one invite. No row means the party's `thank_you` template.

**Email**

- `email_templates` — `id, party_id NULL (NULL = default for every party; the built-in wording is in the code), kind ENUM('invite','update','reminder','thank_you','photos','custom','text_invite','text_reminder','confirmation','coming','date_poll','text_date_poll'), subject, body_md, updated_at`.
- `email_messages` — `id, batch_id NULL, party_id NULL, invite_id NULL, contact_id NULL, admin_recipient_id NULL, kind, to_address, subject, body_enc, open_token_hash, status ENUM('queued','sending','sent','failed','cancelled'), last_error, smtp_message_id, queued_at, sent_at, expires_at, reminder_for DATE NULL`. `reminder_for` is set only on automatic reminders: the local day of the deadline or party they are about.
  - `body_enc` is the encrypted Markdown with its variables not filled in, so an
    invite link is never stored readable. For emails to admins, which can hold a
    link that works like a password, it is erased once the email is sent or
    given up on. Attempts are counted in `jobs`.
- `email_batches` — `id, party_id, kind, created_by, audience JSON, send_key (unique, so pressing Send twice sends once), created_at` (one admin action such as "send update to all who said yes").
- `scheduled_emails` — `id, party_id, kind, audience JSON, subject, body_md, send_at, send_key (unique), status ENUM('waiting','sent','failed','cancelled'), people, problem, created_by, created_at, finished_at`. When sent, it becomes an `email_batches` row with the same `send_key`.
- `party_reminders` — `party_id (PK), reply_days NULL, coming_days NULL`. Days ahead; NULL is off.
- `reply_alerts` — `(party_id, admin_id) PK, mode ENUM('each','daily'), last_history_id, last_run_at`. No row is off. `last_history_id` is the newest `rsvp_history` row the admin was told about.

**Infrastructure**

- `jobs` — `id, type, payload JSON, run_at, attempts, max_attempts, locked_until, locked_by, last_error, done_at`. Claimed with `SELECT ... FOR UPDATE SKIP LOCKED`.
- `schema_migrations` — `version, name, checksum, applied_at, duration_ms`.
- `app_settings` — `key, value JSON, updated_at` for runtime settings that admins change in the UI (not secrets, not hostname).

### 4.3 Migrations

- Plain SQL files: `migrations/NNNN_description.up.sql` and a matching
  `NNNN_description.down.sql` rollback script for each.
- A small runner in the app CLI (`node dist/cli.js migrate`):
  - Takes a MySQL named lock (`GET_LOCK('party_migrations', 60)`) so two
    processes never migrate at once.
  - Applies pending versions in order, records each in `schema_migrations`
    with a checksum, and refuses to run if an applied file's checksum changed.
  - `migrate --status` and `migrate --dry-run` print without changing anything.
- MySQL DDL is not transactional, so each migration file holds one logical
  change, and statements are written to be safe to re-run where MySQL allows
  (`CREATE TABLE IF NOT EXISTS`, `DROP ... IF EXISTS`). Column additions are
  guarded by an `information_schema` check in the runner helper.
- **Expand/contract rule:** every migration must leave the schema usable by the
  previous release (add columns nullable or with defaults; never rename or
  drop in the same release that stops using something). Drops happen at least
  one release later. This is what makes image rollback safe without restoring
  the database (§9.3).
- Data-destructive migrations are never written without explicit approval in
  the PR.

### 4.4 Concurrency

- One app container is assumed. The job runner and rate limiter run in that
  process. Jobs use `SKIP LOCKED` anyway, so a second instance would not
  double-send email; the in-memory rate limiter would need a shared store if
  scaling out is ever wanted.
- RSVP writes use a transaction plus the `version` check.
- Email sends are idempotent per `email_messages.id`: a row moves
  `queued → sending` in one `UPDATE ... WHERE status='queued'` before SMTP is
  called. A message still `sending` when the app starts was cut off by a crash.
  It may have arrived, so it is marked `failed` for an admin to decide.

---

## 5. Pages and routes

All HTML routes are `GET` for pages and `POST` for form submissions (HTML forms
do not send `PUT`/`DELETE`). Every `POST` carries a CSRF token.

### 5.1 Guest routes (token is 22-character base64url, 128 bits of randomness)

| Route | Purpose |
|---|---|
| `GET /i/:token` | Entry from email link or QR. Records `link_opened`, sets a guest cookie, redirects to `/i/:token/invite` the first time, and to `/i/:token/party` once this browser has opened the invitation or when the party has no theme. Unknown or revoked token → generic 404 (no detail leaked). Party `draft` → the same 404. Party `ended` → "This event has ended". |
| `GET /i/:token/invite` | The themed reveal in front of the party info page. Without JavaScript only the party info page shows. |
| `GET /i/:token/theme/:file` | The theme's generated stylesheet (`theme.css`) and its uploaded pictures. |
| `POST /i/:token/viewed` | Beacon sent when the reveal finishes or is skipped, or when a party page without a theme is shown. Records `invite_viewed` once per day per invite, and sets the cookie that stops the reveal from playing again. |
| `GET /i/:token/party` | Party info: date and time in the party's timezone, venue, map link, "Add to calendar", host message, guest list (per visibility setting), photo gallery link when ready, RSVP status. |
| `GET /i/:token/rsvp` | RSVP form built from `rsvp_fields`, pre-filled when editing. Shows deadline. Read-only after deadline or lock. |
| `POST /i/:token/rsvp` | Validate and save; writes history; records `rsvp_submitted` or `rsvp_updated`; queues a confirmation email when email is set up. |
| `GET/POST /i/:token/dates` | The vote on the date, only while it is open. Has the same limit as RSVPs. |
| `GET/POST /i/:token/address` | Optional mailing address form, only while the party asks for it. On a shared invite the guest ticks whose address it is. Has the same limit as RSVPs. |
| `GET /i/:token/calendar.ics` | iCalendar file (RFC 5545) with `TZID`, stable random `UID` per party, `SEQUENCE` = twice `ics_sequence`, plus one for a guest who said yes, so updates and a newly shown address replace earlier copies. |
| `GET /i/:token/qr.svg` | The guest's own QR code (useful for door check-in). |
| `GET /i/:token/photos` | Records `gallery_link_clicked`, redirects to the Memtly gallery link. Opens when the party starts, and still works once it has `ended`. Before that, or without a gallery → 404. |
| `GET /t/o/:openToken.gif` | 1×1 transparent GIF, records `email_opened`. Always returns the image, even for unknown tokens. |
| `GET /ended` | Generic ended page, also used for parties in `ended` state. |
| `GET /healthz`, `GET /readyz` | Liveness (process up) and readiness (DB reachable and schema current). Not exposed through the tunnel. |

The map link is built from the address as
`https://www.google.com/maps/search/?api=1&query=<url-encoded address>` unless
`map_url_override` is set.

### 5.2 Admin routes (all under `/admin`, all require a full session except login)

| Area | Routes |
|---|---|
| Auth | `GET/POST /admin/login` (email + password), `GET /admin/login/passkey` + `POST /admin/login/passkey/options` + `POST /admin/login/passkey/verify`, `POST /admin/logout`, `GET/POST /admin/login/recovery` |
| Forgotten password | `GET/POST /admin/login/forgot`, `GET/POST /admin/reset/:token` |
| Account | `GET /admin/account`, passkey enroll / rename / remove, change password, regenerate recovery codes |
| Admins | `GET /admin/admins`, `POST /admin/admins` (invite another admin; they set a password and enrol a passkey on first login), disable |
| Dashboard | `GET /admin` — upcoming parties, response counts, failed jobs |
| Contacts | list with search and tag filter, create, edit, archive, `GET/POST /admin/contacts/import` (upload → column mapping → preview → commit), `GET /admin/contacts/export.csv` |
| Tags | list, create, rename, delete (removes associations only) |
| Parties | list, create, edit details, `POST /admin/parties/:id/status` (draft / active / ended), start from a ready-made kind of party (`src/parties/starting-points.ts`), duplicate a past party (copies settings, fields, theme, not guests, notes, RSVP deadline or lock), archive and restore (not while active), `GET /admin/parties/:id/preview` (the guest info page, or the ended page). `:id` in party routes is the slug. |
| Extra details | `GET/POST /admin/parties/:id/details` — dress code, parking and other optional information, each for everyone or only for guests who said yes |
| Date poll | `GET/POST /admin/parties/:id/dates` — suggest dates, start and stop the vote, see who can come when, pick a date |
| Theme | `GET/POST /admin/parties/:id/theme` (pick template, edit elements, upload images), `GET /admin/parties/:id/preview?opening=1` (the reveal) |
| RSVP form | `GET /admin/parties/:id/fields`, add / edit / reorder / hide fields |
| Food | `GET/POST /admin/parties/:id/food` — serving style, potluck sign-up and whether guests see it; `.../food/courses` — add, edit, reorder, remove courses |
| Guests | `GET /admin/parties/:id/guests` — invite contacts individually or by tag, group selected contacts into a household invite or split one apart, per-invite plus-one override, second tier and release, places left, private guesses and estimated headcount, revoke, show link, download QR (SVG/PNG), printable QR sheet |
| Tracking | `GET /admin/parties/:id/tracking` — per-guest timeline (sent, opened email, opened link, viewed, responded, edited) and funnel totals |
| Addresses | `GET/POST /admin/parties/:id/addresses` — whether guests are asked, one line per card to send, and who has no address yet; `.../addresses.csv` for printing |
| Responses | `GET /admin/parties/:id/responses` — answers per attendee, dietary and accessibility summary, CSV export, admin edit of an RSVP (recorded in history) |
| Email | compose to an audience (all invited / not responded / yes / maybe / attended), preview, send, history and failures, edit templates |
| Follow-up | `GET /admin/parties/:id/attendance` (mark attended), `GET /admin/parties/:id/checkin` (scan guest QR codes at the door or find guests by name, one step per invite), thank-you notes, send photo link, party notes |
| Photos | gallery status, "Retry provisioning", manual link entry fallback |
| Notes | `GET /admin/notes` — all party notes across parties, searchable; they are written and changed on each party's overview |
| Activity | `GET /admin/audit` — the audit log in words, by day, for one admin or one area. Every action needs its words in `src/admin/activity.ts`; a test checks that. |

---

## 6. Feature design details

### 6.1 Admin authentication

1. Email + password (argon2id, memory cost 64 MiB, time cost 3; parameters
   stored in the hash so they can be raised later).
2. On success the session is `stage = password_ok`, which can only reach the
   passkey step. Passkey (WebAuthn, `userVerification: 'preferred'`,
   RP ID = hostname from `APP_BASE_URL`) upgrades it to `full`, and the
   session ID is rotated.
3. An admin with no passkey yet (first login) is sent straight to enrolment and
   cannot reach anything else until one is registered.
4. Multiple passkeys per admin are allowed (phone + laptop + security key) and
   encouraged on the account page.
5. Lost passkey: 10 one-time recovery codes per admin (Q8), shown once at
   enrolment, stored only as argon2id hashes. Each code works once in place of
   the passkey step and the admin is then prompted to enrol a new passkey.
   Admins can regenerate their codes at any time from the account page (this
   needs a full session and re-entering the password); regenerating voids all
   unused old codes and is written to the audit log. The dashboard warns when
   an admin has 3 or fewer codes left. As a last resort the CLI command
   `reset-passkeys --email ...` run via `docker exec` works for someone with
   host access.
6. Bootstrap: `docker exec -it party-app node dist/cli.js create-admin` prompts
   for email, name and password. No default credentials ever exist.
7. Sessions: cookie `__Host-party_admin`, `HttpOnly; Secure; SameSite=Lax;
   Path=/`, idle timeout 12 hours, absolute 30 days, server-side so logout and
   "sign out all sessions" are real.
8. Lockout: 5 failed passwords per email per 15 minutes, and per IP prefix,
   with exponential backoff. Responses are identical for unknown email and
   wrong password.
9. Forgotten password: an emailed link that works once, for 60 minutes, stored
   only as a hash, at most 3 open links per admin. It replaces the password,
   signs the admin out everywhere and continues at the passkey step, so the
   second step is never skipped. An admin with no passkey gets no link, because
   enrolling one would then need nothing but their mailbox. The answer is the
   same for unknown emails. Without email, the CLI command
   `reset-password --email ...` does the same for someone with host access.

### 6.2 Contacts and CSV import

- Upload limited to 2 MB, UTF-8 (BOM tolerated). Step 1 maps CSV columns to
  `first_name, last_name, email, tags, notes, dietary, accessibility`. Step 2
  shows a preview: new, matched by email (update or skip, admin's choice),
  invalid rows with reasons. Step 3 commits in one transaction and records a
  `contact_imports` row.
- Tags in CSV are a semicolon-separated column; unknown tags are created.
- CSV export escapes cells beginning with `= + - @ \t \r` to prevent formula
  injection in spreadsheet apps.

### 6.3 Invites, links and QR codes

- Token = 16 random bytes from `crypto.randomBytes`, base64url. Looked up by
  SHA-256 hash; also stored AES-GCM encrypted so admins can copy the link or
  reprint the QR later without the database ever holding the plain token.
- Revoking an invite invalidates its token; "Regenerate link" issues a new one.
- QR codes encode the full `APP_BASE_URL/i/:token` URL, error correction "M".

### 6.4 RSVP rules

- Allowed attendees = invite members + allowed plus-ones. The form lists each
  member with a coming / not coming choice, then up to the allowed number of
  plus-one slots; the server rejects more.
- Plus-one names follow the party's `plus_one_names` setting: required,
  optional, or count only (a number box instead of name fields).
- Dietary and accessibility notes that admins keep on a contact are never shown to the guest. Admins see them next to the guest's answers.
- Edits allowed until `rsvp_deadline_at` (in party timezone on display, UTC in
  storage) unless `rsvp_locked` is set, which closes RSVPs immediately.
  `allow_rsvp_edits = false` makes the first submission final.
- After the deadline the guest sees their answers read-only and a note to
  contact the host. Admins can still edit.
- Field values validated per type: text ≤ 500 chars, textarea ≤ 2000, select
  value must be one of the configured options, number within configured min/max.

- A guest who changes a yes to anything else no longer sees what only a yes
  shows. Later features that send party details, such as emails, must apply
  the same rule (`partyForGuest` in `src/parties/party.ts`).
- Guests see what others bring to a potluck only if the host allows it, from
  yes replies only, and named only where the guest list would name them.
- Saving an RSVP locks the party row first, then the invite, the same order as
  admin changes to the guest list, form and menu.
- With a maximum headcount, a guest cannot say yes for more people than there
  are places left. Everyone on a yes counts, plus-ones included; maybe holds no
  place. Guests who already said yes keep their places when the maximum is
  lowered. Admins can go over, with a warning. The party lock makes replies take
  turns, so two guests cannot take the last place.
- When maybe is turned off, earlier maybe replies stay until the guest changes
  them.

### 6.5 Guest list visibility

| Setting | What guests see |
|---|---|
| `hidden` | Nothing. |
| `count_only` | "12 people are coming." |
| `opted_in_names` | Names of attendees whose invite chose "Show my name on the guest list" (checkbox shown on the RSVP form only in this mode). |
| `all_attending_names` | Names of everyone who said yes. Guests are told this on the RSVP form. |

Only names, never emails or answers, are ever shown to other guests.

### 6.6 Themes and templates

- A template is an entry in `src/themes/templates.ts` (its manifest), the view
  `views/themes/<key>.eta` and the folder `public/themes/<key>/` with
  `theme.css`, default assets and, where a tap is not enough, a script. Its
  own CSS properties are in `src/themes/stylesheet.ts`. `public/opening.js` and
  `public/themes/opening.css` hold what every reveal shares.
- `parties.theme_template` is `NULL` for the plain page without a reveal.
  Parties made before themes keep it; new parties start with the envelope.
- The manifest declares editable elements with types the admin UI renders
  generically: `color`, `image`, `text`, `choice`. Examples for the envelope:
  `envelopeColor`, `liner` (choice) or `linerImage`, `sealColor`,
  `sealInitials` (text, ≤ 3 chars), `cardImage`, `headline`, `lettering`
  (choice of bundled font pairs).
- `parties.theme_settings` holds the chosen values, validated against the
  manifest on save. Colors are validated as hex; text is escaped on output;
  values reach CSS only as custom properties set from validated hex, never as
  raw CSS. They come in a stylesheet of their own, because the security policy
  forbids inline styles. Text colors are adjusted until they are readable.
  In dark mode a light card and background turn dark; the envelope or box keeps its colors.
- Images: PNG, JPEG or WebP, ≤ 10 MB, content-sniffed (not trusted by
  extension), re-encoded by `sharp` to WebP, resized to ≤ 2400 px, metadata
  stripped, stored under `UPLOAD_DIR/themes/` with random filenames. Replaced
  images are kept: a copied party may use them, and so may a restored database.
- The templates. Each ends with the party info page, which is in the HTML from
  the start:
  - **envelope**: a tap breaks the seal, the card slides out and becomes the
    page.
  - **scratch** (scratch-off ticket): guests rub foil, plain or the admin's own
    picture, off a canvas (`scratch.js`). Once the chosen share is gone, or
    with the "Reveal without scratching" button, the ticket becomes the page.
  - **gift** (gift box): the bow unties, the lid lifts and the card comes out.
  - **curtain** (theater curtain): a lit sign lifts away and the curtains open
    on the page itself.
  - **photo** (instant photo): each tap waves the photo and develops it a
    little (`photo.js`); the fourth finishes it. One tap is enough with reduced
    motion.
- Wording, lettering, card picture and confetti are shared by all templates.
  Everything else, colors included, belongs to one template and has its own
  keys, so an admin can try another design and come back without losing
  anything. The Invitation design page shows only the picked template's
  settings.

### 6.7 Email

- `nodemailer` over SMTPS to `smtp.gmail.com:465` with the app password.
- Every message has a plain-text part and an HTML part rendered from Markdown
  templates with variables (`{{guest_first_name}}`, `{{party_title}}`,
  `{{invite_link}}`, `{{rsvp_deadline}}`, ...). Variables are escaped, and a line
  whose variable has no value for a guest is left out.
- Just before sending, the message is checked again: revoked and held invites,
  parties that are not active (except thank-you and photo emails), and reminders
  to guests who have replied are cancelled.
- When Gmail turns the whole account away (wrong password, its own limit),
  sending pauses for 15 minutes without using up attempts.
- Sending goes through the `jobs` queue: throttled (default one message every
  2 seconds), retried with backoff on temporary SMTP errors (4xx), marked
  failed on permanent ones (5xx) and shown on the dashboard.
- Gmail limits: the sending account is a personal Gmail account (Q7), which
  allows about 500 recipients per day. The app counts recipients sent in the
  last 24 hours and warns before a batch would pass a configurable cap
  (default 400). Messages beyond the cap stay queued and send the next day
  rather than failing.
- After a guest replies, everyone on the invite with an address gets a
  confirmation with the reply and the party details, but not the answers to
  questions such as allergies. A confirmation that is still waiting is replaced
  by the next one, and an invite gets at most 5 a day. Replies that an admin
  enters are not confirmed.
- Open tracking: each message embeds `<img src="APP_BASE_URL/t/o/<token>.gif">`.
  This is best effort: many clients block images, and Apple Mail Privacy
  Protection and Gmail's image proxy preload images, which inflates opens. The
  tracking page labels opens as "probably opened".
- Bounces are not detectable over SMTP send alone; Gmail delivers bounce
  notices to its inbox. Out of scope for v1.

### 6.7a Emails the app sends on its own

A ticker in the app looks every half minute for what is due. It works out times from the party as
it is then, so moving a date or deadline moves its reminders too. Every step holds the party's lock,
so it is safe when two copies of the app run during an update.

- **Reminders** go out from 10 AM on the chosen day, and only between 10 AM and 8 PM in the party's
  time zone. The one to guests without a reply needs a reply deadline. Each person gets one per
  deadline or party day (`email_messages.reminder_for`), only after they were invited, and not within
  48 hours of an invitation, another reminder or their own reply. One that is still queued when the
  deadline or party begins is not sent.
- **Reply alerts** are read from `rsvp_history`, so none is lost when the app stops. "Each" waits ten
  minutes after an alert and then reports what came in together. "Daily" is at 8 AM in the party's
  time zone. Only guests' own replies count, and the emails leave out answers such as allergies.
- **Scheduled emails** look up their audience when they go out. If the party is not on or has already
  started, the email does not fit the date poll, or the time passed more than 24 hours ago, nothing
  is sent and the admin who planned it is told. The photos email cannot be scheduled, because it can
  only be sent once the party has started.
- While guests vote on the date, no reminders go out.

### 6.7b Links that admins send themselves

- `/admin/parties/:slug/links` shows a filled-in plain-text message with each
  guest's link, for sending by text message, Signal or another app. **Share**
  opens the phone's own share menu, and **Copy** works everywhere. The app sends
  nothing itself, needs no phone numbers and uses no SMS service.
- An admin marks a link as sent (`invites.link_sent_at`). That guest then no
  longer counts as "not invited yet", here or for invitation emails. A new link
  clears the mark.
- The wording is kept in `email_templates` as `text_invite` and `text_reminder`.
- Chat apps fetch a link to show a preview. Requests from the ones that name
  themselves are not recorded as the guest opening the link.

### 6.8 Photos (Memtly.Community)

Risk: Memtly has no supported API. The app has to drive its admin web UI the
way a browser does (cookie login, anti-forgery token scraped from the form,
then `POST /Account/AddGallery` or equivalent). Any Memtly release can break
this. The design contains that risk:

1. **Pinned version.** Compose pins `memtly/memtly:<tag>@sha256:<digest>`.
   Memtly upgrades are a deliberate PR, never automatic, and the nightly
   updater does not touch the Memtly image.
2. **One adapter.** All Memtly interaction lives in
   `src/integrations/memtly/`, behind one call,
   `createGallery({ name, identifier, key })`. The app chooses the identifier
   and key and stores them first, so a retry asks for the same gallery and never
   makes a second one. The call ends by opening the guest link as a guest would,
   which replaces a separate health check.
   Nothing else in the app knows Memtly's HTML.
3. **Contract tests.** CI starts the pinned Memtly image, creates a service
   account, and runs the adapter against it. Bumping the pin without passing
   these tests is impossible.
4. **Never blocks a party.** Creating a party sets `memtly_status = pending`
   and queues a job. The party works without photos. Failures set `failed`
   with the error, show on the dashboard, and offer **Retry**.
5. **Manual fallback.** If automation breaks, the admin creates the gallery in
   Memtly and pastes the identifier and key into the party. Guests see no
   difference.
6. **Service account.** A dedicated Memtly admin account used only by the app.
   Its password is a secret in the environment. Automated login cannot answer
   an MFA prompt, so this account has MFA off (approved, Q4). To compensate,
   its password is long and random and typed by nobody, the app talks to
   Memtly only over the internal Docker network, and a Cloudflare Access rule
   blocks Memtly's admin pages for traffic that arrives through the tunnel.
   Cloudflare Access only sees tunnel traffic: with published ports, devices
   on the home LAN can reach Memtly's login directly, protected by the
   password alone. The owner trusts the home LAN, so this is accepted. The
   tunnel-network mode in §8.2 removes the LAN path for anyone who wants it.
   Human Memtly admin accounts keep MFA on.
7. **Guest access.** The gallery key is stored encrypted. Guests reach the
   gallery only through `/i/:token/photos`, which redirects to the Memtly link
   with identifier and key, so the key is never shown in emails as plain text
   and clicks are tracked. Exact URL format is confirmed against the pinned
   version by the contract tests.

### 6.9 Date poll

- An admin suggests 2 to 10 dates and starts the vote. Guests answer Yes, If needed or No for each
  one, once per invite, and can change it until a date is picked. Only admins see the votes.
- Until then guests see "To be decided". RSVPs, the calendar file, reminders, photos and thank-you
  notes wait, and only the emails that make sense without a date can be sent.
- A vote is not an RSVP. Picking a date sets the party's date and opens RSVPs; the admin then tells
  the guests.

### 6.10 Follow-up

- **Attendance:** mark attended per invite (with count), either after the
  party or live at the door (`/admin/parties/:id/checkin`), by scanning the
  guest's QR on an admin phone or by finding their name. The scan opens the
  invite with the number of people from its RSVP filled in, and the admin
  confirms how many are here. The code is read in the browser (`qr`), because
  phones other than Android ones have no built-in reader for web pages; only its
  text is sent, in a `POST` so that the token stays out of addresses and logs.
  The camera needs the https address, and `Permissions-Policy` allows it on this
  page only. Someone who saves over another admin's newer number is told so.
- **Thank-you notes:** a `thank_you` email template per party, with an own note
  per invite where wanted. Guests who came are pre-selected (those who said yes
  until attendance is marked), and the admin can pick others. Everyone on an
  invite with an email address gets a copy, except members whose own RSVP says
  not coming while others came; the admin can tick or untick each person. A note
  for someone without an email address can be copied as text. Nothing is sent before a review page
  that shows every email, before the party starts, or twice to the same person
  unless the first email failed. Tracked like any email.
- **Photo sharing:** a `photos` email that links to `/i/:token/photos`
  (`{{photos_link}}`), written on the party's Email page and sent while the party
  is on or after it has ended. It needs a gallery and a party that has started,
  because guests cannot see the photos before then.
- **Admin notes:** per-party notes for next time, plus per-contact notes
  ("allergic to cats", "brought great dip") that show on the contact and
  whenever that contact is invited again.

---

## 7. Security

| Concern | Measure |
|---|---|
| Input validation | zod schema on every route body, query, and param. Unknown fields rejected. Lengths bounded. |
| SQL injection | Prepared statements only (`mysql2` `execute`). No string-built SQL; dynamic `ORDER BY` uses an allow-list. |
| XSS | Eta auto-escaping; Markdown in descriptions and emails rendered with raw HTML disabled; strict CSP: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`. |
| CSRF | Synchronizer token (HMAC of session secret) in every form, checked on every `POST`, plus `Origin` header must equal `APP_BASE_URL`. Guest forms bind the token to both the guest cookie and the invite. `SameSite=Lax` cookies as a further layer. |
| Rate limiting | Login: 5 / 15 min per email and per IP prefix. Guest token routes: 60 / min per IP. RSVP submit: 10 / min per invite. Pixel and beacon: 120 / min per IP. Invalid-token lookups count toward a stricter limit of 20 / min per IP to slow token guessing (128-bit tokens make guessing impractical anyway). |
| Client IP | Taken from `CF-Connecting-IP` only when the TCP peer is in `TRUSTED_PROXY_CIDRS`; otherwise the socket address. |
| Secrets | Environment variables or `*_FILE`; never in the repo, image, logs or database in plain text. `.env.example` lists names only. |
| Stored secrets | Invite tokens, Memtly gallery keys and email texts AES-256-GCM encrypted with `APP_ENCRYPTION_KEY`. Key rotation via CLI `rotate-encryption-key`, which reads the new key on stdin and re-encrypts every row in one transaction while the app is stopped. It can be run again safely. A new encrypted column has to be added to the list in `src/crypto/rotate-key.ts`; a test checks that. |
| Headers | HSTS (via Cloudflare and app), `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` (keeps tokens out of third-party referrers, including map links), `Permissions-Policy` minimal. |
| Uploads | Size limits, content sniffing, re-encode, random names, served with correct `Content-Type` and `Content-Disposition` where relevant, never executed. |
| Deserialization | Only `JSON.parse` on validated input; no YAML, no `eval`, no template compilation from user input. |
| Shell scripts | `set -eu`, all variables quoted, no `eval`, inputs (paths, tags) validated against allow-list patterns, `umask 077` for backups. |
| Container | Runs as non-root user, read-only root filesystem with writable `/data` and `/tmp`, no Docker socket mounted into any container. |
| Admin surface | Optional extra layer: a Cloudflare Access policy on `/admin*`, set up in the Cloudflare dashboard, no app change needed. Not required. Access only gates tunnel traffic; it does not apply to LAN clients that reach a published port directly. |
| Published ports | In the default published-ports mode, the app and Memtly ports are reachable from the home LAN as well as through the tunnel. LAN clients skip Cloudflare Access but still face the app's own password + passkey login on `/admin`, and Memtly's own login. The owner trusts the home LAN, so this is accepted (Q4). `HOST_BIND_ADDRESS=127.0.0.1` (cloudflared on host networking) or the tunnel-network mode (§8.2) removes the LAN path. MySQL is never published. |
| Logging | pino JSON. Logged: logins (success/failure), admin actions (also in `audit_log`), email send results, job failures, migrations, Memtly calls (without cookies or keys). Tokens are redacted to their first 4 characters. |
| Privacy | No IP addresses stored for guests; user agent truncated; tracking data kept with the party and deleted if the party is deleted. |

---

## 8. Deployment

### 8.1 Image

- Multi-stage `Dockerfile`: build stage compiles TypeScript and installs
  production dependencies; runtime stage is `node:24-bookworm-slim` (pinned by
  digest), non-root user, `HEALTHCHECK` on `/healthz`.
- Built for `linux/amd64` and `linux/arm64` (AWS Graviton).
- Published to GHCR as `ghcr.io/thegspiro/partyplanning:main` and
  `:sha-<short>`. The repository is public (Q6), so the image package is
  public too and the Unraid host pulls it with no registry token. Pushing still
  needs CI's built-in `GITHUB_TOKEN`, which only GitHub Actions holds.

### 8.2 docker-compose (shape, values illustrative)

```yaml
services:
  app:
    image: ghcr.io/thegspiro/partyplanning:main
    env_file: .env
    depends_on:
      db: { condition: service_healthy }
    ports:
      - "${HOST_BIND_ADDRESS:-0.0.0.0}:${APP_HOST_PORT}:3000"
    volumes:
      - app-data:/data
    networks: [internal, web]
    read_only: true
    tmpfs: [/tmp]
    restart: unless-stopped

  db:
    image: mysql:8.4            # pinned by digest in the real file
    environment:
      MYSQL_DATABASE: ${DB_NAME}
      MYSQL_USER: ${DB_USER}
      MYSQL_PASSWORD_FILE: /run/secrets/db_password
      MYSQL_ROOT_PASSWORD_FILE: /run/secrets/db_root_password
    volumes:
      - db-data:/var/lib/mysql
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "localhost"]
    networks: [internal]
    restart: unless-stopped

  memtly:
    image: memtly/memtly:<pinned-tag>@sha256:<digest>
    # An entrypoint reads its admin password and encryption key from secrets.
    ports:
      - "${HOST_BIND_ADDRESS:-0.0.0.0}:${MEMTLY_HOST_PORT}:5000"
    volumes:
      - memtly-config:/app/config        # its SQLite database
      - memtly-uploads:/app/uploads
      - memtly-thumbnails:/app/thumbnails
      - memtly-custom:/app/custom_resources
    networks: [internal, web]
    restart: unless-stopped

networks:
  internal: { internal: true }   # db, plus app ↔ memtly calls
  web: {}                        # needed for published ports and outbound SMTP

volumes: { app-data: {}, db-data: {}, memtly-config: {}, memtly-uploads: {}, memtly-thumbnails: {}, memtly-custom: {} }
```

- cloudflared is not in this compose file. It already runs on the host. Two
  connection modes are supported, and Phase 0 tests both on the Unraid server
  to decide the default:
  - **Published ports (default):** the tunnel routes `party.<domain>` to
    `http://<host>:APP_HOST_PORT` and `memtly.<domain>` to
    `http://<host>:MEMTLY_HOST_PORT`, the same way the owner's other apps are
    exposed. Reachable from the LAN as described in §7.
  - **Tunnel network:** an override file, `docker-compose.tunnel-network.yml`,
    removes the `ports:` entries and joins `app` and `memtly` to an existing
    external Docker network that the cloudflared container is also on (name
    set by `TUNNEL_NETWORK`). The tunnel then routes to `http://app:3000` and
    `http://party-memtly:5000`. Nothing is published, so the LAN path is gone.
- MySQL is only on the `internal` network and is never published in either
  mode.
- The `web` network gives `app` outbound access for Gmail SMTP. `db` has no
  outbound access.
- On Unraid, named volumes can be replaced by bind mounts under
  `/mnt/user/appdata/party/` through an override file; nothing in the app
  assumes Unraid paths.
- On AWS, the same image runs on EC2 with this compose file, or on ECS with RDS
  MySQL by setting `DB_HOST`; the host scripts are then replaced by the
  platform's scheduled tasks (documented, not built in v1).

---

## 9. Backups, updates and rollback

### 9.1 Nightly job

One host cron entry at 03:00 America/New_York runs `scripts/nightly.sh`, which
runs backup first and then the update check, so every update is preceded by a
fresh backup. (On Unraid the User Scripts plugin uses the server's timezone;
the script also checks `TZ=America/New_York` itself so it behaves the same on
hosts set to UTC.)

### 9.2 Backup (`scripts/backup.sh`)

1. `docker compose exec -T db mysqldump --single-transaction --routines
   --triggers --events` piped through `gzip` into
   `BACKUP_DIR/party-YYYYMMDD-HHMMSS.sql.gz.partial`, renamed on success.
2. Tarball of the `app-data` volume (uploads) alongside it.
3. Tarball of the Memtly volumes (photos, videos and Memtly's own
   database), approved (Q4b). Memtly is stopped for the copy so its database
   file is consistent, then started again; at 3 AM this is a short photo
   outage. If Memtly fails to start again, the script retries once and then
   emails admins. Disabled with `BACKUP_MEMTLY=0`.
4. Verifies the gzips and that the dump ends with mysqldump's completion
   marker.
5. Keeps the newest `BACKUP_KEEP` (14) database and uploads backups, and
   the newest `BACKUP_MEMTLY_KEEP` (2) Memtly tarballs, deleting older ones.
   An older Memtly tarball is deleted only after the new one has passed
   verification, so two good copies always exist. Deletion only matches files
   with this script's own naming pattern inside `BACKUP_DIR`.
6. Failure: exits non-zero and logs. `nightly.sh` then emails every admin what
   the script said, unless `NOTIFY_ON_FAILURE=0`. It runs `cli.js
   report-failure` in a container of its own, which sends directly because the
   app may be stopped. If the mail server is away, the app's queue takes over;
   if the database is down, the email goes to the sending account. Scripts
   started by hand send no email.
   The update step does not run if the backup failed.

`scripts/restore.sh <backup file>` restores a chosen backup after an explicit
confirmation prompt. It is never run automatically except in the migration
failure case below. It restores the database by default; `--with-uploads`
and `--with-memtly` also restore those tarballs.

### 9.3 Update (`scripts/update.sh`)

1. Record the running image digest and tag it locally. It becomes
   `partyplanning:previous` once an update succeeds, so a failed update never
   replaces the rollback target.
2. `docker compose pull app`. If the digest is unchanged, stop: nothing to do.
3. Stop `app` (a few seconds of downtime at 3 AM; guests see Cloudflare's
   error page briefly). Because the app is stopped, no data is written between
   the backup and the migration.
   A second dump is taken here (`party-pre-update-*`, newest 2 kept), so changes
   made since the 3 AM backup are not lost if the next step fails.
4. Run `docker compose run --rm app node dist/cli.js migrate` with the **new**
   image.
   - **Migration fails:** restore that second dump (safe, because
     nothing wrote since), start the previous image, email admins.
5. Start `app` with the new image and poll `/readyz` for up to 90 seconds.
   - **Health check fails:** start `partyplanning:previous` again. The schema
     stays migrated, which the expand/contract rule (§4.3) guarantees the
     previous release can run on. Email admins.
6. Log the outcome to `BACKUP_DIR/update.log`, and prune this project's
   dangling images. A release that failed is remembered and not tried again.

Manual rollback at any time: `scripts/rollback.sh` starts the `previous`
image; `scripts/rollback.sh --with-db <backup>` also restores a database
backup after confirmation.

### 9.4 CI (GitHub Actions)

- On pull request: lint (ESLint + Prettier check), type check, unit tests,
  integration tests against a MySQL 8.4 service container, ShellCheck on all
  scripts, Playwright end-to-end tests.
- On push to `main`: the same, then build and push the multi-arch image to
  GHCR. An image is only published when every check passes, so the nightly
  updater only ever sees tested builds.
- Memtly contract tests against the pinned image, on every pull request, so that
  a new pin cannot be merged or published without them.

---

## 10. Testing approach

| Layer | What | How |
|---|---|---|
| Unit | Validation schemas, plus-one and deadline rules, visibility rules, token handling, `.ics` output, CSV parsing and formula escaping, theme manifest validation, email rendering | Vitest, no I/O. |
| Integration | Repository layer and transactions, migration runner (fresh DB, re-run is a no-op, checksum mismatch refused, each `down` script reverses its `up`), job queue locking, RSVP optimistic locking, CSV import end to end | Vitest against a real MySQL 8.4 container (compose test profile in CI and locally). |
| HTTP | Every route: auth required, CSRF rejected without token, rate limits trigger, wrong-party token isolation, ended party behaviour, security headers present | Fastify `inject` with a test DB. |
| Email | Messages queued, rendered and delivered | A real SMTP server inside the test process (`smtp-server`), which can also refuse mail. |
| End to end | Admin login with password + passkey (Playwright virtual WebAuthn authenticator), create party, invite, open link, envelope reveal, RSVP, edit RSVP, deadline lock, tracking timeline shows events | Playwright against the full compose stack. |
| Memtly | Adapter login, anti-forgery handling, gallery creation, link format | Contract tests against the pinned Memtly image. |
| Scripts | ShellCheck; backup and update scripts run against a disposable compose project in CI, including forced migration failure and forced health-check failure to prove rollback | CI job with Docker. |
| Accessibility | Reveal skip control, keyboard navigation, form labels | axe checks in Playwright on guest pages. |

---

## 11. Phased build plan

Each phase is one PR (or a small series), reviewed and merged before the next.
The app is deployable after Phase 1.

| Phase | Scope | Depends on answers |
|---|---|---|
| 0 | Repo scaffolding: TypeScript config, lint, Vitest, Dockerfile, compose (both tunnel modes), migration runner, `/healthz` `/readyz`, CI that builds and pushes the image. | |
| 1 | Admin auth: create-admin CLI, password login, passkey enrolment and login, recovery codes and regeneration, sessions, CSRF, rate limiting, audit log, admin management. Plus `backup.sh`, `update.sh`, `rollback.sh`, `restore.sh`, nightly cron docs for Unraid. | |
| 2 | Contacts, tags, CSV import and export, contact notes. | |
| 3 | Parties: CRUD, draft/active/ended, ended page, party info page, `.ics`, map link, duplicate party, party notes. | |
| 4 | Invites and RSVP: tokens, links, QR codes and print sheet, individual and household invites, RSVP form with custom fields, plus-ones and the per-party name setting, deadline and lock, edits and history, guest list visibility, tracking of link opened and RSVP. | |
| 5 | Themes: template system, admin theme editor, image uploads, envelope template, `invite_viewed` beacon. | |
| 6 | Email: SMTP, templates, queue, batches by audience, open pixel, daily cap, tracking page, failure notifications. | |
| 7 | Memtly: pinned container, adapter, contract tests, auto-provisioning job, retry and manual fallback, guest photo link, Memtly volume in nightly backups. | |
| 8 | Follow-up: attendance and door check-in, thank-you emails, photo emails, cross-party notes page. | |

Everything in this plan is built.

---

## 12. Risks and edge cases

- **Memtly breakage** on upgrade: contained by pinning, the adapter, contract
  tests and manual fallback (§6.8).
- **Email deliverability:** personal Gmail sending to many recipients may be
  throttled or flagged. Mitigated by throttling, plain-text parts, and the
  daily cap warning.
- **Open-tracking accuracy:** inflated by privacy proxies; labelled as an
  estimate.
- **Timezones and DST:** deadlines and event times stored in UTC, entered and
  shown in the party's IANA zone; tests cover DST transitions.
- **Passkey loss** by both admins at once: recovery codes and CLI reset.
- **Update during a party:** the 3 AM window makes this unlikely; a
  `UPDATE_PAUSED` flag file in the deploy folder lets admins skip updates
  around an event.
- **Duplicate contacts** on import: matched by email; contacts without email
  are flagged in the preview.
- **Guest forwards their link:** the link is the guest's identity; admins can
  revoke and regenerate. Plus-one caps still apply.
- **Disk usage** of backups: 14 database and uploads backups plus 2 Memtly
  tarballs, each of which holds the whole photo library. The script logs each
  file's size and warns when free space in `BACKUP_DIR` drops below a
  threshold.
- **Short Memtly history:** with 2 copies, a photo deleted by mistake can be
  recovered only for about two nights.

---

## 13. Decisions and open questions

| # | Question | Decision |
|---|---|---|
| Q1 | Is an invite for one person or a household? | **Decided:** the admin chooses per invite, individual or household (§4.2 `invites`, `invite_members`). |
| Q2 | Must guests name their plus-ones? | **Decided:** the admin chooses per party: names required, optional, or count only (`parties.plus_one_names`). |
| Q3 | Hostname for Memtly. | **Decided:** its own hostname, `memtly.<domain>`, set by `MEMTLY_PUBLIC_URL`. |
| Q4 | Can the Memtly service account have MFA off, given that LAN devices can reach Memtly's login directly in published-ports mode? | **Decided:** yes. The owner trusts the home LAN; the tunnel-network mode (§8.2) will also be tested. |
| Q4b | Should nightly backups include Memtly's photos and data? | **Decided:** yes, as a separate nightly tarball, keeping only the 2 newest (`BACKUP_MEMTLY_KEEP`); database and uploads keep 14. |
| Q5 | How does the tunnel reach the app? Cloudflare Access on `/admin`? | **Decided:** the existing cloudflared on the host tunnels to published host ports (`APP_HOST_PORT`, `MEMTLY_HOST_PORT`) by default, with a tunnel-network override to be tested as an alternative; compose does not include cloudflared. Cloudflare Access on `/admin` stays an optional extra the owner can add in the dashboard. |
| Q6 | Is the repository private? | **Decided:** public, so the GHCR image is public and needs no pull token. |
| Q7 | Personal Gmail or Workspace? | **Decided:** personal; daily cap warning at 400 with overflow held for the next day. |
| Q8 | Are one-time recovery codes acceptable as the backup when a passkey is lost? | **Decided:** yes, 10 one-time codes per admin, regenerable at any time from the account page, plus the host-only CLI reset. |
| Q9 | Is a small amount of plain JavaScript acceptable for the reveal, passkeys and the "viewed" beacon? | **Decided:** yes, limited to those uses. |

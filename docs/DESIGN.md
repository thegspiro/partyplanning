# Party Planning Platform — Design

Status: **Draft for approval.** No application code exists yet. Nothing in this
document is built until it is approved. Items marked **[Open question]** need an
answer from the owner before the phase that depends on them starts. Library and
version choices are proposals; each is listed so it can be accepted or swapped.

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
          │   cloudflared    │  (existing Unraid container or compose service)
          └───┬──────────┬───┘
   party.example.com     photos.example.com   ← [Open question Q3]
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
| `app` container | TypeScript on Node.js 24 LTS | Guest pages, admin pages, JSON endpoints for beacons, background job runner (email queue, Memtly provisioning), CLI (migrate, create-admin, reset-passkeys). |
| `db` container | MySQL 8.4 LTS | All application data. |
| `memtly` container | Memtly.Community, version pinned by tag **and** digest | Photo galleries. |
| `cloudflared` | Cloudflare | Tunnel ingress. May already exist on the Unraid host. |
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
| Cookies, forms, uploads, static, rate limit | `@fastify/cookie`, `@fastify/formbody`, `@fastify/multipart`, `@fastify/static`, `@fastify/rate-limit` | Official plugins. |
| HTML templates | `eta` | Small, auto-escapes by default, no client runtime. |
| MySQL | `mysql2` (promise API, prepared statements) | No ORM; hand-written parameterized SQL in a repository layer. |
| Input validation | `zod` | One schema per route and per RSVP field type. |
| Password hashing | `@node-rs/argon2` (argon2id) | Current best practice; prebuilt binaries, no compiler in image. |
| Passkeys | `@simplewebauthn/server` | Maintained WebAuthn library. Browser side uses the native `navigator.credentials` API in a small vanilla script. |
| Email | `nodemailer` | Standard SMTP client. |
| QR codes | `qrcode` | SVG and PNG output. |
| CSV | `csv-parse`, `csv-stringify` | Streaming, handles quoting and BOMs. |
| Images | `sharp` | Re-encode and resize uploaded theme images, strip metadata. |
| Logging | `pino` | JSON logs to stdout. |
| Tests | `vitest`, `@playwright/test` | Unit and integration, end-to-end. |

### 2.3 Frontend approach

- Server-rendered HTML with one shared stylesheet for admin and one per theme
  template for guests.
- Pages work without JavaScript wherever possible (RSVP form, admin CRUD).
- Small vanilla JavaScript files (no framework, no build step beyond copying)
  are needed for three things only: the theme reveal animation (envelope
  opening, scratch-off canvas), the passkey ceremony (WebAuthn requires JS),
  and the "invite viewed" beacon. **[Open question Q9]** confirms this is
  acceptable.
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
| `APP_PORT` | no (default `3000`) | `3000` | Internal listen port. |
| `APP_TIMEZONE_DEFAULT` | no (default `America/New_York`) | | Default timezone for new parties. |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` | yes | `db`, `3306`, `party`, `party` | MySQL connection. |
| `DB_PASSWORD` / `DB_PASSWORD_FILE` | yes | | MySQL password. |
| `APP_SECRET_KEY` / `_FILE` | yes | 32+ random bytes, base64 | HMAC key for session and CSRF tokens. |
| `APP_ENCRYPTION_KEY` / `_FILE` | yes | 32 random bytes, base64 | AES-256-GCM key for stored secrets (invite tokens, Memtly gallery keys). |
| `SMTP_HOST`, `SMTP_PORT` | no (defaults `smtp.gmail.com`, `465`) | | Gmail SMTP. |
| `SMTP_USER` | yes | the Gmail address | |
| `SMTP_PASSWORD` / `_FILE` | yes | Gmail app password | |
| `MAIL_FROM` | yes | `"Our Parties" <user@gmail.com>` | Must match the Gmail account or a verified alias. |
| `MEMTLY_INTERNAL_URL` | no | `http://memtly:5000` | Where the app calls Memtly. Port confirmed against the pinned image. |
| `MEMTLY_PUBLIC_URL` | no | `https://photos.example.com` | Base for guest gallery links. |
| `MEMTLY_SERVICE_USER`, `MEMTLY_SERVICE_PASSWORD` / `_FILE` | no | | Memtly service account. Photo features are disabled if unset. |
| `TRUSTED_PROXY_CIDRS` | no | `172.18.0.0/16` | Only requests from these addresses may set the client IP via `CF-Connecting-IP` / `X-Forwarded-For`. |
| `UPLOAD_DIR` | no (default `/data/uploads`) | | Theme image storage inside the container. |
| `LOG_LEVEL` | no (default `info`) | | |

Host-side settings, read by the shell scripts from `/path/to/deploy/.env`:

| Variable | Example | Purpose |
|---|---|---|
| `BACKUP_DIR` | `/mnt/user/backups/party` | Backup destination, its own setting as requested. |
| `BACKUP_KEEP` | `14` | Nightly backups to keep. |
| `COMPOSE_FILE_PATH` | `/mnt/user/appdata/party/docker-compose.yml` | Which compose project to operate on. |
| `NOTIFY_ON_FAILURE` | `1` | Email admins when backup or update fails (uses the app CLI, so no extra mail setup). |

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
- `admin_recovery_codes` — `id, admin_id, code_hash, used_at`. **[Open question Q8]**
- `admin_sessions` — `id (random 32 bytes, stored as SHA-256), admin_id, stage ENUM('password_ok','full'), csrf_secret, created_at, last_seen_at, expires_at, ip_prefix, user_agent`.
- `login_attempts` — `id, email, ip_prefix, succeeded BOOL, created_at` (lockout and audit; pruned after 90 days).
- `audit_log` — `id, admin_id, action, entity_type, entity_id, details JSON, created_at`.

**Contacts**

- `contacts` — `id, first_name, last_name, display_name, email (unique when not null), notes TEXT, default_dietary TEXT, default_accessibility TEXT, archived_at, created_at, updated_at`.
- `tags` — `id, name (unique), color`.
- `contact_tags` — `contact_id, tag_id` (PK both).
- `contact_imports` — `id, admin_id, filename, row_count, created, updated, skipped, errors JSON, created_at` (CSV import history).

**Parties**

- `parties` — `id, slug (unique, for admin URLs only), title, description_md, starts_at, ends_at, timezone, venue_name, address, map_url_override, status ENUM('draft','active','ended'), rsvp_deadline_at NULL, rsvp_locked BOOL, allow_rsvp_edits BOOL, default_plus_ones TINYINT, guest_list_visibility ENUM('hidden','count_only','opted_in_names','all_attending_names'), theme_template VARCHAR, theme_settings JSON, ics_sequence INT, memtly_gallery_id, memtly_gallery_key_enc, memtly_status ENUM('disabled','pending','ready','failed'), memtly_error, created_by, created_at, updated_at, archived_at`.
  - "On/off" is `status`: `active` is on, `ended` is off and every guest URL
    for the party renders the "This event has ended" page. `draft` is not yet
    visible to guests.
- `party_admin_notes` — `id, party_id, admin_id, body TEXT, created_at, updated_at`. Notes to keep for future parties ("ran out of ice", "start music earlier"). Listed on a cross-party "Notes" page as well as on each party.

**RSVP form**

- `rsvp_fields` — `id, party_id, field_key, label, help_text, type ENUM('text','textarea','select','multiselect','checkbox','number','yes_no'), options JSON, required BOOL, scope ENUM('invite','each_attendee'), sort_order, is_builtin BOOL, created_at`.
  - New parties are seeded with built-in fields: **Food allergies / dietary
    needs** and **Accessibility needs**, both `scope = each_attendee`, so each
    plus-one gets their own answer. Built-ins can be relabelled, reordered, or
    hidden but not given a different meaning.
  - `scope = invite` is for one-answer-per-invite questions ("Will you need
    parking?").

**Invites, RSVPs and tracking**

- `invites` — `id, party_id, contact_id, token_hash (unique, SHA-256), token_enc (AES-GCM, so the link and QR can be shown again), plus_ones_override TINYINT NULL, personal_message, status ENUM('not_sent','sent','opened','responded'), created_at, revoked_at`. Unique `(party_id, contact_id)`.
  - Allowed plus-ones = `plus_ones_override` if set, else
    `parties.default_plus_ones`.
  - Household handling depends on **[Open question Q1]**.
- `rsvps` — `id, invite_id (unique), response ENUM('yes','no','maybe'), attendee_count, announce_attendance BOOL, message_to_host, first_submitted_at, updated_at, version INT`.
  - `version` gives optimistic locking so two tabs cannot silently overwrite
    each other.
- `rsvp_attendees` — `id, rsvp_id, is_primary BOOL, name, sort_order`. The primary attendee is the invited contact; others are plus-ones. **[Open question Q2]** decides if plus-one names are required.
- `rsvp_answers` — `id, rsvp_id, attendee_id NULL, field_id, value JSON`. `attendee_id` is set for `each_attendee` fields.
- `rsvp_history` — `id, rsvp_id, snapshot JSON, changed_at, changed_by ENUM('guest','admin'), admin_id NULL`. Every edit keeps the previous version so admins can see what changed.
- `invite_events` — `id, invite_id, email_message_id NULL, type ENUM('link_opened','invite_viewed','rsvp_submitted','rsvp_updated','email_opened','gallery_link_clicked'), occurred_at, user_agent (truncated to 255)`. No IP addresses are stored.
- `attendance` — `invite_id (PK), attended_count, checked_in_at, checked_in_by, notes`. Records who actually came, entered after the party or at the door.

**Email**

- `email_templates` — `id, party_id NULL (NULL = global default), kind ENUM('invite','update','reminder','thank_you','photos','custom'), subject, body_md, updated_at`.
- `email_messages` — `id, party_id, invite_id NULL, admin_recipient_id NULL, kind, to_address, subject, open_token_hash, status ENUM('queued','sending','sent','failed'), attempts, last_error, smtp_message_id, queued_at, sent_at`.
- `email_batches` — `id, party_id, kind, created_by, audience JSON, created_at` (one admin action such as "send update to all who said yes").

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
  called.

---

## 5. Pages and routes

All HTML routes are `GET` for pages and `POST` for form submissions (HTML forms
do not send `PUT`/`DELETE`). Every `POST` carries a CSRF token.

### 5.1 Guest routes (token is 22-character base64url, 128 bits of randomness)

| Route | Purpose |
|---|---|
| `GET /i/:token` | Entry from email link or QR. Records `link_opened`, sets a guest cookie bound to the invite, redirects to `/i/:token/invite`. Unknown or revoked token → generic 404 (no detail leaked). Party `ended` → "This event has ended". |
| `GET /i/:token/invite` | The themed reveal (envelope opening first). Ends on the party info page. |
| `POST /i/:token/viewed` | Beacon sent when the reveal finishes or is skipped. Records `invite_viewed` once per day per invite. |
| `GET /i/:token/party` | Party info: date and time in the party's timezone, venue, map link, "Add to calendar", host message, guest list (per visibility setting), photo gallery link when ready, RSVP status. |
| `GET /i/:token/rsvp` | RSVP form built from `rsvp_fields`, pre-filled when editing. Shows deadline. Read-only after deadline or lock. |
| `POST /i/:token/rsvp` | Validate and save; writes history; records `rsvp_submitted` or `rsvp_updated`; queues a confirmation email if enabled. |
| `GET /i/:token/calendar.ics` | iCalendar file (RFC 5545) with `TZID`, stable `UID` per party, `SEQUENCE` = `ics_sequence` so updates replace earlier copies. |
| `GET /i/:token/qr.svg` | The guest's own QR code (useful for door check-in). |
| `GET /i/:token/photos` | Records `gallery_link_clicked`, redirects to the Memtly gallery link. |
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
| Account | `GET /admin/account`, passkey enroll / rename / remove, change password, regenerate recovery codes |
| Admins | `GET /admin/admins`, `POST /admin/admins` (invite another admin; they set a password and enrol a passkey on first login), disable |
| Dashboard | `GET /admin` — upcoming parties, response counts, failed jobs |
| Contacts | list with search and tag filter, create, edit, archive, `GET/POST /admin/contacts/import` (upload → column mapping → preview → commit), `GET /admin/contacts/export.csv` |
| Tags | list, create, rename, delete (removes associations only) |
| Parties | list, create, edit details, `POST /admin/parties/:id/status` (draft / active / ended), duplicate a past party (copies settings, fields, theme, not guests) |
| Theme | `GET /admin/parties/:id/theme` (pick template, edit elements, upload images), `GET /admin/parties/:id/theme/preview` |
| RSVP form | `GET /admin/parties/:id/fields`, add / edit / reorder / hide fields |
| Guests | `GET /admin/parties/:id/guests` — invite contacts individually or by tag, per-invite plus-one override, revoke, show link, download QR (SVG/PNG), printable QR sheet |
| Tracking | `GET /admin/parties/:id/tracking` — per-guest timeline (sent, opened email, opened link, viewed, responded, edited) and funnel totals |
| Responses | `GET /admin/parties/:id/responses` — answers per attendee, dietary and accessibility summary, CSV export, admin edit of an RSVP (recorded in history) |
| Email | compose to an audience (all invited / not responded / yes / maybe / attended), preview, send, history and failures, edit templates |
| Follow-up | `GET /admin/parties/:id/attendance` (mark attended, or scan guest QR at the door), thank-you notes, send photo link, party notes |
| Photos | gallery status, "Retry provisioning", manual link entry fallback |
| Notes | `GET /admin/notes` — all party notes across parties, searchable |
| Audit | `GET /admin/audit` |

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
5. Lost passkey: one-time recovery codes **[Q8]**, plus the CLI command
   `reset-passkeys --email ...` run via `docker exec`, which only someone with
   host access can use.
6. Bootstrap: `docker exec -it party-app node dist/cli.js create-admin` prompts
   for email, name and password. No default credentials ever exist.
7. Sessions: cookie `__Host-party_admin`, `HttpOnly; Secure; SameSite=Lax;
   Path=/`, idle timeout 12 hours, absolute 30 days, server-side so logout and
   "sign out all sessions" are real.
8. Lockout: 5 failed passwords per email per 15 minutes, and per IP prefix,
   with exponential backoff. Responses are identical for unknown email and
   wrong password.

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

- Allowed attendees = 1 + allowed plus-ones. The form shows that many attendee
  slots; the server rejects more.
- Edits allowed until `rsvp_deadline_at` (in party timezone on display, UTC in
  storage) unless `rsvp_locked` is set, which closes RSVPs immediately.
  `allow_rsvp_edits = false` makes the first submission final.
- After the deadline the guest sees their answers read-only and a note to
  contact the host. Admins can still edit.
- Field values validated per type: text ≤ 500 chars, textarea ≤ 2000, select
  value must be one of the configured options, number within configured min/max.

### 6.5 Guest list visibility

| Setting | What guests see |
|---|---|
| `hidden` | Nothing. |
| `count_only` | "12 people are coming." |
| `opted_in_names` | Names of attendees whose invite chose "Show my name on the guest list" (checkbox shown on the RSVP form only in this mode). |
| `all_attending_names` | Names of everyone who said yes. Guests are told this on the RSVP form. |

Only names, never emails or answers, are ever shown to other guests.

### 6.6 Themes and templates

- A template is a folder in the repo, `templates/<key>/`, with
  `manifest.json`, `reveal.eta`, `theme.css`, `reveal.js` and default assets.
- `manifest.json` declares editable elements with types the admin UI renders
  generically: `color`, `image`, `text`, `font` (from a bundled list),
  `choice`. Example for the envelope:
  `envelopeColor`, `linerPattern` (image), `sealColor`, `sealInitials` (text,
  ≤ 3 chars), `cardBackground` (image), `headline`, `font`.
- `parties.theme_settings` holds the chosen values, validated against the
  manifest on save. Colors are validated as hex; text is escaped on output;
  values reach CSS only as custom properties set from validated hex, never as
  raw CSS.
- Images: PNG, JPEG or WebP, ≤ 10 MB, content-sniffed (not trusted by
  extension), re-encoded by `sharp` to WebP, resized to ≤ 2400 px, metadata
  stripped, stored under `UPLOAD_DIR/parties/<id>/` with random filenames.
- First template: **envelope** (envelope on a surface; tap or click opens the
  flap, card slides out, card becomes the party info page). The design keeps
  the door open for a second template such as **scratch-off** (canvas reveal
  over a custom image) without schema changes.

### 6.7 Email

- `nodemailer` over SMTPS to `smtp.gmail.com:465` with the app password.
- Every message has a plain-text part and an HTML part rendered from Markdown
  templates with variables (`{{guest_first_name}}`, `{{party_title}}`,
  `{{invite_link}}`, `{{rsvp_deadline}}`, ...). Variables are escaped.
- Sending goes through the `jobs` queue: throttled (default one message every
  2 seconds), retried with backoff on temporary SMTP errors (4xx), marked
  failed on permanent ones (5xx) and shown on the dashboard.
- Gmail limits: about 500 recipients per day on a personal account, more on
  Workspace. The UI warns before a batch would exceed a configurable daily cap.
  **[Open question Q7]**
- Open tracking: each message embeds `<img src="APP_BASE_URL/t/o/<token>.gif">`.
  This is best effort: many clients block images, and Apple Mail Privacy
  Protection and Gmail's image proxy preload images, which inflates opens. The
  tracking page labels opens as "probably opened".
- Bounces are not detectable over SMTP send alone; Gmail delivers bounce
  notices to its inbox. Out of scope for v1.

### 6.8 Photos (Memtly.Community)

Risk: Memtly has no supported API. The app has to drive its admin web UI the
way a browser does (cookie login, anti-forgery token scraped from the form,
then `POST /Account/AddGallery` or equivalent). Any Memtly release can break
this. The design contains that risk:

1. **Pinned version.** Compose pins `memtly/memtly:<tag>@sha256:<digest>`.
   Memtly upgrades are a deliberate PR, never automatic, and the nightly
   updater does not touch the Memtly image.
2. **One adapter.** All Memtly interaction lives in
   `src/integrations/memtly/`, behind an interface
   (`createGallery(name) → { identifier, key, url }`, `healthCheck()`).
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
   an MFA prompt, so this account must have MFA off. **[Open question Q4]**
   To compensate, the app talks to Memtly only over the internal Docker
   network, and Memtly's admin pages are blocked from the internet by a
   Cloudflare Access rule on their path, so the account cannot be used from
   outside.
7. **Guest access.** The gallery key is stored encrypted. Guests reach the
   gallery only through `/i/:token/photos`, which redirects to the Memtly link
   with identifier and key, so the key is never shown in emails as plain text
   and clicks are tracked. Exact URL format is confirmed against the pinned
   version by the contract tests.

### 6.9 Follow-up

- **Attendance:** mark attended per invite (with count), either after the
  party or live at the door by scanning the guest's QR on an admin phone
  (`/admin/parties/:id/checkin`, which reads the token and marks attended).
- **Thank-you notes:** a `thank_you` email template per party, sent to
  attended guests (or a hand-picked subset), each personalisable before
  sending. Tracked like any email.
- **Photo sharing:** a `photos` email that links to `/i/:token/photos`.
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
| CSRF | Synchronizer token (HMAC of session secret) in every form, checked on every `POST`, plus `Origin` header must equal `APP_BASE_URL`. Guest forms bind the token to the invite cookie. `SameSite=Lax` cookies as a further layer. |
| Rate limiting | Login: 5 / 15 min per email and per IP prefix. Guest token routes: 60 / min per IP. RSVP submit: 10 / min per invite. Pixel and beacon: 120 / min per IP. Invalid-token lookups count toward a stricter limit to slow token guessing (128-bit tokens make guessing impractical anyway). |
| Client IP | Taken from `CF-Connecting-IP` only when the TCP peer is in `TRUSTED_PROXY_CIDRS`; otherwise the socket address. |
| Secrets | Environment variables or `*_FILE`; never in the repo, image, logs or database in plain text. `.env.example` lists names only. |
| Stored secrets | Invite tokens and Memtly gallery keys AES-256-GCM encrypted with `APP_ENCRYPTION_KEY`. Key rotation via CLI `rotate-encryption-key` that re-encrypts rows. |
| Headers | HSTS (via Cloudflare and app), `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` (keeps tokens out of third-party referrers, including map links), `Permissions-Policy` minimal. |
| Uploads | Size limits, content sniffing, re-encode, random names, served with correct `Content-Type` and `Content-Disposition` where relevant, never executed. |
| Deserialization | Only `JSON.parse` on validated input; no YAML, no `eval`, no template compilation from user input. |
| Shell scripts | `set -eu`, all variables quoted, no `eval`, inputs (paths, tags) validated against allow-list patterns, `umask 077` for backups. |
| Container | Runs as non-root user, read-only root filesystem with writable `/data` and `/tmp`, no Docker socket mounted into any container. |
| Admin surface | Optional extra layer: a Cloudflare Access policy on `/admin*`. **[Open question Q5]** |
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
  `:sha-<short>`. **[Open question Q6]** covers registry auth if the repo is
  private.

### 8.2 docker-compose (shape, values illustrative)

```yaml
services:
  app:
    image: ghcr.io/thegspiro/partyplanning:main
    env_file: .env
    depends_on:
      db: { condition: service_healthy }
    volumes:
      - app-data:/data
    networks: [internal, tunnel]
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
    volumes:
      - memtly-data:/app/data   # path confirmed against pinned image
    networks: [internal, tunnel]
    restart: unless-stopped

  # cloudflared only if not already running on the host [Q5]

networks:
  internal: { internal: true }
  tunnel: {}

volumes: { app-data: {}, db-data: {}, memtly-data: {} }
```

- No ports are published to the host by default. cloudflared reaches `app` and
  `memtly` over the `tunnel` network. MySQL is only on the `internal` network.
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
3. Verifies the gzip and that the dump ends with mysqldump's completion
   marker.
4. Keeps the newest `BACKUP_KEEP` (14) sets, deletes older ones. Deletion only
   matches files with this script's own naming pattern inside `BACKUP_DIR`.
5. Failure: exits non-zero, logs, and emails admins if `NOTIFY_ON_FAILURE=1`.
   The update step does not run if the backup failed.

`scripts/restore.sh <backup file>` restores a chosen backup after an explicit
confirmation prompt. It is never run automatically except in the migration
failure case below. Memtly data backup is **[Open question Q4]**.

### 9.3 Update (`scripts/update.sh`)

1. Record the running image digest and tag it locally as
   `partyplanning:previous`.
2. `docker compose pull app`. If the digest is unchanged, stop: nothing to do.
3. Stop `app` (a few seconds of downtime at 3 AM; guests see Cloudflare's
   error page briefly). Because the app is stopped, no data is written between
   the backup and the migration.
4. Run `docker compose run --rm app node dist/cli.js migrate` with the **new**
   image.
   - **Migration fails:** restore the backup taken minutes earlier (safe,
     because nothing wrote since), start the previous image, email admins.
5. Start `app` with the new image and poll `/readyz` for up to 90 seconds.
   - **Health check fails:** start `partyplanning:previous` again. The schema
     stays migrated, which the expand/contract rule (§4.3) guarantees the
     previous release can run on. Email admins.
6. Log the outcome to `BACKUP_DIR/update.log`, and prune dangling images
   except `previous`.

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
- Separate workflow (manual or on Memtly pin change): Memtly contract tests.

---

## 10. Testing approach

| Layer | What | How |
|---|---|---|
| Unit | Validation schemas, plus-one and deadline rules, visibility rules, token handling, `.ics` output, CSV parsing and formula escaping, theme manifest validation, email rendering | Vitest, no I/O. |
| Integration | Repository layer and transactions, migration runner (fresh DB, re-run is a no-op, checksum mismatch refused, each `down` script reverses its `up`), job queue locking, RSVP optimistic locking, CSV import end to end | Vitest against a real MySQL 8.4 container (compose test profile in CI and locally). |
| HTTP | Every route: auth required, CSRF rejected without token, rate limits trigger, wrong-party token isolation, ended party behaviour, security headers present | Fastify `inject` with a test DB. |
| Email | Messages queued, rendered and delivered | Mailpit container as SMTP sink in tests. |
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
| 0 | Repo scaffolding: TypeScript config, lint, Vitest, Dockerfile, compose, migration runner, `/healthz` `/readyz`, CI that builds and pushes the image. | Q6 |
| 1 | Admin auth: create-admin CLI, password login, passkey enrolment and login, recovery, sessions, CSRF, rate limiting, audit log, admin management. Plus `backup.sh`, `update.sh`, `rollback.sh`, `restore.sh`, nightly cron docs for Unraid. | Q5, Q8 |
| 2 | Contacts, tags, CSV import and export, contact notes. | |
| 3 | Parties: CRUD, draft/active/ended, ended page, party info page, `.ics`, map link, duplicate party, party notes. | |
| 4 | Invites and RSVP: tokens, links, QR codes and print sheet, RSVP form with custom fields, plus-ones, deadline and lock, edits and history, guest list visibility, tracking of link opened and RSVP. | Q1, Q2 |
| 5 | Themes: template system, admin theme editor, image uploads, envelope template, `invite_viewed` beacon. | Q9 |
| 6 | Email: SMTP, templates, queue, batches by audience, open pixel, tracking page, failure notifications. | Q7 |
| 7 | Memtly: pinned container, adapter, contract tests, auto-provisioning job, retry and manual fallback, guest photo link. | Q3, Q4 |
| 8 | Follow-up: attendance and door check-in, thank-you emails, photo emails, cross-party notes page. | |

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
- **Disk usage** of backups: 14 sets plus upload tarballs; the script logs the
  size of each set.

---

## 13. Open questions

| # | Question | Proposed default if no preference |
|---|---|---|
| Q1 | Is an invite for one person or a household (for example a couple sharing one link, each with their own RSVP answers)? | One invite per contact, with an optional "household" grouping so a couple can share one link and one RSVP that names both. |
| Q2 | Must guests give names for their plus-ones, or just a count? | Names optional, count required; dietary and accessibility asked per attendee either way. |
| Q3 | Memtly needs its own public hostname through the tunnel (it is unlikely to work under a sub-path of the party hostname). Is a second hostname such as `photos.example.com` acceptable? | Yes, a second hostname set by `MEMTLY_PUBLIC_URL`. |
| Q4 | Is it acceptable for the Memtly service account to have MFA turned off, protected instead by a long random password and a Cloudflare Access rule on Memtly's admin pages? Should the nightly backup also include Memtly's photos and data? | Yes to both, with the photo backup as a separate tarball. |
| Q5 | Is cloudflared already running on the Unraid server, or should the compose file include it? Do you want Cloudflare Access in front of `/admin` as an extra layer? | Use the existing tunnel; Access on `/admin` recommended but optional. |
| Q6 | Is the GitHub repository private? If so, the Unraid host needs a read-only GHCR token to pull the image. | Make the image package private and use a fine-grained read-only token stored on the host. |
| Q7 | Is the sending Gmail account a personal account or Google Workspace? | Personal; daily cap warning at 400. |
| Q8 | Are one-time recovery codes acceptable as the backup when a passkey is lost? | Yes, 10 codes per admin, plus the host-only CLI reset. |
| Q9 | Is a small amount of plain JavaScript (no framework) acceptable for the envelope animation, scratch-off, passkey login and the "viewed" beacon? These cannot be done in HTML and CSS alone. | Yes, limited to those uses. |

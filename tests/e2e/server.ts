import { mkdtempSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { createAdmin } from '../../src/admin/admins.ts';
import { hashPassword } from '../../src/admin/passwords.ts';
import { signInOptions } from '../../src/admin/sign-in.ts';
import { buildApp } from '../../src/app.ts';
import { contactPages } from '../../src/contacts/contact-pages.ts';
import { tagPages } from '../../src/contacts/tag-pages.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { automaticEmailPages } from '../../src/email/automatic-pages.ts';
import { datePages } from '../../src/dates/admin-pages.ts';
import { emailStatusPage, partyEmailPages } from '../../src/email/admin-pages.ts';
import { smtpMailer } from '../../src/email/mailer.ts';
import { emailProblems } from '../../src/email/messages.ts';
import { createOutbox } from '../../src/email/outbox.ts';
import { emailSender } from '../../src/email/sender.ts';
import { emailTracking } from '../../src/email/tracking.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { addressPages } from '../../src/invites/address-pages.ts';
import { invitePages } from '../../src/invites/admin-pages.ts';
import { linkPages } from '../../src/invites/link-pages.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { fieldPages } from '../../src/rsvp/field-pages.ts';
import { foodPages } from '../../src/rsvp/food-pages.ts';
import { responsePages } from '../../src/rsvp/response-pages.ts';
import { attendancePages } from '../../src/follow-up/attendance-pages.ts';
import { checkInPages } from '../../src/follow-up/checkin-pages.ts';
import { thankYouPages } from '../../src/follow-up/thank-you-pages.ts';
import { partyPages } from '../../src/parties/admin-pages.ts';
import { notesPage } from '../../src/parties/notes-page.ts';
import { activityPage } from '../../src/admin/activity-page.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { themePages } from '../../src/themes/theme-pages.ts';
import { photoPages } from '../../src/photos/admin-pages.ts';
import { photoGalleries } from '../../src/photos/galleries.ts';
import { createJobRunner } from '../../src/jobs/runner.ts';
import { startMailCatcher } from '../support/mail-catcher.ts';
import { createTestDatabase } from '../integration/database.ts';
import {
  ADMIN,
  CALLER,
  TEXTER,
  DECORATOR,
  DESIGNER,
  GREETER,
  HOST,
  INVITER,
  PLANNER,
  SENDER,
  THANKER,
  WRITER,
  RESET_EMAIL_FILE,
} from './admin.ts';

// Serves the real app on a new database, which is dropped when Playwright stops it.
const uploadDir = mkdtempSync(join(tmpdir(), 'party-uploads-'));
const port = Number(process.argv[2]);
const database = await createTestDatabase();
const connection = await mysql.createConnection(connectionOptions(database.config));
await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
for (const { email, name, password } of [
  ADMIN,
  CALLER,
  TEXTER,
  INVITER,
  SENDER,
  THANKER,
  WRITER,
  DESIGNER,
  GREETER,
  DECORATOR,
  PLANNER,
  HOST,
]) {
  await createAdmin(connection, {
    email,
    displayName: name,
    passwordHash: await hashPassword(password),
  });
}
await connection.end();

const pool = createPool(database.config);
const secrets = createSecretBox(Buffer.alloc(32, 2));
const site = {
  pool,
  baseUrl: new URL(`http://localhost:${port}`),
  secretKey: Buffer.alloc(32, 1),
  trustedProxies: [],
  uploadDir,
};
const links = inviteLinks(site.baseUrl, secrets);
const photos = photoGalleries({
  publicUrl: new URL('https://memtly.example.com'),
  secrets,
  memtly: null,
});
const catcher = await startMailCatcher();
const mailer = smtpMailer(catcher.config, { encrypted: false });
const email = {
  pool,
  outbox: createOutbox({ secrets, enabled: true }),
  from: catcher.config.from,
  dailyLimit: 400,
  photos,
};
const app = buildApp({
  logger: { level: 'warn' },
  checkReadiness: () => Promise.resolve({ ready: true }),
  ...signInOptions({
    ...site,
    pages: [
      partyPages(pool, 'America/New_York', photos),
      photoPages(pool, photos),
      invitePages(pool, links),
      linkPages(pool, links, photos),
      fieldPages(pool),
      datePages(pool),
      foodPages(pool),
      themePages(pool, uploadDir),
      responsePages(pool),
      addressPages(pool),
      partyEmailPages(email),
      automaticEmailPages(email),
      attendancePages(pool),
      checkInPages(pool),
      thankYouPages(pool, email.outbox, links, photos),
      contactPages(pool),
      tagPages(pool),
      emailStatusPage(email),
      notesPage(pool),
      activityPage(pool, 'America/New_York'),
    ],
    emailProblems: () => emailProblems(pool),
    // The test reads the reset link from here instead of from a mailbox.
    adminEmail: {
      enabled: true,
      queueToAdmin: (_connection, { bodyMd }) => writeFile(RESET_EMAIL_FILE, bodyMd),
    },
  }),
  inviteGuestPages: inviteGuestPages({ ...site, outbox: email.outbox, photos }),
  emailTracking: emailTracking(pool, []),
});
const { guestJobs, adminJobs } = emailSender({
  ...site,
  mailer,
  links,
  photos,
  secrets,
  dailyLimit: email.dailyLimit,
  logger: app.log,
  spacingMs: 0,
});
const jobs = createJobRunner({
  pool,
  handlers: { ...guestJobs, ...adminJobs },
  logger: app.log,
  pollMs: 200,
});
process.once('SIGTERM', () => {
  void app
    .close()
    .then(() => jobs.stop())
    .then(() => {
      mailer.close();
      return catcher.close();
    })
    .then(() => pool.end())
    .then(() => database.drop());
});
await app.listen({ host: 'localhost', port });
jobs.start();

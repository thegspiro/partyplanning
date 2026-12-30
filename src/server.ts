import { pino } from 'pino';
import { signInOptions } from './admin/sign-in.ts';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { contactPages } from './contacts/contact-pages.ts';
import { tagPages } from './contacts/tag-pages.ts';
import { createSecretBox } from './crypto/secret-box.ts';
import { recordAudit } from './admin/audit.ts';
import { automaticEmailPages } from './email/automatic-pages.ts';
import { emailStatusPage, partyEmailPages } from './email/admin-pages.ts';
import { smtpMailer } from './email/mailer.ts';
import { emailProblems } from './email/messages.ts';
import { createOutbox } from './email/outbox.ts';
import { sendReminders } from './email/reminders.ts';
import { sendReplyAlerts } from './email/reply-alerts.ts';
import { sendScheduled } from './email/scheduled-sending.ts';
import { emailSender } from './email/sender.ts';
import { emailTracking } from './email/tracking.ts';
import { datePages } from './dates/admin-pages.ts';
import { createPool } from './db/connection.ts';
import { loadMigrations } from './db/migration-files.ts';
import { logSerializers } from './http/logging.ts';
import { addressPages } from './invites/address-pages.ts';
import { invitePages } from './invites/admin-pages.ts';
import { linkPages } from './invites/link-pages.ts';
import { inviteGuestPages } from './invites/guest-pages.ts';
import { inviteLinks } from './invites/token.ts';
import { fieldPages } from './rsvp/field-pages.ts';
import { foodPages } from './rsvp/food-pages.ts';
import { responsePages } from './rsvp/response-pages.ts';
import { attendancePages } from './follow-up/attendance-pages.ts';
import { checkInPages } from './follow-up/checkin-pages.ts';
import { thankYouPages } from './follow-up/thank-you-pages.ts';
import { memtlyClient } from './integrations/memtly/client.ts';
import { createJobRunner } from './jobs/runner.ts';
import { createTicker } from './jobs/ticker.ts';
import { partyPages } from './parties/admin-pages.ts';
import { notesPage } from './parties/notes-page.ts';
import { activityPage } from './admin/activity-page.ts';
import { MIGRATIONS_DIR } from './paths.ts';
import { photoPages } from './photos/admin-pages.ts';
import { photoGalleries } from './photos/galleries.ts';
import { themePages } from './themes/theme-pages.ts';
import { databaseReadiness } from './readiness.ts';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const migrations = await loadMigrations(MIGRATIONS_DIR);
  const pool = createPool(config.db);
  const secrets = createSecretBox(config.encryptionKey);
  const photos =
    config.memtly &&
    photoGalleries({
      publicUrl: config.memtly.publicUrl,
      secrets,
      memtly: config.memtly.service && memtlyClient(config.memtly.service),
    });
  const links = inviteLinks(config.baseUrl, secrets);
  const outbox = createOutbox({ secrets, enabled: config.email !== null });
  const emailOptions = {
    pool,
    outbox,
    from: config.email?.from ?? null,
    dailyLimit: config.email?.dailyLimit ?? 0,
    photos,
  };
  const app = buildApp({
    logger: { level: config.logLevel, serializers: logSerializers },
    checkReadiness: databaseReadiness(pool, migrations, (err) => {
      app.log.error({ err }, 'database readiness check failed');
    }),
    ...signInOptions({
      pool,
      baseUrl: config.baseUrl,
      secretKey: config.secretKey,
      trustedProxies: config.trustedProxies,
      adminEmail: outbox,
      pages: [
        partyPages(pool, config.defaultTimezone, photos ?? undefined),
        ...(photos ? [photoPages(pool, photos)] : []),
        invitePages(pool, links),
        linkPages(pool, links, photos),
        fieldPages(pool),
        datePages(pool),
        foodPages(pool),
        themePages(pool, config.uploadDir),
        responsePages(pool),
        partyEmailPages(emailOptions),
        automaticEmailPages(emailOptions),
        attendancePages(pool),
        checkInPages(pool),
        thankYouPages(pool, outbox, links, photos),
        addressPages(pool),
        contactPages(pool),
        tagPages(pool),
        emailStatusPage(emailOptions),
        notesPage(pool),
        activityPage(pool, config.defaultTimezone),
      ],
      emailProblems: () => emailProblems(pool),
      ...(photos && { failedGalleries: () => photos.listFailed(pool) }),
    }),
    inviteGuestPages: inviteGuestPages({
      pool,
      baseUrl: config.baseUrl,
      secretKey: config.secretKey,
      trustedProxies: config.trustedProxies,
      uploadDir: config.uploadDir,
      outbox,
      photos,
    }),
    emailTracking: emailTracking(pool, config.trustedProxies),
  });
  const mailer = config.email && smtpMailer(config.email);
  const sender =
    mailer &&
    emailSender({
      pool,
      mailer,
      links,
      photos,
      secrets,
      baseUrl: config.baseUrl,
      secretKey: config.secretKey,
      dailyLimit: emailOptions.dailyLimit,
      logger: app.log,
    });
  const runners = [
    { ...photos?.jobs(pool), ...sender?.adminJobs },
    // On its own, because it waits between emails.
    { ...sender?.guestJobs },
  ].map((handlers) => createJobRunner({ pool, handlers, logger: app.log }));
  const automatic = { pool, outbox, recordAudit, baseUrl: config.baseUrl, logger: app.log };
  const ticker =
    sender &&
    createTicker({
      tasks: {
        'scheduled emails': (now) => sendScheduled(automatic, now),
        reminders: (now) => sendReminders(automatic, now),
        'reply alerts': (now) => sendReplyAlerts(automatic, now),
      },
      logger: app.log,
    });
  app.addHook('onClose', async () => {
    await Promise.all([ticker?.stop(), ...runners.map((runner) => runner.stop())]);
    mailer?.close();
    await pool.end();
  });

  let stopping = false;
  const stop = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    app.close().catch((err: unknown) => {
      app.log.error({ err }, 'shutdown failed');
      process.exitCode = 1;
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  await app.listen({ host: '0.0.0.0', port: config.port });
  sender?.recover().catch((err: unknown) => {
    app.log.error({ err }, 'could not check for interrupted emails yet');
  });
  for (const runner of runners) runner.start();
  ticker?.start();
}

main().catch((err: unknown) => {
  pino().fatal({ err }, 'startup failed');
  process.exitCode = 1;
});

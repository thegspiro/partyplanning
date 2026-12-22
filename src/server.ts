import { pino } from 'pino';
import { signInOptions } from './admin/sign-in.ts';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { contactPages } from './contacts/contact-pages.ts';
import { tagPages } from './contacts/tag-pages.ts';
import { createSecretBox } from './crypto/secret-box.ts';
import { createPool } from './db/connection.ts';
import { loadMigrations } from './db/migration-files.ts';
import { logSerializers } from './http/logging.ts';
import { invitePages } from './invites/admin-pages.ts';
import { inviteGuestPages } from './invites/guest-pages.ts';
import { inviteLinks } from './invites/token.ts';
import { fieldPages } from './rsvp/field-pages.ts';
import { foodPages } from './rsvp/food-pages.ts';
import { responsePages } from './rsvp/response-pages.ts';
import { attendancePages } from './follow-up/attendance-pages.ts';
import { memtlyClient } from './integrations/memtly/client.ts';
import { createJobRunner } from './jobs/runner.ts';
import { partyPages } from './parties/admin-pages.ts';
import { MIGRATIONS_DIR } from './paths.ts';
import { photoPages } from './photos/admin-pages.ts';
import { photoGalleries } from './photos/galleries.ts';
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
      pages: [
        partyPages(pool, config.defaultTimezone, photos ?? undefined),
        ...(photos ? [photoPages(pool, photos)] : []),
        invitePages(pool, inviteLinks(config.baseUrl, secrets)),
        fieldPages(pool),
        foodPages(pool),
        responsePages(pool),
        attendancePages(pool),
        contactPages(pool),
        tagPages(pool),
      ],
      ...(photos && { failedGalleries: () => photos.listFailed(pool) }),
    }),
    inviteGuestPages: inviteGuestPages({
      pool,
      baseUrl: config.baseUrl,
      secretKey: config.secretKey,
      trustedProxies: config.trustedProxies,
    }),
  });
  const jobs = createJobRunner({ pool, handlers: photos?.jobs(pool) ?? {}, logger: app.log });
  app.addHook('onClose', async () => {
    await jobs.stop();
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
  jobs.start();
}

main().catch((err: unknown) => {
  pino().fatal({ err }, 'startup failed');
  process.exitCode = 1;
});

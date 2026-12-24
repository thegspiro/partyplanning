import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql from 'mysql2/promise';
import { createAdmin } from '../../src/admin/admins.ts';
import { hashPassword } from '../../src/admin/passwords.ts';
import { signInOptions } from '../../src/admin/sign-in.ts';
import { buildApp } from '../../src/app.ts';
import { contactPages } from '../../src/contacts/contact-pages.ts';
import { tagPages } from '../../src/contacts/tag-pages.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { addressPages } from '../../src/invites/address-pages.ts';
import { invitePages } from '../../src/invites/admin-pages.ts';
import { inviteGuestPages } from '../../src/invites/guest-pages.ts';
import { inviteLinks } from '../../src/invites/token.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { fieldPages } from '../../src/rsvp/field-pages.ts';
import { foodPages } from '../../src/rsvp/food-pages.ts';
import { responsePages } from '../../src/rsvp/response-pages.ts';
import { partyPages } from '../../src/parties/admin-pages.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { themePages } from '../../src/themes/theme-pages.ts';
import { createTestDatabase } from '../integration/database.ts';
import { ADMIN, DESIGNER, INVITER } from './admin.ts';

// Serves the real app on a new database, which is dropped when Playwright stops it.
const uploadDir = mkdtempSync(join(tmpdir(), 'party-uploads-'));
const port = Number(process.argv[2]);
const database = await createTestDatabase();
const connection = await mysql.createConnection(connectionOptions(database.config));
await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
for (const { email, name, password } of [ADMIN, INVITER, DESIGNER]) {
  await createAdmin(connection, {
    email,
    displayName: name,
    passwordHash: await hashPassword(password),
  });
}
await connection.end();

const pool = createPool(database.config);
const site = {
  pool,
  baseUrl: new URL(`http://localhost:${port}`),
  secretKey: Buffer.alloc(32, 1),
  trustedProxies: [],
  uploadDir,
};
const links = inviteLinks(site.baseUrl, createSecretBox(Buffer.alloc(32, 2)));
const app = buildApp({
  logger: { level: 'warn' },
  checkReadiness: () => Promise.resolve({ ready: true }),
  ...signInOptions({
    ...site,
    pages: [
      partyPages(pool, 'America/New_York'),
      invitePages(pool, links),
      fieldPages(pool),
      foodPages(pool),
      themePages(pool, uploadDir),
      responsePages(pool),
      addressPages(pool),
      contactPages(pool),
      tagPages(pool),
    ],
  }),
  inviteGuestPages: inviteGuestPages(site),
});
process.once('SIGTERM', () => {
  void app
    .close()
    .then(() => pool.end())
    .then(() => database.drop());
});
await app.listen({ host: 'localhost', port });

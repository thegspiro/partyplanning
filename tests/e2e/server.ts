import mysql from 'mysql2/promise';
import { createAdmin } from '../../src/admin/admins.ts';
import { hashPassword } from '../../src/admin/passwords.ts';
import { signInOptions } from '../../src/admin/sign-in.ts';
import { buildApp } from '../../src/app.ts';
import { contactPages } from '../../src/contacts/contact-pages.ts';
import { tagPages } from '../../src/contacts/tag-pages.ts';
import { createSecretBox } from '../../src/crypto/secret-box.ts';
import { connectionOptions, createPool } from '../../src/db/connection.ts';
import { loadMigrations } from '../../src/db/migration-files.ts';
import { migrate } from '../../src/db/migrator.ts';
import { partyPages } from '../../src/parties/admin-pages.ts';
import { MIGRATIONS_DIR } from '../../src/paths.ts';
import { photoPages } from '../../src/photos/admin-pages.ts';
import { photoGalleries } from '../../src/photos/galleries.ts';
import { createTestDatabase } from '../integration/database.ts';
import { ADMIN } from './admin.ts';

// Serves the real app on a new database, which is dropped when Playwright stops it.
const port = Number(process.argv[2]);
const database = await createTestDatabase();
const connection = await mysql.createConnection(connectionOptions(database.config));
await migrate(connection, await loadMigrations(MIGRATIONS_DIR));
await createAdmin(connection, {
  email: ADMIN.email,
  displayName: ADMIN.name,
  passwordHash: await hashPassword(ADMIN.password),
});
await connection.end();

const pool = createPool(database.config);
const photos = photoGalleries({
  publicUrl: new URL('https://memtly.example.com'),
  secrets: createSecretBox(Buffer.alloc(32, 2)),
  memtly: null,
});
const app = buildApp({
  logger: { level: 'warn' },
  checkReadiness: () => Promise.resolve({ ready: true }),
  ...signInOptions({
    pool,
    baseUrl: new URL(`http://localhost:${port}`),
    secretKey: Buffer.alloc(32, 1),
    trustedProxies: [],
    pages: [
      partyPages(pool, 'America/New_York', photos),
      photoPages(pool, photos),
      contactPages(pool),
      tagPages(pool),
    ],
  }),
});
process.once('SIGTERM', () => {
  void app
    .close()
    .then(() => pool.end())
    .then(() => database.drop());
});
await app.listen({ host: 'localhost', port });

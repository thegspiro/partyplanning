import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { cleanLine } from '../http/forms.ts';
import { createAdmin, normalizeEmail, setPassword } from './admins.ts';
import { recordAudit } from './audit.ts';
import { hashPassword, passwordProblem } from './passwords.ts';
import { deleteSessionsOf } from './sessions.ts';

/** Asks questions on the terminal. Hidden answers are not echoed. */
function terminal() {
  let hidden = false;
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  const lines = createInterface({
    input: process.stdin,
    output,
    terminal: process.stdin.isTTY,
  });
  const answers = lines[Symbol.asyncIterator]();
  return {
    ask: async (question: string, options: { hide: boolean } = { hide: false }) => {
      process.stdout.write(question);
      hidden = options.hide;
      const answer = await answers.next();
      hidden = false;
      if (options.hide) process.stdout.write('\n');
      if (answer.done) throw new Error('Cancelled; nothing was changed.');
      return answer.value;
    },
    close: () => {
      lines.close();
    },
  };
}

async function askNewPassword(ask: ReturnType<typeof terminal>['ask']): Promise<string> {
  const password = await ask('Password (not shown): ', { hide: true });
  const problem = passwordProblem(password);
  if (problem !== null) throw new Error(problem);
  if (password !== (await ask('Password again: ', { hide: true }))) {
    throw new Error('The two passwords are different.');
  }
  return password;
}

/** Locks the admin until the transaction ends. */
async function lockAdminByEmail(connection: Connection, email: string): Promise<number> {
  const [rows] = await connection.execute<RowDataPacket[]>(
    'SELECT id FROM admins WHERE email = ? FOR UPDATE',
    [normalizeEmail(email)],
  );
  const adminId = rows[0]?.['id'] as number | undefined;
  if (adminId === undefined) throw new Error('There is no admin with this email.');
  return adminId;
}

export async function createAdminCommand(connection: Connection): Promise<string> {
  const { ask, close } = terminal();
  try {
    const email = normalizeEmail(await ask('Email: '));
    if (!z.email().max(254).safeParse(email).success)
      throw new Error('That is not an email address.');
    const displayName = cleanLine(await ask('Name: '));
    if (displayName === '' || displayName.length > 100) {
      throw new Error('The name must have 1 to 100 characters.');
    }
    const password = await askNewPassword(ask);
    await createAdmin(connection, {
      email,
      displayName,
      passwordHash: await hashPassword(password),
    });
    return `Created ${email}. Sign in at /admin to add a passkey.`;
  } finally {
    close();
  }
}

/** For an admin who lost every passkey and recovery code. The password stays the same. */
export async function resetPasskeysCommand(connection: Connection, email: string): Promise<string> {
  await connection.beginTransaction();
  const adminId = await lockAdminByEmail(connection, email);
  await deleteSessionsOf(connection, adminId);
  await connection.execute('DELETE FROM admin_passkeys WHERE admin_id = ?', [adminId]);
  await connection.execute('DELETE FROM admin_recovery_codes WHERE admin_id = ?', [adminId]);
  await connection.execute(
    'UPDATE admins SET must_enroll_passkey = TRUE, updated_at = UTC_TIMESTAMP(3) WHERE id = ?',
    [adminId],
  );
  await recordAudit(connection, {
    adminId,
    action: 'passkey.reset',
    entityType: 'admin',
    entityId: adminId,
    details: { via: 'command line' },
  });
  await connection.commit();
  return 'Passkeys and recovery codes removed. The next sign-in sets up a new passkey.';
}

/** For an admin who forgot their password and cannot get the email. Passkeys stay the same. */
export async function resetPasswordCommand(connection: Connection, email: string): Promise<string> {
  const { ask, close } = terminal();
  try {
    const passwordHash = await hashPassword(await askNewPassword(ask));
    await connection.beginTransaction();
    const adminId = await lockAdminByEmail(connection, email);
    await setPassword(connection, adminId, passwordHash);
    await deleteSessionsOf(connection, adminId);
    await recordAudit(connection, {
      adminId,
      action: 'password.reset',
      entityType: 'admin',
      entityId: adminId,
      details: { via: 'command line' },
    });
    await connection.commit();
    return 'Password changed. Signing in still needs a passkey or a recovery code.';
  } finally {
    close();
  }
}

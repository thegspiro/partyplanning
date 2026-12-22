import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ADMIN = {
  email: 'gabriel@example.com',
  name: 'Gabriel',
  password: 'correct horse battery',
};

/** Where the test server puts the newest email to an admin. */
export const RESET_EMAIL_FILE = join(tmpdir(), 'partyplanning-e2e-reset-email.txt');

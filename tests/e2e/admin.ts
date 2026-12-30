import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ADMIN = {
  email: 'gabriel@example.com',
  name: 'Gabriel',
  password: 'correct horse battery',
};

/** More admins, so that each test file signs in for the first time. */
export const INVITER = {
  email: 'inviter@example.com',
  name: 'Inviter',
  password: 'another horse battery',
};

/** For the email test, because each test sets up its own passkey. */
export const SENDER = {
  email: 'sender@example.com',
  name: 'Sam Sender',
  password: 'a third long passphrase',
};

/** For the whole party test. */
export const HOST = {
  email: 'host@example.com',
  name: 'Hana Host',
  password: 'a seventh long passphrase',
};

/** For the date poll test. */
export const PLANNER = {
  email: 'planner@example.com',
  name: 'Pat Planner',
  password: 'a sixth long passphrase',
};

/** For the test on a phone. */
export const CALLER = {
  email: 'caller@example.com',
  name: 'Cal Caller',
  password: 'an eighth long passphrase',
};

/** For the test of long forms on a phone. */
export const TEXTER = {
  email: 'texter@example.com',
  name: 'Tess Texter',
  password: 'a ninth long passphrase',
};

/** For the test of forms and the next step of a party. */
export const WRITER = {
  email: 'writer@example.com',
  name: 'Wren Writer',
  password: 'a tenth long passphrase',
};

/** For the test of letting guests in at the door. */
export const GREETER = {
  email: 'greeter@example.com',
  name: 'Gia Greeter',
  password: 'an eleventh long passphrase',
};

export const THANKER = {
  email: 'thanker@example.com',
  name: 'Thanker',
  password: 'a fourth horse battery',
};

export const DECORATOR = {
  email: 'decorator@example.com',
  name: 'Decorator',
  password: 'yet one more horse battery',
};

export const DESIGNER = {
  email: 'designer@example.com',
  name: 'Designer',
  password: 'one more horse battery',
};

/** Where the test server puts the newest email to an admin. */
export const RESET_EMAIL_FILE = join(tmpdir(), 'partyplanning-e2e-reset-email.txt');

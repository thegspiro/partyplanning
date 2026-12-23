export const ADMIN = {
  email: 'gabriel@example.com',
  name: 'Gabriel',
  password: 'correct horse battery',
};

/** A second admin, so that each test file signs in for the first time. */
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

/** For the date poll test. */
export const PLANNER = {
  email: 'planner@example.com',
  name: 'Pat Planner',
  password: 'a fourth long passphrase',
};

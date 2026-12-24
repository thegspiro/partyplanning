import { hash, verify } from '@node-rs/argon2';

// The library's default algorithm is argon2id. The parameters are stored in each hash, so they can be raised later.
const OPTIONS = {
  memoryCost: 64 * 1024,
  timeCost: 3,
  parallelism: 1,
};

const MIN_LENGTH = 12;
const MAX_LENGTH = 200;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

let unusableHash: Promise<string> | undefined;

/** With no hash it does the same work and fails, so timing does not reveal unknown emails. */
export async function verifyPassword(
  passwordHash: string | null,
  password: string,
): Promise<boolean> {
  unusableHash ??= hashPassword('no account has this password');
  const matches = await verify(passwordHash ?? (await unusableHash), password);
  return passwordHash !== null && matches;
}

/** What is wrong with a new password, or null. */
export function passwordProblem(password: string): string | null {
  if (password.length < MIN_LENGTH) return `Use at least ${MIN_LENGTH} characters.`;
  if (password.length > MAX_LENGTH) return `Use at most ${MAX_LENGTH} characters.`;
  return null;
}

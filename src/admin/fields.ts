import { z } from 'zod';
import { cleanLine } from '../http/forms.ts';
import { passwordProblem } from './passwords.ts';

export const passkeyName = z
  .string()
  .default('')
  .transform(cleanLine)
  .pipe(z.string().max(100, 'Use at most 100 characters.'))
  .transform((value) => (value === '' ? 'Passkey' : value));

export const newPassword = z
  .string({ error: 'Enter a password.' })
  .superRefine((value, context) => {
    const problem = passwordProblem(value);
    if (problem !== null) context.addIssue(problem);
  });

/** The size limit only protects the server; a password this long cannot have been set. */
export const enteredPassword = z.string({ error: 'Enter your password.' }).max(1000);

/** What the passkey script puts in the form. */
export const passkeyForm = z.strictObject({
  credential: z.string().max(20_000),
  nickname: passkeyName,
});

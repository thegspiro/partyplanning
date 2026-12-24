import nodemailer from 'nodemailer';
import type { EmailConfig } from '../config.ts';

export interface OutgoingEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Stays the same when a try is repeated, so mail programs can drop a second copy. */
  messageId: string;
}

export interface Mailer {
  /** Rejects with a MailError. */
  send: (email: OutgoingEmail) => Promise<void>;
  close: () => void;
}

/**
 * Why an email was not sent:
 * - refused: this email will never be accepted, for example because the address is wrong.
 * - account: nothing can be sent for a while, whoever it is for.
 * - temporary: trying again later may work.
 */
export type MailProblem = 'refused' | 'account' | 'temporary';

/** The message is for admins. It has no text of the email in it. */
export class MailError extends Error {
  override name = 'MailError';
  readonly problem: MailProblem;
  constructor(problem: MailProblem, message: string) {
    super(message);
    this.problem = problem;
  }
}

/** Encryption is only ever turned off by tests, for a mail server on the same machine. */
export function smtpMailer(
  { host, port, user, password, from }: Omit<EmailConfig, 'dailyLimit'>,
  { encrypted = true } = {},
): Mailer {
  // One connection for a whole batch, because Gmail limits how often an account signs in.
  const transport = nodemailer.createTransport({
    pool: true,
    maxConnections: 1,
    host,
    port,
    secure: encrypted && port === 465,
    requireTLS: encrypted,
    ignoreTLS: !encrypted,
    auth: { user, pass: password },
    connectionTimeout: 20_000,
    greetingTimeout: 20_000,
    socketTimeout: 60_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return {
    send: async (email) => {
      try {
        await transport.sendMail({ ...email, from });
      } catch (error) {
        throw explain(error);
      }
    },
    close: () => {
      transport.close();
    },
  };
}

function explain(error: unknown): MailError {
  const { code, responseCode, response } = error as {
    code?: string;
    responseCode?: number;
    response?: string;
  };
  // Gmail answers a full day's sending with a permanent-looking 550 5.4.5.
  if (/\b[45]\.4\.5\b|sending limit|sending quota/i.test(response ?? '')) {
    return new MailError('account', 'The mail account has reached its own daily sending limit.');
  }
  if (code === 'EAUTH') {
    return new MailError(
      'account',
      'The mail server did not accept the user name or app password. Check SMTP_USER and secrets/smtp_password.',
    );
  }
  if (responseCode !== undefined && response !== undefined) {
    const said = response.replace(/\s+/g, ' ').slice(0, 300);
    return responseCode >= 500
      ? new MailError('refused', `The mail server refused this email: ${said}`)
      : new MailError('temporary', `The mail server asked to try again later: ${said}`);
  }
  return new MailError(
    'temporary',
    `The mail server could not be reached (${code ?? 'unknown error'}).`,
  );
}

import type { AddressInfo } from 'node:net';
import { simpleParser, type ParsedMail } from 'mailparser';
import { SMTPServer } from 'smtp-server';
import type { EmailConfig } from '../../src/config.ts';

export const CATCHER_PASSWORD = 'app-password';

export interface MailCatcher {
  config: Omit<EmailConfig, 'dailyLimit'>;
  /** Everything that was accepted. */
  emails: ParsedMail[];
  /** Called for each recipient. Throw smtpError() to turn the email away. */
  onRecipient: (address: string) => void;
  close: () => Promise<void>;
}

export function smtpError(responseCode: number, message: string): Error {
  return Object.assign(new Error(message), { responseCode });
}

/** A real mail server on this machine that keeps what it gets. */
export async function startMailCatcher(): Promise<MailCatcher> {
  const emails: ParsedMail[] = [];
  const catcher: Pick<MailCatcher, 'onRecipient'> = { onRecipient: () => undefined };
  const server = new SMTPServer({
    disabledCommands: ['STARTTLS'],
    allowInsecureAuth: true,
    onAuth: ({ username, password }, _session, callback) => {
      if (password === CATCHER_PASSWORD) callback(null, { user: username });
      else callback(smtpError(535, '5.7.8 Username and Password not accepted'));
    },
    onRcptTo: ({ address }, _session, callback) => {
      try {
        catcher.onRecipient(address);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    onData: (stream, _session, callback) => {
      simpleParser(stream).then((email) => {
        emails.push(email);
        callback();
      }, callback);
    },
  });
  // A client that hangs up early is not this server's problem.
  server.on('error', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.server.address() as AddressInfo;
  return Object.assign(catcher, {
    emails,
    config: {
      host: '127.0.0.1',
      port,
      user: 'host@example.com',
      password: CATCHER_PASSWORD,
      from: { name: 'Our Parties', address: 'host@example.com' },
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(resolve);
      }),
  });
}

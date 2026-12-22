import { randomUUID } from 'node:crypto';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { renderView } from '../http/views.ts';
import { MailError, type Mailer } from './mailer.ts';
import type { EmailOutbox } from './outbox.ts';
import { renderEmail, type EmailTemplate } from './render.ts';

export const NIGHTLY_STEPS = ['backup', 'update'] as const;
export type NightlyStep = (typeof NIGHTLY_STEPS)[number];

const MAX_OUTPUT = 4000;
/** After this the next night has its own report. */
const KEEP_TRYING_MS = 20 * 60 * 60 * 1000;

export interface FailureReport {
  step: NightlyStep;
  /** What the script said. */
  output: string;
  /** Rejects when the database is down, which may be the very thing to report. */
  connect: () => Promise<Connection>;
  outbox: EmailOutbox;
  mailer: Mailer;
  /** The sending account's own address, for when there is nobody else to tell. */
  from: string;
  baseUrl: URL;
}

/**
 * Tells the admins that the nightly run failed. Sends right away, because the app itself may be
 * stopped, and leaves what cannot be sent yet to the app. Returns what happened, for the log.
 * Rejects when nobody could be told.
 */
export async function reportFailure(report: FailureReport): Promise<string> {
  const { mailer, outbox, baseUrl } = report;
  const template = failureEmail(report);
  const email = renderEmail(template, {});
  const connection = await report.connect().catch(() => null);
  const admins = connection ? await adminsToTell(connection) : [];

  const results: string[] = [];
  let told = false;
  for (const { id, address } of admins.length > 0 ? admins : [{ id: null, address: report.from }]) {
    try {
      await mailer.send({
        to: address,
        subject: email.subject,
        text: email.text,
        html: renderView('email/message', { ...email, openUrl: null }),
        messageId: `<${randomUUID()}@${baseUrl.hostname}>`,
      });
      results.push(`emailed ${address}`);
      told = true;
    } catch (error) {
      if (!(error instanceof MailError)) throw error;
      if (connection && id !== null && error.problem !== 'refused') {
        await connection.beginTransaction();
        await outbox.queueToAdmin(connection, {
          adminId: id,
          ...template,
          expiresAt: new Date(Date.now() + KEEP_TRYING_MS),
        });
        await connection.commit();
        results.push(`the app will keep trying to email ${address} (${error.message})`);
        told = true;
      } else {
        results.push(`could not email ${address} (${error.message})`);
      }
    }
  }
  const summary = results.join('; ');
  if (!told) throw new Error(summary);
  return summary;
}

/** Everyone who can sign in. */
async function adminsToTell(connection: Connection): Promise<{ id: number; address: string }[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT id, email AS address FROM admins
      WHERE disabled_at IS NULL AND password_hash IS NOT NULL ORDER BY id`,
  );
  return rows as { id: number; address: string }[];
}

function failureEmail({ step, output, baseUrl }: FailureReport): EmailTemplate {
  const site = baseUrl.hostname;
  // Four spaces make it a code block, whatever is in it.
  const quoted = output
    .trim()
    .slice(-MAX_OUTPUT)
    .split(/\r?\n/)
    .map((line) => `    ${line}`)
    .join('\n');
  return {
    subject: `The nightly ${step} of your party site failed`,
    bodyMd: `${
      step === 'backup'
        ? `The nightly backup of ${site} failed, so no update was tried.`
        : `The nightly update of ${site} failed. The backup before it worked.`
    }

This is what the script said:

${quoted}

Earlier nights are in \`update.log\` in your backup folder. Once the cause is fixed, run \`scripts/nightly.sh --now\` on the server to try again.`,
  };
}

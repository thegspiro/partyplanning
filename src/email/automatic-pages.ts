import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import { parseForm } from '../http/forms.ts';
import { RequestError } from '../http/errors.ts';
import { partyChanges } from '../parties/change.ts';
import { requireOpenParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { momentText } from '../party-time.ts';
import { notice, type EmailPagesOptions } from './admin-pages.ts';
import { ALERT_MODES, listAlertChoices, saveAlert, type AlertMode } from './reply-alerts.ts';
import { findRecipients } from './recipients.ts';
import {
  findReminders,
  REMINDER_AUDIENCES,
  reminderWindow,
  saveReminders,
  type ReminderKind,
  type ReminderSettings,
} from './reminders.ts';

const DAYS = [1, 2, 3, 5, 7, 10, 14] as const;

const daysField = z
  .enum(['', ...DAYS.map(String)])
  .transform((value) => (value === '' ? null : Number(value)));
const modeField = z
  .enum(['', ...ALERT_MODES])
  .default('')
  .transform((value): AlertMode | null => (value === '' ? null : value));
// The rest are alerts_<admin id>, one for each admin.
const settingsForm = z.looseObject({ reply_days: daysField, coming_days: daysField });

interface PartyRoute {
  Params: { slug: string };
}

/** What the app emails on its own about one party: reminders to guests and alerts to admins. */
export function automaticEmailPages({
  pool,
  outbox,
}: Pick<EmailPagesOptions, 'pool' | 'outbox'>): AdminPages {
  async function reminderView(party: Party, kind: ReminderKind, settings: ReminderSettings) {
    const window = reminderWindow(kind, party, settings);
    const { people, withoutAddress } = await findRecipients(pool, party.id, {
      who: REMINDER_AUDIENCES[kind],
      inviteId: null,
    });
    return {
      from: window && momentText(window.from, party.timezone),
      isOver: window !== null && window.until <= new Date(),
      people: people.length,
      withoutAddress: withoutAddress.length,
    };
  }

  async function page(request: FastifyRequest, reply: FastifyReply, party: Party) {
    const settings = await findReminders(pool, party.id);
    return reply.adminView('admin/email/automatic', {
      title: 'Reminders and alerts',
      party,
      notice: notice(request),
      enabled: outbox.enabled,
      days: DAYS,
      settings,
      reply: await reminderView(party, 'reminder', settings),
      coming: await reminderView(party, 'coming', settings),
      alerts: await listAlertChoices(pool, party.id),
    });
  }

  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      const change = partyChanges(pool, auth);

      app.get<PartyRoute>('/:slug/email/automatic', async (request, reply) =>
        page(request, reply, await requireOpenParty(pool, request.params.slug)),
      );

      app.post<PartyRoute>('/:slug/email/automatic', async (request, reply) => {
        const party = await requireOpenParty(pool, request.params.slug);
        const form = parseForm(settingsForm, request.body);
        if (!form.success) {
          throw new RequestError(400, 'This form is not valid. Go back and try again.');
        }
        const { reply_days: replyDays, coming_days: comingDays, ...fields } = form.data;
        await change(request, party, 'email.automatic', async (connection) => {
          await saveReminders(connection, party.id, { replyDays, comingDays });
          const alerts: Record<string, AlertMode> = {};
          for (const { adminId } of await listAlertChoices(connection, party.id)) {
            const name = `alerts_${adminId}`;
            // An admin who was added while the page was open keeps getting nothing.
            const mode = modeField.safeParse(fields[name]);
            if (!mode.success) {
              throw new RequestError(400, 'This form is not valid. Go back and try again.');
            }
            await saveAlert(connection, party.id, adminId, mode.data);
            if (mode.data !== null) alerts[adminId] = mode.data;
          }
          return { replyDays, comingDays, alerts };
        });
        return reply.redirect(`/admin/parties/${party.slug}/email/automatic?done=automatic`, 303);
      });
    },
  };
}

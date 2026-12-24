import { stringify } from 'csv-stringify/sync';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import type { AdminPages } from '../admin/area.ts';
import {
  ADDRESS_LABELS,
  ADDRESS_PARTS,
  addressLines,
  findAddresses,
  isMailable,
  sameAddress,
  type Address,
} from '../contacts/address.ts';
import { escapeFormula } from '../contacts/csv.ts';
import { RequestError } from '../http/errors.ts';
import { parseForm } from '../http/forms.ts';
import { partyChanges } from '../parties/change.ts';
import { requireOpenParty, requireParty } from '../parties/lookup.ts';
import type { Party } from '../parties/party.ts';
import { setAskMailingAddress } from '../parties/repository.ts';
import type { RsvpResponse } from '../rsvp/form.ts';
import { listRsvps } from '../rsvp/repository.ts';
import { inviteName, isHeld, listInvites, type Invite } from './repository.ts';

interface PartyRoute {
  Params: { slug: string };
}

const settingsForm = z.strictObject({
  ask: z
    .literal('on')
    .optional()
    .transform((value) => value === 'on'),
});

const REPLIES: Record<RsvpResponse, string> = { yes: 'Yes', maybe: 'Maybe', no: 'No' };

/** One card to send: people on the same invite at the same address share it. */
export interface Envelope {
  inviteId: number;
  name: string;
  address: Address;
}

export interface MissingAddress {
  contactId: number;
  name: string;
}

export function sortByAddress(
  invites: readonly Invite[],
  addresses: ReadonlyMap<number, Address>,
): { envelopes: Envelope[]; missing: MissingAddress[] } {
  const envelopes: Envelope[] = [];
  const missing: MissingAddress[] = [];
  for (const invite of invites) {
    const homes: { address: Address; names: string[] }[] = [];
    for (const { contactId, name } of invite.members) {
      const address = addresses.get(contactId);
      if (!address || !isMailable(address)) {
        missing.push({ contactId, name });
        continue;
      }
      const home = homes.find((other) => sameAddress(other.address, address));
      if (home) home.names.push(name);
      else homes.push({ address, names: [name] });
    }
    for (const { address, names } of homes) {
      const everyone = names.length === invite.members.length;
      const name = everyone ? inviteName(invite) : new Intl.ListFormat('en-US').format(names);
      envelopes.push({ inviteId: invite.id, name, address });
    }
  }
  return { envelopes, missing };
}

/** The Addresses page of a party: whether guests are asked, and the list for printed cards. */
export function addressPages(pool: Pool): AdminPages {
  async function load(party: Party) {
    const invites = (await listInvites(pool, party.id)).filter(
      (invite) => !invite.revokedAt && !isHeld(invite),
    );
    const contactIds = invites.flatMap(({ members }) => members.map(({ contactId }) => contactId));
    const { envelopes, missing } = sortByAddress(invites, await findAddresses(pool, contactIds));
    const replies = new Map(
      (await listRsvps(pool, party.id)).map(({ inviteId, response }) => [
        inviteId,
        REPLIES[response],
      ]),
    );
    return {
      envelopes: envelopes.map((envelope) => ({
        ...envelope,
        reply: replies.get(envelope.inviteId) ?? 'No reply yet',
      })),
      missing,
    };
  }

  return {
    path: '/parties',
    navLabel: null,
    register: (app, auth) => {
      const change = partyChanges(pool, auth);

      app.get<PartyRoute>('/:slug/addresses', async (request, reply) => {
        const party = await requireParty(pool, request.params.slug);
        const { envelopes, missing } = await load(party);
        return reply.adminView('admin/invites/addresses', {
          title: 'Mailing addresses',
          party,
          envelopes: envelopes.map((envelope) => ({
            ...envelope,
            lines: addressLines(envelope.address),
          })),
          missing,
        });
      });

      app.post<PartyRoute>('/:slug/addresses', async (request, reply) => {
        const party = await requireOpenParty(pool, request.params.slug);
        const form = parseForm(settingsForm, request.body);
        if (!form.success) throw new RequestError(400, 'Tick or untick the box.');
        const { ask } = form.data;
        await change(request, party, 'party.addresses', async (connection) => {
          await setAskMailingAddress(connection, party.id, ask);
          return { ask };
        });
        return reply.redirect(`/admin/parties/${party.slug}/addresses`, 303);
      });

      app.get<PartyRoute>('/:slug/addresses.csv', async (request, reply) => {
        const party = await requireParty(pool, request.params.slug);
        const { envelopes } = await load(party);
        const header = ['Name', ...ADDRESS_PARTS.map((part) => ADDRESS_LABELS[part]), 'Reply'];
        const rows = envelopes.map(({ name, address, reply: answer }) => [
          name,
          ...ADDRESS_PARTS.map((part) => address[part] ?? ''),
          answer,
        ]);
        return (
          reply
            .type('text/csv; charset=utf-8')
            .header('content-disposition', `attachment; filename="${party.slug}-addresses.csv"`)
            // Excel needs the byte order mark to read UTF-8.
            .send(stringify([header, ...rows], { bom: true, cast: { string: escapeFormula } }))
        );
      });
    },
  };
}

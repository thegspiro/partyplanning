import type { Pool } from 'mysql2/promise';
import { z } from 'zod';
import { completeAddress, saveAddress } from '../contacts/address.ts';
import { inTransaction } from '../db/transaction.ts';
import { idText, parseForm, type FieldErrors } from '../http/forms.ts';
import { findPartyById } from '../parties/repository.ts';
import { isHeld, lockGuestList, lockInvite, type Invite } from './repository.ts';

// One ticked box arrives as text, several as an array.
const people = z.union([z.array(idText), idText.transform((id) => [id])]).default([]);

export type GiveAddressResult =
  | { outcome: 'saved'; contacts: number }
  /** The invite or party was taken away while the form was open. */
  | { outcome: 'gone' }
  /** The host stopped asking for addresses. */
  | { outcome: 'not_asked' }
  | { outcome: 'invalid'; errors: FieldErrors };

/** Saves the address a guest sent for the ticked members of their own invite. */
export function giveAddress(
  pool: Pool,
  { id, partyId }: Pick<Invite, 'id' | 'partyId'>,
  body: Record<string, unknown>,
): Promise<GiveAddressResult> {
  const { contact_ids: ticked, ...fields } = body;
  return inTransaction(pool, async (connection): Promise<GiveAddressResult> => {
    // The same order of locks as an RSVP, so the two cannot block each other.
    await lockGuestList(connection, partyId);
    const invite = await lockInvite(connection, partyId, id);
    const party = await findPartyById(connection, partyId);
    if (!invite || invite.revokedAt !== null || isHeld(invite) || party?.status !== 'active') {
      return { outcome: 'gone' };
    }
    if (!party.askMailingAddress) return { outcome: 'not_asked' };

    const members = invite.members.map(({ contactId }) => contactId);
    // Only a shared invite asks whose address it is.
    const chosen = members.length === 1 ? members : (people.safeParse(ticked).data ?? []);
    const form = parseForm(completeAddress, fields);
    const errors: FieldErrors = form.success ? {} : form.errors;
    if (chosen.length === 0 || chosen.some((contactId) => !members.includes(contactId))) {
      errors['contact_ids'] = 'Choose who gets mail at this address.';
    }
    if (!form.success || Object.keys(errors).length > 0) return { outcome: 'invalid', errors };

    const contactIds = [...new Set(chosen)].sort((a, b) => a - b);
    for (const contactId of contactIds) {
      await saveAddress(connection, contactId, form.data, { fromGuest: true });
    }
    return { outcome: 'saved', contacts: contactIds.length };
  });
}

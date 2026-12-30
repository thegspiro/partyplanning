import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { hasFollowUp } from '../follow-up/notes.ts';
import { RequestError } from '../http/errors.ts';
import type { Party } from '../parties/party.ts';
import { findRsvp } from '../rsvp/repository.ts';
import * as repository from './repository.ts';
import type { Guess, Invite } from './repository.ts';
import type { InviteLinks } from './token.ts';

type PartyRef = Pick<Party, 'id' | 'slug'>;

/** Every change admins make to a guest list, each in one transaction with its audit entry. */
export function inviteService(
  pool: Pool,
  links: InviteLinks,
  recordAudit: AdminAuth['recordAudit'],
) {
  /** Runs one change while no other admin can change this party's guest list. */
  function change<T>(
    party: PartyRef,
    work: (connection: PoolConnection) => Promise<T>,
  ): Promise<T> {
    return inTransaction(pool, async (connection) => {
      await repository.lockGuestList(connection, party.id);
      return work(connection);
    });
  }

  function audit(
    connection: PoolConnection,
    adminId: number,
    party: PartyRef,
    action: string,
    inviteId: number,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    return recordAudit(connection, {
      adminId,
      action,
      entityType: 'invite',
      entityId: inviteId,
      details: { party: party.slug, ...details },
    });
  }

  /** Also stops guests from replying to the invite until the change is saved. */
  async function lock(connection: PoolConnection, party: PartyRef, id: number): Promise<Invite> {
    const invite = await repository.lockInvite(connection, party.id, id);
    if (!invite) throw new RequestError(404, 'This invite does not exist.');
    return invite;
  }

  /** The people on an invite cannot change once someone replied for them or it was followed up. */
  async function refuseIfUsed(connection: PoolConnection, invite: Invite): Promise<void> {
    if (await findRsvp(connection, invite.id)) {
      throw new RequestError(
        409,
        `${repository.inviteName(invite)} already replied, so who is on that invite can no longer change.`,
      );
    }
    if (await hasFollowUp(connection, invite.id)) {
      throw new RequestError(
        409,
        `${repository.inviteName(invite)} already has attendance or a thank-you note, so who is on that invite can no longer change.`,
      );
    }
  }

  return {
    /** Gives each contact their own invite. Returns how many were not invited before. */
    inviteEach: (adminId: number, party: PartyRef, contactIds: readonly number[], tier: number) =>
      change(party, async (connection) => {
        const invited = await repository.invitedContactIds(connection, party.id);
        const chosen = await repository.invitableContactIds(connection, contactIds);
        const added = chosen.filter((id) => !invited.has(id));
        for (const contactId of added) {
          const id = await repository.insertInvite(connection, party.id, links.create(), {
            contactIds: [contactId],
            householdName: null,
            tier,
          });
          await audit(connection, adminId, party, 'invite.create', id, { tier });
        }
        return added.length;
      }),

    /** Puts all contacts on one invite, which shares one link and one RSVP. */
    inviteTogether: (
      adminId: number,
      party: PartyRef,
      contactIds: readonly number[],
      householdName: string | null,
      tier: number,
    ) =>
      change(party, async (connection) => {
        const invited = await repository.invitedContactIds(connection, party.id);
        const chosen = await repository.invitableContactIds(connection, contactIds);
        if (chosen.some((id) => invited.has(id))) {
          throw new RequestError(
            409,
            'One of these people was invited a moment ago. Nothing was changed; check the guest list and try again.',
          );
        }
        if (chosen.length < 2) {
          throw new RequestError(422, 'Choose at least two people to share an invite.');
        }
        const id = await repository.insertInvite(connection, party.id, links.create(), {
          contactIds: chosen,
          householdName,
          tier,
        });
        await audit(connection, adminId, party, 'invite.create', id, {
          people: chosen.length,
          tier,
        });
      }),

    /** Turns several invites into one household. The oldest keeps its link. */
    group: (
      adminId: number,
      party: PartyRef,
      inviteIds: readonly number[],
      householdName: string | null,
    ) =>
      change(party, async (connection) => {
        const [target, ...others] = [...new Set(inviteIds)].sort((a, b) => a - b);
        if (target === undefined || others.length === 0) {
          throw new RequestError(422, 'Choose at least two invites to combine.');
        }
        const held = new Set<boolean>();
        for (const id of [target, ...others]) {
          const invite = await lock(connection, party, id);
          if (invite.revokedAt !== null) {
            throw new RequestError(
              409,
              'A revoked invite cannot be combined. Give it a new link first.',
            );
          }
          await refuseIfUsed(connection, invite);
          held.add(repository.isHeld(invite));
        }
        if (held.size > 1) {
          throw new RequestError(
            409,
            'An invite that is waiting to be released cannot be combined with one that is not. Release it first.',
          );
        }
        await repository.mergeInvites(connection, { id: target, householdName }, others);
        await audit(connection, adminId, party, 'invite.group', target, { merged: others });
        return target;
      }),

    /** Gives everyone but the primary member an invite of their own. */
    split: (adminId: number, party: PartyRef, inviteId: number) =>
      change(party, async (connection) => {
        const invite = await lock(connection, party, inviteId);
        const others = invite.members.slice(1);
        if (others.length === 0) throw new RequestError(409, 'This invite is for one person.');
        if (invite.revokedAt !== null) {
          throw new RequestError(409, 'Give this invite a new link before splitting it.');
        }
        await refuseIfUsed(connection, invite);
        await repository.keepPrimaryMember(connection, inviteId);
        for (const { contactId, guess } of others) {
          await repository.insertInvite(connection, party.id, links.create(), {
            contactIds: [contactId],
            householdName: null,
            tier: invite.tier,
            releasedAt: invite.releasedAt,
          });
          await repository.setGuess(connection, party.id, contactId, guess);
        }
        await audit(connection, adminId, party, 'invite.split', inviteId);
      }),

    update: (
      adminId: number,
      party: PartyRef,
      inviteId: number,
      settings: Pick<Invite, 'householdName' | 'plusOnesOverride' | 'personalMessage'>,
    ) =>
      change(party, async (connection) => {
        const { kind } = await lock(connection, party, inviteId);
        await repository.updateInvite(connection, inviteId, {
          ...settings,
          householdName: kind === 'household' ? settings.householdName : null,
        });
        await audit(connection, adminId, party, 'invite.update', inviteId);
      }),

    /** Saves what admins think about who will come, by contact id. */
    guess: (adminId: number, party: PartyRef, guesses: ReadonlyMap<number, Guess | null>) =>
      change(party, async (connection) => {
        let changed = 0;
        for (const [contactId, guess] of guesses) {
          if (await repository.setGuess(connection, party.id, contactId, guess)) changed += 1;
        }
        if (changed === 0) return;
        await recordAudit(connection, {
          adminId,
          action: 'party.guesses',
          entityType: 'party',
          entityId: party.id,
          details: { slug: party.slug, changed },
        });
      }),

    /** Makes the links of second-tier invites work. Returns how many were waiting. */
    release: (adminId: number, party: PartyRef, inviteIds: readonly number[]) =>
      change(party, async (connection) => {
        let released = 0;
        for (const id of new Set(inviteIds)) {
          const invite = await lock(connection, party, id);
          if (invite.revokedAt !== null || !repository.isHeld(invite)) continue;
          await repository.releaseInvite(connection, id);
          await audit(connection, adminId, party, 'invite.release', id);
          released += 1;
        }
        return released;
      }),

    /** Holds an invite back as second tier. Refused once someone has replied. */
    hold: (adminId: number, party: PartyRef, inviteId: number) =>
      change(party, async (connection) => {
        const invite = await lock(connection, party, inviteId);
        if (repository.isHeld(invite)) return;
        if (await findRsvp(connection, inviteId)) {
          throw new RequestError(409, 'This guest already replied, so the invite stays released.');
        }
        await repository.holdInvite(connection, inviteId);
        await audit(connection, adminId, party, 'invite.hold', inviteId);
      }),

    /** Notes, or takes back, that an admin sent the link themselves. */
    linkSent: (adminId: number, party: PartyRef, inviteId: number, sent: boolean) =>
      change(party, async (connection) => {
        const invite = await lock(connection, party, inviteId);
        if (invite.revokedAt !== null || repository.isHeld(invite)) {
          throw new RequestError(409, 'The link of this invite does not work.');
        }
        await (sent ? repository.markLinkSent : repository.unmarkLinkSent)(connection, inviteId);
        const action = sent ? 'invite.link_sent' : 'invite.link_not_sent';
        await audit(connection, adminId, party, action, inviteId);
      }),

    revoke: (adminId: number, party: PartyRef, inviteId: number) =>
      change(party, async (connection) => {
        await lock(connection, party, inviteId);
        if (!(await repository.revokeInvite(connection, inviteId))) return;
        await audit(connection, adminId, party, 'invite.revoke', inviteId);
      }),

    /** Replaces the link, which also brings back a revoked invite. */
    newLink: (adminId: number, party: PartyRef, inviteId: number) =>
      change(party, async (connection) => {
        await lock(connection, party, inviteId);
        await repository.replaceToken(connection, inviteId, links.create());
        await audit(connection, adminId, party, 'invite.new_link', inviteId);
      }),
  };
}

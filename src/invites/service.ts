import type { Pool, PoolConnection } from 'mysql2/promise';
import type { AdminAuth } from '../admin/auth.ts';
import { inTransaction } from '../db/transaction.ts';
import { RequestError } from '../http/errors.ts';
import type { Party } from '../parties/party.ts';
import { findRsvp } from '../rsvp/repository.ts';
import * as repository from './repository.ts';
import type { Invite } from './repository.ts';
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

  /** The people on an invite cannot change once someone has replied for them. */
  async function refuseIfReplied(connection: PoolConnection, invite: Invite): Promise<void> {
    if (await findRsvp(connection, invite.id)) {
      throw new RequestError(
        409,
        `${repository.inviteName(invite)} already replied, so who is on that invite can no longer change.`,
      );
    }
  }

  return {
    /** Gives each contact their own invite. Returns how many were not invited before. */
    inviteEach: (adminId: number, party: PartyRef, contactIds: readonly number[]) =>
      change(party, async (connection) => {
        const invited = await repository.invitedContactIds(connection, party.id);
        const chosen = await repository.invitableContactIds(connection, contactIds);
        const added = chosen.filter((id) => !invited.has(id));
        for (const contactId of added) {
          const id = await repository.insertInvite(connection, party.id, links.create(), {
            contactIds: [contactId],
            householdName: null,
          });
          await audit(connection, adminId, party, 'invite.create', id);
        }
        return added.length;
      }),

    /** Puts all contacts on one invite, which shares one link and one RSVP. */
    inviteTogether: (
      adminId: number,
      party: PartyRef,
      contactIds: readonly number[],
      householdName: string | null,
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
        });
        await audit(connection, adminId, party, 'invite.create', id, { people: chosen.length });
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
        for (const id of [target, ...others]) {
          const invite = await lock(connection, party, id);
          if (invite.revokedAt !== null) {
            throw new RequestError(
              409,
              'A revoked invite cannot be combined. Give it a new link first.',
            );
          }
          await refuseIfReplied(connection, invite);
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
        await refuseIfReplied(connection, invite);
        await repository.keepPrimaryMember(connection, inviteId);
        for (const { contactId } of others) {
          await repository.insertInvite(connection, party.id, links.create(), {
            contactIds: [contactId],
            householdName: null,
          });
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

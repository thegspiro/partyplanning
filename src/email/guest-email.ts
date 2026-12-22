import { partyForGuest, type Party } from '../parties/party.ts';
import { formatPartyTime, momentText } from '../party-time.ts';
import type { Invite, InviteMember } from '../invites/repository.ts';
import { renderEmail, type EmailTemplate, type RenderedEmail } from './render.ts';

/** Shown in previews, which must not contain a link that works. */
const PREVIEW_LINK = 'https://example.com/their-personal-link';

export interface GuestEmailRecipient {
  party: Party;
  invite: Pick<Invite, 'personalMessage'>;
  member: Pick<InviteMember, 'name' | 'firstName'>;
  /** Whether the invite's reply so far is yes, which can reveal the address. */
  saidYes: boolean;
}

/** An email to one guest. Without a link it is a preview. */
export function renderGuestEmail(
  template: EmailTemplate,
  { party, invite, member, saidYes }: GuestEmailRecipient,
  link: string = PREVIEW_LINK,
): RenderedEmail {
  const when = formatPartyTime(party.startsAt, party.endsAt, party.timezone);
  return renderEmail(template, {
    guest_first_name: member.firstName,
    guest_name: member.name,
    party_title: party.title,
    party_date: when.date,
    party_time: when.time,
    venue: party.venueName,
    address: partyForGuest(party, saidYes).address,
    invite_link: link,
    rsvp_deadline: party.rsvpDeadlineAt && momentText(party.rsvpDeadlineAt, party.timezone),
    personal_message: invite.personalMessage,
  });
}

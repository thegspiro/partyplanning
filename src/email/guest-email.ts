import { partyForGuest, type Party } from '../parties/party.ts';
import { formatPartyTime, momentText } from '../party-time.ts';
import type { Invite, InviteMember } from '../invites/repository.ts';
import { replyLabels } from '../rsvp/form.ts';
import type { Rsvp } from '../rsvp/repository.ts';
import { replyText } from '../rsvp/service.ts';
import { headerColor, lightColor, partyColor } from '../themes/cover.ts';
import {
  renderEmail,
  type EmailTemplate,
  type RenderedEmail,
  type VariableValues,
} from './render.ts';

/** Shown in previews, which must not contain a link that works. */
const PREVIEW_LINK = 'https://example.com/their-personal-link';

export interface GuestEmailRecipient {
  party: Party;
  invite: Pick<Invite, 'personalMessage'>;
  member: Pick<InviteMember, 'name' | 'firstName'>;
  /** Whether the invite's reply so far is yes, which can reveal the address. */
  saidYes: boolean;
  /** Whether to give the link to the photos. */
  hasPhotos: boolean;
  rsvp?: Pick<Rsvp, 'response' | 'attendeeCount'> | null;
}

export interface GuestEmail extends RenderedEmail {
  /**
   * For the top of the email. The color is dark enough for white text, and `darkModeColor` light
   * enough for links on a dark background.
   */
  party: { title: string; color: string; darkModeColor: string };
}

/** An email to one guest. Without a link it is a preview. */
export function renderGuestEmail(
  template: EmailTemplate,
  recipient: GuestEmailRecipient,
  link: string = PREVIEW_LINK,
): GuestEmail {
  const { title, theme } = recipient.party;
  const color = partyColor(theme);
  return {
    ...renderEmail(template, guestValues(recipient, link)),
    party: { title, color: headerColor(color), darkModeColor: lightColor(color) },
  };
}

/** What the {{variables}} stand for in a message to one guest. */
export function guestValues(
  { party, invite, member, saidYes, hasPhotos, rsvp }: GuestEmailRecipient,
  link: string,
): VariableValues {
  const deadline = party.rsvpDeadlineAt;
  // While guests vote on the date, the party's own is made up.
  const when = party.dateVoteOpen
    ? null
    : formatPartyTime(party.startsAt, party.endsAt, party.timezone);
  return {
    guest_first_name: member.firstName,
    guest_name: member.name,
    party_title: party.title,
    party_date: when?.date ?? null,
    party_time: when?.time ?? null,
    venue: party.venueName,
    address: partyForGuest(party, saidYes).address,
    invite_link: link,
    photos_link: hasPhotos ? `${link}/photos` : null,
    rsvp_deadline: when && deadline && momentText(deadline, party.timezone),
    rsvp_reply: rsvp ? replyText(rsvp, replyLabels(party)) : null,
    personal_message: invite.personalMessage,
  };
}

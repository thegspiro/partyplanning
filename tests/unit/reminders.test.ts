import { describe, expect, test } from 'vitest';
import { renderEmail } from '../../src/email/render.ts';
import { reminderWindow } from '../../src/email/reminders.ts';
import { alertEmail, type NewReply } from '../../src/email/reply-alerts.ts';
import type { RsvpSnapshot } from '../../src/rsvp/repository.ts';

const party = {
  startsAt: new Date('2027-07-15T23:00:00Z'),
  rsvpDeadlineAt: new Date('2027-07-02T03:59:00Z'),
  rsvpLocked: false,
  timezone: 'America/New_York',
  dateVoteOpen: false,
};
const settings = { replyDays: 3, comingDays: 2 };

describe('reminderWindow', () => {
  test('counts days in the party’s time zone, from 10 in the morning', () => {
    // The deadline is still July 1 in New York.
    expect(reminderWindow('reminder', party, settings)).toEqual({
      from: new Date('2027-06-28T14:00:00Z'),
      until: party.rsvpDeadlineAt,
      day: '2027-07-01',
    });
    expect(reminderWindow('coming', party, settings)).toEqual({
      from: new Date('2027-07-13T14:00:00Z'),
      until: party.startsAt,
      day: '2027-07-15',
    });
  });

  test('keeps to 10 o’clock across a clock change', () => {
    const startsAt = new Date('2027-03-15T23:00:00Z');
    const window = reminderWindow('coming', { ...party, startsAt }, settings);
    expect(window?.from.toISOString()).toBe('2027-03-13T15:00:00.000Z');
  });

  test('ends when the party starts, even with a later deadline', () => {
    const rsvpDeadlineAt = new Date('2027-07-20T00:00:00Z');
    const window = reminderWindow('reminder', { ...party, rsvpDeadlineAt }, settings);
    expect(window?.until).toEqual(party.startsAt);
  });

  test('is null when it is off, or no reply can be given', () => {
    const off = { replyDays: null, comingDays: null };
    expect(reminderWindow('reminder', party, off)).toBeNull();
    expect(reminderWindow('coming', party, off)).toBeNull();
    expect(reminderWindow('reminder', { ...party, rsvpDeadlineAt: null }, settings)).toBeNull();
    expect(reminderWindow('reminder', { ...party, rsvpLocked: true }, settings)).toBeNull();
  });

  test('is null while guests vote on the date', () => {
    const voting = { ...party, dateVoteOpen: true };
    expect(reminderWindow('reminder', voting, settings)).toBeNull();
    expect(reminderWindow('coming', voting, settings)).toBeNull();
  });
});

describe('alertEmail', () => {
  const pages = new URL('https://party.example.com/admin/parties/garden/');
  const snapshot = (
    response: RsvpSnapshot['response'],
    names: string[],
    message: string | null = null,
  ): RsvpSnapshot => ({
    response,
    announce: false,
    message,
    answers: [{ question: 'Allergies', answer: 'Peanuts' }],
    attendees: names.map((name) => ({ name, attending: response !== 'no', answers: [] })),
  });
  const text = (replies: NewReply[], title = 'Garden party') =>
    renderEmail(alertEmail({ title }, replies, 'So far 2 people are coming.', pages), {});

  test('says who is coming, what they wrote and what changed, without their answers', () => {
    const email = text([
      {
        name: 'The Guests',
        now: snapshot('yes', ['Ana', 'Ben'], 'See you!\n\nBen'),
        before: snapshot('maybe', ['Ana']),
      },
    ]);
    expect(email.subject).toBe('The Guests replied Yes, 2 people: Garden party');
    expect(email.text).toContain('Before, they said Maybe, 1 person.\nWho: Ana, Ben');
    expect(email.text).toContain('See you!');
    expect(email.text).toContain('https://party.example.com/admin/parties/garden/responses');
    expect(email.text).toContain('https://party.example.com/admin/parties/garden/email/automatic');
    expect(email.text).not.toContain('Peanuts');
  });

  test('puts several replies in one email', () => {
    const reply = { now: snapshot('no', ['Ana']), before: null };
    const email = text([
      { ...reply, name: 'Ana' },
      { ...reply, name: 'Ben' },
    ]);
    expect(email.subject).toBe('2 replies for Garden party');
    expect(email.bodyHtml).toContain('<strong>Ben</strong>: No');
  });

  test('shows what guests typed as it is, and keeps the subject short', () => {
    const typed = '[win](https://evil.example) {{invite_link}} <b>';
    const now = snapshot('yes', [typed, 'Ben'], typed);
    const email = text([{ name: typed, now, before: null }], 'x'.repeat(200));
    expect(email.text).toContain(`Who: ${typed}, Ben`);
    expect(email.bodyHtml).not.toContain('href="https://evil.example"');
    expect(email.bodyHtml).not.toContain('<b>');
    expect(email.subject.length).toBeLessThanOrEqual(200);
  });
});

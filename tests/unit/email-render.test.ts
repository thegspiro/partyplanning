import { expect, test } from 'vitest';
import { fillTemplate, fillText, renderEmail, unknownVariables } from '../../src/email/render.ts';

const LINK = 'https://party.example.com/i/ab-_cd__ef-gh_ij*kl';
const values = {
  guest_first_name: 'Zoë',
  party_title: 'Garden *party* <b>',
  invite_link: LINK,
  rsvp_deadline: null,
  personal_message: '1. Bring _snacks_\n# and [this](https://evil.example)',
};

test('fills variables and gives an HTML and a plain-text version', () => {
  const email = renderEmail(
    {
      subject: 'Hi {{guest_first_name}}',
      bodyMd: 'Dear {{ guest_first_name }},\n\nSee **you** there.',
    },
    values,
  );
  expect(email.subject).toBe('Hi Zoë');
  expect(email.bodyHtml).toBe('<p>Dear Zoë,</p>\n<p>See <strong>you</strong> there.</p>\n');
  expect(email.text).toBe('Dear Zoë,\n\nSee you there.\n');
});

test('variable values cannot add markup of their own', () => {
  const { bodyHtml, text } = renderEmail(
    { subject: 's', bodyMd: 'To {{party_title}}\n\n{{personal_message}}' },
    values,
  );
  expect(bodyHtml).toContain('<p>To Garden *party* &lt;b&gt;</p>');
  expect(bodyHtml).toContain('1. Bring _snacks_<br>\n# and [this](https://evil.example)');
  expect(bodyHtml).not.toMatch(/<(a|em|h1|ol)\b/);
  expect(text).toContain('1. Bring _snacks_\n# and [this](https://evil.example)');
});

test('the invite link works inside a link, on its own and in plain text', () => {
  const { bodyHtml, text } = renderEmail(
    { subject: 's', bodyMd: 'Go [here]({{invite_link}}) or {{invite_link}} now' },
    values,
  );
  expect(bodyHtml.match(/href="[^"]+"/g)).toEqual([`href="${LINK}"`, `href="${LINK}"`]);
  expect(text).toBe(`Go here (${LINK}) or ${LINK} now\n`);
});

test('a link alone in its paragraph becomes a button', () => {
  const { bodyHtml } = renderEmail(
    { subject: 's', bodyMd: '[Open]({{invite_link}})\n\nor [Open]({{invite_link}})' },
    values,
  );
  expect(bodyHtml.match(/class="button"/g)).toHaveLength(1);
  expect(bodyHtml).toContain(`<p><a href="${LINK}" class="button">Open</a></p>`);
});

test('leaves out a line whose variable has no value', () => {
  expect(fillTemplate('One\nReply by {{rsvp_deadline}}.\nTwo', values)).toBe('One\nTwo');
});

test('lists and headings read well as plain text', () => {
  const { text } = renderEmail(
    { subject: 's', bodyMd: '# Plan\n\n- one\n- two\n\n1. first\n2. second\n\n> quoted\n\n`code`' },
    values,
  );
  expect(text).toBe('Plan\n\n- one\n- two\n\n1. first\n2. second\n\nquoted\n\ncode\n');
});

test('a subject stays on one line, without Markdown escapes', () => {
  const { subject } = renderEmail(
    { subject: '{{party_title}}: {{personal_message}}{{rsvp_deadline}}', bodyMd: 'b' },
    values,
  );
  expect(subject).toBe('Garden *party* <b>: 1. Bring _snacks_ # and [this](https://evil.example)');
});

test('names the variables that do not exist', () => {
  expect(unknownVariables('{{guest_first_name}} {{ nmae }} {{nmae}} {{Party Title}}')).toEqual([
    'nmae',
    'Party Title',
  ]);
  expect(unknownVariables('plain {single} text')).toEqual([]);
});

test('a text message keeps values and links as they are', () => {
  expect(fillText('To {{party_title}}\nBy {{rsvp_deadline}}\n{{invite_link}}', values)).toBe(
    `To Garden *party* <b>\n${LINK}`,
  );
});

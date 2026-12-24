import MarkdownIt, { type Token } from 'markdown-it';
import { markdownOptions, plainText } from '../http/markdown.ts';

/** What {{name}} can stand for in an email, with the hint admins see. */
export const VARIABLES = {
  guest_first_name: 'The guest’s first name',
  guest_name: 'The guest’s full name',
  party_title: 'The party’s title',
  party_date: 'Its date, once it is set',
  party_time: 'Its time, once the date is set',
  venue: 'The name of the place',
  address: 'The address, once this guest may see it',
  invite_link: 'The guest’s personal link',
  photos_link: 'The guest’s link to the photos, once the party has started',
  rsvp_deadline: 'When replies are due',
  rsvp_reply: 'What they replied, such as “Yes, 2 people”',
  personal_message: 'The personal message on the invite',
} as const;
export type VariableName = keyof typeof VARIABLES;

/** Null and missing mean there is nothing to say for this guest. */
export type VariableValues = Partial<Record<VariableName, string | null>>;

export interface EmailTemplate {
  subject: string;
  bodyMd: string;
}

export interface RenderedEmail {
  subject: string;
  /** Safe to place in a page unescaped. */
  bodyHtml: string;
  text: string;
}

/** The room email_messages.subject has. */
const MAX_FILLED_SUBJECT = 200;
/** Personal links. They work like a password. */
export const LINKS: ReadonlySet<VariableName> = new Set(['invite_link', 'photos_link']);
const VARIABLE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const markdown = new MarkdownIt(markdownOptions).disable('image');

function isVariable(name: string): name is VariableName {
  return Object.hasOwn(VARIABLES, name);
}

/** Names in {{braces}} that mean nothing, for telling the admin about a typing mistake. */
export function unknownVariables(text: string): string[] {
  const names = [...text.matchAll(VARIABLE)].map((match) => match[1] ?? '');
  return [...new Set(names.filter((name) => !isVariable(name)))];
}

export function usesVariable(text: string, name: VariableName): boolean {
  return [...text.matchAll(VARIABLE)].some((match) => match[1] === name);
}

function missesValue(text: string, values: VariableValues): boolean {
  return [...text.matchAll(VARIABLE)].some(([, name = '']) => isVariable(name) && !values[name]);
}

/** Makes text mean itself in Markdown. */
export function escapeMarkdown(value: string): string {
  return value
    .split('\n')
    .map((line) => line.trim().replace(/[!-/:-@[-`{-~]/g, '\\$&'))
    .join('\n');
}

/**
 * Puts the values into a Markdown template. A line that uses a variable without a value is
 * left out, so "Reply by {{rsvp_deadline}}." disappears for a party without a deadline.
 */
export function fillTemplate(bodyMd: string, values: VariableValues): string {
  // Angle brackets make an address a link both on its own and as [text](address).
  return fill(bodyMd, values, (name, value) =>
    LINKS.has(name) ? `<${value}>` : escapeMarkdown(value),
  );
}

/** The same for a plain-text message, such as a text message. */
export function fillText(text: string, values: VariableValues): string {
  return fill(text, values, (_name, value) => value);
}

function fill(
  text: string,
  values: VariableValues,
  format: (name: VariableName, value: string) => string,
): string {
  return text
    .split('\n')
    .flatMap((line) => {
      if (missesValue(line, values)) return [];
      return line.replace(VARIABLE, (whole, name: string) => {
        if (!isVariable(name)) return whole;
        return format(name, values[name] ?? '');
      });
    })
    .join('\n');
}

export function renderEmail(
  { subject, bodyMd }: EmailTemplate,
  values: VariableValues,
): RenderedEmail {
  const tokens = markdown.parse(fillTemplate(bodyMd, values), {});
  markButtons(tokens);
  return {
    subject: subject
      .replace(VARIABLE, (whole, name: string) => (isVariable(name) ? (values[name] ?? '') : whole))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_FILLED_SUBJECT),
    bodyHtml: markdown.renderer.render(tokens, markdown.options, {}),
    text: `${plainText(tokens)}\n`,
  };
}

/** A paragraph that holds nothing but one link is shown as a button. */
function markButtons(tokens: Token[]): void {
  tokens.forEach((token, index) => {
    const children = (token.children ?? []).filter(
      ({ type, content }) => type !== 'text' || content !== '',
    );
    const [first] = children;
    if (
      tokens[index - 1]?.type === 'paragraph_open' &&
      first?.type === 'link_open' &&
      first.info !== 'auto' &&
      children.at(-1)?.type === 'link_close' &&
      children.filter(({ type }) => type === 'link_open').length === 1
    ) {
      first.attrSet('class', 'button');
    }
  });
}

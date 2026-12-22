import MarkdownIt, { type Token } from 'markdown-it';
import { markdownOptions } from '../http/markdown.ts';

/** What {{name}} can stand for in an email, with the hint admins see. */
export const VARIABLES = {
  guest_first_name: 'The guest’s first name',
  guest_name: 'The guest’s full name',
  party_title: 'The party’s title',
  party_date: 'Its date',
  party_time: 'Its time',
  venue: 'The name of the place',
  address: 'The address, once this guest may see it',
  invite_link: 'The guest’s personal link',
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
function escapeMarkdown(value: string): string {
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
    name === 'invite_link' ? `<${value}>` : escapeMarkdown(value),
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
    text: plainText(tokens),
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

/** The same email for programs that do not show HTML. */
function plainText(tokens: readonly Token[]): string {
  const lists: (number | null)[] = [];
  let text = '';
  let bullet = '';
  for (const token of tokens) {
    const { type } = token;
    if (type === 'ordered_list_open') lists.push(Number(token.attrGet('start') ?? 1));
    else if (type === 'bullet_list_open') lists.push(null);
    else if (type === 'ordered_list_close' || type === 'bullet_list_close') {
      lists.pop();
      if (lists.length === 0) text += '\n';
    } else if (type === 'list_item_open') {
      const number = lists.at(-1) ?? null;
      bullet = '  '.repeat(lists.length - 1) + (number === null ? '- ' : `${number}. `);
      if (number !== null) lists[lists.length - 1] = number + 1;
    } else if (type === 'inline') {
      text += bullet + inlineText(token.children ?? []) + '\n';
      bullet = '';
    } else if (type === 'paragraph_close' || type === 'heading_close') {
      if (!token.hidden && lists.length === 0) text += '\n';
    } else if (type === 'fence' || type === 'code_block') text += `${token.content}\n`;
  }
  return `${text.trim()}\n`;
}

function inlineText(tokens: readonly Token[]): string {
  let text = '';
  let link = { url: '', start: 0 };
  for (const token of tokens) {
    if (token.type === 'softbreak' || token.type === 'hardbreak') text += '\n';
    else if (token.type === 'link_open') {
      link = { url: String(token.attrGet('href') ?? ''), start: text.length };
    } else if (token.type === 'link_close') {
      // An address written out is its own text.
      if (token.info !== 'auto') text += ` (${link.url})`;
      else text = text.slice(0, link.start) + link.url;
    } else text += token.content;
  }
  return text;
}

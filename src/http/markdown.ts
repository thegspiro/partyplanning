import MarkdownIt, { type Token } from 'markdown-it';

// Raw HTML stays off so admins' text can never add markup. Images are off because the
// Content Security Policy blocks other sites' images anyway.
export const markdownOptions = { html: false, linkify: true, breaks: true } as const;
const markdown = new MarkdownIt(markdownOptions).disable('image');

/** Returns HTML that is safe to place in a page unescaped. */
export function renderMarkdown(source: string): string {
  return markdown.render(source);
}

/** The text without its formatting marks, such as for a calendar entry. */
export function markdownToText(source: string): string {
  return plainText(markdown.parse(source, {}));
}

/** What the parsed text says, for programs that do not show HTML. */
export function plainText(tokens: readonly Token[]): string {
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
  return text.trim();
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

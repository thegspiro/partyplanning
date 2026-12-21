import MarkdownIt from 'markdown-it';

// Raw HTML stays off so admins' text can never add markup. Images are off because the
// Content Security Policy blocks other sites' images anyway.
const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true }).disable('image');

/** Returns HTML that is safe to place in a page unescaped. */
export function renderMarkdown(source: string): string {
  return markdown.render(source);
}

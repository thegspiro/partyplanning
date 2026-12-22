import MarkdownIt from 'markdown-it';

// Raw HTML stays off so admins' text can never add markup. Images are off because the
// Content Security Policy blocks other sites' images anyway.
export const markdownOptions = { html: false, linkify: true, breaks: true } as const;
const markdown = new MarkdownIt(markdownOptions).disable('image');

/** Returns HTML that is safe to place in a page unescaped. */
export function renderMarkdown(source: string): string {
  return markdown.render(source);
}

import { describe, expect, test } from 'vitest';
import { renderMarkdown } from '../../src/http/markdown.ts';

describe('renderMarkdown', () => {
  test('formats text, links and line breaks', () => {
    expect(renderMarkdown('**Hi** there\nhttps://example.com')).toBe(
      '<p><strong>Hi</strong> there<br>\n<a href="https://example.com">https://example.com</a></p>\n',
    );
  });

  test('shows raw HTML as text', () => {
    expect(renderMarkdown('<script>alert(1)</script>')).not.toContain('<script');
  });

  test('does not link to scripts or load images from other sites', () => {
    const html = renderMarkdown('[x](javascript:alert(1)) ![pic](https://example.com/a.png)');
    expect(html).not.toMatch(/href="javascript|<img/);
  });
});

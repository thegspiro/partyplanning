import { describe, expect, test } from 'vitest';
import { markdownToText, renderMarkdown } from '../../src/http/markdown.ts';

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

describe('markdownToText', () => {
  test('drops the marks and keeps the line breaks', () => {
    expect(markdownToText('# Hi\n\nCome for **supper**!\nBring *friends*.\n\nBye')).toBe(
      'Hi\n\nCome for supper!\nBring friends.\n\nBye',
    );
  });

  test('writes out links and lists', () => {
    expect(
      markdownToText(
        '[The menu](https://example.com/menu) or https://example.com\n\n- Soup\n- Cake\n\n3. Eat\n4. Dance',
      ),
    ).toBe(
      'The menu (https://example.com/menu) or https://example.com\n\n- Soup\n- Cake\n\n3. Eat\n4. Dance',
    );
  });

  test('keeps characters that are not formatting', () => {
    expect(markdownToText('5 * 3 < 20 & <b>so on</b>')).toBe('5 * 3 < 20 & <b>so on</b>');
    expect(markdownToText('---')).toBe('');
  });
});

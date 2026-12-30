// Shares or copies the message in each [data-link-message] section. The buttons stay hidden where
// the browser cannot do what they say; the message can always be selected by hand.

for (const section of document.querySelectorAll('[data-link-message]')) {
  const message = section.querySelector('textarea, input[readonly]');
  const result = section.querySelector('[data-result]');
  if (!message) continue;

  const share = section.querySelector('[data-share]');
  if (share && navigator.share) {
    share.hidden = false;
    share.addEventListener('click', async () => {
      try {
        await navigator.share({ text: message.value });
        result.textContent = 'If you sent it, mark it as sent.';
      } catch (error) {
        // Closing the share menu is not a problem.
        if (error.name !== 'AbortError')
          result.textContent = 'Sharing did not work. Copy it instead.';
      }
    });
  }

  for (const copy of section.querySelectorAll('[data-copy]')) {
    if (!navigator.clipboard) continue;
    copy.hidden = false;
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(copy.dataset.copy || message.value);
        result.textContent =
          section.dataset.copied ?? 'Copied. Once you have sent it, mark it as sent.';
      } catch {
        result.textContent = 'Copying did not work. Select the text and copy it yourself.';
      }
    });
  }
}

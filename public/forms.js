// Makes forms harder to get wrong. Without JavaScript they work all the same.
{
  // The browser may still show the page for a while after a form was sent, such as on a slow phone.
  const WAIT = 15_000;
  const changed = new Set();
  let leaving = false;

  /** Asks in the page before something that cannot be undone. */
  const ask = (question, action) =>
    new Promise((resolve) => {
      const dialog = document.createElement('dialog');
      dialog.className = 'question';
      const text = document.createElement('p');
      text.id = 'question';
      text.textContent = question;
      dialog.setAttribute('aria-labelledby', text.id);
      const form = document.createElement('form');
      form.method = 'dialog';
      form.className = 'actions';
      const yes = document.createElement('button');
      yes.className = 'button button-danger';
      yes.value = 'yes';
      yes.textContent = action;
      const no = document.createElement('button');
      no.className = 'button button-secondary';
      no.value = 'no';
      no.textContent = 'Cancel';
      no.autofocus = true;
      form.append(yes, no);
      dialog.append(text, form);
      dialog.addEventListener('close', () => {
        dialog.remove();
        resolve(dialog.returnValue === 'yes');
      });
      document.body.append(dialog);
      dialog.showModal();
    });

  const release = (form) => {
    delete form.dataset.sent;
    for (const button of form.querySelectorAll('[aria-busy]')) button.removeAttribute('aria-busy');
  };

  document.addEventListener('submit', async (event) => {
    const { target: form, submitter } = event;
    if (event.defaultPrevented || form.method === 'dialog') return;
    if (form.dataset.sent) {
      event.preventDefault();
      return;
    }
    const question = submitter?.dataset.confirm;
    if (question && !form.dataset.confirmed) {
      event.preventDefault();
      if (!(await ask(question, submitter.textContent.trim()))) return;
      form.dataset.confirmed = 'yes';
      form.requestSubmit(submitter);
      delete form.dataset.confirmed;
      return;
    }
    if (form.method !== 'post') return;
    form.dataset.sent = 'yes';
    submitter?.setAttribute('aria-busy', 'true');
    leaving = true;
    window.setTimeout(() => {
      release(form);
      leaving = false;
    }, WAIT);
  });

  // The browser can bring this page back as it was left.
  window.addEventListener('pageshow', () => {
    leaving = false;
    for (const form of document.querySelectorAll('[data-sent]')) release(form);
  });

  // Long forms have a save bar. Leaving one with changes asks first, in the words of the browser.
  document.addEventListener('input', ({ target }) => {
    if (target.form?.querySelector('.save-bar')) changed.add(target.form);
  });
  window.addEventListener('beforeunload', (event) => {
    if (changed.size > 0 && !leaving) event.preventDefault();
  });

  // Safari does not keep the space of the save bar free when Tab moves on to a field behind it.
  document.addEventListener('focusin', ({ target }) => {
    const bar = target.form?.querySelector('.save-bar');
    if (!bar || bar.contains(target)) return;
    window.requestAnimationFrame(() => {
      const hidden = target.getBoundingClientRect().bottom > bar.getBoundingClientRect().top;
      if (hidden) target.scrollIntoView({ block: 'nearest' });
    });
  });

  // After a mistake, the first field to fix is where typing goes on.
  const wrong = document.querySelector('[aria-invalid="true"]');
  const field = wrong?.matches('fieldset') ? wrong.querySelector('input, select, textarea') : wrong;
  field?.focus();
}

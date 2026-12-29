// On a phone the menus wait behind a button. Runs in the head, so they never flash open first.
// Without JavaScript the button stays hidden and the links stay visible.

document.documentElement.classList.add('js');
document.addEventListener('click', ({ target }) => {
  const button = target.closest('.menu-button');
  if (!button) return;
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
});

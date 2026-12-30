// On a phone the menu waits behind a button and takes the place of the page while it is open. Runs
// in the head, so the links never flash up first. Without JavaScript they are simply there.
{
  const root = document.documentElement;
  root.classList.add('js');
  let scrolledTo = 0;

  const setOpen = (open) => {
    const button = document.querySelector('.menu-button');
    if (!button || open === root.classList.contains('menu-open')) return;
    if (open) scrolledTo = window.scrollY;
    root.classList.toggle('menu-open', open);
    button.setAttribute('aria-expanded', String(open));
    window.scrollTo(0, open ? 0 : scrolledTo);
  };

  document.addEventListener('click', ({ target }) => {
    if (target.closest('.menu-button')) setOpen(!root.classList.contains('menu-open'));
  });
  document.addEventListener('keydown', ({ key }) => {
    if (key === 'Escape') setOpen(false);
  });
  // A wide screen always shows the links, so nothing may stay hidden there.
  window.matchMedia('(max-width: 40rem)').addEventListener('change', () => setOpen(false));
  // The browser can bring this page back as it was left.
  window.addEventListener('pagehide', () => setOpen(false));
}

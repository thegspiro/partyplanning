// Plays a theme's opening and reports that the guest saw the invitation. In a page without an
// opening it only reports. Loaded in <head>, so the party page never flashes up first.
{
  /** Longer than any opening, in case the browser never says that the animation ended. */
  const LONGEST_MS = 6000;
  const root = document.documentElement;
  root.classList.add('js');

  const report = () => {
    const form = document.getElementById('viewed');
    if (!form) return;
    const body = new window.URLSearchParams(new window.FormData(form));
    // Tracking is best effort, so the guest is not bothered when it fails.
    fetch(form.action, { method: 'POST', body, keepalive: true }).catch(() => undefined);
  };

  document.addEventListener('DOMContentLoaded', () => {
    const stage = document.querySelector('.stage');
    if (!stage) {
      report();
      return;
    }
    const invitation = document.getElementById('invitation');
    invitation.inert = true;

    const finish = () => {
      if (root.classList.contains('is-done')) return;
      root.classList.add('is-done');
      invitation.inert = false;
      const title = invitation.querySelector('h1');
      title.tabIndex = -1;
      title.focus({ preventScroll: true });
      window.scrollTo(0, 0);
      const { partyUrl } = stage.dataset;
      if (partyUrl) window.history.replaceState(null, '', partyUrl);
      report();
    };

    stage.querySelector('.skip').addEventListener('click', finish);
    stage.querySelector('.open').addEventListener('click', () => {
      if (root.classList.contains('is-open')) return;
      root.classList.add('is-open');
      window.setTimeout(finish, LONGEST_MS);
    });
    invitation.addEventListener('animationend', (event) => {
      if (event.target === invitation) finish();
    });
  });
}

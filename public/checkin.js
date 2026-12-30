// Lets guests in at the door. The camera keeps running while the part of the page below it changes,
// because phones ask for permission again on every new page. Without JavaScript, guests are found by
// name.
import { decodeQR } from '/assets/qr/decode.js';

// Small enough to read several times a second on a phone, large enough for a code on a screen.
const PICTURE_SIZE = 480;
const BETWEEN_PICTURES = 150;
/** How long a code has to be out of view before it counts again. */
const FORGET_AFTER = 3000;

const scanner = document.getElementById('scanner');
const area = document.getElementById('checkin');
const video = document.getElementById('camera');
const button = document.getElementById('camera-button');
const problem = document.getElementById('camera-problem');
const hint = document.getElementById('camera-hint');
const canvas = document.createElement('canvas');
canvas.width = PICTURE_SIZE;
canvas.height = PICTURE_SIZE;
const context = canvas.getContext('2d', { willReadFrequently: true });

let stream = null;
let isLoading = false;
let lastCode = null;
let lastSeen = 0;

/** Loads a check-in page and shows its part of the page in place of the current one. */
const load = async (address, options) => {
  if (isLoading) return;
  isLoading = true;
  area.setAttribute('aria-busy', 'true');
  problem.textContent = '';
  try {
    const response = await fetch(address, options);
    const page = new window.DOMParser().parseFromString(await response.text(), 'text/html');
    const part = page.getElementById('checkin');
    if (!part) {
      // Signed out, or the party or invite is gone. The page itself says what happened.
      window.location.assign(response.redirected ? response.url : window.location.pathname);
      return;
    }
    area.replaceChildren(...part.childNodes);
    area.toggleAttribute('data-guest', part.hasAttribute('data-guest'));
    const wrong = area.querySelector('[aria-invalid="true"]');
    (wrong ?? area).focus({ preventScroll: true });
    // A guest has to be in view with the buttons, and after that the camera for the next one.
    const next = area.querySelector('.next') ?? (stream ? video : area);
    next.scrollIntoView({ block: 'nearest' });
  } catch {
    problem.textContent = 'The server did not answer. Check the connection and try again.';
  } finally {
    isLoading = false;
    area.removeAttribute('aria-busy');
  }
};

const readCode = () => {
  // The middle of the picture, where people hold the code.
  const side = Math.min(video.videoWidth, video.videoHeight);
  if (side === 0) return null;
  const left = (video.videoWidth - side) / 2;
  const top = (video.videoHeight - side) / 2;
  context.drawImage(video, left, top, side, side, 0, 0, PICTURE_SIZE, PICTURE_SIZE);
  try {
    return decodeQR(context.getImageData(0, 0, PICTURE_SIZE, PICTURE_SIZE));
  } catch {
    // No code in this picture.
    return null;
  }
};

const look = async () => {
  if (!stream) return;
  // While a guest is shown, the next code waits until this one is let in.
  if (!isLoading && !area.hasAttribute('data-guest')) {
    const now = Date.now();
    const code = readCode();
    if (code === null) {
      if (now - lastSeen > FORGET_AFTER) lastCode = null;
    } else {
      const isNew = code !== lastCode;
      lastCode = code;
      lastSeen = now;
      if (isNew) {
        navigator.vibrate?.(60);
        const body = new window.URLSearchParams({ _csrf: scanner.dataset.csrf, code });
        await load(scanner.dataset.scan, { method: 'POST', body });
      }
    }
  } else {
    lastSeen = Date.now();
  }
  window.setTimeout(look, BETWEEN_PICTURES);
};

const stop = () => {
  for (const track of stream?.getTracks() ?? []) track.stop();
  stream = null;
  video.srcObject = null;
  video.hidden = true;
  hint.hidden = false;
  button.textContent = 'Scan codes with the camera';
  button.classList.remove('button-secondary');
};

const start = async () => {
  problem.textContent = '';
  if (!navigator.mediaDevices) {
    problem.textContent =
      'This browser cannot use the camera here. Open the site at its https address, or find guests by name.';
    return;
  }
  button.disabled = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    // The phone can take the camera away, such as for a call.
    for (const track of stream.getTracks()) track.addEventListener('ended', stop);
    // Safari starts a video only once it is in view.
    video.hidden = false;
    hint.hidden = true;
    video.srcObject = stream;
    // Not waited for: the first picture can take a while, and turning the camera off ends the wait
    // with an error.
    video.play().catch(() => undefined);
    button.textContent = 'Turn the camera off';
    button.classList.add('button-secondary');
    lastCode = null;
    void look();
  } catch (error) {
    stop();
    problem.textContent =
      error.name === 'NotAllowedError'
        ? 'The camera is blocked. Allow it for this site in the browser, or find guests by name.'
        : 'The camera could not be started. Find guests by name instead.';
  } finally {
    button.disabled = false;
  }
};

button.addEventListener('click', () => {
  if (stream) stop();
  else void start();
});

// Runs before forms.js, which then leaves these forms alone.
area.addEventListener('submit', (event) => {
  event.preventDefault();
  const { target: form, submitter } = event;
  const fields = new window.URLSearchParams(new window.FormData(form, submitter));
  // The buttons are called "action" too, which hides form.action.
  const address = form.getAttribute('action');
  if (form.method === 'post') void load(address, { method: 'POST', body: fields });
  else void load(`${address}?${fields}`);
});
area.addEventListener('click', (event) => {
  const link = event.target.closest('a');
  if (!link || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  void load(link.href);
});

scanner.hidden = false;

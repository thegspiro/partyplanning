// Runs the browser's passkey prompt for forms marked with data-passkey="create" or "get", then
// submits the form with the answer in its hidden "credential" field.

function toBytes(base64url) {
  const base64 = base64url.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

function toBase64url(buffer) {
  const binary = String.fromCharCode(...new Uint8Array(buffer));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const withBytesId = (credential) => ({ ...credential, id: toBytes(credential.id) });

async function createPasskey(options) {
  const credential = await navigator.credentials.create({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: withBytesId(options.user),
      excludeCredentials: options.excludeCredentials.map(withBytesId),
    },
  });
  const { response } = credential;
  return answer(credential, {
    clientDataJSON: toBase64url(response.clientDataJSON),
    attestationObject: toBase64url(response.attestationObject),
    transports: response.getTransports?.() ?? [],
  });
}

async function getPasskey(options) {
  const credential = await navigator.credentials.get({
    publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      allowCredentials: options.allowCredentials.map(withBytesId),
    },
  });
  const { response } = credential;
  return answer(credential, {
    clientDataJSON: toBase64url(response.clientDataJSON),
    authenticatorData: toBase64url(response.authenticatorData),
    signature: toBase64url(response.signature),
  });
}

function answer(credential, response) {
  return JSON.stringify({
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    response,
  });
}

async function loadOptions(form) {
  const response = await fetch(form.dataset.options, {
    method: 'POST',
    headers: { 'x-csrf-token': form.elements._csrf.value },
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`The server answered ${response.status}`);
  return response.json();
}

function explain(error) {
  if (!window.PublicKeyCredential) return 'This browser does not support passkeys.';
  if (error.name === 'InvalidStateError') return 'This device already has a passkey here.';
  if (error.name === 'NotAllowedError') return 'The passkey prompt was closed or timed out.';
  return 'That did not work. Reload the page and try again.';
}

for (const form of document.querySelectorAll('form[data-passkey]')) {
  const button = form.querySelector('button[type="submit"]');
  const message = form.querySelector('[data-passkey-error]');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    message.textContent = '';
    try {
      const options = await loadOptions(form);
      const run = form.dataset.passkey === 'create' ? createPasskey : getPasskey;
      form.elements.credential.value = await run(options);
      // submit() skips this listener and sends the form normally.
      form.submit();
    } catch (error) {
      message.textContent = explain(error);
      button.disabled = false;
    }
  });
}

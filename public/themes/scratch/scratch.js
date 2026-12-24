// The foil of the scratch-off ticket. Scratching enough of it presses the button that opens the
// invitation, so opening.js does the rest.
{
  /** Half the width of a scratch, in CSS pixels. */
  const BRUSH = 22;
  const stage = document.querySelector('.stage');
  const canvas = stage.querySelector('.ticket-foil');
  const picture = stage.querySelector('.ticket-picture');
  const share = Number(canvas.dataset.share) / 100;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  let scale = 1;
  let moves = 0;
  let last = null;

  const isOpen = () => document.documentElement.classList.contains('is-open');

  /** The same every time, so the foil does not change when it is painted again. */
  function* speckles() {
    let seed = 7;
    for (;;) {
      seed = (seed * 16807) % 2147483647;
      yield seed / 2147483647;
    }
  }

  const paintPicture = (width, height) => {
    const { naturalWidth, naturalHeight } = picture;
    const zoom = Math.max(width / naturalWidth, height / naturalHeight);
    const [w, h] = [naturalWidth * zoom, naturalHeight * zoom];
    context.drawImage(picture, (width - w) / 2, (height - h) / 2, w, h);
  };

  const paintFoil = (width, height) => {
    const colors = window.getComputedStyle(document.documentElement);
    context.fillStyle = colors.getPropertyValue('--foil').trim();
    context.fillRect(0, 0, width, height);
    const shine = context.createLinearGradient(0, 0, width, height);
    shine.addColorStop(0, 'rgb(255 255 255 / 0.45)');
    shine.addColorStop(0.35, 'rgb(255 255 255 / 0)');
    shine.addColorStop(0.5, 'rgb(255 255 255 / 0.35)');
    shine.addColorStop(0.65, 'rgb(0 0 0 / 0.08)');
    shine.addColorStop(1, 'rgb(255 255 255 / 0.3)');
    context.fillStyle = shine;
    context.fillRect(0, 0, width, height);
    const random = speckles();
    const next = () => random.next().value;
    for (let count = 0; count < 260; count += 1) {
      context.fillStyle = next() > 0.5 ? 'rgb(255 255 255 / 0.7)' : 'rgb(0 0 0 / 0.12)';
      context.fillRect(next() * width, next() * height, 1.2 * scale, 1.2 * scale);
    }
    context.fillStyle = colors.getPropertyValue('--on-foil').trim();
    context.textAlign = 'center';
    context.textBaseline = 'middle';
    context.font = `700 ${Math.round(15 * scale)}px system-ui, sans-serif`;
    context.fillText('✦  S C R A T C H   H E R E  ✦', width / 2, height / 2, width * 0.9);
  };

  /** Covers the ticket again, for example after the phone was turned. */
  const cover = () => {
    scale = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(canvas.clientWidth * scale);
    canvas.height = Math.round(canvas.clientHeight * scale);
    last = null;
    if (picture?.complete && picture.naturalWidth > 0) paintPicture(canvas.width, canvas.height);
    else paintFoil(canvas.width, canvas.height);
    canvas.classList.add('is-painted');
  };

  const point = (event) => {
    const { left, top } = canvas.getBoundingClientRect();
    return { x: (event.clientX - left) * scale, y: (event.clientY - top) * scale };
  };

  const scratch = (from, to) => {
    context.globalCompositeOperation = 'destination-out';
    context.lineCap = 'round';
    context.lineWidth = BRUSH * 2 * scale;
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
    context.globalCompositeOperation = 'source-over';
  };

  /** Looks at every 16th pixel, which is close enough and quick on a phone. */
  const openWhenCleared = () => {
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    let clear = 0;
    for (let alpha = 3; alpha < data.length; alpha += 64) if (data[alpha] < 128) clear += 1;
    if (clear / (data.length / 64) >= share) stage.querySelector('.open').click();
  };

  canvas.addEventListener('pointerdown', (event) => {
    if (isOpen() || !event.isPrimary) return;
    canvas.setPointerCapture(event.pointerId);
    last = point(event);
    scratch(last, last);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!last || isOpen() || !event.isPrimary) return;
    const next = point(event);
    scratch(last, next);
    last = next;
    moves += 1;
    if (moves % 8 === 0) openWhenCleared();
  });
  for (const type of ['pointerup', 'pointercancel']) {
    canvas.addEventListener(type, () => {
      if (last && !isOpen()) openWhenCleared();
      last = null;
    });
  }
  window.addEventListener('resize', () => {
    // Phones also report a resize when the address bar hides, which must not undo the scratching.
    const changed = canvas.width !== Math.round(canvas.clientWidth * scale);
    if (changed && canvas.clientWidth > 0 && !isOpen()) cover();
  });

  cover();
  if (picture && !picture.complete) picture.addEventListener('load', cover);
}

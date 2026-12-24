// The instant photo develops a little with every wave. The last tap goes on to opening.js, which
// opens the invitation.
{
  const TAPS = 4;
  /** What the hint says after each tap but the last. */
  const HINTS = ['Keep waving it, something is showing', 'It is coming through', 'One more wave'];
  const stage = document.querySelector('.stage');
  const photo = stage.querySelector('.photo');
  const hint = stage.querySelector('.opening-hint');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let taps = 0;

  /** Starts the wave again, unless it is still in full swing. */
  const wave = () => {
    for (const animation of photo.getAnimations()) {
      const { progress } = animation.effect.getComputedTiming();
      if (animation.animationName === 'wave' && progress > 0.5) {
        animation.currentTime = 0;
        animation.play();
      }
    }
  };

  // While capturing, so that it comes before the click in opening.js.
  stage.addEventListener(
    'click',
    (event) => {
      // Without motion there is nothing to wave, so one tap is enough.
      if (!event.target.matches('.open') || taps >= TAPS || reducedMotion.matches) return;
      taps += 1;
      wave();
      if (taps === TAPS) return;
      event.stopPropagation();
      photo.dataset.taps = taps;
      hint.textContent = HINTS[taps - 1];
    },
    { capture: true },
  );
}

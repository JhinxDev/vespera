/** A tap this soon after another one is the second half of a double tap, not an answer. */
export const DOUBLE_CLICK_MS = 600;

let ignoreUntil = 0;

/**
 * Call this when buttons moved or a question says something new. Whoever taps in that moment means
 * what was there before, so taps do nothing until there was a short pause. The promise ends when they
 * count again. The keyboard keeps working, because its focus does not depend on the place.
 */
export async function ignoreTapsBriefly(): Promise<void> {
  ignoreUntil = performance.now() + DOUBLE_CLICK_MS;
  while (performance.now() < ignoreUntil) {
    await new Promise(resolve => setTimeout(resolve, ignoreUntil - performance.now()));
  }
}

window.addEventListener(
  "click",
  event => {
    const isFromKeyboard = event.detail === 0;
    if (isFromKeyboard || performance.now() >= ignoreUntil) return;
    event.preventDefault();
    event.stopPropagation();
    // Whoever keeps tapping has not looked yet.
    ignoreUntil = performance.now() + DOUBLE_CLICK_MS;
  },
  true,
);

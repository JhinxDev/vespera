/** A click this soon after another one is the second half of a double click, not an answer. */
export const DOUBLE_CLICK_MS = 600;

/** Wait for this before buttons move or disappear, or a double click lands on whatever takes their place. */
export function doubleClickIsOver(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, DOUBLE_CLICK_MS));
}

/**
 * Call this right after buttons moved. Whoever taps in that moment means the button they saw, not
 * the one that is under their finger now, so taps do nothing for a moment. The keyboard keeps
 * working, because its focus does not depend on the place.
 */
export function ignoreTapsBriefly(): void {
  const ignore = (event: MouseEvent) => {
    const isFromKeyboard = event.detail === 0;
    if (isFromKeyboard) return;
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener("click", ignore, true);
  setTimeout(() => window.removeEventListener("click", ignore, true), DOUBLE_CLICK_MS);
}

import { useLayoutEffect, useRef } from "react";

/** A tap this soon after another one is the second half of a double tap, not an answer. */
export const DOUBLE_CLICK_MS = 600;

let ignoreUntil = 0;

function ignoreTapsBriefly() {
  ignoreUntil = performance.now() + DOUBLE_CLICK_MS;
}

/**
 * Taps do nothing for a moment after this text changed. It stands for what the page shows at one
 * place: when that changes, another button can be under the finger or a question says something new,
 * and whoever taps in that moment means what was there before. The keyboard keeps working, because its
 * focus does not depend on the place. Nothing is ignored after `null`, which is for a page that is
 * still loading.
 */
export function usePauseAfterChange(shown: string | null) {
  const previous = useRef(shown);
  useLayoutEffect(() => {
    if (previous.current !== null && previous.current !== shown) ignoreTapsBriefly();
    previous.current = shown;
  }, [shown]);
}

window.addEventListener(
  "click",
  event => {
    const isFromKeyboard = event.detail === 0;
    if (isFromKeyboard || performance.now() >= ignoreUntil) return;
    event.preventDefault();
    event.stopPropagation();
    // Whoever keeps tapping has not looked yet.
    ignoreTapsBriefly();
  },
  true,
);

/** A click this soon after another one is the second half of a double click, not an answer. */
export const DOUBLE_CLICK_MS = 600;

/** Wait for this before buttons move or disappear, or a double click lands on whatever takes their place. */
export function doubleClickIsOver(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, DOUBLE_CLICK_MS));
}

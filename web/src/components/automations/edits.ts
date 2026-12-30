/** What was typed and is not saved yet, apart from what the server says, so a refresh cannot overwrite it. */
export type Edits<F> = Partial<F>;

/** Typing the saved value again is no edit any more. */
export function withEdit<F extends object, K extends keyof F>(edits: Edits<F>, saved: F, key: K, value: F[K]): Edits<F> {
  const next = { ...edits };
  if (Object.is(saved[key], value)) delete next[key];
  else next[key] = value;
  return next;
}

export const shownValues = <F extends object>(saved: F, edits: Edits<F>): F => ({ ...saved, ...edits });

export const hasEdits = (edits: object): boolean => Object.keys(edits).length > 0;

/** After a save. What was changed while the request was on its way is still unsaved. */
export function withoutSent<F extends object>(edits: Edits<F>, sent: Edits<F>): Edits<F> {
  const next = { ...edits };
  for (const key of Object.keys(sent) as Array<keyof F>) {
    if (Object.is(next[key], sent[key])) delete next[key];
  }
  return next;
}

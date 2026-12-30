export const X_LIMIT = 280;

/** What of a text goes out on X and what is cut off. Never splits an emoji in half. */
export function cutForX(text: string): { kept: string; cut: string } {
  let end = Math.min(X_LIMIT, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  return { kept: text.slice(0, end), cut: text.slice(end) };
}

/** Shows before saving what a long text loses on X. */
export function XCutNote({ text }: { text: string }) {
  const { cut } = cutForX(text);
  if (!cut) return null;
  return (
    <p className="mt-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-xs text-[var(--text-secondary)]">
      <strong className="font-semibold text-[var(--text-warning)]">X posts the first {X_LIMIT} characters.</strong> This is
      cut off: <span className="break-words line-through">{cut.length > 160 ? `${cut.slice(0, 160)}...` : cut}</span>
    </p>
  );
}

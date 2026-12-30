import { useId, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { DOUBLE_CLICK_MS } from "../doubleClick";

const button =
  "vsp-transition vsp-press vsp-tap flex-1 rounded-lg px-3 py-2.5 text-[13px] disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none sm:py-2";
export const primaryButton = `${button} bg-[var(--accent-primary)] font-semibold text-white enabled:hover:brightness-110`;
export const secondaryButton = `${button} border border-[var(--border-strong)] bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)] enabled:hover:bg-[var(--bg-hover)]`;
const dangerButton = `${button} bg-rose-600 font-semibold text-white enabled:hover:bg-rose-500`;

interface ConfirmQuestionProps {
  title: string;
  /** Says what a yes does. */
  children: ReactNode;
  confirmLabel: string;
  keepLabel: string;
  /** Puts the button that changes nothing on the left. It should be where the button was that asked. */
  keepFirst?: boolean;
  /** For something that cannot be undone. */
  isDanger?: boolean;
  busy: boolean;
  /** From `performance.now()`. A tap right after that is the second half of a double tap. */
  askedAt: number;
  onConfirm: () => void;
  onKeep: () => void;
}

/**
 * Asks before something important and stands in place of the buttons that led here. Whoever shows it
 * also calls `usePauseAfterChange`, so that a double tap cannot answer it.
 */
export function ConfirmQuestion({
  title,
  children,
  confirmLabel,
  keepLabel,
  keepFirst = false,
  isDanger = false,
  busy,
  askedAt,
  onConfirm,
  onKeep,
}: ConfirmQuestionProps) {
  const id = useId();
  const confirmButton = (
    <button type="button" disabled={busy} onClick={onConfirm} className={isDanger ? dangerButton : primaryButton}>
      {confirmLabel}
    </button>
  );
  const keepButton = (
    <button
      type="button"
      autoFocus
      disabled={busy}
      onClick={() => {
        if (performance.now() - askedAt >= DOUBLE_CLICK_MS) onKeep();
      }}
      className={secondaryButton}
    >
      {keepLabel}
    </button>
  );

  return (
    <div
      role="group"
      aria-labelledby={id}
      onKeyDown={e => {
        if (e.key !== "Escape") return;
        // Escape answers the question, not the dialog around it, and not at all while it works.
        e.preventDefault();
        e.stopPropagation();
        if (!busy) onKeep();
      }}
      className="flex flex-wrap items-center justify-between gap-3 text-[13px]"
    >
      <p id={id} className="min-w-0 max-w-[75ch] leading-relaxed text-[var(--text-secondary)]">
        <strong className="font-semibold text-[var(--text-primary)]">{title}</strong> {children}
      </p>
      <div className="ml-auto flex w-full gap-2 sm:w-auto">
        {keepFirst && keepButton}
        {confirmButton}
        {!keepFirst && keepButton}
      </div>
    </div>
  );
}

/** Closes a question and gives the keyboard focus back to the button that asked, if it is still there. */
export function closeQuestion(close: () => void, askedById: string, onFocusLost: () => void): void {
  flushSync(close);
  if (document.activeElement !== document.body) return;
  const button = document.getElementById(askedById);
  if (button instanceof HTMLButtonElement && !button.disabled) button.focus();
  else onFocusLost();
}

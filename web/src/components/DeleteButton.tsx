import { Trash2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { usePauseAfterChange } from "../doubleClick";
import { closeQuestion, ConfirmQuestion } from "./ConfirmQuestion";
import type { NotifyFn } from "./ToastStack";

interface DeleteButtonProps {
  /** Accessible name and tooltip of the button, such as "Delete feed". */
  label: string;
  /** The question, such as "Delete this feed?". */
  title: string;
  /** Says what a yes does. */
  description: ReactNode;
  /** Repeats the action, such as "Delete feed". */
  confirmLabel: string;
  keepLabel?: string;
  onDelete: () => Promise<unknown>;
  onNotify: NotifyFn;
  /** Shown as a toast once it is done. */
  doneMessage?: string;
  disabled?: boolean;
  className?: string;
  /** What the button shows. A trash icon when empty. */
  children?: ReactNode;
}

/**
 * A delete button that asks in place before it does anything, and shows an error toast when the server
 * says no. The question takes the whole width, so put it where a new line is fine (a `flex-wrap` row).
 *
 *     <DeleteButton
 *       label="Delete feed"
 *       title="Delete this feed?"
 *       description="Vespera stops importing from it. Posts that it made stay."
 *       confirmLabel="Delete feed"
 *       onDelete={async () => { await api.del(`/api/rss/${feed.id}`); await onRefresh(); }}
 *       onNotify={onNotify}
 *     />
 */
export function DeleteButton({
  label,
  title,
  description,
  confirmLabel,
  keepLabel = "Keep it",
  onDelete,
  onNotify,
  doneMessage,
  disabled,
  className = "vsp-icon-button text-[var(--text-danger)]",
  children,
}: DeleteButtonProps) {
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  usePauseAfterChange(askedAt === null ? "" : String(askedAt));

  const focusPage = () => document.querySelector("main")?.focus({ preventScroll: true });
  const close = () => closeQuestion(() => setAskedAt(null), id, focusPage);

  async function confirm() {
    setBusy(true);
    try {
      await onDelete();
      if (doneMessage) onNotify("success", doneMessage);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
    close();
  }

  if (askedAt === null) {
    return (
      <button
        type="button"
        id={id}
        disabled={disabled}
        onClick={() => setAskedAt(performance.now())}
        aria-label={children ? undefined : label}
        title={label}
        className={className}
      >
        {children ?? <Trash2 className="h-4 w-4" aria-hidden="true" />}
      </button>
    );
  }

  return (
    <div className="w-full basis-full">
      <ConfirmQuestion
        key={askedAt}
        title={title}
        confirmLabel={busy ? "Deleting..." : confirmLabel}
        keepLabel={keepLabel}
        keepFirst
        isDanger
        busy={busy}
        askedAt={askedAt}
        onConfirm={() => void confirm()}
        onKeep={close}
      >
        {description}
      </ConfirmQuestion>
    </div>
  );
}

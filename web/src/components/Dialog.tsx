import { X } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";

/** Open dialogs, the newest last. Toasts render inside the newest one, or the dialog would cover them. */
let openDialogs: HTMLDialogElement[] = [];
const listeners = new Set<() => void>();

function setOpenDialogs(next: HTMLDialogElement[]) {
  openDialogs = next;
  for (const listener of listeners) listener();
}

export function useTopDialog(): HTMLDialogElement | null {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => openDialogs.at(-1) ?? null,
  );
}

export type DialogPlacement = "center" | "right" | "left" | "top" | "full";

interface DialogProps {
  /** Heading of the dialog and its accessible name. Comes with a close button. */
  title?: ReactNode;
  /** A small line under the title. */
  description?: ReactNode;
  /** Accessible name for a dialog that brings its own header instead of `title`. */
  label?: string;
  /**
   * Someone asks to close: Escape, a tap on the backdrop or the close button. The dialog stays open until
   * the caller stops rendering it, so it can ask first.
   */
  onClose: () => void;
  placement?: DialogPlacement;
  /** For `center`, such as "32rem". */
  width?: string;
  /** Stays below the scrolling content. Buttons there can submit a form inside with `form="id"`. */
  footer?: ReactNode;
  className?: string;
  closeLabel?: string;
  children: ReactNode;
}

/**
 * A modal dialog on the native `<dialog>`: focus stays inside, comes back to where it was afterwards,
 * and everything behind it is out of reach. Rendering it opens it. An element with `data-autofocus`
 * gets the keyboard focus, otherwise the first control does.
 *
 *     {open && (
 *       <Dialog title="Rename feed" onClose={() => setOpen(false)} footer={<button form="rename">Save</button>}>
 *         <form id="rename">...</form>
 *       </Dialog>
 *     )}
 */
export function Dialog({
  title,
  description,
  label,
  onClose,
  placement = "center",
  width,
  footer,
  className = "",
  closeLabel = "Close",
  children,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const pressedBackdrop = useRef(false);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    const returnTo = document.activeElement;
    dialog.showModal();
    setOpenDialogs([...openDialogs, dialog]);
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => {
      setOpenDialogs(openDialogs.filter(other => other !== dialog));
      dialog.close();
      if (returnTo instanceof HTMLElement && returnTo.isConnected && returnTo !== document.body) {
        returnTo.focus({ preventScroll: true });
      }
    };
  }, []);

  // Events of a dialog inside this one bubble here in React, so only this dialog's own count.
  function handleKeyDown(e: KeyboardEvent) {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  }

  function handleCancel(e: SyntheticEvent) {
    if (e.target !== ref.current) return;
    e.preventDefault();
    onClose();
  }

  /** A browser may close a dialog by itself, after Escape twice. It comes back, and the caller decides. */
  function handleNativeClose(e: SyntheticEvent) {
    const dialog = ref.current;
    if (e.target !== dialog || !dialog?.isConnected || dialog.open) return;
    dialog.showModal();
    onClose();
  }

  function handleClick(e: MouseEvent) {
    // A drag that starts inside and ends on the backdrop must not close anything.
    if (e.target === ref.current && pressedBackdrop.current) onClose();
  }

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-modal="true"
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : label}
      data-placement={placement}
      style={width ? ({ "--dialog-width": width } as CSSProperties) : undefined}
      className="vsp-dialog"
      onKeyDown={handleKeyDown}
      onCancel={handleCancel}
      onClose={handleNativeClose}
      onMouseDown={e => {
        pressedBackdrop.current = e.target === ref.current;
      }}
      onClick={handleClick}
    >
      <div className={`vsp-dialog-panel ${className}`}>
        {title && (
          <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3">
            <div className="min-w-0 py-1">
              <h2 id={titleId} className="text-[15px] font-semibold text-[var(--text-primary)]">
                {title}
              </h2>
              {description && <p className="text-xs text-[var(--text-muted)]">{description}</p>}
            </div>
            <button type="button" onClick={onClose} aria-label={closeLabel} className="vsp-icon-button -mr-2">
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}
        {title ? <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div> : children}
        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </dialog>
  );
}

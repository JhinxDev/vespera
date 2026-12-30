import { AlertTriangle, CheckCircle2, Info, ShieldAlert, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTopDialog } from "./Dialog";

export type ToastTone = "success" | "warning" | "error" | "info";

export interface ToastItem {
  id: string;
  tone: ToastTone;
  text: string;
}

export type NotifyFn = (tone: ToastTone, text: string) => void;

const TONES = {
  success: { icon: CheckCircle2, border: "border-emerald-500/45", color: "text-[var(--text-success)]" },
  warning: { icon: AlertTriangle, border: "border-amber-500/50", color: "text-[var(--text-warning)]" },
  error: { icon: ShieldAlert, border: "border-rose-500/50", color: "text-[var(--text-danger)]" },
  info: { icon: Info, border: "border-sky-500/45", color: "text-[var(--text-info)]" },
} as const;

export function ToastStack({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // An open dialog makes everything outside it unreachable, so the messages move inside it.
  const dialog = useTopDialog();

  useLayoutEffect(() => {
    const stack = ref.current;
    if (!stack?.showPopover) return;
    // Shown again on every change, so it lies above a dialog that opened later.
    if (stack.matches(":popover-open")) stack.hidePopover();
    if (toasts.length > 0) stack.showPopover();
  }, [toasts, dialog]);

  return createPortal(
    <div ref={ref} popover="manual" aria-live="polite" aria-label="Notifications" className="vsp-toasts">
      {toasts.map(toast => {
        const { icon: Icon, border, color } = TONES[toast.tone];
        return (
          <div
            key={toast.id}
            data-testid="toast-item"
            role="status"
            className={`flex items-start gap-2.5 rounded-xl border bg-[var(--bg-surface)] px-4 py-3 text-[13px] text-[var(--text-primary)] shadow-2xl ${border}`}
          >
            <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${color}`} aria-hidden="true" />
            <span className="flex-1 leading-relaxed">{toast.text}</span>
            <button type="button" onClick={() => onDismiss(toast.id)} aria-label="Dismiss notification" className="vsp-icon-button -my-1 -mr-2">
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>,
    dialog ?? document.body,
  );
}

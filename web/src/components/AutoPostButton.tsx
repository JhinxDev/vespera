import { Pause, Play } from "lucide-react";

/** Shows whether Auto-Post runs, and switches it. The width stays the same in both states. */
export function AutoPostButton({
  enabled,
  busy,
  onClick,
  className = "",
}: {
  /** Undefined while the page is still loading. */
  enabled?: boolean;
  busy: boolean;
  onClick: () => void;
  className?: string;
}) {
  if (enabled === undefined) return <span aria-hidden="true" className={`h-9 w-44 ${className}`} />;
  const Icon = enabled ? Pause : Play;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      title={enabled ? "Auto-Post is active (click to pause)" : "Auto-Post is paused (click to enable)"}
      className={`vsp-transition vsp-press vsp-tap h-9 w-44 shrink-0 items-center justify-center gap-1.5 rounded-xl border text-[13px] font-semibold disabled:opacity-60 ${
        enabled
          ? "border-emerald-500/35 bg-emerald-500/12 text-[var(--text-success)] hover:bg-emerald-500/20"
          : "border-amber-500/35 bg-amber-500/12 text-[var(--text-warning)] hover:bg-amber-500/20"
      } ${className}`}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {enabled ? "Auto-Post: ON" : "Auto-Post: Paused"}
    </button>
  );
}

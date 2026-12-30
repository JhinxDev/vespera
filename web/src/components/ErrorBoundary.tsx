import { RefreshCw } from "lucide-react";
import { Component, type ReactNode } from "react";
import { isLoadError, useNewVersion } from "../appUpdate";
import { Dialog } from "./Dialog";

interface Props {
  children: ReactNode;
  fallback: (error: Error) => ReactNode;
}

/** Keeps a broken part from taking the whole app down. Give it a `key` to start over. */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
  }
}

export const reloadButton =
  "vsp-transition vsp-press vsp-tap inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-[var(--accent-hover)]";

/** Stands where a view or the whole app would be. */
export function ViewError({ error }: { error: Error }) {
  const updated = useNewVersion();
  // The banner above the page says already that Vespera was updated.
  const message = updated
    ? "Reload to open this part with the new version."
    : isLoadError(error)
      ? "This part did not load. Check your connection, then reload."
      : "This page ran into a problem. Reload to try again.";
  return (
    <div role="alert" className="vsp-card flex flex-col items-start gap-3 p-5 text-[13px]">
      <p className="text-sm font-semibold text-[var(--text-primary)]">{message}</p>
      {!updated && !isLoadError(error) && <p className="text-[var(--text-muted)]">{error.message}</p>}
      <button type="button" className={reloadButton} onClick={() => window.location.reload()}>
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        Reload
      </button>
    </div>
  );
}

/** Stands above the page once the server runs a newer version than this tab. */
export function UpdateNotice() {
  if (!useNewVersion()) return null;
  return (
    <div role="status" className="vsp-card mb-3 flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 text-[13px]">
      <span className="font-medium text-[var(--text-primary)]">Vespera was updated. Reload to use the new version.</span>
      <button type="button" className={reloadButton} onClick={() => window.location.reload()}>
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        Reload
      </button>
    </div>
  );
}

/** Around a dialog that loads on demand: a failure shows in a dialog of its own, which can be closed. */
export function OverlayBoundary({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <ErrorBoundary
      fallback={error => (
        <Dialog label="This window did not open" onClose={onClose} width="28rem">
          <ViewError error={error} />
          <button type="button" onClick={onClose} className="vsp-button m-3 self-end">
            Close
          </button>
        </Dialog>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

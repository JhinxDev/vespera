import { formatDateTimeZoned } from "../format";
import type { PublishAttempt } from "../types";

/** Loading until `attempts` arrives, and `failed` when the request did. */
export type History = PublishAttempt[] | "loading" | "failed";

export function isSafeEvidenceName(name?: string): name is string {
  return Boolean(name && /^[a-zA-Z0-9._-]+$/.test(name));
}

/** Every time Vespera tried to publish this post. */
export function AttemptHistory({
  history,
  onRetry,
  onShowEvidence,
}: {
  history: History;
  onRetry: () => void;
  onShowEvidence: (url: string) => void;
}) {
  return (
    <div className="border-t border-[var(--border-subtle)] pt-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
        Execution history{Array.isArray(history) ? ` (${history.length})` : ""}
      </h3>
      {history === "loading" ? (
        <p className="text-xs text-[var(--text-muted)]">Loading history...</p>
      ) : history === "failed" ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-danger)]">
          <span>The history could not be loaded.</span>
          <button type="button" onClick={onRetry} className="vsp-button">
            Try again
          </button>
        </div>
      ) : history.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">No execution attempts recorded yet.</p>
      ) : (
        <ul className="space-y-2">
          {history.map(att => (
            <li key={att.id} className="vsp-subcard rounded-lg p-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--text-primary)]">{att.outcome.replace(/_/g, " ")}</span>
                <time dateTime={att.finishedAt} className="tabular-nums text-[var(--text-muted)]">
                  {formatDateTimeZoned(att.finishedAt)}
                </time>
              </div>
              <p className="mt-1 break-words text-[var(--text-secondary)]">{att.message}</p>
              {isSafeEvidenceName(att.screenshotFile) && (
                <button
                  type="button"
                  onClick={() => onShowEvidence(`/api/evidence/${att.screenshotFile}`)}
                  className="vsp-tap mt-1 min-h-7 break-all text-left font-medium text-[var(--accent-text)] hover:underline"
                >
                  View screenshot evidence ({att.screenshotFile})
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

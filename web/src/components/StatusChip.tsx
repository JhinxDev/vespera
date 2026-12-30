import { statusColorClasses } from "../api";
import { jobStatusLabel } from "../jobGroups";
import type { JobStatus } from "../types";

/**
 * The status of a post. A waiting post whose account is switched off shows "Paused" (see `isPausedJob`).
 *
 *     <StatusChip status={job.status} paused={isPausedJob(job, activeAccounts)} />
 */
export function StatusChip({ status, paused, className = "" }: { status: JobStatus; paused?: boolean; className?: string }) {
  return (
    <span
      className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-semibold first-letter:uppercase ${
        paused
          ? "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
          : statusColorClasses(status)
      } ${className}`}
      title={paused ? "Its account is switched off, so it does not go out." : undefined}
    >
      {paused ? "Paused" : jobStatusLabel(status)}
    </span>
  );
}

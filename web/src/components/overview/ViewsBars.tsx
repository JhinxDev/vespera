import { useState, type KeyboardEvent } from "react";
import { formatCompact, formatNumber } from "../../format";
import type { AnalyticsTimeBucket } from "../../types";
import { shortDate } from "../calendar/days";
import { noun } from "./words";

/** "Dec 24", or "Dec 21 to Dec 27" for a week. */
export const bucketName = (bucket: AnalyticsTimeBucket) =>
  bucket.startDate === bucket.endDate
    ? shortDate(bucket.startDate)
    : `${shortDate(bucket.startDate)} to ${shortDate(bucket.endDate)}`;

/** A period without a reading, or the newest one before any view was counted in it. */
export const hasNoData = (bucket: AnalyticsTimeBucket, buckets: AnalyticsTimeBucket[]) =>
  bucket.daysCovered === 0 || (bucket.viewsGained === 0 && bucket === buckets.at(-1));

/** One series of bars. A pointer or the arrow keys pick a bar, and the line above names it. */
export function ViewsBars({ buckets, weekly }: { buckets: AnalyticsTimeBucket[]; weekly: boolean }) {
  const [picked, setPicked] = useState<number | null>(null);
  const max = Math.max(1, ...buckets.map(bucket => bucket.viewsGained));
  const active = picked === null ? undefined : buckets[picked];
  const last = buckets.length - 1;
  const labelled = new Set([0, Math.floor(last / 2), last]);

  function move(event: KeyboardEvent) {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    setPicked(index => Math.min(last, Math.max(0, (index ?? last) + step)));
  }

  return (
    <div>
      <p aria-live="polite" className="mb-1 text-xs tabular-nums text-[var(--text-muted)]">
        {!active
          ? `Best ${weekly ? "week" : "day"}: ${formatCompact(max)} ${noun(max, "view")}`
          : `${bucketName(active)}: ${hasNoData(active, buckets) ? "no data yet" : `${formatNumber(active.viewsGained)} ${noun(active.viewsGained, "view")}`}`}
      </p>
      <div
        role="group"
        tabIndex={0}
        aria-label="Views per period. Use the left and right arrow keys."
        onKeyDown={move}
        onPointerLeave={() => setPicked(null)}
        onBlur={() => setPicked(null)}
        className="flex h-32 items-end gap-0.5 border-b border-[var(--border-strong)]"
      >
        {buckets.map((bucket, index) => (
          <div
            key={bucket.key}
            onPointerEnter={() => setPicked(index)}
            className="flex h-full min-w-0 flex-1 items-end justify-center"
          >
            {hasNoData(bucket, buckets) ? (
              <div className="h-10 w-full max-w-6 rounded-t-[4px] border border-b-0 border-dashed border-[var(--text-muted)]" />
            ) : (
              <div
                style={{ height: `${(bucket.viewsGained / max) * 100}%` }}
                className={`w-full max-w-6 rounded-t-[4px] bg-[var(--accent-primary)] ${
                  bucket.viewsGained > 0 ? "min-h-0.5" : ""
                } ${picked !== null && picked !== index ? "opacity-45" : ""}`}
              />
            )}
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between gap-2 text-xs tabular-nums text-[var(--text-muted)]">
        {buckets.map((bucket, index) =>
          labelled.has(index) ? (
            <span key={bucket.key}>
              {index === last && hasNoData(bucket, buckets) ? "No data yet" : shortDate(bucket.startDate)}
            </span>
          ) : null,
        )}
      </div>
    </div>
  );
}

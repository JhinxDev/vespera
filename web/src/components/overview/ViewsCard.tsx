import { RefreshCw } from "lucide-react";
import { formatNumber } from "../../format";
import type { AnalyticsRange } from "../../types";
import { Skeleton } from "../Skeleton";
import type { ViewsReport } from "./useViewsReport";
import { bucketName, hasNoData, ViewsBars } from "./ViewsBars";
import { noun } from "./words";

const RANGES: Array<{ id: AnalyticsRange; label: string; phrase: string }> = [
  { id: "7d", label: "7 days", phrase: "in the last 7 days" },
  { id: "30d", label: "30 days", phrase: "in the last 30 days" },
  { id: "90d", label: "90 days", phrase: "in the last 90 days" },
  { id: "all", label: "All", phrase: "since the first sync" },
];

interface ViewsCardProps {
  range: AnalyticsRange;
  onRange: (range: AnalyticsRange) => void;
  views: ViewsReport;
  syncing: boolean;
  onSync: () => void;
}

export function ViewsCard({ range, onRange, views, syncing, onSync }: ViewsCardProps) {
  return (
    <section aria-labelledby="views-heading" className="vsp-card space-y-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="views-heading" className="text-sm font-semibold text-[var(--text-primary)]">
          Views
        </h2>
        <div role="group" aria-label="Time range" className="flex gap-1">
          {RANGES.map(option => (
            <button
              key={option.id}
              type="button"
              aria-pressed={range === option.id}
              onClick={() => onRange(option.id)}
              className={`vsp-transition vsp-tap rounded-lg px-2.5 py-1 text-xs font-medium whitespace-nowrap pointer-coarse:min-w-11 ${
                range === option.id
                  ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      <Body range={range} views={views} />
      <div className="flex justify-end">
        <button type="button" disabled={syncing} onClick={onSync} className="vsp-button">
          <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
          {syncing ? "Syncing..." : "Sync now"}
        </button>
      </div>
    </section>
  );
}

function Body({ range, views }: Pick<ViewsCardProps, "range" | "views">) {
  if (views.status === "loading") {
    return (
      <div role="status" aria-label="Loading views">
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  if (views.status === "error") {
    return (
      <div role="alert" className="flex flex-col items-start gap-2 py-4 text-[13px]">
        <p className="font-medium text-[var(--text-primary)]">The views did not load.</p>
        <p className="text-[var(--text-muted)]">{views.message}</p>
        <button type="button" onClick={views.retry} className="vsp-button">
          Try again
        </button>
      </div>
    );
  }
  const series = views.report.timeSeries;
  if (!views.report.hasLiveData || !series || series.buckets.length === 0) {
    return (
      <p className="py-6 text-[13px] text-[var(--text-secondary)]">
        No views are recorded yet. They show up after the first sync.
      </p>
    );
  }
  const phrase = RANGES.find(option => option.id === range)?.phrase;
  return (
    <>
      <p className="text-[13px] text-[var(--text-secondary)]">
        <strong className="text-lg font-semibold tabular-nums text-[var(--text-primary)]">
          {formatNumber(series.viewsGained)}
        </strong>{" "}
        {noun(series.viewsGained, "view")} {phrase}
        {series.followersGained > 0 &&
          `, ${formatNumber(series.followersGained)} new ${noun(series.followersGained, "follower")}`}
      </p>
      <ViewsBars key={range} buckets={series.buckets} weekly={series.granularity === "weekly"} />
      <details className="vsp-details text-xs text-[var(--text-secondary)]">
        <summary className="vsp-tap">Show as a table</summary>
        <div className="mt-1 max-h-48 overflow-auto">
          <table className="w-full tabular-nums">
            <thead className="sr-only">
              <tr>
                <th>Period</th>
                <th>Views</th>
              </tr>
            </thead>
            <tbody>
              {series.buckets.map(bucket => (
                <tr key={bucket.key} className="border-t border-[var(--border-subtle)]">
                  <td className="py-1">{bucketName(bucket)}</td>
                  <td className="py-1 text-right">
                    {hasNoData(bucket, series.buckets) ? "No data yet" : formatNumber(bucket.viewsGained)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

import { useState } from "react";
import { formatDuration, formatNumber } from "../../format";
import type { ChannelConfig, VideoIntelligenceReport } from "../../types";
import { percent, shortDate } from "./report";

interface Props {
  report: VideoIntelligenceReport;
  channelId: string;
  channels: ChannelConfig[];
}

export function Why({ report, channelId, channels }: Props) {
  const retention = report.retentionSummary;
  const stayed = retention?.avgViewedVsSwipedPct ?? retention?.channelStayedToWatchPct;
  const [allSeries, setAllSeries] = useState(false);
  const series = (report.cohorts ?? [])
    .filter(c => channelId === "all" || c.channelId === channelId)
    .sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  // The newest two batches of each channel are enough to see which way it goes.
  const shown = allSeries
    ? series
    : series.filter(batch => series.filter(other => other.channelId === batch.channelId).indexOf(batch) < 2);
  const facts = [
    stayed !== undefined ? `${stayed}% of viewers stayed instead of swiping away.` : "",
    retention?.avgRetentionPct !== undefined ? `On average they saw ${retention.avgRetentionPct}% of a video.` : "",
    retention?.avgWatchSeconds !== undefined ? `Average watch time: ${formatDuration(retention.avgWatchSeconds)}.` : "",
  ].filter(Boolean);

  return (
    <section aria-labelledby="why" className="vsp-card min-w-0 space-y-4 p-4 sm:p-5">
      <h2 id="why" className="text-base font-semibold text-[var(--text-primary)]">
        Why it worked
      </h2>
      {facts.length > 0 && <p className="text-sm text-[var(--text-secondary)]">{facts.join(" ")}</p>}

      <div className="space-y-2">
        <h3 className="text-[13px] font-semibold text-[var(--text-secondary)]">Views by kind of title</h3>
        {report.titleInsights.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)]">This needs more videos with numbers.</p>
        ) : (
          <ul className="space-y-2">
            {report.titleInsights.map(insight => (
              <li key={insight.bucket} className="text-[13px]">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 text-[var(--text-primary)]">{insight.bucket}</span>
                  <span className="shrink-0 tabular-nums">
                    <strong className="text-[var(--text-primary)]">{formatNumber(insight.avgViews)}</strong>{" "}
                    <span className="text-xs text-[var(--text-muted)]">
                      avg, {insight.count} {insight.count === 1 ? "video" : "videos"}
                    </span>
                  </span>
                </div>
                <div className="mt-1 h-1.5 rounded-r bg-[var(--accent-primary)]" style={{ width: `${(insight.avgViews / Math.max(1, ...report.titleInsights.map(i => i.avgViews))) * 100}%` }} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {series.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-[13px] font-semibold text-[var(--text-secondary)]">YouTube batches, newest first</h3>
          <table className="w-full text-left text-[13px] tabular-nums">
            <thead>
              <tr className="text-xs text-[var(--text-muted)]">
                <th scope="col" className="py-1.5 pr-2 font-medium">Batch</th>
                <th scope="col" className="px-2 py-1.5 text-right font-medium">Average views</th>
                <th scope="col" className="px-2 py-1.5 text-right font-medium">Median views</th>
                <th scope="col" className="py-1.5 pl-2 text-right font-medium">Watched</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(batch => (
                <tr key={`${batch.channelId}:${batch.cohort}`} className="border-t border-[var(--border-subtle)] align-top">
                  <th scope="row" className="py-2 pr-2 font-normal">
                    <span className="block font-semibold break-words">
                      {batch.cohort}
                      {channelId === "all" && `, ${channels.find(c => c.id === batch.channelId)?.name ?? batch.channelId}`}
                    </span>
                    <span className="block text-xs text-[var(--text-muted)]">
                      {batch.episodeCount} {batch.episodeCount === 1 ? "video" : "videos"}, {shortDate(batch.firstDate)} to{" "}
                      {shortDate(batch.lastDate)}
                    </span>
                  </th>
                  <td className="px-2 py-2 text-right font-semibold">{formatNumber(batch.avgViews)}</td>
                  <td className="px-2 py-2 text-right">{formatNumber(batch.medianViews)}</td>
                  <td className="py-2 pl-2 text-right">{percent(batch.avgViewedVsSwipedPct ?? batch.avgRetentionPct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {series.length > shown.length || allSeries ? (
            <button type="button" className="vsp-button" onClick={() => setAllSeries(v => !v)}>
              {allSeries ? "Show the newest only" : `Show all ${series.length} batches`}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

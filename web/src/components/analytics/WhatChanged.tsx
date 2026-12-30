import { useState } from "react";
import { formatNumber } from "../../format";
import type { AnalyticsGranularity, AnalyticsRange, VideoIntelligenceReport } from "../../types";
import { hasNoData } from "../overview/ViewsBars";
import { RANGE_WORDS, signed } from "./report";
import { Segmented } from "./Segmented";
import { TrendChart } from "./TrendChart";

type Measure = "gained" | "views" | "followers";

const MEASURES = [
  ["gained", "New views"],
  ["views", "All views"],
  ["followers", "Followers"],
] as const;

const SIZES = [
  ["daily", "By day"],
  ["weekly", "By week"],
  ["monthly", "By month"],
] as const;

interface Props {
  report: VideoIntelligenceReport;
  range: AnalyticsRange;
  granularity: AnalyticsGranularity;
  onGranularity: (value: AnalyticsGranularity) => void;
}

export function WhatChanged({ report, range, granularity, onGranularity }: Props) {
  const [measure, setMeasure] = useState<Measure>("gained");
  const series = report.timeSeries;
  const buckets = series?.buckets ?? [];
  const points = buckets.map(b => ({
    key: b.key,
    label: b.label,
    value: measure === "gained" ? b.viewsGained : measure === "views" ? b.totalViews : b.totalFollowers,
    missing: measure === "gained" && hasNoData(b, buckets),
  }));
  const gained = series?.viewsGained ?? 0;
  const newFollowers = series?.followersGained ?? 0;
  const facts: Array<[string, string, string]> = [
    range === "all"
      ? ["Views, all time", formatNumber(report.summary.totalViews), `${formatNumber(report.summary.trackedVideos)} videos`]
      : [`New views, ${RANGE_WORDS[range]}`, signed(gained), `${formatNumber(report.summary.totalViews)} all time`],
    ["Views a day", formatNumber(series?.viewsPerDay ?? 0), `About ${formatNumber(series?.viewsPerWeek ?? 0)} a week`],
    [
      "Followers",
      formatNumber(report.summary.totalFollowers),
      newFollowers === 0 ? `No change, ${RANGE_WORDS[range]}` : `${signed(newFollowers)}, ${RANGE_WORDS[range]}`,
    ],
    ["Engagement", `${report.summary.avgEngagementRate}%`, `${formatNumber(report.summary.totalLikes)} likes`],
  ];

  return (
    <section aria-labelledby="what-changed" className="vsp-card min-w-0 space-y-4 p-4 sm:p-5">
      <h2 id="what-changed" className="text-base font-semibold text-[var(--text-primary)]">
        What changed
      </h2>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:flex sm:flex-wrap sm:gap-x-10">
        {facts.map(([name, value, note]) => (
          <div key={name} className="min-w-0">
            <dt className="text-xs text-[var(--text-muted)]">{name}</dt>
            <dd className="text-2xl font-semibold tabular-nums text-[var(--text-primary)]">{value}</dd>
            <dd className="text-xs tabular-nums text-[var(--text-secondary)]">{note}</dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented label="What the chart shows" value={measure} options={MEASURES} onChange={setMeasure} />
        <Segmented label="Period per step" value={granularity} options={SIZES} onChange={onGranularity} />
      </div>

      {points.length === 0 ? (
        <p className="py-8 text-sm text-[var(--text-muted)]">Nothing has been synced yet. Press Sync now.</p>
      ) : (
        <>
          <TrendChart
            key={`${measure} ${granularity} ${range}`}
            points={points}
            shape={measure === "gained" ? "bars" : "line"}
            unit={measure === "followers" ? "followers" : "views"}
            label={`${MEASURES.find(m => m[0] === measure)![1]}, ${RANGE_WORDS[range]}`}
          />
          <details className="vsp-details">
            <summary className="vsp-tap text-[13px] text-[var(--text-secondary)]">Show the numbers</summary>
            <div tabIndex={0} role="region" aria-label="Numbers per period" className="vsp-table-wrap mt-2">
              <table className="vsp-table text-[13px] tabular-nums">
                <thead>
                  <tr className="text-xs text-[var(--text-muted)]">
                    <th scope="col" className="px-3 py-2">Period</th>
                    <th scope="col" className="px-3 py-2 text-right">New views</th>
                    <th scope="col" className="px-3 py-2 text-right">All views</th>
                    <th scope="col" className="px-3 py-2 text-right">Followers</th>
                  </tr>
                </thead>
                <tbody>
                  {[...buckets].reverse().map(b => (
                    <tr key={b.key}>
                      <td className="border-t border-[var(--border-subtle)] px-3 py-2">{b.label}</td>
                      <td data-label="New views" className="border-t border-[var(--border-subtle)] px-3 py-2 text-right">
                        {hasNoData(b, buckets) ? "No data yet" : signed(b.viewsGained)}
                      </td>
                      <td data-label="All views" className="border-t border-[var(--border-subtle)] px-3 py-2 text-right">{formatNumber(b.totalViews)}</td>
                      <td data-label="Followers" className="border-t border-[var(--border-subtle)] px-3 py-2 text-right">{formatNumber(b.totalFollowers)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
}

import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { formatDate, formatNumber, MISSING } from "../../format";
import type { ChannelConfig, PlatformDefinition, VideoIntelligenceReport } from "../../types";
import { PlatformIcon } from "../PlatformIcon";
import { Thumb } from "../Thumb";
import { percent } from "./report";
import { Segmented } from "./Segmented";

interface Row {
  id: string;
  title: string;
  where: string;
  platform: string;
  url?: string;
  thumb?: string;
  views?: number;
  likes?: number;
  stayed?: number;
  watched?: number;
  engagement?: number;
}

interface Props {
  report: VideoIntelligenceReport;
  channelId: string;
  channels: ChannelConfig[];
  platforms: PlatformDefinition[];
}

const SHOWN = 8;
/** Shown as columns when there is room, and under the title when there is not. */
const wide = "hidden @lg:table-cell";

export function WhatWorked({ report, channelId, channels, platforms }: Props) {
  const [view, setView] = useState<"top" | "recent">("top");
  const [platform, setPlatform] = useState("all");
  const [all, setAll] = useState(false);
  const channelName = (id: string) => channels.find(c => c.id === id)?.name ?? id;
  const platformName = (id: string) => platforms.find(p => p.id === id)?.name ?? id;
  const inScope = <T extends { channelId: string }>(items: T[]) =>
    items.filter(item => channelId === "all" || item.channelId === channelId);

  const videos = inScope(report.topVideos);
  const recent = inScope(report.recentPerformance ?? []);
  const offered = [...new Set((view === "top" ? videos : recent).map(item => item.platform))];
  const chosen = offered.includes(platform) ? platform : "all";

  const rows: Row[] =
    view === "top"
      ? videos.map(v => ({
          id: v.id,
          title: v.title,
          where: channelName(v.channelId),
          platform: v.platform,
          url: v.url,
          thumb: v.coverAvailable ? v.matchedJobId : undefined,
          views: v.views,
          likes: v.likes,
          stayed: v.viewedVsSwipedPct,
          watched: v.retentionPct,
          engagement: v.engagementRate,
        }))
      : recent.map(r => ({
          id: r.jobId,
          title: r.title,
          where: `${formatDate(r.targetDate)}, ${channelName(r.channelId)}`,
          platform: r.platform,
          url: r.remoteUrl,
          views: r.hasMetric ? r.views : undefined,
          likes: r.hasMetric ? r.likes : undefined,
          stayed: r.viewedVsSwipedPct,
          watched: r.retentionPct,
          engagement: r.hasMetric ? r.engagementRate : undefined,
        }));
  const filtered = rows.filter(row => chosen === "all" || row.platform === chosen);
  const visible = all ? filtered : filtered.slice(0, SHOWN);
  // Titles line up even where a video has no cover.
  const hasThumbs = filtered.some(row => row.thumb);
  const hasStayed = filtered.some(row => row.stayed !== undefined);
  const hasWatched = filtered.some(row => row.watched !== undefined);
  const columns: Array<[string, (row: Row) => string]> = [
    ["Likes", row => formatNumber(row.likes)],
    ...(hasStayed ? ([["Stayed", row => percent(row.stayed)]] as Array<[string, (row: Row) => string]>) : []),
    ...(hasWatched ? ([["Watched", row => percent(row.watched)]] as Array<[string, (row: Row) => string]>) : []),
    ["Engagement", row => percent(row.engagement)],
  ];

  return (
    <section aria-labelledby="what-worked" className="vsp-card @container min-w-0 space-y-3 p-4 sm:p-5">
      <h2 id="what-worked" className="text-base font-semibold text-[var(--text-primary)]">
        What worked
      </h2>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          label="Which videos"
          value={view}
          options={[
            ["top", `Most viewed (${videos.length})`],
            ["recent", `Published lately (${recent.length})`],
          ]}
          onChange={next => {
            setView(next);
            setAll(false);
          }}
        />
        {offered.length > 1 && (
          <select aria-label="Platform" className="vsp-input vsp-field !w-auto" value={chosen} onChange={e => setPlatform(e.target.value)}>
            <option value="all">All platforms</option>
            {offered.map(id => (
              <option key={id} value={id}>
                {platformName(id)}
              </option>
            ))}
          </select>
        )}
      </div>

      {filtered.length === 0 ? (
        <p className="py-6 text-sm text-[var(--text-muted)]">
          {view === "top" ? "No video numbers have been synced for this choice yet." : "Nothing was published in the last 21 days."}
        </p>
      ) : (
        <table className="w-full text-left text-[13px] tabular-nums">
          <thead>
            <tr className="text-xs text-[var(--text-muted)]">
              <th scope="col" className="py-1.5 pr-2 font-medium">Video</th>
              <th scope="col" className="px-2 py-1.5 text-right font-medium">Views</th>
              {columns.map(([name]) => (
                <th key={name} scope="col" className={`${wide} px-2 py-1.5 text-right font-medium`}>
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map(row => (
              <tr key={row.id} className="border-t border-[var(--border-subtle)]">
                <th scope="row" className="py-2 pr-2 font-normal">
                  <span className="flex min-w-0 items-center gap-3">
                    {hasThumbs && (
                      <span className="hidden w-7 shrink-0 @lg:flex">
                        {row.thumb && <Thumb jobId={row.thumb} width={28} height={44} />}
                      </span>
                    )}
                    <PlatformIcon platformId={row.platform} platform={platforms.find(p => p.id === row.platform)} size="xs" />
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 font-medium break-words text-[var(--text-primary)]">{row.title}</span>
                      <span className="block text-xs text-[var(--text-muted)]">
                        {platformName(row.platform)}, {row.where}
                      </span>
                      <span className="block text-xs text-[var(--text-secondary)] @lg:hidden">
                        {columns
                          .filter(([, value]) => value(row) !== MISSING)
                          .map(([name, value]) => `${name} ${value(row)}`)
                          .join(", ")}
                      </span>
                    </span>
                    {row.url && (
                      <a href={row.url} target="_blank" rel="noreferrer" className="vsp-icon-button shrink-0" aria-label={`Open ${row.title}`}>
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      </a>
                    )}
                  </span>
                </th>
                <td className="px-2 py-2 text-right font-semibold">{formatNumber(row.views)}</td>
                {columns.map(([name, value]) => (
                  <td key={name} className={`${wide} px-2 py-2 text-right`}>
                    {value(row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {filtered.length > SHOWN && (
        <button type="button" className="vsp-button" onClick={() => setAll(v => !v)}>
          {all ? `Show the first ${SHOWN}` : `Show all ${filtered.length}`}
        </button>
      )}
      {(hasStayed || hasWatched) && (
        <p className="text-xs text-[var(--text-muted)]">
          Stayed: viewers who did not swipe away. Watched: the share of the video they saw on average.
        </p>
      )}
    </section>
  );
}

import {
  AlertCircle,
  ArrowUpRight,
  Award,
  Check,
  Copy,
  ExternalLink,
  Layers,
  RefreshCw,
  TrendingUp,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextSafely } from "../api";
import type {
  AnalyticsGranularity,
  AnalyticsRange,
  AnalyticsTimeBucket,
  BootstrapPayload,
  ChannelAnalyticsGroup,
  ChannelBenchmark,
  ChannelLearning,
  ChannelPlaybook,
  PlatformDefinition,
  SeriesCohortSummary,
  VideoIntelligenceReport,
  YouTubeMonetizationProgress,
} from "../types";
import { AnalyticsBenchmarksTab } from "./AnalyticsBenchmarksTab";
import { AnalyticsPlaybookTab } from "./AnalyticsPlaybookTab";
import { PlatformIcon } from "./PlatformIcon";
import { PlatformBadge } from "./PlatformPill";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  onSelectChannel: (channelId: string) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

type SectionTab = "overview" | "benchmarks" | "playbook";
type ChartMode = "gains" | "total";

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return n.toLocaleString();
}

function formatSyncTime(iso?: string): string {
  if (!iso) return "Never";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return iso.slice(0, 10);
  const mins = Math.round(ms / 60_000);
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return iso.slice(0, 10);
}

const RANGE_OPTIONS: Array<{ id: AnalyticsRange; label: string }> = [
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
  { id: "90d", label: "90D" },
  { id: "all", label: "All" },
];

const GRANULARITY_OPTIONS: Array<{ id: AnalyticsGranularity; label: string }> = [
  { id: "daily", label: "Daily" },
  { id: "weekly", label: "Weekly" },
  { id: "monthly", label: "Monthly" },
];

export function AnalyticsView({ data, activeChannelId, onSelectChannel, onNotify, onRefresh }: Props) {
  const [syncingScope, setSyncingScope] = useState<string | null>(null);
  const [sectionTab, setSectionTab] = useState<SectionTab>("overview");
  const [range, setRange] = useState<AnalyticsRange>("7d");
  const [granularity, setGranularity] = useState<AnalyticsGranularity>("daily");
  const [chartMode, setChartMode] = useState<ChartMode>("gains");
  const [hoveredBucketIdx, setHoveredBucketIdx] = useState<number | null>(null);
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [contentView, setContentView] = useState<"top" | "recent">("top");
  const [showAllRows, setShowAllRows] = useState(false);
  const [copied, setCopied] = useState(false);
  const [scopedIntel, setScopedIntel] = useState<VideoIntelligenceReport | null>(null);

  const channelTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const sectionTabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const needsQuery = activeChannelId !== "all" || range !== "7d" || granularity !== "daily";
    if (!needsQuery) {
      setScopedIntel(null);
      return;
    }
    let cancelled = false;
    const qs = new URLSearchParams({ range, granularity });
    if (activeChannelId !== "all") qs.set("channelId", activeChannelId);
    api
      .get<{ ok: boolean; report: VideoIntelligenceReport }>(`/api/analytics/intelligence?${qs.toString()}`)
      .then(res => {
        if (!cancelled && res.report) setScopedIntel(res.report);
      })
      .catch(() => {
        if (!cancelled) setScopedIntel(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChannelId, range, granularity, data.analytics.intelligence.generatedAt]);

  useEffect(() => {
    setHoveredBucketIdx(null);
    setShowAllRows(false);
  }, [activeChannelId, range, granularity, contentView, platformFilter]);

  const report = scopedIntel ?? data.analytics.intelligence;

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformDefinition>();
    for (const p of data.platforms) map.set(p.id, p);
    return map;
  }, [data.platforms]);

  const channelsToDisplay: ChannelAnalyticsGroup[] = useMemo(() => {
    const groups = report.channelBreakdown ?? [];
    if (activeChannelId === "all") return groups;
    return groups.filter(g => g.channelId === activeChannelId);
  }, [report.channelBreakdown, activeChannelId]);

  const visiblePlaybooks = useMemo<ChannelPlaybook[]>(() => {
    const all = report.playbooks ?? data.analytics.playbooks ?? [];
    if (activeChannelId === "all") return all;
    return all.filter(p => p.channelId === activeChannelId);
  }, [report.playbooks, data.analytics.playbooks, activeChannelId]);

  const visibleLearnings = useMemo<ChannelLearning[]>(() => {
    const all = report.learnings ?? data.analytics.learnings ?? [];
    if (activeChannelId === "all") return all;
    return all.filter(l => l.channelId === activeChannelId);
  }, [report.learnings, data.analytics.learnings, activeChannelId]);

  const visibleBenchmarks = useMemo<ChannelBenchmark[]>(() => {
    const all = report.benchmarks ?? data.analytics.benchmarks ?? [];
    if (activeChannelId === "all") return all;
    return all.filter(b => b.channelId === activeChannelId);
  }, [report.benchmarks, data.analytics.benchmarks, activeChannelId]);

  const visibleMonetization = useMemo<YouTubeMonetizationProgress[]>(() => {
    const all = report.monetization ?? data.analytics.intelligence.monetization ?? [];
    if (activeChannelId === "all") return all;
    return all.filter(m => m.channelId === activeChannelId);
  }, [report.monetization, data.analytics.intelligence.monetization, activeChannelId]);

  const visibleCohorts = useMemo<SeriesCohortSummary[]>(() => {
    const all = report.cohorts ?? data.analytics.intelligence.cohorts ?? [];
    if (activeChannelId === "all") return all;
    return all.filter(c => c.channelId === activeChannelId);
  }, [report.cohorts, data.analytics.intelligence.cohorts, activeChannelId]);

  const activeLearningCount = useMemo(
    () => visibleLearnings.filter(l => l.status === "active").length,
    [visibleLearnings],
  );

  const availableVideoPlatforms = useMemo(() => {
    const set = new Set<string>();
    for (const v of report.topVideos) {
      if (activeChannelId === "all" || v.channelId === activeChannelId) set.add(v.platform);
    }
    return Array.from(set);
  }, [report.topVideos, activeChannelId]);

  const visibleVideos = useMemo(() => {
    return report.topVideos.filter(
      v =>
        (activeChannelId === "all" || v.channelId === activeChannelId) &&
        (platformFilter === "all" || v.platform === platformFilter),
    );
  }, [report.topVideos, activeChannelId, platformFilter]);

  const visibleRecent = useMemo(() => {
    return (report.recentPerformance ?? []).filter(
      r =>
        (activeChannelId === "all" || r.channelId === activeChannelId) &&
        (platformFilter === "all" || r.platform === platformFilter),
    );
  }, [report.recentPerformance, activeChannelId, platformFilter]);

  const shownVideos = showAllRows ? visibleVideos : visibleVideos.slice(0, 8);
  const shownRecent = showAllRows ? visibleRecent : visibleRecent.slice(0, 8);
  const hasRetentionCol = useMemo(() => {
    const rows = contentView === "top" ? visibleVideos : visibleRecent;
    return rows.some(r => r.viewedVsSwipedPct !== undefined || r.retentionPct !== undefined);
  }, [contentView, visibleVideos, visibleRecent]);

  const queueRollup = useMemo(() => {
    return channelsToDisplay.reduce(
      (acc, ch) => {
        acc.queued += ch.queuedEpisodes;
        acc.published += ch.publishedEpisodes ?? ch.publishedJobs;
        acc.activePlatforms += ch.activePlatformCount;
        return acc;
      },
      { queued: 0, published: 0, activePlatforms: 0 },
    );
  }, [channelsToDisplay]);

  const timeSeries = report.timeSeries ?? {
    range,
    granularity,
    elapsedDays: 0,
    viewsGained: 0,
    followersGained: 0,
    viewsPerDay: 0,
    viewsPerWeek: 0,
    momentum: "flat" as const,
    buckets: [] as AnalyticsTimeBucket[],
    channelDeltas: {},
  };

  const buckets = timeSeries.buckets;
  const activeBucket =
    hoveredBucketIdx !== null && buckets[hoveredBucketIdx]
      ? buckets[hoveredBucketIdx]
      : buckets[buckets.length - 1];

  const topActiveLearning = useMemo(
    () =>
      visibleLearnings.find(l => l.status === "active" && l.confidence === "high") ??
      visibleLearnings.find(l => l.status === "active"),
    [visibleLearnings],
  );

  const channelTabOptions = useMemo(
    () => [{ id: "all", label: "All Channels" }, ...data.channels.map(ch => ({ id: ch.id, label: ch.name }))],
    [data.channels],
  );

  const sectionTabs: Array<{ id: SectionTab; label: string; count?: number }> = [
    { id: "overview", label: "Overview" },
    { id: "benchmarks", label: "Niche Benchmarks", count: visibleBenchmarks.length },
    { id: "playbook", label: "Playbook & Learnings", count: activeLearningCount },
  ];

  function handleRovingKeyDown(
    idx: number,
    total: number,
    e: React.KeyboardEvent<HTMLButtonElement>,
    onPick: (nextIdx: number) => void,
    refs: React.MutableRefObject<Array<HTMLButtonElement | null>>,
  ) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % total;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + total) % total;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = total - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    onPick(nextIdx);
    const btn = refs.current[nextIdx];
    btn?.focus();
    btn?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  async function handleSyncAnalytics(channelId?: string) {
    const scopeKey = channelId ?? "all";
    setSyncingScope(scopeKey);
    try {
      const res = await api.post<{ ok: boolean; snapshots: unknown[]; videosUpserted: number }>("/api/analytics/sync", {
        channelId,
      });
      await onRefresh();
      onNotify("success", `Synced ${res.snapshots.length} platform snapshots and ${res.videosUpserted} content rows.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingScope(null);
    }
  }

  async function handleCopyBrief() {
    const ok = await copyTextSafely(report.markdownBrief);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      onNotify("success", "Copied Channel Intelligence brief to clipboard.");
    } else {
      onNotify("error", "Clipboard write failed in this browser context.");
    }
  }

  const momentumBadge =
    timeSeries.momentum === "growing"
      ? { label: "Growing", cls: "border-emerald-500/35 bg-emerald-500/12 text-[var(--status-green)]" }
      : timeSeries.momentum === "steady"
        ? { label: "Steady", cls: "border-sky-500/35 bg-sky-500/12 text-[var(--status-sky)]" }
        : { label: "Flat", cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]" };

  return (
    <div className="space-y-5">
      {/* Compact Header: Channel Scope Tabs + Timeframe & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-2">
        <div role="tablist" aria-label="Filter analytics by channel" className="vsp-tablist">
          {channelTabOptions.map((tab, idx) => {
            const selected = activeChannelId === tab.id;
            return (
              <button
                key={tab.id}
                ref={el => {
                  channelTabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={e => {
                  onSelectChannel(tab.id);
                  setPlatformFilter("all");
                  e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
                }}
                onKeyDown={e =>
                  handleRovingKeyDown(
                    idx,
                    channelTabOptions.length,
                    e,
                    next => {
                      onSelectChannel(channelTabOptions[next].id);
                      setPlatformFilter("all");
                    },
                    channelTabRefs,
                  )
                }
                className="vsp-tab"
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {sectionTab === "overview" && (
            <div
              role="group"
              aria-label="Analytics timeframe"
              className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
            >
              {RANGE_OPTIONS.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setRange(opt.id)}
                  className={`rounded-md px-2.5 py-1 font-mono-num text-[11px] font-medium ${
                    range === opt.id
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={handleCopyBrief}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)]"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy Brief"}
          </button>

          <button
            type="button"
            disabled={Boolean(syncingScope)}
            onClick={() => void handleSyncAnalytics(activeChannelId === "all" ? undefined : activeChannelId)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingScope ? "animate-spin" : ""}`} />
            {syncingScope ? "Syncing..." : activeChannelId === "all" ? "Sync All" : "Sync"}
          </button>
        </div>
      </div>

      {/* Focused Analytics Sub-Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="Analytics sections" className="vsp-tablist">
          {sectionTabs.map((st, idx) => {
            const selected = sectionTab === st.id;
            return (
              <button
                key={st.id}
                ref={el => {
                  sectionTabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={e => {
                  setSectionTab(st.id);
                  e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
                }}
                onKeyDown={e =>
                  handleRovingKeyDown(
                    idx,
                    sectionTabs.length,
                    e,
                    next => setSectionTab(sectionTabs[next].id),
                    sectionTabRefs,
                  )
                }
                className="vsp-tab inline-flex items-center gap-1.5"
              >
                <span>{st.label}</span>
                {st.count !== undefined && (
                  <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.2 font-mono-num text-[10px] text-[var(--text-muted)]">
                    {st.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {data.automationSettings?.analyticsAutoSyncLastAt && (
          <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
            Last synced {formatSyncTime(data.automationSettings.analyticsAutoSyncLastAt)}
          </span>
        )}
      </div>

      {sectionTab === "overview" && (
        <div className="space-y-3.5">
          {/* Top 4 Scannable KPI Cards */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="vsp-card rounded-xl px-4 py-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                Views ({range.toUpperCase()})
              </div>
              <div className={`mt-1 text-2xl font-semibold tabular-nums ${timeSeries.viewsGained > 0 ? "text-[var(--status-green)]" : ""}`}>
                {range === "all"
                  ? `${report.summary.totalViews.toLocaleString()} views`
                  : `+${timeSeries.viewsGained.toLocaleString()} views`}
              </div>
              <div className="mt-0.5 font-mono-num text-[11px] text-[var(--text-muted)]">
                {report.summary.totalViews.toLocaleString()} lifetime views
              </div>
            </div>

            <div className="vsp-card rounded-xl px-4 py-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                Views Pace
              </div>
              <div className="mt-1 text-2xl font-semibold tabular-nums text-[var(--accent-primary)]">
                {timeSeries.viewsPerDay.toLocaleString()}
                <span className="ml-1 text-xs font-normal text-[var(--text-muted)]">/ day</span>
              </div>
              <div className="mt-0.5 font-mono-num text-[11px] text-[var(--text-muted)]">
                ~{timeSeries.viewsPerWeek.toLocaleString()} / week
              </div>
            </div>

            <div className="vsp-card rounded-xl px-4 py-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                Followers
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-2xl font-semibold tabular-nums text-[var(--status-sky)]">
                  {report.summary.totalFollowers.toLocaleString()}
                </span>
                {timeSeries.followersGained !== 0 && (
                  <span className={`font-mono-num text-xs font-semibold ${timeSeries.followersGained > 0 ? "text-[var(--status-green)]" : "text-[var(--status-rose)]"}`}>
                    {timeSeries.followersGained > 0 ? `+${timeSeries.followersGained}` : timeSeries.followersGained}
                  </span>
                )}
              </div>
              <div className="mt-0.5 font-mono-num text-[11px] text-[var(--text-muted)]">
                {queueRollup.activePlatforms} active connections
              </div>
            </div>

            <div className="vsp-card rounded-xl px-4 py-3.5">
              <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                Engagement
              </div>
              <div className="mt-1 text-2xl font-semibold tabular-nums text-[var(--status-green)]">
                {report.summary.avgEngagementRate}%
              </div>
              <div className="mt-0.5 truncate font-mono-num text-[11px] text-[var(--text-muted)]">
                {(report.retentionSummary?.avgViewedVsSwipedPct ?? report.retentionSummary?.channelStayedToWatchPct) !== undefined
                  ? `${report.retentionSummary?.avgViewedVsSwipedPct ?? report.retentionSummary?.channelStayedToWatchPct}% stayed${report.retentionSummary?.avgRetentionPct !== undefined ? ` · ${report.retentionSummary.avgRetentionPct}% avg viewed` : ""} · ${(report.summary.totalLikes ?? 0).toLocaleString()} likes`
                  : report.summary.topPlatform
                    ? `Lead: ${platformById.get(report.summary.topPlatform)?.name ?? report.summary.topPlatform}`
                    : `${(report.summary.totalLikes ?? 0).toLocaleString()} total likes`}
              </div>
            </div>
          </div>

          {/* Row 2: Daily / Weekly / Monthly Chart + Concise Channel Pulse */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div className="vsp-card rounded-xl p-4 lg:col-span-2">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h3 className="flex items-center gap-2 text-sm font-semibold">
                    <TrendingUp className="h-4 w-4 text-[var(--accent-primary)]" />
                    Views Trend
                  </h3>
                  {activeBucket && (
                    <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--text-secondary)]">
                      {activeBucket.label}:{" "}
                      <strong className="text-[var(--text-primary)]">
                        {chartMode === "gains"
                          ? `+${activeBucket.viewsGained.toLocaleString()}`
                          : activeBucket.totalViews.toLocaleString()}
                      </strong>{" "}
                      views
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div
                    role="group"
                    aria-label="Chart granularity"
                    className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
                  >
                    {GRANULARITY_OPTIONS.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setGranularity(opt.id)}
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                          granularity === opt.id
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <div
                    role="group"
                    aria-label="Chart metric mode"
                    className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
                  >
                    {(
                      [
                        { id: "gains", label: "Gains" },
                        { id: "total", label: "Total" },
                      ] as const
                    ).map(mode => (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() => setChartMode(mode.id)}
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${
                          chartMode === mode.id
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {buckets.length === 0 ? (
                <div className="flex h-44 items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] text-xs text-[var(--text-muted)]">
                  No historical snapshots captured yet.
                </div>
              ) : (
                (() => {
                  const w = 720;
                  const h = 172;
                  const padL = 46;
                  const padR = 16;
                  const padT = 14;
                  const padB = 22;
                  const plotW = w - padL - padR;
                  const plotH = h - padT - padB;

                  if (chartMode === "gains") {
                    const maxGain = Math.max(1, ...buckets.map(b => b.viewsGained));
                    const slotW = plotW / Math.max(1, buckets.length);
                    const barW = Math.min(44, Math.max(10, slotW * 0.56));
                    const yAt = (val: number) => padT + plotH - (val / maxGain) * plotH;

                    return (
                      <div className="space-y-1">
                        <svg viewBox={`0 0 ${w} ${h}`} className="h-44 w-full overflow-visible" role="img" aria-label="Views gained per period bar chart">
                          {[0, 0.5, 1].map(frac => {
                            const yy = padT + plotH - frac * plotH;
                            const lbl = Math.round(maxGain * frac).toLocaleString();
                            return (
                              <g key={frac}>
                                <line x1={padL} y1={yy} x2={w - padR} y2={yy} stroke="currentColor" strokeOpacity="0.09" strokeDasharray={frac > 0 ? "3 3" : undefined} />
                                <text x={padL - 8} y={yy + 3} textAnchor="end" fill="currentColor" fillOpacity="0.45" fontSize="10" fontFamily="JetBrains Mono, monospace">
                                  {lbl}
                                </text>
                              </g>
                            );
                          })}
                          {buckets.map((b, i) => {
                            const cx = padL + (i + 0.5) * slotW;
                            const rawH = (b.viewsGained / maxGain) * plotH;
                            const barH = b.viewsGained > 0 ? Math.max(4, rawH) : 2;
                            const yy = padT + plotH - barH;
                            const isHot = hoveredBucketIdx === i || (hoveredBucketIdx === null && i === buckets.length - 1);
                            const showLabel =
                              buckets.length <= 10 || i === 0 || i === buckets.length - 1 || i % Math.ceil(buckets.length / 6) === 0;
                            return (
                              <g
                                key={b.key}
                                tabIndex={0}
                                onMouseEnter={() => setHoveredBucketIdx(i)}
                                onFocus={() => setHoveredBucketIdx(i)}
                                className="cursor-pointer outline-none"
                              >
                                <rect
                                  x={cx - barW / 2}
                                  y={yy}
                                  width={barW}
                                  height={barH}
                                  rx="4"
                                  fill={b.viewsGained === 0 ? "currentColor" : isHot ? "#818cf8" : "#6366f1"}
                                  fillOpacity={b.viewsGained === 0 ? 0.14 : isHot ? 1 : 0.78}
                                >
                                  <title>{`${b.label}: +${b.viewsGained.toLocaleString()} views (${b.totalViews.toLocaleString()} total)`}</title>
                                </rect>
                                {showLabel && (
                                  <text x={cx} y={h - 4} textAnchor="middle" fill="currentColor" fillOpacity={isHot ? 0.85 : 0.45} fontSize="10" fontFamily="JetBrains Mono, monospace">
                                    {b.label}
                                  </text>
                                )}
                              </g>
                            );
                          })}
                        </svg>
                        {timeSeries.viewsGained === 0 && (
                          <div className="text-[11px] text-[var(--text-muted)]">
                            Sync across multiple days to build daily &amp; weekly view velocity bars. Switch to <span className="font-semibold text-[var(--text-primary)]">Total</span> to view cumulative counts.
                          </div>
                        )}
                      </div>
                    );
                  }

                  const maxV = Math.max(1, ...buckets.map(b => b.totalViews));
                  const maxF = Math.max(1, ...buckets.map(b => b.totalFollowers));
                  const xAt = (idx: number) =>
                    buckets.length <= 1 ? padL + plotW / 2 : padL + (idx / (buckets.length - 1)) * plotW;
                  const yView = (v: number) => padT + plotH - (v / maxV) * plotH;
                  const yFol = (f: number) => padT + plotH - (f / maxF) * plotH;
                  const viewPts = buckets.map((b, i) => `${xAt(i)},${yView(b.totalViews)}`).join(" ");
                  const folPts = buckets.map((b, i) => `${xAt(i)},${yFol(b.totalFollowers)}`).join(" ");

                  return (
                    <div className="space-y-1.5">
                      <svg viewBox={`0 0 ${w} ${h}`} className="h-44 w-full overflow-visible" role="img" aria-label="Cumulative views and followers trend">
                        {[0, 0.5, 1].map(frac => {
                          const yy = padT + plotH - frac * plotH;
                          const lbl = Math.round(maxV * frac).toLocaleString();
                          return (
                            <g key={frac}>
                              <line x1={padL} y1={yy} x2={w - padR} y2={yy} stroke="currentColor" strokeOpacity="0.09" strokeDasharray={frac > 0 ? "3 3" : undefined} />
                              <text x={padL - 8} y={yy + 3} textAnchor="end" fill="currentColor" fillOpacity="0.45" fontSize="10" fontFamily="JetBrains Mono, monospace">
                                {lbl}
                              </text>
                            </g>
                          );
                        })}
                        {buckets.length >= 2 && (
                          <>
                            <polyline fill="none" stroke="#6366f1" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" points={viewPts} />
                            <polyline fill="none" stroke="#10b981" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" strokeDasharray="4 3" points={folPts} />
                          </>
                        )}
                        {buckets.map((b, i) => (
                          <g
                            key={b.key}
                            tabIndex={0}
                            onMouseEnter={() => setHoveredBucketIdx(i)}
                            onFocus={() => setHoveredBucketIdx(i)}
                            className="cursor-pointer outline-none"
                          >
                            <circle cx={xAt(i)} cy={yView(b.totalViews)} r={hoveredBucketIdx === i ? 5.5 : 4} fill="#6366f1">
                              <title>{`${b.label}: ${b.totalViews.toLocaleString()} total views`}</title>
                            </circle>
                            <circle cx={xAt(i)} cy={yFol(b.totalFollowers)} r="3.5" fill="#10b981">
                              <title>{`${b.label}: ${b.totalFollowers.toLocaleString()} followers`}</title>
                            </circle>
                          </g>
                        ))}
                      </svg>
                      <div className="flex justify-between pl-11 pr-3 font-mono-num text-[10px] text-[var(--text-muted)]">
                        <span>{buckets[0]?.label}</span>
                        {buckets.length > 2 && <span>{buckets[Math.floor(buckets.length / 2)]?.label}</span>}
                        <span>{buckets[buckets.length - 1]?.label}</span>
                      </div>
                    </div>
                  );
                })()
              )}
            </div>

            {/* Channel Pulse Card: Strictly 3 High-Signal Takeaways */}
            <div className="vsp-card flex flex-col justify-between rounded-xl p-4">
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">Channel Pulse</h3>
                  <span className={`rounded-full border px-2 py-0.5 font-mono-num text-[10px] font-semibold ${momentumBadge.cls}`}>
                    {momentumBadge.label}
                  </span>
                </div>

                <div className="space-y-2 text-xs">
                  <div className="vsp-subcard rounded-lg px-3 py-2">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Top Video
                    </div>
                    {report.topVideos[0] ? (
                      <div className="mt-0.5 flex items-baseline justify-between gap-2">
                        <span className="truncate font-medium text-[var(--text-primary)]">{report.topVideos[0].title}</span>
                        <span className="shrink-0 font-mono-num font-semibold text-[var(--status-green)]">
                          {report.topVideos[0].views.toLocaleString()} views
                        </span>
                      </div>
                    ) : (
                      <div className="mt-0.5 text-[var(--text-muted)]">Sync to inspect video winners.</div>
                    )}
                  </div>

                  <div className="vsp-subcard rounded-lg px-3 py-2">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Best Hook Style
                    </div>
                    {report.titleInsights[0] ? (
                      <div className="mt-0.5 flex items-baseline justify-between gap-2">
                        <span className="truncate text-[var(--text-secondary)]">{report.titleInsights[0].bucket}</span>
                        <span className="shrink-0 font-mono-num font-semibold text-[var(--text-primary)]">
                          {report.titleInsights[0].avgViews.toLocaleString()} avg views
                        </span>
                      </div>
                    ) : (
                      <div className="mt-0.5 text-[var(--text-muted)]">Need more synced videos.</div>
                    )}
                  </div>

                  <div className="vsp-subcard rounded-lg px-3 py-2">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Active Playbook Rule
                    </div>
                    <div className="mt-0.5 truncate text-[var(--text-secondary)]">
                      {topActiveLearning
                        ? topActiveLearning.actionRule || topActiveLearning.title
                        : `${queueRollup.queued} episodes queued · ${queueRollup.published} published`}
                    </div>
                  </div>
                </div>
              </div>

              {visibleBenchmarks.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSectionTab("benchmarks")}
                  className="mt-3 flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span>{visibleBenchmarks.length} niche peers tracked</span>
                  <span className="inline-flex items-center gap-1 font-medium text-[var(--accent-primary)]">
                    Compare <ArrowUpRight className="h-3.5 w-3.5" />
                  </span>
                </button>
              )}
            </div>
          </div>

          {/* Row 2b: YouTube Partner Program (YPP) Monetization Tracker */}
          {visibleMonetization.length > 0 && (
            <section className="vsp-card space-y-3 rounded-xl p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                    <Award className="h-4 w-4 text-amber-400" />
                    YouTube Monetization (YPP)
                  </h3>
                  <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                    Track Tier 1 (500 subs + 3K watch hrs or 3M Shorts) and Full Ad Revenue (1,000 subs + 4K watch hrs or 10M Shorts)
                  </p>
                </div>
                <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                  {visibleMonetization.filter(m => m.tier2Eligible).length}/{visibleMonetization.length} YPP ready
                </span>
              </div>

              <div className={`grid grid-cols-1 gap-3 ${visibleMonetization.length > 1 ? "lg:grid-cols-3" : ""}`}>
                {visibleMonetization.map(m => {
                  const statusLabel = m.tier2Eligible
                    ? "Full YPP Ready"
                    : m.tier1Eligible
                      ? "Tier 1 Eligible"
                      : "Growing to Tier 1";
                  const statusCls = m.tier2Eligible
                    ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-400"
                    : m.tier1Eligible
                      ? "border-sky-500/35 bg-sky-500/12 text-sky-400"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]";

                  return (
                    <div key={m.channelId} className="vsp-subcard space-y-3 rounded-xl p-3.5 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-semibold text-[var(--text-primary)]">{m.channelName}</div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono-num text-[10px] text-[var(--text-muted)]">
                            <span>{m.handle}</span>
                            <span>·</span>
                            <span>{m.dataSource === "youtube_studio_earn" ? "Studio Earn" : "Synced Estimate"}</span>
                          </div>
                        </div>
                        <span className={`shrink-0 rounded-full border px-2 py-0.5 font-mono-num text-[10px] font-semibold ${statusCls}`}>
                          {statusLabel}
                        </span>
                      </div>

                      {/* Subscribers Bar (1,000 target with 500 Tier 1 tick) */}
                      <div className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2 font-mono-num text-[11px]">
                          <span className="text-[var(--text-secondary)]">Subscribers</span>
                          <span>
                            <strong className="text-[var(--text-primary)]">{m.subscribers.toLocaleString()}</strong>
                            <span className="text-[var(--text-muted)]"> / 1,000 ({m.tier2SubPct}%)</span>
                          </span>
                        </div>
                        <div className="relative h-2 w-full overflow-hidden rounded-full bg-black/35">
                          <div
                            className="h-full rounded-full bg-[var(--accent-primary)] transition-all"
                            style={{ width: `${Math.max(m.subscribers > 0 ? 3 : 0, Math.min(100, m.tier2SubPct))}%` }}
                          />
                          <span
                            title="Tier 1 milestone: 500 subscribers"
                            className="absolute top-0 bottom-0 left-1/2 w-px bg-white/35"
                          />
                        </div>
                        <div className="flex items-center justify-between font-mono-num text-[10px] text-[var(--text-muted)]">
                          <span>{m.subsRemainingForFull.toLocaleString()} to go</span>
                          <span>
                            {m.estDaysTo1000Subs !== undefined
                              ? m.estDaysTo1000Subs === 0
                                ? "Target met"
                                : `~${m.subsPerDay}/day (~${m.estDaysTo1000Subs}d)`
                              : "Sync daily for ETA"}
                          </span>
                        </div>
                      </div>

                      {/* Shorts Views 90d (10M target with 3M Tier 1 tick) */}
                      <div className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2 font-mono-num text-[11px]">
                          <span className={m.tier2BestPath === "shorts_views" ? "font-medium text-sky-300" : "text-[var(--text-secondary)]"}>
                            Shorts Views (90d)
                          </span>
                          <span>
                            <strong className="text-[var(--text-primary)]">{formatCompactCount(m.shortsViews90d)}</strong>
                            <span className="text-[var(--text-muted)]"> / 10M ({m.tier2ShortsViewsPct}%)</span>
                          </span>
                        </div>
                        <div className="relative h-2 w-full overflow-hidden rounded-full bg-black/35">
                          <div
                            className="h-full rounded-full bg-sky-500 transition-all"
                            style={{ width: `${Math.max(m.shortsViews90d > 0 ? 2 : 0, Math.min(100, m.tier2ShortsViewsPct))}%` }}
                          />
                          <span
                            title="Tier 1 milestone: 3M Shorts views in 90d"
                            className="absolute top-0 bottom-0 left-[30%] w-px bg-white/35"
                          />
                        </div>
                      </div>

                      {/* Watch Hours 365d (4,000 target with 3,000 Tier 1 tick) */}
                      <div className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2 font-mono-num text-[11px]">
                          <span className={m.tier2BestPath === "watch_hours" ? "font-medium text-emerald-300" : "text-[var(--text-secondary)]"}>
                            Watch Hours (365d)
                          </span>
                          <span>
                            {m.watchHours365d !== undefined ? (
                              <>
                                <strong className="text-[var(--text-primary)]">{m.watchHours365d.toLocaleString()}</strong>
                                <span className="text-[var(--text-muted)]"> / 4,000 ({m.tier2WatchHoursPct}%)</span>
                              </>
                            ) : (
                              <span className="text-[var(--text-muted)]">Sync Studio Earn</span>
                            )}
                          </span>
                        </div>
                        <div className="relative h-2 w-full overflow-hidden rounded-full bg-black/35">
                          <div
                            className="h-full rounded-full bg-emerald-500 transition-all"
                            style={{
                              width: `${m.watchHours365d && m.watchHours365d > 0 ? Math.max(2, Math.min(100, m.tier2WatchHoursPct)) : 0}%`,
                            }}
                          />
                          <span
                            title="Tier 1 milestone: 3,000 watch hours in 365d"
                            className="absolute top-0 bottom-0 left-[75%] w-px bg-white/35"
                          />
                        </div>
                      </div>

                      {m.countryNotSet && (
                        <a
                          href="https://studio.youtube.com/"
                          target="_blank"
                          rel="noreferrer"
                          className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/12 px-2.5 py-1.5 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20"
                        >
                          <span>Set Country of Residence in YouTube Studio Earn</span>
                          <ExternalLink className="h-3 w-3 shrink-0" />
                        </a>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 font-mono-num text-[10px] text-[var(--text-muted)]">
                        <span>
                          Uploads (90d):{" "}
                          <strong className={m.uploads90d >= 3 ? "text-emerald-400" : "text-[var(--text-primary)]"}>
                            {m.uploads90d}/3
                          </strong>
                          {m.channelStayedToWatchPct !== undefined && (
                            <span className="ml-2 text-sky-300">· Stayed: {m.channelStayedToWatchPct}%</span>
                          )}
                        </span>
                        <div className="flex items-center gap-2">
                          {m.twoStepEnabled !== undefined && (
                            <span className={m.twoStepEnabled ? "text-emerald-400" : "text-amber-400"}>
                              2FA {m.twoStepEnabled ? "On" : "Off"}
                            </span>
                          )}
                          {m.noActiveStrikes !== undefined && (
                            <span className={m.noActiveStrikes ? "text-emerald-400" : "text-rose-400"}>
                              {m.noActiveStrikes ? "0 Strikes" : "Strike"}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Row 2c: Series Cohort Comparison (V2 vs V3 vs V4) */}
          {visibleCohorts.length > 0 && (
            <section className="vsp-card space-y-2.5 rounded-xl p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                  <Layers className="h-4 w-4 text-sky-400" />
                  Series Cohort Performance (YouTube)
                </h3>
                <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
                  Compare production batches across V2, V3, and V4
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                {visibleCohorts.map(c => {
                  const chName = data.channels.find(ch => ch.id === c.channelId)?.name ?? c.channelId;
                  return (
                    <div key={`${c.channelId}:${c.cohort}`} className="vsp-subcard space-y-1.5 rounded-lg p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[var(--text-primary)]">
                          {activeChannelId === "all" ? `${chName} · ${c.cohort}` : c.cohort}
                        </span>
                        <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--text-muted)]">
                          {c.episodeCount} eps
                        </span>
                      </div>
                      <div className="flex items-baseline justify-between font-mono-num">
                        <span className="text-lg font-semibold text-[var(--text-primary)]">
                          {c.avgViews.toLocaleString()}
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)]">avg views</span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-1 font-mono-num text-[10px] text-[var(--text-secondary)]">
                        <span>Med: {c.medianViews.toLocaleString()}</span>
                        <span>Eng: {c.avgEngagementRate}%</span>
                        {c.avgViewedVsSwipedPct !== undefined && <span>Stayed: {c.avgViewedVsSwipedPct}%</span>}
                      </div>
                      <div className="font-mono-num text-[10px] text-[var(--text-muted)]">
                        {c.firstDate} → {c.lastDate}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Row 3: Concise Channel Scorecard */}
          <section className="space-y-3">
            {channelsToDisplay.map(ch => {
              const delta = timeSeries.channelDeltas[ch.channelId];
              const isSyncingThis = syncingScope === ch.channelId;

              return (
                <article key={ch.channelId} className="vsp-card overflow-hidden">
                  <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-[var(--text-primary)]">{ch.channelName}</h3>
                        <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono-num text-[10px] text-[var(--text-muted)]">
                          {ch.queuedEpisodes > 0
                            ? `${ch.queuedEpisodes} queued`
                            : `${ch.publishedEpisodes ?? ch.publishedJobs} published`}
                        </span>
                        {(ch.attentionEpisodes ?? ch.failedJobs) > 0 && (
                          <span className="rounded-full border border-rose-500/35 bg-rose-500/12 px-2 py-0.5 font-mono-num text-[10px] font-semibold text-rose-400">
                            {ch.attentionEpisodes ?? ch.failedJobs} attention
                          </span>
                        )}
                      </div>
                      <div className="font-mono-num text-[11px] text-[var(--text-muted)]">
                        {ch.activePlatformCount} active platforms ·{" "}
                        {ch.nextPublishAt
                          ? `Next ${ch.nextPublishAt.slice(0, 16).replace("T", " ")}`
                          : `Daily slot ${ch.defaultPostTime}`}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-5">
                      <div className="flex items-center gap-4 font-mono-num text-xs">
                        <div>
                          <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                            {range.toUpperCase()} Views
                          </div>
                          <div className={`font-semibold ${delta && delta.viewsGained > 0 ? "text-[var(--status-green)]" : ""}`}>
                            {range === "all"
                              ? `${ch.totalViews.toLocaleString()} views`
                              : `+${(delta?.viewsGained ?? 0).toLocaleString()} views`}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Views/Day</div>
                          <div className="font-semibold text-[var(--accent-primary)]">
                            {(delta?.viewsPerDay ?? 0).toLocaleString()} / day
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Total</div>
                          <div className="font-semibold">{ch.totalViews.toLocaleString()} views</div>
                        </div>
                        <div>
                          <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Followers</div>
                          <div className="font-semibold text-[var(--status-sky)]">{ch.totalFollowers.toLocaleString()}</div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        {activeChannelId !== ch.channelId && (
                          <button
                            type="button"
                            onClick={() => onSelectChannel(ch.channelId)}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            Focus
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={Boolean(syncingScope)}
                          onClick={() => void handleSyncAnalytics(ch.channelId)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        >
                          <RefreshCw className={`h-3 w-3 ${isSyncingThis ? "animate-spin" : ""}`} />
                          {isSyncingThis ? "Syncing" : "Sync"}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Platform breakdown: expanded directly when single channel focused; collapsible disclosure when viewing All */}
                  {activeChannelId !== "all" ? (
                    <div className="grid grid-cols-1 gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-4 sm:grid-cols-2 xl:grid-cols-4">
                      {ch.platforms.map(plat => {
                        const pDef = platformById.get(plat.platform);
                        const sharePct = ch.totalViews > 0 ? Math.round((plat.views / Math.max(1, ch.totalViews)) * 100) : 0;
                        return (
                          <div key={`${ch.channelId}:${plat.platform}`} className="vsp-subcard space-y-2 p-3 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <PlatformIcon platformId={plat.platform} platform={pDef} size="sm" />
                                <div className="min-w-0">
                                  <div className="truncate font-semibold text-[var(--text-primary)]">
                                    {pDef?.name ?? plat.platform}
                                  </div>
                                  <div className="truncate font-mono-num text-[10px] text-[var(--text-muted)]">
                                    {plat.handle}
                                  </div>
                                </div>
                              </div>
                              {!plat.syncOk && plat.note && (
                                <span title={plat.note} className="rounded border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-400">
                                  <AlertCircle className="h-3 w-3" />
                                </span>
                              )}
                            </div>
                            <div className="grid grid-cols-3 gap-1 font-mono-num text-[11px]">
                              <div>
                                <div className="text-[10px] text-[var(--text-muted)]">Views</div>
                                <div className="font-semibold">{plat.views.toLocaleString()}</div>
                              </div>
                              <div>
                                <div className="text-[10px] text-[var(--text-muted)]">Followers</div>
                                <div className="font-semibold">{plat.followers !== undefined ? plat.followers.toLocaleString() : "—"}</div>
                              </div>
                              <div>
                                <div className="text-[10px] text-[var(--text-muted)]">{plat.extraLabel ?? "Likes"}</div>
                                <div className="font-semibold">{(plat.extraValue ?? plat.likes).toLocaleString()}</div>
                              </div>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-surface)]">
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${plat.views > 0 ? Math.max(4, sharePct) : 0}%`,
                                  backgroundColor: pDef?.accentHex ?? "#3b82f6",
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    ch.platforms.length > 0 && (
                      <details className="vsp-details border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/35 px-4 py-2.5">
                        <summary className="text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                          <span>Platforms ({ch.platforms.length})</span>
                        </summary>
                        <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                          {ch.platforms.map(plat => {
                            const pDef = platformById.get(plat.platform);
                            return (
                              <div key={`${ch.channelId}:${plat.platform}`} className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
                                <div className="flex min-w-0 items-center gap-2">
                                  <PlatformIcon platformId={plat.platform} platform={pDef} size="sm" />
                                  <div className="min-w-0">
                                    <div className="truncate font-medium">{pDef?.name ?? plat.platform}</div>
                                    <div className="truncate font-mono-num text-[10px] text-[var(--text-muted)]">{plat.handle}</div>
                                  </div>
                                </div>
                                <div className="shrink-0 text-right font-mono-num">
                                  <div className="font-semibold">{plat.views.toLocaleString()} views</div>
                                  <div className="text-[10px] text-[var(--status-sky)]">
                                    {plat.followers !== undefined ? `${plat.followers.toLocaleString()} followers` : "—"}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </details>
                    )
                  )}
                </article>
              );
            })}
          </section>

          {/* Row 4: Clean Content Table (Top 8 by default, conditional Retention column) */}
          <div className="vsp-card overflow-hidden rounded-xl">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                <button
                  type="button"
                  onClick={() => setContentView("top")}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                    contentView === "top"
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  Top Videos ({visibleVideos.length})
                </button>
                <button
                  type="button"
                  onClick={() => setContentView("recent")}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                    contentView === "recent"
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  Recent Releases ({visibleRecent.length})
                </button>
              </div>

              {availableVideoPlatforms.length > 1 && (
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setPlatformFilter("all")}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium ${
                      platformFilter === "all"
                        ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] font-semibold"
                        : "bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    All
                  </button>
                  {availableVideoPlatforms.map(pid => (
                    <button
                      key={pid}
                      type="button"
                      onClick={() => setPlatformFilter(pid)}
                      className={`rounded-md px-2 py-1 text-[11px] font-medium ${
                        platformFilter === pid
                          ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] font-semibold"
                          : "bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {platformById.get(pid)?.name ?? pid}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div tabIndex={0} role="region" aria-label="Content performance metrics" className="vsp-table-wrap">
              <table className="vsp-table text-xs">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                    <th scope="col" className="px-4 py-2.5">Content</th>
                    <th scope="col" className="px-3 py-2.5">{contentView === "recent" ? "Date" : "Channel"}</th>
                    <th scope="col" className="px-3 py-2.5">Platform</th>
                    <th scope="col" className="px-3 py-2.5 text-right">Views</th>
                    <th scope="col" className="px-3 py-2.5 text-right">Likes</th>
                    {hasRetentionCol && (
                      <th scope="col" className="px-3 py-2.5 text-right">Stayed / Avg</th>
                    )}
                    <th scope="col" className="px-4 py-2.5 text-right">Eng</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {contentView === "top" ? (
                    <>
                      {shownVideos.map(v => (
                        <tr key={v.id} className="hover:bg-[var(--bg-hover)]">
                          <td className="px-4 py-2.5">
                            <div className="flex min-w-0 items-center gap-2.5">
                              {v.coverAvailable && v.matchedJobId && (
                                <img
                                  src={`/api/media/thumb/${v.matchedJobId}`}
                                  alt=""
                                  className="h-9 w-6 shrink-0 rounded border border-[var(--border-subtle)] object-cover"
                                />
                              )}
                              <div className="min-w-0 truncate font-medium max-w-[340px]">{v.title}</div>
                              {v.url && (
                                <a href={v.url} target="_blank" rel="noreferrer" className="shrink-0 text-[var(--accent-primary)]" aria-label="Open remote content">
                                  <ExternalLink className="h-3.5 w-3.5" />
                                </a>
                              )}
                            </div>
                          </td>
                          <td data-label="Channel" className="px-3 py-2.5 font-mono-num text-[var(--text-secondary)]">
                            {data.channels.find(c => c.id === v.channelId)?.name ?? v.channelId}
                          </td>
                          <td data-label="Platform" className="px-3 py-2.5">
                            <PlatformBadge platformId={v.platform} platform={platformById.get(v.platform)} size="xs" />
                          </td>
                          <td data-label="Views" className="px-3 py-2.5 text-right font-mono-num font-semibold">{v.views.toLocaleString()}</td>
                          <td data-label="Likes" className="px-3 py-2.5 text-right font-mono-num">{v.likes.toLocaleString()}</td>
                          {hasRetentionCol && (
                            <td data-label="Stayed / Avg" className="px-3 py-2.5 text-right font-mono-num text-[var(--text-muted)]">
                              {v.viewedVsSwipedPct !== undefined || v.retentionPct !== undefined
                                ? `${v.viewedVsSwipedPct ?? "—"}% / ${v.retentionPct ?? "—"}%`
                                : "—"}
                            </td>
                          )}
                          <td data-label="Eng" className="px-4 py-2.5 text-right font-mono-num text-[var(--status-green)]">{v.engagementRate}%</td>
                        </tr>
                      ))}
                      {shownVideos.length === 0 && (
                        <tr>
                          <td colSpan={hasRetentionCol ? 7 : 6} className="px-4 py-8 text-center text-[var(--text-muted)]">
                            No synced video metrics match this filter yet.
                          </td>
                        </tr>
                      )}
                    </>
                  ) : (
                    <>
                      {shownRecent.map(r => (
                        <tr key={r.jobId} className="hover:bg-[var(--bg-hover)]">
                          <td className="px-4 py-2.5">
                            <div className="flex min-w-0 items-center gap-2">
                              <div className="min-w-0">
                                <div className="max-w-[340px] truncate font-medium">{r.title}</div>
                                <div className="text-[10px] text-[var(--text-muted)]">
                                  {data.channels.find(c => c.id === r.channelId)?.name ?? r.channelId}
                                </div>
                              </div>
                              {r.remoteUrl && (
                                <a href={r.remoteUrl} target="_blank" rel="noreferrer" className="shrink-0 text-[var(--accent-primary)]" aria-label="Open remote content">
                                  <ExternalLink className="h-3.5 w-3.5" />
                                </a>
                              )}
                            </div>
                          </td>
                          <td data-label="Date" className="px-3 py-2.5 font-mono-num text-[var(--text-secondary)]">
                            {r.targetDate}
                          </td>
                          <td data-label="Platform" className="px-3 py-2.5">
                            <PlatformBadge platformId={r.platform} platform={platformById.get(r.platform)} size="xs" />
                          </td>
                          <td data-label="Views" className="px-3 py-2.5 text-right font-mono-num font-semibold">
                            {r.hasMetric ? r.views.toLocaleString() : "—"}
                          </td>
                          <td data-label="Likes" className="px-3 py-2.5 text-right font-mono-num">
                            {r.hasMetric ? r.likes.toLocaleString() : "—"}
                          </td>
                          {hasRetentionCol && (
                            <td data-label="Stayed / Avg" className="px-3 py-2.5 text-right font-mono-num text-[var(--text-muted)]">
                              {r.viewedVsSwipedPct !== undefined || r.retentionPct !== undefined
                                ? `${r.viewedVsSwipedPct ?? "—"}% / ${r.retentionPct ?? "—"}%`
                                : "—"}
                            </td>
                          )}
                          <td data-label="Eng" className="px-4 py-2.5 text-right font-mono-num text-[var(--status-green)]">
                            {r.hasMetric ? `${r.engagementRate}%` : "Pending"}
                          </td>
                        </tr>
                      ))}
                      {shownRecent.length === 0 && (
                        <tr>
                          <td colSpan={hasRetentionCol ? 7 : 6} className="px-4 py-8 text-center text-[var(--text-muted)]">
                            No recent published releases found in the last 21 days.
                          </td>
                        </tr>
                      )}
                    </>
                  )}
                </tbody>
              </table>
            </div>

            {((contentView === "top" && visibleVideos.length > 8) ||
              (contentView === "recent" && visibleRecent.length > 8)) && (
              <div className="border-t border-[var(--border-subtle)] px-4 py-2 text-center">
                <button
                  type="button"
                  onClick={() => setShowAllRows(v => !v)}
                  className="text-xs font-medium text-[var(--accent-primary)] hover:underline"
                >
                  {showAllRows
                    ? "Show top 8"
                    : `Show all (${contentView === "top" ? visibleVideos.length : visibleRecent.length})`}
                </button>
              </div>
            )}
          </div>

          {report.crossPlatformGaps.length > 0 && (
            <details className="vsp-details vsp-card rounded-xl px-4 py-3">
              <summary className="text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                <span>Cross-platform coverage gaps ({report.crossPlatformGaps.length})</span>
              </summary>
              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {report.crossPlatformGaps.slice(0, 6).map(gap => (
                  <div key={`${gap.channelId}:${gap.videoId}`} className="vsp-subcard rounded-lg p-3 text-xs">
                    <div className="truncate font-medium">{gap.title}</div>
                    <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                      Missing on: <span className="font-semibold text-amber-400">{gap.missingOn.join(", ")}</span>
                    </div>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {sectionTab === "benchmarks" && (
        <AnalyticsBenchmarksTab
          channels={data.channels}
          activeChannelId={activeChannelId}
          benchmarks={visibleBenchmarks}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}

      {sectionTab === "playbook" && (
        <AnalyticsPlaybookTab
          channels={data.channels}
          activeChannelId={activeChannelId}
          playbooks={visiblePlaybooks}
          learnings={visibleLearnings}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
}

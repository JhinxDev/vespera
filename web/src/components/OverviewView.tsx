import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Calendar,
  Film,
  Link2,
  MessageSquare,
  Monitor,
  Plus,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  formatFriendlyError,
  formatRelativeDateLabel,
  formatRelativeTime,
  formatTime12h,
  statusColorClasses,
} from "../api";
import {
  describeBulkResult,
  groupJobsByVideo,
  jobStatusLabel,
  jobUrgencyRank,
  statusDotClass,
} from "../jobGroups";
import type {
  AnalyticsRange,
  BootstrapPayload,
  ChannelAnalyticsGroup,
  LiveBrowserSession,
  PlatformDefinition,
  PublishJob,
  VideoIntelligenceReport,
} from "../types";
import { PlatformIcon } from "./PlatformIcon";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  onSelectChannel: (channelId: string) => void;
  onSelectJob: (job: PublishJob) => void;
  onOpenNewPost: (defaultDate?: string) => void;
  onOpenNewChannel: () => void;
  onNavigateChannels: () => void;
  onNavigateCalendar: () => void;
  onNavigateAnalytics: () => void;
  onNavigateQueue: (filter?: "all" | "attention" | "failed" | "queued") => void;
  onNavigateComments: (channelId?: string, focusCommentId?: string) => void;
  onOpenLiveBrowser: (session: LiveBrowserSession) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const RANGE_OPTIONS: Array<{ id: AnalyticsRange; label: string }> = [
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
  { id: "90d", label: "90D" },
  { id: "all", label: "All" },
];

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return n.toLocaleString();
}

function formatShortMonthDay(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function formatNextSlot(iso: string | undefined, todayIso: string): string {
  if (!iso) return "Nothing scheduled";
  const datePart = iso.slice(0, 10);
  const dayLabel = formatRelativeDateLabel(datePart, todayIso);
  const timePart = formatTime12h(iso);
  return `Next: ${dayLabel} ${timePart}`;
}

interface EpisodeSummary {
  key: string;
  primaryJob: PublishJob;
  jobs: PublishJob[];
}

export function OverviewView({
  data,
  activeChannelId,
  onSelectChannel,
  onSelectJob,
  onOpenNewPost,
  onOpenNewChannel,
  onNavigateChannels,
  onNavigateCalendar,
  onNavigateAnalytics,
  onNavigateQueue,
  onNavigateComments,
  onOpenLiveBrowser,
  onNotify,
  onRefresh,
}: Props) {
  const [connectBusy, setConnectBusy] = useState<string | null>(null);
  const [syncingAnalytics, setSyncingAnalytics] = useState(false);
  const [range, setRange] = useState<AnalyticsRange>("7d");
  const [scopedIntel, setScopedIntel] = useState<VideoIntelligenceReport | null>(null);
  const [rightMode, setRightMode] = useState<"growth" | "schedule">("growth");
  const [hoveredBucketIdx, setHoveredBucketIdx] = useState<number | null>(null);
  const [platformChannelId, setPlatformChannelId] = useState<string>(() =>
    activeChannelId !== "all" ? activeChannelId : data.channels[0]?.id ?? "",
  );
  const pollTimersRef = useRef<number[]>([]);

  useEffect(() => {
    return () => {
      for (const id of pollTimersRef.current) window.clearTimeout(id);
    };
  }, []);

  useEffect(() => {
    if (activeChannelId !== "all") {
      setPlatformChannelId(activeChannelId);
    } else if (!data.channels.some(c => c.id === platformChannelId)) {
      setPlatformChannelId(data.channels[0]?.id ?? "");
    }
  }, [activeChannelId, data.channels, platformChannelId]);

  useEffect(() => {
    const needsQuery = activeChannelId !== "all" || range !== "7d";
    if (!needsQuery) {
      setScopedIntel(null);
      return;
    }
    let cancelled = false;
    const qs = new URLSearchParams({ range, granularity: "daily" });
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
  }, [activeChannelId, range, data.analytics.intelligence.generatedAt]);

  useEffect(() => {
    setHoveredBucketIdx(null);
  }, [activeChannelId, range]);

  const intel = scopedIntel ?? data.analytics.intelligence;
  const timeSeries = intel.timeSeries ?? {
    range,
    granularity: "daily" as const,
    elapsedDays: 0,
    viewsGained: 0,
    followersGained: 0,
    viewsPerDay: 0,
    viewsPerWeek: 0,
    momentum: "flat" as const,
    buckets: [],
    channelDeltas: {},
  };

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformDefinition>();
    for (const p of data.platforms) map.set(p.id, p);
    return map;
  }, [data.platforms]);

  const channelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ch of data.channels) map.set(ch.id, ch.name);
    return map;
  }, [data.channels]);

  const focusedChannel = useMemo(() => {
    if (activeChannelId !== "all") {
      return data.channels.find(c => c.id === activeChannelId) ?? data.channels[0];
    }
    return undefined;
  }, [data.channels, activeChannelId]);

  const scopedJobs = useMemo(() => {
    return (activeChannelId === "all" ? data.jobs : data.jobs.filter(j => j.channelId === activeChannelId))
      .filter(j => j.status !== "cancelled");
  }, [data.jobs, activeChannelId]);

  const todayIso = new Date().toLocaleDateString("en-CA");

  // Build 7-day Schedule series (Today - 1d .. Today + 5d) grouped by unique episodes per day
  const weekSeries = useMemo(() => {
    const [y, m, d] = todayIso.split("-").map(Number);

    return Array.from({ length: 7 }, (_, i) => {
      const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + (i - 1)));
      const iso = dt.toISOString().slice(0, 10);
      const dayJobs = scopedJobs.filter(j => j.targetDate === iso);
      const epMap = new Map<string, EpisodeSummary>();
      for (const j of dayJobs) {
        const key = `${j.channelId}:${j.targetDate}:${j.episode || j.videoId || j.title}`;
        const existing = epMap.get(key);
        if (existing) {
          existing.jobs.push(j);
        } else {
          epMap.set(key, { key, primaryJob: j, jobs: [j] });
        }
      }
      const episodes = Array.from(epMap.values()).map(g => {
        const sorted = [...g.jobs].sort((a, b) => jobUrgencyRank(a.status) - jobUrgencyRank(b.status));
        return { ...g, primaryJob: sorted[0] ?? g.primaryJob };
      });
      let liveEps = 0;
      let queuedEps = 0;
      let heldEps = 0;
      let attentionEps = 0;
      for (const ep of episodes) {
        const hasIssue = ep.jobs.some(
          j => j.status === "failed" || j.status === "needs_login" || j.status === "needs_human_action",
        );
        const allLive = ep.jobs.every(j => j.status === "published");
        if (hasIssue) attentionEps += 1;
        else if (ep.jobs.some(j => j.status === "held")) heldEps += 1;
        else if (allLive) liveEps += 1;
        else queuedEps += 1;
      }
      return {
        iso,
        dow: dt.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
        label: dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
        isToday: iso === todayIso,
        totalEps: episodes.length,
        totalSlots: dayJobs.length,
        liveEps,
        queuedEps,
        heldEps,
        attentionEps,
        episodes,
      };
    });
  }, [scopedJobs, todayIso]);

  const maxScheduleBar = Math.max(1, ...weekSeries.map(d => d.totalEps));
  const [selectedDayIdx, setSelectedDayIdx] = useState<number>(() => {
    const idx = weekSeries.findIndex(d => d.iso === todayIso);
    return idx >= 0 ? idx : 1;
  });
  const activeDay = weekSeries[selectedDayIdx] ?? weekSeries[0];

  const visibleChannelGroups: ChannelAnalyticsGroup[] = useMemo(() => {
    const groups = intel.channelBreakdown ?? [];
    if (activeChannelId === "all") return groups;
    return groups.filter(g => g.channelId === activeChannelId);
  }, [intel.channelBreakdown, activeChannelId]);

  const heroTotals = useMemo(() => {
    const views = visibleChannelGroups.reduce((s, g) => s + g.totalViews, 0);
    const followers = visibleChannelGroups.reduce((s, g) => s + g.totalFollowers, 0);
    const grouped = groupJobsByVideo(scopedJobs);
    const publishedCount = grouped.filter(g => g.status === "published" && !g.hasQueued && !g.hasAttention).length;
    const scheduledCount = grouped.filter(g => g.hasQueued).length;
    const attentionCount = grouped.filter(g => g.hasAttention).length;
    const activeConns = (activeChannelId === "all" ? data.channels : focusedChannel ? [focusedChannel] : [])
      .flatMap(ch => ch.connections.filter(c => c.enabled));
    const signedIn = activeConns.filter(c => c.sessionStatus === "signed_in").length;
    return {
      views,
      followers,
      publishedCount,
      scheduledCount,
      attentionCount,
      signedIn,
      totalConns: activeConns.length,
    };
  }, [visibleChannelGroups, scopedJobs, data.channels, activeChannelId, focusedChannel]);

  const runwayByChannel = useMemo(() => {
    const map = new Map<string, { days: number; lastDate?: string }>();
    for (const ch of data.channels) {
      const dates = new Set<string>();
      for (const j of data.jobs) {
        if (j.channelId !== ch.id) continue;
        if (j.status !== "queued" && j.status !== "scheduled" && j.status !== "running") continue;
        if (j.targetDate >= todayIso) {
          dates.add(j.targetDate);
        }
      }
      const sorted = Array.from(dates).sort();
      map.set(ch.id, { days: sorted.length, lastDate: sorted[sorted.length - 1] });
    }
    return map;
  }, [data.channels, data.jobs, todayIso]);

  const unreadCommentsByChannel = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of data.comments?.items ?? []) {
      if (!c.isRead) {
        map.set(c.channelId, (map.get(c.channelId) ?? 0) + 1);
      }
    }
    return map;
  }, [data.comments?.items]);

  const emptyQueueChannels = useMemo(
    () =>
      data.channels.filter(ch => {
        if (ch.cadenceMode === "ad_hoc") return false;
        if (activeChannelId !== "all" && ch.id !== activeChannelId) return false;
        return (runwayByChannel.get(ch.id)?.days ?? 0) === 0;
      }),
    [data.channels, activeChannelId, runwayByChannel],
  );

  const lowRunwayChannels = useMemo(
    () =>
      data.channels.filter(ch => {
        if (ch.cadenceMode === "ad_hoc") return false;
        if (activeChannelId !== "all" && ch.id !== activeChannelId) return false;
        const days = runwayByChannel.get(ch.id)?.days ?? 0;
        return days > 0 && days <= 5;
      }),
    [data.channels, activeChannelId, runwayByChannel],
  );

  // Group Upcoming Releases cleanly into unique non-cancelled upcoming/actionable episodes.
  // Posts on hold have no release ahead of them until someone releases them.
  const upcomingEpisodes = useMemo(() => {
    const ordered = scopedJobs
      .filter(j => j.status !== "held")
      .sort((a, b) => a.publishAt.localeCompare(b.publishAt));
    const groups = new Map<string, EpisodeSummary>();
    for (const j of ordered) {
      const key = `${j.channelId}:${j.targetDate}:${j.episode || j.videoId || j.title}`;
      const existing = groups.get(key);
      if (existing) {
        existing.jobs.push(j);
      } else {
        groups.set(key, { key, primaryJob: j, jobs: [j] });
      }
    }
    const actionableRank = (jobs: PublishJob[]) => {
      const allDone = jobs.every(j => j.status === "published");
      return allDone ? 1 : 0;
    };
    return Array.from(groups.values())
      .map(group => {
        const sortedJobs = [...group.jobs].sort((a, b) => jobUrgencyRank(a.status) - jobUrgencyRank(b.status));
        return {
          ...group,
          primaryJob: sortedJobs[0] ?? group.primaryJob,
        };
      })
      .sort((a, b) => {
        const ra = actionableRank(a.jobs);
        const rb = actionableRank(b.jobs);
        if (ra !== rb) return ra - rb;
        return a.primaryJob.publishAt.localeCompare(b.primaryJob.publishAt);
      })
      .slice(0, 5);
  }, [scopedJobs]);

  async function handleQuickFixJob(job: PublishJob) {
    setConnectBusy(`job:${job.id}`);
    try {
      if (job.status === "needs_login" || job.status === "needs_human_action") {
        const res = await api.post<{ ok: boolean; session?: LiveBrowserSession }>("/api/live-browser/start", {
          channelId: job.channelId,
          platform: job.platform,
        });
        if (res.session) {
          onOpenLiveBrowser(res.session);
        }
        await onRefresh();
      } else {
        const result = describeBulkResult("retry", await api.post("/api/jobs/bulk", { action: "retry", jobIds: [job.id] }));
        await onRefresh();
        onNotify(result.tone, result.text);
      }
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setConnectBusy(null);
    }
  }

  async function handleQuickConnect(channelId: string, platform: string) {
    setConnectBusy(`${channelId}:${platform}`);
    try {
      const res = await api.post<{
        ok: boolean;
        mode?: string;
        oauthUrl?: string;
        command?: string;
        url: string;
        session?: LiveBrowserSession;
      }>(`/api/channels/${channelId}/connect`, { platform });
      if (res.oauthUrl) {
        window.location.href = res.oauthUrl;
        return;
      }
      if (res.mode === "live_browser" && res.session) {
        onOpenLiveBrowser(res.session);
        await onRefresh();
        return;
      }
      await onRefresh();
      onNotify(
        "info",
        res.mode === "local_sync" && res.command
          ? `Server container mode: run "${res.command}" on your PC to sign in with fast native Edge and sync the session.`
          : `Opened Edge Connect for ${platform} (${channelId}). Close that Edge window when signed in and Vespera will auto-verify.`,
      );
      for (const id of pollTimersRef.current) window.clearTimeout(id);
      pollTimersRef.current = [];
      for (let tick = 1; tick <= 12; tick += 1) {
        const t = window.setTimeout(() => {
          void onRefresh();
        }, tick * 4000);
        pollTimersRef.current.push(t);
      }
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setConnectBusy(null);
    }
  }

  async function handleSyncAnalyticsNow() {
    setSyncingAnalytics(true);
    try {
      const res = await api.post<{ ok: boolean; snapshots: unknown[]; videosUpserted: number }>("/api/analytics/sync", {
        channelId: activeChannelId === "all" ? undefined : activeChannelId,
      });
      await onRefresh();
      onNotify("success", `Synced ${res.snapshots.length} platform snapshots and ${res.videosUpserted} content rows.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingAnalytics(false);
    }
  }

  // Active Platforms card stays independent of global workspace filter when activeChannelId === "all"
  const cardDisplayChannel =
    data.channels.find(c => c.id === platformChannelId) ?? focusedChannel ?? data.channels[0];
  const cardChannelGroup =
    data.analytics.intelligence.channelBreakdown?.find(g => g.channelId === cardDisplayChannel?.id) ??
    visibleChannelGroups.find(g => g.channelId === cardDisplayChannel?.id);
  const activeWalletConns = (cardDisplayChannel?.connections ?? []).filter(c => c.enabled);
  const pausedWalletCount = (cardDisplayChannel?.connections ?? []).filter(c => !c.enabled).length;

  const commentSummary = data.comments?.summary ?? {
    unreadCount: 0,
    unreadNeedsReplyCount: 0,
    needsReplyCount: 0,
    handledCount: 0,
    dismissedCount: 0,
    totalCount: 0,
  };
  const unreadCommentsCount = commentSummary.unreadCount;
  const unreadNeedsReplyCount = commentSummary.unreadNeedsReplyCount ?? commentSummary.unreadCount;
  const brokenAccountsCount = heroTotals.totalConns - heroTotals.signedIn;
  const hasNeedsAttention =
    unreadCommentsCount > 0 ||
    brokenAccountsCount > 0 ||
    heroTotals.attentionCount > 0 ||
    emptyQueueChannels.length > 0 ||
    lowRunwayChannels.length > 0;

  const buckets = timeSeries.buckets;
  const activeBucket =
    hoveredBucketIdx !== null && buckets[hoveredBucketIdx]
      ? buckets[hoveredBucketIdx]
      : buckets[buckets.length - 1];
  const useGainBars = timeSeries.viewsGained > 0;
  const rangeLabel = range === "all" ? "All Time" : `Last ${range.toUpperCase()}`;

  const momentumBadge =
    timeSeries.momentum === "growing"
      ? { label: "Growing", cls: "border-emerald-500/35 bg-emerald-500/12 text-[var(--status-green)]" }
      : timeSeries.momentum === "steady"
        ? { label: "Steady", cls: "border-sky-500/35 bg-sky-500/12 text-[var(--status-sky)]" }
        : { label: "Baseline", cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]" };

  return (
    <div className="space-y-3">
      {/* Top Overview Control Strip: Timeframe Selector + Sync Readout */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Overview timeframe"
            className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
          >
            {RANGE_OPTIONS.map(opt => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setRange(opt.id)}
                className={`rounded-lg px-3 py-1 font-mono-num text-[11px] font-medium ${
                  range === opt.id
                    ? "bg-[var(--accent-primary)] text-white font-semibold"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
            {data.automationSettings?.analyticsAutoSyncLastAt
              ? `Analytics synced ${formatRelativeTime(data.automationSettings.analyticsAutoSyncLastAt)}`
              : `Updated ${formatRelativeTime(intel.generatedAt)}`}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={syncingAnalytics}
            onClick={() => void handleSyncAnalyticsNow()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingAnalytics ? "animate-spin" : ""}`} />
            {syncingAnalytics ? "Syncing..." : "Sync Metrics"}
          </button>
          <button
            type="button"
            onClick={onNavigateAnalytics}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--accent-primary)] hover:bg-[var(--bg-hover)]"
          >
            <BarChart3 className="h-3.5 w-3.5" />
            Full Analytics
          </button>
        </div>
      </div>

      {/* Compact Needs Attention Strip */}
      {hasNeedsAttention && (
        <div className="vsp-card flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
              Needs Attention
            </span>
            {unreadCommentsCount > 0 && (
              <button
                type="button"
                onClick={() => onNavigateComments()}
                className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/35 bg-sky-500/10 px-2.5 py-0.5 text-[11px] font-medium text-sky-300 hover:bg-sky-500/20"
              >
                <MessageSquare className="h-3 w-3" />
                {unreadNeedsReplyCount > 0
                  ? `${unreadNeedsReplyCount} new comment${unreadNeedsReplyCount === 1 ? "" : "s"} awaiting reply`
                  : `${unreadCommentsCount} unread comment${unreadCommentsCount === 1 ? "" : "s"}`}
              </button>
            )}
            {brokenAccountsCount > 0 && (
              <button
                type="button"
                onClick={onNavigateChannels}
                className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/12 px-2.5 py-0.5 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20"
              >
                <Link2 className="h-3 w-3" />
                {brokenAccountsCount} account{brokenAccountsCount === 1 ? "" : "s"} need sign-in
              </button>
            )}
            {heroTotals.attentionCount > 0 && (
              <button
                type="button"
                onClick={() => onNavigateQueue("attention")}
                className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/12 px-2.5 py-0.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
              >
                {heroTotals.attentionCount} queue item{heroTotals.attentionCount === 1 ? "" : "s"} failed or blocked
              </button>
            )}
            {emptyQueueChannels.length > 0 && (
              <button
                type="button"
                onClick={() => onOpenNewPost()}
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-0.5 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20"
              >
                {emptyQueueChannels.map(c => c.name).join(", ")}: no queue scheduled
              </button>
            )}
            {lowRunwayChannels.length > 0 && (
              <button
                type="button"
                onClick={() => onOpenNewPost()}
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-300 hover:bg-amber-500/20"
              >
                {lowRunwayChannels
                  .map(c => `${c.name} (${runwayByChannel.get(c.id)?.days ?? 0}d left)`)
                  .join(" · ")}
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              if (brokenAccountsCount > 0) onNavigateChannels();
              else if (heroTotals.attentionCount > 0) onNavigateQueue("attention");
              else if (unreadCommentsCount > 0) onNavigateComments();
              else onOpenNewPost();
            }}
            className="text-xs font-semibold text-[var(--accent-primary)] hover:underline"
          >
            Review →
          </button>
        </div>
      )}

      {/* Top Row: Hero Bento (Explicit Units + Gains + Independent Active Platforms) & Dual-Mode Chart */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <section className="vsp-card p-4 xl:col-span-7 flex flex-col justify-between gap-3">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-secondary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>
                  {focusedChannel ? `${focusedChannel.name} Reach (${rangeLabel})` : `Synced Reach (${rangeLabel})`}
                </span>
              </div>

              <div className="mt-2 flex flex-wrap items-baseline gap-2.5">
                {range !== "all" && timeSeries.viewsGained > 0 ? (
                  <span className="text-3xl font-semibold tracking-tight tabular-nums text-[var(--status-green)] sm:text-4xl">
                    +{timeSeries.viewsGained.toLocaleString()}{" "}
                    <span className="text-lg font-medium text-[var(--text-secondary)]">views</span>
                  </span>
                ) : (
                  <span className="text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">
                    {heroTotals.views.toLocaleString()}{" "}
                    <span className="text-lg font-medium text-[var(--text-secondary)]">views</span>
                  </span>
                )}

                <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 font-mono-num text-xs font-semibold text-sky-400">
                  {heroTotals.followers.toLocaleString()} followers
                  {timeSeries.followersGained !== 0 && (
                    <span className={timeSeries.followersGained > 0 ? "text-emerald-400" : "text-rose-400"}>
                      ({timeSeries.followersGained > 0 ? `+${timeSeries.followersGained}` : timeSeries.followersGained})
                    </span>
                  )}
                </span>

                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-3 py-1 text-xs font-semibold text-emerald-400 tabular-nums">
                  {heroTotals.scheduledCount} queued · {heroTotals.publishedCount} published
                </span>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono-num text-[13px] text-[var(--text-muted)]">
                {range !== "all" && timeSeries.viewsGained > 0 ? (
                  <span>
                    {heroTotals.views.toLocaleString()} lifetime views · ~{timeSeries.viewsPerDay.toLocaleString()} views/day
                  </span>
                ) : (
                  <span>
                    {range !== "all"
                      ? `${rangeLabel}: +0 new views captured · ~${timeSeries.viewsPerDay.toLocaleString()} views/day`
                      : `Lifetime synced reach · ~${timeSeries.viewsPerDay.toLocaleString()} views/day`}
                  </span>
                )}
                <span>·</span>
                <span>
                  {heroTotals.signedIn}/{heroTotals.totalConns} accounts signed in
                  {activeChannelId === "all" ? ` across ${data.channels.length} channels` : ""}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onOpenNewPost()}
                className="vsp-transition inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-3.5 py-2 text-xs font-semibold text-white shadow-sm hover:bg-[var(--accent-hover)]"
              >
                <Plus className="h-3.5 w-3.5" />
                Schedule Post
              </button>
              <button
                type="button"
                onClick={onNavigateChannels}
                className="vsp-transition inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <Link2 className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                Open Connect
              </button>
            </div>
          </div>

          {/* Independent Active Platforms Picker (does not hijack global workspace scope) */}
          <div className="border-t border-[var(--border-subtle)] pt-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">Active Platforms</h2>
                <div className="flex flex-wrap items-center gap-1.5">
                  {data.channels.map(ch => (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => setPlatformChannelId(ch.id)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        cardDisplayChannel?.id === ch.id
                          ? "bg-[var(--accent-soft)] text-[var(--accent-primary)] font-semibold"
                          : "bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {ch.name}
                    </button>
                  ))}
                </div>
              </div>
              <button
                type="button"
                onClick={onNavigateChannels}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
                {pausedWalletCount > 0 ? `+${pausedWalletCount} Paused · Manage` : "Manage"}
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {activeWalletConns.map(conn => {
                const def = platformById.get(conn.platform);
                const metrics = cardChannelGroup?.platforms.find(p => p.platform === conn.platform);
                const state = conn.sessionStatus ?? "unconnected";
                const stateLabel =
                  state === "signed_in"
                    ? "Active"
                    : state === "wrong_account"
                      ? "Wrong Channel"
                      : state === "logged_out" || state === "challenge"
                        ? "Needs Sign-in"
                        : "Ready";
                const badgeClass =
                  state === "signed_in"
                    ? "text-emerald-400"
                    : state === "wrong_account"
                      ? "text-rose-400"
                      : state === "logged_out" || state === "challenge"
                        ? "text-amber-400"
                        : "text-[var(--text-muted)]";
                const busy = cardDisplayChannel && connectBusy === `${cardDisplayChannel.id}:${conn.platform}`;

                return (
                  <button
                    key={conn.id}
                    type="button"
                    disabled={!cardDisplayChannel || Boolean(busy)}
                    onClick={() => cardDisplayChannel && void handleQuickConnect(cardDisplayChannel.id, conn.platform)}
                    className="vsp-subcard vsp-transition group flex items-start justify-between gap-2.5 p-3.5 text-left hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-60"
                    title={`Launch Edge Connect for ${def?.name ?? conn.platform}`}
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <PlatformIcon platformId={conn.platform} platform={def} size="md" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                            {def?.name ?? conn.platform}
                          </span>
                          <span className={`text-xs font-semibold ${badgeClass}`}>
                            {busy ? "Launching..." : stateLabel}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono-num text-xs text-[var(--text-muted)]">
                          {conn.handle}
                        </div>
                        <div className="mt-1 font-mono-num text-xs text-[var(--text-secondary)]">
                          {metrics?.followers !== undefined ? `${metrics.followers.toLocaleString()} followers` : "0 followers"} ·{" "}
                          {(metrics?.views ?? 0).toLocaleString()} views
                        </div>
                      </div>
                    </div>
                    <ArrowUpRight className="h-4 w-4 shrink-0 text-[var(--text-muted)] opacity-60 transition group-hover:opacity-100 group-hover:text-[var(--accent-primary)]" />
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {/* Right Hero Bento: Dual-Mode Card (Views Growth Chart + 7-Day Schedule with Episode Breakdown) */}
        <section className="vsp-card p-4 xl:col-span-5 flex flex-col justify-between gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div
                role="group"
                aria-label="Overview chart mode"
                className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
              >
                <button
                  type="button"
                  onClick={() => setRightMode("growth")}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                    rightMode === "growth"
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  Views Growth
                </button>
                <button
                  type="button"
                  onClick={() => setRightMode("schedule")}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                    rightMode === "schedule"
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  7-Day Schedule
                </button>
              </div>
              {rightMode === "growth" && (
                <span className={`rounded-full border px-2 py-0.5 font-mono-num text-[10px] font-semibold ${momentumBadge.cls}`}>
                  {momentumBadge.label}
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={rightMode === "growth" ? onNavigateAnalytics : onNavigateCalendar}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono-num text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              {rightMode === "growth" ? "View Analytics →" : "View Calendar →"}
            </button>
          </div>

          {rightMode === "growth" ? (
            <div className="flex flex-1 flex-col justify-between gap-3">
              {activeBucket ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full bg-[var(--accent-primary)] shadow-[0_0_8px_var(--accent-glow)]" />
                    <span className="font-semibold text-[var(--text-primary)]">{activeBucket.label}</span>
                  </div>
                  <div className="font-mono-num text-[var(--text-secondary)]">
                    {useGainBars ? (
                      <>
                        <strong className="text-[var(--status-green)]">+{activeBucket.viewsGained.toLocaleString()}</strong> views ·{" "}
                        <span>{activeBucket.totalViews.toLocaleString()} total</span>
                      </>
                    ) : (
                      <>
                        <strong className="text-[var(--text-primary)]">{activeBucket.totalViews.toLocaleString()}</strong> total views ·{" "}
                        <span>{activeBucket.totalFollowers.toLocaleString()} followers</span>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs text-[var(--text-muted)]">
                  Sync analytics to populate daily view growth snapshots.
                </div>
              )}

              {buckets.length === 0 ? (
                <div className="flex h-44 items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] text-xs text-[var(--text-muted)]">
                  No historical snapshots captured yet.
                </div>
              ) : (
                (() => {
                  const w = 520;
                  const h = 166;
                  const padL = 44;
                  const padR = 12;
                  const padT = 12;
                  const padB = 22;
                  const plotW = w - padL - padR;
                  const plotH = h - padT - padB;
                  const vals = buckets.map(b => (useGainBars ? b.viewsGained : b.totalViews));
                  const maxVal = Math.max(1, ...vals);
                  const slotW = plotW / Math.max(1, buckets.length);
                  const barW = Math.min(38, Math.max(10, slotW * 0.56));

                  return (
                    <div className="space-y-1">
                      <svg viewBox={`0 0 ${w} ${h}`} className="h-44 w-full overflow-visible" role="img" aria-label="Overview views growth chart">
                        {[0, 0.5, 1].map(frac => {
                          const yy = padT + plotH - frac * plotH;
                          const lbl = Math.round(maxVal * frac).toLocaleString();
                          return (
                            <g key={frac}>
                              <line x1={padL} y1={yy} x2={w - padR} y2={yy} stroke="currentColor" strokeOpacity="0.09" strokeDasharray={frac > 0 ? "3 3" : undefined} />
                              <text x={padL - 7} y={yy + 3} textAnchor="end" fill="currentColor" fillOpacity="0.45" fontSize="11" fontFamily="Inter, system-ui, sans-serif">
                                {lbl}
                              </text>
                            </g>
                          );
                        })}
                        {buckets.map((b, i) => {
                          const v = vals[i] ?? 0;
                          const cx = padL + (i + 0.5) * slotW;
                          const rawH = (v / maxVal) * plotH;
                          const barH = v > 0 ? Math.max(5, rawH) : 3;
                          const yy = padT + plotH - barH;
                          const isHot = hoveredBucketIdx === i || (hoveredBucketIdx === null && i === buckets.length - 1);
                          const showLabel =
                            buckets.length <= 8 || i === 0 || i === buckets.length - 1 || i % Math.ceil(buckets.length / 5) === 0;
                          return (
                            <g
                              key={b.key}
                              tabIndex={0}
                              onMouseEnter={() => setHoveredBucketIdx(i)}
                              onFocus={() => setHoveredBucketIdx(i)}
                              onClick={() => setHoveredBucketIdx(i)}
                              className="cursor-pointer outline-none"
                            >
                              <rect
                                x={cx - barW / 2}
                                y={yy}
                                width={barW}
                                height={barH}
                                rx="4"
                                fill={v === 0 ? "currentColor" : isHot ? "#818cf8" : "#6366f1"}
                                fillOpacity={v === 0 ? 0.14 : isHot ? 1 : 0.78}
                              >
                                <title>
                                  {useGainBars
                                    ? `${b.label}: +${b.viewsGained.toLocaleString()} views (${b.totalViews.toLocaleString()} total)`
                                    : `${b.label}: ${b.totalViews.toLocaleString()} total views`}
                                </title>
                              </rect>
                              {showLabel && (
                                <text x={cx} y={h - 4} textAnchor="middle" fill="currentColor" fillOpacity={isHot ? 0.9 : 0.48} fontSize="11" fontFamily="Inter, system-ui, sans-serif">
                                  {b.label}
                                </text>
                              )}
                            </g>
                          );
                        })}
                      </svg>
                      {!useGainBars && (
                        <p className="text-[11px] text-[var(--text-muted)]">
                          Showing cumulative total views. Daily view deltas appear automatically after multiple daily syncs.
                        </p>
                      )}
                    </div>
                  );
                })()
              )}
            </div>
          ) : (
            <div className="flex flex-1 flex-col justify-between gap-3">
              {/* 7-Day Stacked Episode Cadence Bars */}
              <div className="grid grid-cols-7 items-end gap-2 h-[126px] pt-2">
                {weekSeries.map((day, idx) => {
                  const selected = idx === selectedDayIdx;
                  const totalH = day.totalEps > 0 ? Math.max(22, Math.round((day.totalEps / maxScheduleBar) * 100)) : 8;
                  const livePct = day.totalEps > 0 ? (day.liveEps / day.totalEps) * 100 : 0;
                  const queuedPct = day.totalEps > 0 ? (day.queuedEps / day.totalEps) * 100 : 0;
                  const heldPct = day.totalEps > 0 ? (day.heldEps / day.totalEps) * 100 : 0;
                  const attPct = day.totalEps > 0 ? (day.attentionEps / day.totalEps) * 100 : 0;

                  return (
                    <button
                      key={day.iso}
                      type="button"
                      onClick={() => setSelectedDayIdx(idx)}
                      className="group flex h-full flex-col items-center justify-end gap-1.5 focus:outline-none"
                      aria-label={`${day.label}: ${day.totalEps} episode${day.totalEps === 1 ? "" : "s"}`}
                    >
                      <div className="font-mono-num text-[10px] font-medium text-[var(--text-muted)] group-hover:text-[var(--text-primary)]">
                        {day.totalEps > 0 ? `${day.totalEps} ep` : "0"}
                      </div>
                      <div className="relative flex w-full flex-1 items-end justify-center">
                        <div
                          className={`vsp-transition flex w-full max-w-[30px] flex-col-reverse overflow-hidden rounded-t-lg border ${
                            selected
                              ? "border-[var(--accent-primary)] ring-1 ring-[var(--accent-primary)]/40"
                              : "border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
                          }`}
                          style={{ height: `${totalH}%` }}
                        >
                          {day.liveEps > 0 && <div className="w-full bg-emerald-500" style={{ height: `${livePct}%` }} />}
                          {day.queuedEps > 0 && <div className="w-full bg-blue-500" style={{ height: `${queuedPct}%` }} />}
                          {day.heldEps > 0 && <div className="w-full bg-[var(--status-violet)]" style={{ height: `${heldPct}%` }} />}
                          {day.attentionEps > 0 && <div className="w-full bg-rose-500" style={{ height: `${attPct}%` }} />}
                        </div>
                      </div>
                      <span
                        className={`text-[10px] font-medium ${
                          selected
                            ? "text-[var(--accent-primary)] font-semibold"
                            : day.isToday
                              ? "text-[var(--text-primary)]"
                              : "text-[var(--text-muted)]"
                        }`}
                      >
                        {day.isToday ? "Today" : day.dow}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Exact Episode List for Clicked Day */}
              {activeDay && (
                <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {activeDay.isToday ? `Today (${activeDay.label})` : `${activeDay.dow}, ${activeDay.label}`}
                    </span>
                    <div className="flex items-center gap-2 font-mono-num text-[11px] text-[var(--text-muted)]">
                      <span className="text-emerald-400">{activeDay.liveEps} live</span>
                      <span>·</span>
                      <span className="text-sky-400">{activeDay.queuedEps} queued</span>
                      {activeDay.heldEps > 0 && (
                        <>
                          <span>·</span>
                          <span className="text-[var(--status-violet)]">{activeDay.heldEps} on hold</span>
                        </>
                      )}
                      {activeDay.attentionEps > 0 && (
                        <>
                          <span>·</span>
                          <span className="text-rose-400">{activeDay.attentionEps} issue</span>
                        </>
                      )}
                    </div>
                  </div>

                  {activeDay.episodes.length === 0 ? (
                    <div className="vsp-subcard flex items-center justify-between px-3 py-2.5 text-xs text-[var(--text-muted)]">
                      <span>No episodes scheduled for {activeDay.label}.</span>
                      <button
                        type="button"
                        onClick={() => onOpenNewPost(activeDay.iso)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)]"
                      >
                        <Plus className="h-3 w-3" />
                        Schedule
                      </button>
                    </div>
                  ) : (
                    <div className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
                      {activeDay.episodes.map(ep => (
                        <button
                          key={ep.key}
                          type="button"
                          onClick={() => onSelectJob(ep.primaryJob)}
                          className="vsp-subcard flex w-full items-center justify-between gap-2.5 px-2.5 py-2 text-left hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <div className="flex h-8 w-5 shrink-0 items-center justify-center overflow-hidden rounded border border-[var(--border-subtle)] bg-black/50">
                              {ep.primaryJob.coverPath ? (
                                <img src={`/api/media/thumb/${ep.primaryJob.id}`} alt="" className="h-full w-full object-cover" />
                              ) : (
                                <Film className="h-3 w-3 text-[var(--text-muted)]" />
                              )}
                            </div>
                            <div className="min-w-0">
                              <div className="truncate text-xs font-medium text-[var(--text-primary)]">{ep.primaryJob.title}</div>
                              <div className="font-mono-num text-[10px] text-[var(--text-muted)]">
                                {channelNameById.get(ep.primaryJob.channelId) ?? ep.primaryJob.channelId} · {formatTime12h(ep.primaryJob.publishAt)}
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {ep.jobs.slice(0, 4).map(j => (
                              <span key={j.id} className="relative">
                                <PlatformIcon platformId={j.platform} platform={platformById.get(j.platform)} size="xs" />
                                <span className={`absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full ${statusDotClass(j.status)}`} />
                              </span>
                            ))}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Bottom Row: Channel Release Readiness (Queue Runway + Growth) & Upcoming Releases */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12 items-start">
        <section className="vsp-card p-4 xl:col-span-5 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">Channel Release Readiness</h2>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                Queue runway, {rangeLabel.toLowerCase()} growth, and session status
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={onOpenNewChannel}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3 w-3" />
                New Channel
              </button>
              <button
                type="button"
                onClick={onNavigateChannels}
                className="text-xs font-medium text-[var(--accent-primary)] hover:underline"
              >
                Manage
              </button>
            </div>
          </div>

          <div className="space-y-2.5">
            {data.channels.map(ch => {
              const enabled = ch.connections.filter(c => c.enabled);
              const signedInCount = enabled.filter(c => c.sessionStatus === "signed_in").length;
              const grp = intel.channelBreakdown?.find(g => g.channelId === ch.id);
              const delta = timeSeries.channelDeltas[ch.id];
              const runway = runwayByChannel.get(ch.id) ?? { days: 0 };
              const runwayPct = Math.min(100, Math.round((runway.days / 14) * 100));
              const queuedEps = grp?.queuedEpisodes ?? 0;
              const publishedEps = grp?.publishedEpisodes ?? grp?.publishedJobs ?? 0;
              const unreadCount = unreadCommentsByChannel.get(ch.id) ?? 0;
              const isAdHoc = ch.cadenceMode === "ad_hoc";
              const nextLine = isAdHoc
                ? (grp?.nextPublishAt ? formatNextSlot(grp.nextPublishAt, todayIso) : "Posted on demand")
                : formatNextSlot(grp?.nextPublishAt, todayIso);
              const ypp = intel.monetization?.find(m => m.channelId === ch.id);

              const runwayBarColor = isAdHoc
                ? "bg-zinc-500/60"
                : runway.days >= 5
                  ? "bg-emerald-500"
                  : runway.days >= 1
                    ? "bg-amber-400"
                    : "bg-rose-500/70";

              return (
                <div key={ch.id} className="vsp-subcard p-3.5 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectChannel(ch.id)}
                          className="truncate text-sm font-semibold text-[var(--text-primary)] hover:text-[var(--accent-primary)]"
                        >
                          {ch.name}
                        </button>
                        {delta && delta.viewsGained > 0 && (
                          <span className="rounded bg-emerald-500/12 px-2 py-0.5 font-mono-num text-xs font-semibold text-[var(--status-green)]">
                            +{delta.viewsGained.toLocaleString()} views ({range.toUpperCase()})
                          </span>
                        )}
                        {unreadCount > 0 && (
                          <button
                            type="button"
                            onClick={() => onNavigateComments(ch.id)}
                            className="inline-flex items-center gap-1 rounded bg-sky-500/12 px-2 py-0.5 font-mono-num text-xs font-semibold text-sky-400 hover:bg-sky-500/20"
                          >
                            <MessageSquare className="h-3 w-3" />
                            {unreadCount} unread
                          </button>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-num text-[13px] text-[var(--text-secondary)]">
                        <span>{(grp?.totalViews ?? 0).toLocaleString()} views</span>
                        <span className="text-[var(--text-muted)]">·</span>
                        <span>{(grp?.totalFollowers ?? 0).toLocaleString()} subs</span>
                        <span className="text-[var(--text-muted)]">·</span>
                        <span>
                          {queuedEps > 0
                            ? `${queuedEps} queued · ${publishedEps} live`
                            : `${publishedEps} live`}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono-num text-xs text-[var(--text-muted)]">
                        {isAdHoc ? `Ad-hoc · ${nextLine}` : `Daily ${formatTime12h(ch.defaultPostTime)} · ${nextLine}`}
                      </div>
                      {ypp && (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectChannel(ch.id);
                            onNavigateAnalytics();
                          }}
                          className="mt-1.5 inline-flex items-center gap-1.5 rounded bg-[var(--bg-surface)] px-2 py-1 font-mono-num text-xs text-[var(--text-secondary)] hover:text-[var(--accent-primary)]"
                        >
                          <span className="font-semibold text-[var(--accent-primary)]">YPP</span>
                          <span>
                            {ypp.subscribers.toLocaleString()}/1,000 subs ({ypp.tier2SubPct}%) ·{" "}
                            {formatCompactCount(ypp.shortsViews90d)}/10M Shorts
                          </span>
                        </button>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono-num text-xs font-semibold ${
                          signedInCount === enabled.length
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                            : "border-rose-500/35 bg-rose-500/12 text-rose-400"
                        }`}
                      >
                        {signedInCount}/{enabled.length} signed in
                      </span>
                      {isAdHoc && (
                        <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-0.5 font-mono-num text-[11px] font-medium text-[var(--text-muted)]">
                          Ad-hoc
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Queue Runway Bar (14-day target, or neutral Ad-hoc status) */}
                  {isAdHoc ? (
                    <div className="flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-xs">
                      <span className="text-[var(--text-muted)]">Ad-hoc channel · posted on demand</span>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectChannel(ch.id);
                          onOpenNewPost();
                        }}
                        className="inline-flex items-center gap-1 font-semibold text-[var(--accent-primary)] hover:underline"
                      >
                        <Plus className="h-3 w-3" />
                        Post
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        {runway.days === 0 ? (
                          <span className="font-semibold text-rose-400">No queue scheduled</span>
                        ) : runway.days <= 5 ? (
                          <span className="font-semibold text-amber-400">
                            Low runway: {runway.days} day{runway.days === 1 ? "" : "s"} (through {formatShortMonthDay(runway.lastDate!)})
                          </span>
                        ) : (
                          <span className="font-mono-num text-[var(--text-secondary)]">
                            {runway.days} days runway (through {formatShortMonthDay(runway.lastDate!)})
                          </span>
                        )}
                        {runway.days === 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              onSelectChannel(ch.id);
                              onOpenNewPost();
                            }}
                            className="inline-flex items-center gap-0.5 font-semibold text-[var(--accent-primary)] hover:underline"
                          >
                            <Plus className="h-2.5 w-2.5" />
                            Schedule
                          </button>
                        )}
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/30">
                        <div
                          className={`h-full rounded-full ${runwayBarColor}`}
                          style={{ width: `${runway.days > 0 ? Math.max(8, runwayPct) : 4}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        <section className="vsp-card p-4 xl:col-span-7 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">Upcoming Releases</h2>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                {activeChannelId === "all"
                  ? "Next episodes scheduled across active channels"
                  : `Filtered to ${focusedChannel?.name ?? activeChannelId}`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {activeChannelId !== "all" && (
                <button
                  type="button"
                  onClick={() => onSelectChannel("all")}
                  className="rounded-lg border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-white"
                >
                  Show All Workspaces
                </button>
              )}
              <button
                type="button"
                onClick={() => onNavigateQueue("all")}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                View Queue
              </button>
              <button
                type="button"
                onClick={() => upcomingEpisodes[0] && onSelectJob(upcomingEpisodes[0].primaryJob)}
                disabled={upcomingEpisodes.length === 0}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
              >
                Inspect Next
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {upcomingEpisodes.map(({ key, primaryJob, jobs }) => {
              const sortedByUrgency = [...jobs].sort((a, b) => jobUrgencyRank(a.status) - jobUrgencyRank(b.status));
              const badgeStatus = sortedByUrgency[0]?.status ?? primaryJob.status;
              const issueJobs = sortedByUrgency.filter(
                j => j.status === "needs_login" || j.status === "needs_human_action" || j.status === "failed",
              );
              const badgePrefix =
                issueJobs.length > 0
                  ? `${issueJobs.map(j => platformById.get(j.platform)?.shortCode ?? j.platform.toUpperCase()).join("/")} · `
                  : "";
              const channelDisplayName = channelNameById.get(primaryJob.channelId) ?? primaryJob.channelId;
              const relativeDay = formatRelativeDateLabel(primaryJob.targetDate, todayIso);

              return (
                <div
                  key={key}
                  className="vsp-subcard vsp-transition flex flex-col sm:flex-row w-full sm:items-center sm:justify-between gap-2 sm:gap-3 px-3.5 py-2.5 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                >
                  <button
                    type="button"
                    onClick={() => onSelectJob(primaryJob)}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  >
                    <div className="flex h-12 w-8 shrink-0 items-center justify-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-black/50">
                      {primaryJob.coverPath ? (
                        <img
                          src={`/api/media/thumb/${primaryJob.id}`}
                          alt={primaryJob.title}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <Film className="h-4 w-4 text-[var(--text-muted)]" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-[var(--text-primary)]">
                        {primaryJob.title}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono-num text-xs text-[var(--text-muted)]">
                        <span className="font-medium text-[var(--text-secondary)]">{channelDisplayName}</span>
                        <span>·</span>
                        <span className={relativeDay === "Today" ? "text-[var(--accent-primary)] font-semibold" : ""}>
                          {relativeDay} · {formatTime12h(primaryJob.publishAt)}
                        </span>
                      </div>
                    </div>
                  </button>

                  <div className="flex flex-wrap sm:flex-nowrap shrink-0 items-center justify-between sm:justify-end gap-2 pl-11 sm:pl-0">
                    <div className="hidden sm:flex items-center gap-1.5">
                      {jobs.slice(0, 4).map(j => {
                        const pDef = platformById.get(j.platform);
                        return (
                          <button
                            key={j.id}
                            type="button"
                            onClick={() => onSelectJob(j)}
                            title={`${pDef?.name ?? j.platform}: ${jobStatusLabel(j.status)}${j.lastError ? ` · ${formatFriendlyError(j.lastError)}` : ""}`}
                            className="relative rounded-md p-0.5 hover:bg-[var(--bg-surface)]"
                          >
                            <PlatformIcon platformId={j.platform} platform={pDef} size="sm" />
                            <span
                              className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-1 ring-[var(--bg-elevated)] ${statusDotClass(j.status)}`}
                            />
                          </button>
                        );
                      })}
                    </div>
                    {issueJobs.length > 0 && (
                      <button
                        type="button"
                        disabled={connectBusy === `job:${issueJobs[0].id}`}
                        onClick={() => void handleQuickFixJob(issueJobs[0])}
                        title={formatFriendlyError(issueJobs[0].lastError) || "Fix issue"}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        {issueJobs[0].status === "needs_login" || issueJobs[0].status === "needs_human_action" ? (
                          <>
                            <Monitor className="h-3.5 w-3.5 text-rose-400" />
                            Fix Login
                          </>
                        ) : (
                          <>
                            <RefreshCw className={`h-3.5 w-3.5 text-amber-400 ${connectBusy === `job:${issueJobs[0].id}` ? "animate-spin" : ""}`} />
                            Retry
                          </>
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onSelectJob(primaryJob)}
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold uppercase ${statusColorClasses(badgeStatus)}`}
                    >
                      {badgePrefix}
                      {jobStatusLabel(badgeStatus)}
                    </button>
                  </div>
                </div>
              );
            })}
            {upcomingEpisodes.length === 0 && (
              <div className="vsp-subcard flex flex-col items-center justify-center gap-2 p-6 text-center text-xs text-[var(--text-muted)]">
                <Calendar className="h-5 w-5 opacity-45" />
                <span>No scheduled releases found for this filter.</span>
                <button
                  type="button"
                  onClick={() => onOpenNewPost()}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)]"
                >
                  <Plus className="h-3 w-3" />
                  Schedule Post
                </button>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

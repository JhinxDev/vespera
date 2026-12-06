import type { VesperaStore } from "../db.js";
import type {
  AnalyticsGranularity,
  AnalyticsRange,
  ChannelAnalyticsGroup,
  ChannelPlatformAnalytics,
  RecentPublishedPerformance,
  VideoAnalyticsMetric,
  VideoIntelligenceReport,
} from "../types.js";
import { buildAnalyticsTimeSeries } from "./timeseries.js";

function normalizeTitleKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function classifyTitleStyle(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean).length;
  if (title.includes("?")) return "Question Hook";
  if (/\b\d+\b/.test(title)) return "Number / Specific Date Hook";
  if (words <= 7) return "Ultra-Short Punch (<=7 words)";
  if (words <= 11) return "Tight Narrative (8-11 words)";
  return "Long Descriptive (12+ words)";
}

export function buildVideoIntelligence(
  store: VesperaStore,
  filters?: { channelId?: string; platform?: string; range?: AnalyticsRange; granularity?: AnalyticsGranularity },
): VideoIntelligenceReport {
  const now = new Date().toISOString();
  const snapshots = store.listLatestChannelSnapshots(filters?.channelId);
  const allChannels = store.listChannels();
  const channels = filters?.channelId
    ? allChannels.filter(c => c.id === filters.channelId)
    : allChannels;
  const allMetrics = store.listVideoMetrics(filters);
  const jobs = store.listJobs({ channelId: filters?.channelId });

  // Build enabled-platform membership so paused/disabled connections do not pollute active metrics.
  const enabledSetByChannel = new Map<string, Set<string>>();
  for (const ch of channels) {
    enabledSetByChannel.set(
      ch.id,
      new Set(ch.connections.filter(c => c.enabled).map(c => c.platform)),
    );
  }

  const activeMetrics = allMetrics.filter(m => {
    const enabledPlats = enabledSetByChannel.get(m.channelId);
    return enabledPlats ? enabledPlats.has(m.platform) : true;
  });

  const channelBreakdown: ChannelAnalyticsGroup[] = channels.map(ch => {
    const enabledConns = ch.connections.filter(c => c.enabled && (!filters?.platform || c.platform === filters.platform));
    const pausedPlatformCount = ch.connections.filter(c => !c.enabled).length;
    const chSnaps = snapshots.filter(s => s.channelId === ch.id);
    const chMetrics = activeMetrics.filter(m => m.channelId === ch.id);
    const chJobs = jobs.filter(j => j.channelId === ch.id);

    const publishedJobs = chJobs.filter(j => j.status === "published").length;
    const activeQueuedJobs = chJobs
      .filter(j => j.status === "queued" || j.status === "scheduled" || j.status === "running")
      .sort((a, b) => a.publishAt.localeCompare(b.publishAt));
    const queuedEpisodeKeys = new Set(
      activeQueuedJobs.map(j => `${j.targetDate}:${j.episode || j.videoId || j.title}`),
    );
    const failedJobs = chJobs.filter(
      j => j.status === "failed" || j.status === "needs_login" || j.status === "needs_human_action",
    ).length;

    const platforms: ChannelPlatformAnalytics[] = enabledConns.map(conn => {
      const snap = chSnaps.find(s => s.platform === conn.platform);
      const platVideos = chMetrics.filter(m => m.platform === conn.platform);
      const vidViews = platVideos.reduce((sum, v) => sum + v.views, 0);
      const vidLikes = platVideos.reduce((sum, v) => sum + v.likes, 0);
      const vidComments = platVideos.reduce((sum, v) => sum + v.comments, 0);
      const engAvg = platVideos.length > 0
        ? Number((platVideos.reduce((sum, v) => sum + v.engagementRate, 0) / platVideos.length).toFixed(2))
        : 0;

      const views = (snap?.totalViews ?? 0) > 0 ? snap!.totalViews! : vidViews;
      const likes = (snap?.totalLikes ?? 0) > 0 ? snap!.totalLikes! : vidLikes;
      const videos = snap?.totalVideos ?? (platVideos.length > 0 ? platVideos.length : undefined);
      const rawSyncOk = snap?.rawJson?.syncOk;
      const inferredOk = typeof rawSyncOk === "boolean"
        ? rawSyncOk
        : Boolean(snap) && !/not signed in|redirected|wrong_account|wrong youtube|unavailable|challenge/i.test(snap?.note ?? "");
      const karmaVal = typeof snap?.rawJson?.karma === "number" ? snap.rawJson.karma : undefined;

      return {
        platform: conn.platform,
        handle: conn.handle,
        enabled: conn.enabled,
        sessionStatus: conn.sessionStatus,
        followers: snap?.followers,
        views,
        likes,
        comments: vidComments,
        videos,
        trackedVideos: platVideos.length,
        avgEngagementRate: engAvg,
        extraLabel: conn.platform === "reddit" && karmaVal !== undefined ? "Karma" : undefined,
        extraValue: conn.platform === "reddit" && karmaVal !== undefined ? karmaVal : undefined,
        lastCapturedAt: snap?.capturedAt,
        note: snap?.note,
        syncOk: inferredOk,
      };
    }).sort((a, b) => b.views - a.views || (b.followers ?? 0) - (a.followers ?? 0));

    const totalFollowers = platforms.reduce((sum, p) => sum + (p.followers ?? 0), 0);
    const totalViews = platforms.reduce((sum, p) => sum + p.views, 0);
    const totalLikes = platforms.reduce((sum, p) => sum + p.likes, 0);
    const totalComments = platforms.reduce((sum, p) => sum + p.comments, 0);
    const totalVideos = platforms.reduce((sum, p) => sum + (p.videos ?? p.trackedVideos), 0);
    const avgEngagementRate = chMetrics.length > 0
      ? Number((chMetrics.reduce((sum, m) => sum + m.engagementRate, 0) / chMetrics.length).toFixed(2))
      : 0;

    return {
      channelId: ch.id,
      channelName: ch.name,
      timezone: ch.timezone,
      defaultPostTime: ch.defaultPostTime,
      totalFollowers,
      totalViews,
      totalLikes,
      totalComments,
      totalVideos,
      trackedVideos: chMetrics.length,
      avgEngagementRate,
      publishedJobs,
      queuedJobs: activeQueuedJobs.length,
      queuedEpisodes: queuedEpisodeKeys.size,
      failedJobs,
      nextPublishAt: activeQueuedJobs[0]?.publishAt,
      activePlatformCount: enabledConns.length,
      pausedPlatformCount,
      topVideo: chMetrics[0],
      platforms,
    };
  });

  // Aggregate platform breakdown strictly across active channel connections
  const platformMap = new Map<
    string,
    { followers: number; views: number; videos: number; engSum: number; engCount: number; lastCapturedAt?: string }
  >();
  for (const grp of channelBreakdown) {
    for (const plat of grp.platforms) {
      const cur = platformMap.get(plat.platform) ?? { followers: 0, views: 0, videos: 0, engSum: 0, engCount: 0 };
      cur.followers += plat.followers ?? 0;
      cur.views += plat.views;
      cur.videos += plat.videos ?? plat.trackedVideos;
      if (plat.trackedVideos > 0) {
        cur.engSum += plat.avgEngagementRate;
        cur.engCount += 1;
      }
      if (plat.lastCapturedAt && (!cur.lastCapturedAt || plat.lastCapturedAt > cur.lastCapturedAt)) {
        cur.lastCapturedAt = plat.lastCapturedAt;
      }
      platformMap.set(plat.platform, cur);
    }
  }

  const platformBreakdown = Array.from(platformMap.entries())
    .map(([platform, data]) => ({
      platform,
      followers: data.followers,
      views: data.views,
      videos: data.videos,
      avgEngagementRate: data.engCount > 0 ? Number((data.engSum / data.engCount).toFixed(2)) : 0,
      lastCapturedAt: data.lastCapturedAt,
    }))
    .sort((a, b) => b.views - a.views || b.followers - a.followers);

  const totalViews = channelBreakdown.reduce((sum, ch) => sum + ch.totalViews, 0);
  const totalFollowers = channelBreakdown.reduce((sum, ch) => sum + ch.totalFollowers, 0);
  const totalLikes = channelBreakdown.reduce((sum, ch) => sum + ch.totalLikes, 0);
  const totalComments = channelBreakdown.reduce((sum, ch) => sum + ch.totalComments, 0);
  const avgEngagementRate = activeMetrics.length > 0
    ? Number((activeMetrics.reduce((sum, m) => sum + m.engagementRate, 0) / activeMetrics.length).toFixed(2))
    : 0;

  const jobByTitle = new Map<string, (typeof jobs)[number]>();
  for (const j of jobs) {
    if (j.coverPath) {
      jobByTitle.set(`${j.channelId}:${normalizeTitleKey(j.title)}`, j);
    }
  }

  const topVideos = activeMetrics.slice(0, 20).map(m => {
    const matched = jobByTitle.get(`${m.channelId}:${normalizeTitleKey(m.title)}`);
    return {
      ...m,
      coverAvailable: Boolean(matched?.coverPath),
      matchedJobId: matched?.id,
    };
  });

  const bucketMap = new Map<string, { count: number; views: number; engSum: number }>();
  for (const m of activeMetrics) {
    const bucket = classifyTitleStyle(m.title);
    const cur = bucketMap.get(bucket) ?? { count: 0, views: 0, engSum: 0 };
    cur.count += 1;
    cur.views += m.views;
    cur.engSum += m.engagementRate;
    bucketMap.set(bucket, cur);
  }

  const titleInsights = Array.from(bucketMap.entries())
    .map(([bucket, cur]) => ({
      bucket,
      count: cur.count,
      avgViews: Math.round(cur.views / Math.max(cur.count, 1)),
      avgEngagementRate: Number((cur.engSum / Math.max(cur.count, 1)).toFixed(2)),
    }))
    .sort((a, b) => b.avgViews - a.avgViews);

  const enabledPlatformsByChannel = new Map<string, string[]>();
  for (const ch of channels) {
    enabledPlatformsByChannel.set(
      ch.id,
      ch.connections.filter(c => c.enabled).map(c => c.platform),
    );
  }

  const videoGroup = new Map<string, { channelId: string; videoId: string; title: string; presentOn: Set<string> }>();
  for (const j of jobs) {
    if (j.status !== "published" && j.status !== "scheduled" && j.status !== "queued") continue;
    const key = `${j.channelId}:${j.videoId}`;
    const entry = videoGroup.get(key) ?? {
      channelId: j.channelId,
      videoId: j.videoId,
      title: j.title,
      presentOn: new Set<string>(),
    };
    entry.presentOn.add(j.platform);
    videoGroup.set(key, entry);
  }

  const crossPlatformGaps = Array.from(videoGroup.values())
    .map(g => {
      const targetPlatforms = enabledPlatformsByChannel.get(g.channelId) ?? [];
      const missing = targetPlatforms.filter(p => !g.presentOn.has(p));
      return {
        videoId: g.videoId,
        title: g.title,
        channelId: g.channelId,
        presentOn: Array.from(g.presentOn),
        missingOn: missing,
      };
    })
    .filter(g => g.missingOn.length > 0)
    .slice(0, 12);

  const playbooks = store.listChannelPlaybooks(filters?.channelId);
  const learnings = store.listChannelLearnings({ channelId: filters?.channelId });
  const benchmarks = store.listChannelBenchmarks(filters?.channelId);
  const history = store.listChannelSnapshotHistory(filters?.channelId);
  const timeSeries = buildAnalyticsTimeSeries(history, allChannels, {
    channelId: filters?.channelId,
    range: filters?.range ?? "7d",
    granularity: filters?.granularity ?? "daily",
  });

  const metricByRemote = new Map<string, VideoAnalyticsMetric>();
  const metricByTitle = new Map<string, VideoAnalyticsMetric>();
  for (const m of activeMetrics) {
    if (m.remoteId) metricByRemote.set(`${m.channelId}:${m.platform}:${m.remoteId}`, m);
    metricByTitle.set(`${m.channelId}:${m.platform}:${normalizeTitleKey(m.title)}`, m);
  }

  const recentCutoffIso = new Date(Date.now() - 21 * 86_400_000).toISOString().slice(0, 10);
  const recentPerformance: RecentPublishedPerformance[] = jobs
    .filter(j => {
      if (j.status !== "published") return false;
      if (filters?.platform && j.platform !== filters.platform) return false;
      const enabledPlats = enabledSetByChannel.get(j.channelId);
      if (enabledPlats && !enabledPlats.has(j.platform)) return false;
      return j.targetDate >= recentCutoffIso;
    })
    .sort((a, b) => b.targetDate.localeCompare(a.targetDate) || b.publishAt.localeCompare(a.publishAt))
    .slice(0, 40)
    .map(j => {
      const matched =
        (j.remoteId ? metricByRemote.get(`${j.channelId}:${j.platform}:${j.remoteId}`) : undefined) ??
        metricByTitle.get(`${j.channelId}:${j.platform}:${normalizeTitleKey(j.title)}`);
      return {
        jobId: j.id,
        channelId: j.channelId,
        episode: j.episode,
        targetDate: j.targetDate,
        platform: j.platform,
        title: j.title,
        remoteId: j.remoteId ?? matched?.remoteId,
        remoteUrl: j.remoteUrl ?? matched?.url,
        views: matched?.views ?? 0,
        likes: matched?.likes ?? 0,
        comments: matched?.comments ?? 0,
        engagementRate: matched?.engagementRate ?? 0,
        avgWatchSeconds: matched?.avgWatchSeconds,
        retentionPct: matched?.retentionPct,
        viewedVsSwipedPct: matched?.viewedVsSwipedPct,
        hasMetric: Boolean(matched),
      };
    });

  const retMetrics = activeMetrics.filter(m => typeof m.retentionPct === "number");
  const swipedMetrics = activeMetrics.filter(m => typeof m.viewedVsSwipedPct === "number");
  const watchMetrics = activeMetrics.filter(m => typeof m.avgWatchSeconds === "number");
  const retentionSummary = {
    measuredVideos: new Set([...retMetrics, ...swipedMetrics, ...watchMetrics].map(m => m.id)).size,
    avgRetentionPct:
      retMetrics.length > 0
        ? Number((retMetrics.reduce((s, m) => s + (m.retentionPct ?? 0), 0) / retMetrics.length).toFixed(1))
        : undefined,
    avgViewedVsSwipedPct:
      swipedMetrics.length > 0
        ? Number((swipedMetrics.reduce((s, m) => s + (m.viewedVsSwipedPct ?? 0), 0) / swipedMetrics.length).toFixed(1))
        : undefined,
    avgWatchSeconds:
      watchMetrics.length > 0
        ? Math.round(watchMetrics.reduce((s, m) => s + (m.avgWatchSeconds ?? 0), 0) / watchMetrics.length)
        : undefined,
  };

  const takeaways: string[] = [];
  const hasLiveData = snapshots.length > 0 || activeMetrics.length > 0;
  if (!hasLiveData) {
    takeaways.push("No live analytics synced yet. Click 'Sync Live Analytics' to pull followers, views, likes, and video metrics across active channels.");
  } else {
    const topCh = [...channelBreakdown].sort((a, b) => b.totalViews - a.totalViews)[0];
    if (topCh && topCh.totalViews > 0) {
      takeaways.push(`${topCh.channelName} leads reach with ${topCh.totalViews.toLocaleString()} views across ${topCh.totalFollowers.toLocaleString()} followers.`);
    }
    if (topVideos.length > 0) {
      const best = topVideos[0];
      takeaways.push(`Top performer: "${best.title}" (${best.channelId} · ${best.platform}) at ${best.views.toLocaleString()} views (${best.engagementRate}% engagement).`);
    }
    if (titleInsights.length > 1) {
      const winner = titleInsights[0];
      takeaways.push(`Strongest hook style: ${winner.bucket} averaging ${winner.avgViews.toLocaleString()} views across ${winner.count} videos.`);
    }
    const ytRecent = recentPerformance.filter(r => r.platform === "youtube" && r.hasMetric && r.views > 0);
    if (ytRecent.length >= 3) {
      const sortedViews = [...ytRecent].map(r => r.views).sort((a, b) => a - b);
      const medianViews = sortedViews[Math.floor(sortedViews.length / 2)];
      const breakout = [...ytRecent].sort((a, b) => b.views - a.views)[0];
      if (medianViews > 0 && breakout && breakout.views >= medianViews * 3) {
        takeaways.push(`Breakout variance: "${breakout.title}" hit ${breakout.views.toLocaleString()} views (${(breakout.views / medianViews).toFixed(1)}x the recent YouTube median of ${medianViews.toLocaleString()}).`);
      }
    }
    if (retentionSummary.measuredVideos > 0) {
      const parts = [
        retentionSummary.avgViewedVsSwipedPct !== undefined ? `${retentionSummary.avgViewedVsSwipedPct}% stayed to watch` : undefined,
        retentionSummary.avgRetentionPct !== undefined ? `${retentionSummary.avgRetentionPct}% avg viewed` : undefined,
        retentionSummary.avgWatchSeconds !== undefined ? `${retentionSummary.avgWatchSeconds}s avg watch` : undefined,
      ].filter(Boolean);
      if (parts.length > 0) {
        takeaways.push(`Retention signal across ${retentionSummary.measuredVideos} measured videos: ${parts.join(" · ")}.`);
      }
    }
  }
  const activeLearnings = learnings.filter(l => l.status === "active");
  if (activeLearnings.length > 0) {
    takeaways.push(`${activeLearnings.length} active playbook learning${activeLearnings.length === 1 ? "" : "s"} recorded for production guidance.`);
  }
  if (crossPlatformGaps.length > 0) {
    takeaways.push(`${crossPlatformGaps.length} episode items are missing at least one active channel platform.`);
  }

  const briefLines = [
    "# Vespera Channel-First Intelligence Brief",
    `Generated: ${now}`,
    "",
    "## Overall Totals (Active Connections)",
    `- Total Views: ${totalViews.toLocaleString()}`,
    `- Total Followers: ${totalFollowers.toLocaleString()}`,
    `- Total Likes / Karma: ${totalLikes.toLocaleString()}`,
    `- Tracked Videos: ${activeMetrics.length}`,
    `- Avg Engagement Rate: ${avgEngagementRate}%`,
    ...(retentionSummary.measuredVideos > 0
      ? [
          `- Retention Measured (${retentionSummary.measuredVideos} videos): Stayed ${retentionSummary.avgViewedVsSwipedPct ?? "n/a"}% · Avg Viewed ${retentionSummary.avgRetentionPct ?? "n/a"}% · Avg Watch ${retentionSummary.avgWatchSeconds ?? "n/a"}s`,
        ]
      : []),
    "",
    "## Channels & Platform Breakdown",
    ...channelBreakdown.flatMap(ch => [
      `### ${ch.channelName} (${ch.totalFollowers.toLocaleString()} followers · ${ch.totalViews.toLocaleString()} views · ${ch.queuedEpisodes} queued episodes / ${ch.publishedJobs} published)`,
      ...ch.platforms.map(
        p => `- ${p.platform} (${p.handle}): ${p.followers !== undefined ? p.followers.toLocaleString() : "n/a"} followers, ${p.views.toLocaleString()} views, ${p.likes.toLocaleString()} likes, ${p.videos ?? p.trackedVideos} videos${p.note ? ` [${p.note}]` : ""}`,
      ),
      "",
    ]),
    ...(recentPerformance.length > 0
      ? [
          "## Recent Published Performance (Last 21 Days)",
          ...recentPerformance.slice(0, 20).map(r => {
            const retBits = [
              r.viewedVsSwipedPct !== undefined ? `stayed ${r.viewedVsSwipedPct}%` : undefined,
              r.retentionPct !== undefined ? `avg ${r.retentionPct}%` : undefined,
              r.avgWatchSeconds !== undefined ? `${r.avgWatchSeconds}s` : undefined,
            ].filter(Boolean);
            const retText = retBits.length > 0 ? ` · ${retBits.join(", ")}` : "";
            return `- ${r.targetDate} [${r.channelId} · ${r.episode || "post"} · ${r.platform}]: ${r.hasMetric ? `${r.views.toLocaleString()} views, ${r.likes.toLocaleString()} likes (${r.engagementRate}% eng${retText})` : "pending metric"} — ${r.title}`;
          }),
          "",
        ]
      : []),
    ...(playbooks.length > 0
      ? [
          "## Channel Creative Playbooks",
          ...playbooks.flatMap(pb => [
            `### ${pb.channelId} (updated ${pb.updatedAt.slice(0, 10)})`,
            ...(pb.targetDurationSec ? [`- Target Duration: ${pb.targetDurationSec}`] : []),
            ...(pb.hookFormula ? [`- Hook Formula: ${pb.hookFormula}`] : []),
            ...(pb.winningLanes.length > 0 ? [`- Winning Lanes: ${pb.winningLanes.join("; ")}`] : []),
            ...(pb.avoidPatterns.length > 0 ? [`- Avoid Patterns: ${pb.avoidPatterns.join("; ")}`] : []),
            ...(pb.visualRules.length > 0 ? [`- Visual Rules: ${pb.visualRules.join("; ")}`] : []),
            ...(pb.packagingNotes ? [`- Packaging Notes: ${pb.packagingNotes}`] : []),
            "",
          ]),
        ]
      : []),
    ...(learnings.length > 0
      ? [
          "## Recorded Analytics Learnings",
          ...learnings.map(
            l => `- [${l.channelId} · ${l.category} · ${l.confidence} · ${l.status}] ${l.title}: ${l.insight}${l.evidence ? ` (Evidence: ${l.evidence})` : ""}${l.actionRule ? ` -> Rule: ${l.actionRule}` : ""}`,
          ),
          "",
        ]
      : []),
    ...(benchmarks.length > 0
      ? [
          "## Niche Reference Benchmarks",
          ...benchmarks.flatMap(b => [
            `### ${b.displayName} (${b.handle} -> ${b.channelId}) · ${b.subscribers !== undefined ? `${b.subscribers.toLocaleString()} subs` : "subs n/a"}${b.avgRecentViews !== undefined ? ` · ~${b.avgRecentViews.toLocaleString()} median recent views` : ""}`,
            ...(b.nicheNote ? [`- Why tracked: ${b.nicheNote}`] : []),
            ...b.topVideos.slice(0, 2).map(v => `- Outlier: "${v.title}" (${v.views.toLocaleString()} views · ${v.hookStyle})`),
            ...b.takeaways.map(t => `- Adapt: ${t}`),
            "",
          ]),
        ]
      : []),
    "## Key Takeaways",
    ...takeaways.map(t => `- ${t}`),
  ];

  return {
    generatedAt: now,
    hasLiveData,
    summary: {
      trackedVideos: activeMetrics.length,
      totalViews,
      totalFollowers,
      totalLikes,
      totalComments,
      avgEngagementRate,
      topPlatform: platformBreakdown[0]?.platform,
    },
    channelBreakdown,
    platformBreakdown,
    topVideos,
    titleInsights,
    crossPlatformGaps,
    takeaways,
    recentPerformance,
    retentionSummary,
    playbooks,
    learnings,
    timeSeries,
    benchmarks,
    markdownBrief: briefLines.join("\n"),
  };
}

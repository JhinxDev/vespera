import type { VesperaStore } from "../db.js";
import type {
  ChannelAnalyticsGroup,
  ChannelPlatformAnalytics,
  VideoIntelligenceReport,
} from "../types.js";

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
  filters?: { channelId?: string; platform?: string },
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
    "",
    "## Channels & Platform Breakdown",
    ...channelBreakdown.flatMap(ch => [
      `### ${ch.channelName} (${ch.totalFollowers.toLocaleString()} followers · ${ch.totalViews.toLocaleString()} views · ${ch.queuedEpisodes} queued episodes / ${ch.publishedJobs} published)`,
      ...ch.platforms.map(
        p => `- ${p.platform} (${p.handle}): ${p.followers !== undefined ? p.followers.toLocaleString() : "n/a"} followers, ${p.views.toLocaleString()} views, ${p.likes.toLocaleString()} likes, ${p.videos ?? p.trackedVideos} videos${p.note ? ` [${p.note}]` : ""}`,
      ),
      "",
    ]),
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
    markdownBrief: briefLines.join("\n"),
  };
}

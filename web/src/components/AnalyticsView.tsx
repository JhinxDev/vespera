import { AlertCircle, Check, Copy, ExternalLink, RefreshCw, Sparkles, TrendingUp, Users } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextSafely } from "../api";
import type { BootstrapPayload, ChannelAnalyticsGroup, PlatformDefinition, VideoIntelligenceReport } from "../types";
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

export function AnalyticsView({ data, activeChannelId, onSelectChannel, onNotify, onRefresh }: Props) {
  const [syncingScope, setSyncingScope] = useState<string | null>(null);
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [copied, setCopied] = useState(false);
  const [scopedIntel, setScopedIntel] = useState<VideoIntelligenceReport | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (activeChannelId === "all") {
      setScopedIntel(null);
      return;
    }
    let cancelled = false;
    api
      .get<{ ok: boolean; report: VideoIntelligenceReport }>(
        `/api/analytics/intelligence?channelId=${encodeURIComponent(activeChannelId)}`,
      )
      .then(res => {
        if (!cancelled && res.report) setScopedIntel(res.report);
      })
      .catch(() => {
        if (!cancelled) setScopedIntel(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChannelId, data.analytics.intelligence.generatedAt]);

  const report = activeChannelId === "all" ? data.analytics.intelligence : scopedIntel ?? data.analytics.intelligence;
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

  const availableVideoPlatforms = useMemo(() => {
    const set = new Set<string>();
    for (const v of report.topVideos) {
      if (activeChannelId === "all" || v.channelId === activeChannelId) {
        set.add(v.platform);
      }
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

  const queueRollup = useMemo(() => {
    return channelsToDisplay.reduce(
      (acc, ch) => {
        acc.queued += ch.queuedEpisodes;
        acc.published += ch.publishedJobs;
        acc.activePlatforms += ch.activePlatformCount;
        return acc;
      },
      { queued: 0, published: 0, activePlatforms: 0 },
    );
  }, [channelsToDisplay]);

  const trendSeries = useMemo(() => {
    const enabledByCh = new Map<string, Set<string>>();
    for (const ch of data.channels) {
      enabledByCh.set(ch.id, new Set(ch.connections.filter(c => c.enabled).map(c => c.platform)));
    }
    const history = data.analytics.history ?? [];
    const scoped = history.filter(s => {
      if (activeChannelId !== "all" && s.channelId !== activeChannelId) return false;
      const enabled = enabledByCh.get(s.channelId);
      return enabled ? enabled.has(s.platform) : true;
    });
    const byDayAndAccount = new Map<string, { day: string; views: number; followers: number }>();
    for (const snap of scoped) {
      const day = snap.capturedAt.slice(0, 10);
      const accountKey = `${day}:${snap.channelId}:${snap.platform}`;
      byDayAndAccount.set(accountKey, {
        day,
        views: snap.totalViews ?? 0,
        followers: snap.followers ?? 0,
      });
    }
    const byDay = new Map<string, { day: string; views: number; followers: number }>();
    for (const item of byDayAndAccount.values()) {
      const existing = byDay.get(item.day) ?? { day: item.day, views: 0, followers: 0 };
      existing.views += item.views;
      existing.followers += item.followers;
      byDay.set(item.day, existing);
    }
    return Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day)).slice(-14);
  }, [data.analytics.history, data.channels, activeChannelId]);

  const tabOptions = useMemo(
    () => [
      { id: "all", label: "All Channels" },
      ...data.channels.map(ch => ({ id: ch.id, label: ch.name })),
    ],
    [data.channels],
  );

  function handleTabKeyDown(idx: number, e: React.KeyboardEvent<HTMLButtonElement>) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabOptions.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabOptions.length) % tabOptions.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabOptions.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextTab = tabOptions[nextIdx];
    onSelectChannel(nextTab.id);
    const btn = tabRefs.current[nextIdx];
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

  return (
    <div className="space-y-5">
      {/* Top Bar: Single-row scrollable channel tabs + Sync/Brief actions */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-2">
        <div role="tablist" aria-label="Filter analytics by channel" className="vsp-tablist">
          {tabOptions.map((tab, idx) => {
            const selected = activeChannelId === tab.id;
            return (
              <button
                key={tab.id}
                ref={el => {
                  tabRefs.current[idx] = el;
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
                onKeyDown={e => handleTabKeyDown(idx, e)}
                className="vsp-tab"
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {data.automationSettings?.analyticsAutoSyncEnabled && (
            <span className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-muted)] font-mono-num">
              Auto-sync: {data.automationSettings.analyticsAutoSyncHours}h · Last {formatSyncTime(data.automationSettings.analyticsAutoSyncLastAt)}
            </span>
          )}
          <button
            type="button"
            onClick={handleCopyBrief}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)]"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied Brief" : "Copy Agent Brief"}
          </button>
          <button
            type="button"
            disabled={Boolean(syncingScope)}
            onClick={() => void handleSyncAnalytics(activeChannelId === "all" ? undefined : activeChannelId)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncingScope ? "animate-spin" : ""}`} />
            {syncingScope ? "Syncing..." : activeChannelId === "all" ? "Sync All Channels" : "Sync Channel"}
          </button>
        </div>
      </div>

      {/* Top 4 KPIs */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="vsp-card rounded-xl px-4 py-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Total Views</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{report.summary.totalViews.toLocaleString()}</div>
          <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            {report.summary.topPlatform ? `Lead: ${platformById.get(report.summary.topPlatform)?.name ?? report.summary.topPlatform}` : "Active accounts only"}
          </div>
        </div>
        <div className="vsp-card rounded-xl px-4 py-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Total Followers</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-sky-400">{report.summary.totalFollowers.toLocaleString()}</div>
          <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            Across {queueRollup.activePlatforms} active connections
          </div>
        </div>
        <div className="vsp-card rounded-xl px-4 py-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Likes &amp; Engagement</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-emerald-400">
            {(report.summary.totalLikes ?? 0).toLocaleString()}
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--text-muted)] font-mono-num">
            {report.summary.avgEngagementRate}% avg engagement · {(report.summary.totalComments ?? 0).toLocaleString()} comments
          </div>
        </div>
        <div className="vsp-card rounded-xl px-4 py-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">Tracked &amp; Queued</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums">{report.summary.trackedVideos}</div>
          <div className="mt-0.5 text-[11px] text-[var(--text-muted)] font-mono-num">
            {queueRollup.queued} eps queued · {queueRollup.published} live posts
          </div>
        </div>
      </div>

      {/* Primary Section: Channels First -> Nested Platforms Inside Each Channel */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">Channel Breakdown</h2>
            <p className="text-xs text-[var(--text-muted)]">
              Grouped by channel first, with active platform accounts nested cleanly underneath
            </p>
          </div>
        </div>

        <div className="space-y-4">
          {channelsToDisplay.map(ch => {
            const channelMaxViews = Math.max(1, ch.totalViews);
            const isSyncingThis = syncingScope === ch.channelId;

            return (
              <article key={ch.channelId} className="vsp-card overflow-hidden">
                {/* Channel Header & Rollup Strip */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-5 py-4">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-[var(--text-primary)]">{ch.channelName}</h3>
                      <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono-num text-[11px] text-[var(--text-secondary)]">
                        {ch.activePlatformCount} active{ch.pausedPlatformCount > 0 ? ` · ${ch.pausedPlatformCount} paused` : ""}
                      </span>
                      {ch.failedJobs > 0 && (
                        <span className="rounded-full border border-rose-500/35 bg-rose-500/12 px-2 py-0.5 font-mono-num text-[11px] font-semibold text-rose-400">
                          {ch.failedJobs} attention
                        </span>
                      )}
                    </div>
                    <div className="font-mono-num text-xs text-[var(--text-muted)]">
                      {ch.queuedEpisodes > 0
                        ? `${ch.queuedEpisodes} episodes queued (${ch.queuedJobs} posts) · Next ${ch.nextPublishAt?.slice(0, 16).replace("T", " ")}`
                        : `Nothing scheduled · Daily slot ${ch.defaultPostTime}`}{" "}
                      · {ch.publishedJobs} published
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    <div className="flex items-center gap-5 font-mono-num">
                      <div>
                        <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Views</div>
                        <div className="text-sm font-semibold">{ch.totalViews.toLocaleString()}</div>
                      </div>
                      <div>
                        <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Followers</div>
                        <div className="text-sm font-semibold text-sky-400">{ch.totalFollowers.toLocaleString()}</div>
                      </div>
                      <div>
                        <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Likes</div>
                        <div className="text-sm font-semibold text-emerald-400">{ch.totalLikes.toLocaleString()}</div>
                      </div>
                      <div>
                        <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">Videos</div>
                        <div className="text-sm font-semibold">{ch.totalVideos.toLocaleString()}</div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {activeChannelId !== ch.channelId && (
                        <button
                          type="button"
                          onClick={() => onSelectChannel(ch.channelId)}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          Focus
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(syncingScope)}
                        onClick={() => void handleSyncAnalytics(ch.channelId)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${isSyncingThis ? "animate-spin" : ""}`} />
                        {isSyncingThis ? "Syncing" : "Sync"}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Nested Platform Rows for This Channel */}
                {ch.platforms.length === 0 ? (
                  <div className="px-5 py-6 text-xs text-[var(--text-muted)]">
                    No active connections enabled for this channel.
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {ch.platforms.map(plat => {
                      const pDef = platformById.get(plat.platform);
                      const sharePct = ch.totalViews > 0 ? Math.round((plat.views / channelMaxViews) * 100) : 0;
                      const isSignedIn = plat.sessionStatus === "signed_in";

                      return (
                        <div
                          key={`${ch.channelId}:${plat.platform}`}
                          className="grid grid-cols-1 items-center gap-3 px-5 py-3.5 md:grid-cols-12 hover:bg-[var(--bg-hover)]/45"
                        >
                          {/* Platform & Handle */}
                          <div className="flex items-center gap-3 md:col-span-4 min-w-0">
                            <PlatformIcon platformId={plat.platform} platform={pDef} size="sm" />
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-semibold text-[var(--text-primary)]">
                                  {pDef?.name ?? plat.platform}
                                </span>
                                <span
                                  className={`h-2 w-2 rounded-full ${isSignedIn ? "bg-emerald-400" : "bg-amber-400"}`}
                                  title={`Session: ${plat.sessionStatus}`}
                                />
                                {!plat.syncOk && plat.note && (
                                  <span
                                    title={plat.note}
                                    className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-400"
                                  >
                                    <AlertCircle className="h-2.5 w-2.5" />
                                    Partial sync
                                  </span>
                                )}
                              </div>
                              <div className="truncate font-mono-num text-[11px] text-[var(--text-muted)]">
                                {plat.handle} · Synced {formatSyncTime(plat.lastCapturedAt)}
                              </div>
                            </div>
                          </div>

                          {/* Numeric Metrics */}
                          <div className="grid grid-cols-4 gap-2 font-mono-num text-xs md:col-span-5">
                            <div>
                              <div className="text-[10px] text-[var(--text-muted)]">Followers</div>
                              <div className="font-semibold text-[var(--text-primary)]">
                                {plat.followers !== undefined ? plat.followers.toLocaleString() : "—"}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-[var(--text-muted)]">Views</div>
                              <div className="font-semibold text-[var(--text-primary)]">
                                {plat.views.toLocaleString()}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-[var(--text-muted)]">{plat.extraLabel ?? "Likes"}</div>
                              <div className="font-semibold text-[var(--text-primary)]">
                                {(plat.extraValue ?? plat.likes).toLocaleString()}
                              </div>
                            </div>
                            <div>
                              <div className="text-[10px] text-[var(--text-muted)]">Videos</div>
                              <div className="font-semibold text-[var(--text-primary)]">
                                {plat.videos !== undefined ? plat.videos.toLocaleString() : plat.trackedVideos}
                              </div>
                            </div>
                          </div>

                          {/* Share of Channel Views + Engagement */}
                          <div className="space-y-1 md:col-span-3">
                            <div className="flex items-center justify-between font-mono-num text-[11px]">
                              <span className="text-[var(--text-muted)]">{sharePct}% of channel views</span>
                              <span className="font-semibold text-emerald-400">{plat.avgEngagementRate}% eng</span>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${plat.views > 0 ? Math.max(4, sharePct) : 0}%`,
                                  backgroundColor: pDef?.accentHex ?? "#3b82f6",
                                }}
                              />
                            </div>
                            {plat.note && !plat.syncOk && (
                              <div className="truncate text-[10px] text-amber-400/90" title={plat.note}>
                                {plat.note}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      </section>

      {/* Growth Trend + Video Intelligence Brief */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="vsp-card rounded-xl p-4 lg:col-span-2">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <TrendingUp className="h-4 w-4 text-[var(--accent-primary)]" />
              Channel Growth Trend ({trendSeries.length} daily snapshots)
            </h3>
            <div className="flex items-center gap-3 text-[11px] font-mono-num text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[#3b82f6]" />
                Views ({trendSeries[trendSeries.length - 1]?.views.toLocaleString() ?? 0})
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-[#10b981]" />
                Followers ({trendSeries[trendSeries.length - 1]?.followers.toLocaleString() ?? 0})
              </span>
            </div>
          </div>

          {trendSeries.length === 0 ? (
            <div className="flex h-40 items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] text-xs text-[var(--text-muted)]">
              No historical snapshots captured yet.
            </div>
          ) : (
            (() => {
              const w = 720;
              const h = 160;
              const padL = 44;
              const padR = 20;
              const padY = 18;
              const maxV = Math.max(1, ...trendSeries.map(d => d.views));
              const maxF = Math.max(1, ...trendSeries.map(d => d.followers));
              const xAt = (idx: number) =>
                trendSeries.length <= 1 ? (w + padL) / 2 : padL + (idx / (trendSeries.length - 1)) * (w - padL - padR);
              const yView = (v: number) => h - padY - (v / maxV) * (h - padY * 2);
              const yFol = (f: number) => h - padY - (f / maxF) * (h - padY * 2);
              const viewPts = trendSeries.map((d, i) => `${xAt(i)},${yView(d.views)}`).join(" ");
              const folPts = trendSeries.map((d, i) => `${xAt(i)},${yFol(d.followers)}`).join(" ");
              return (
                <div className="space-y-1.5">
                  <svg viewBox={`0 0 ${w} ${h}`} className="h-40 w-full overflow-visible" role="img" aria-label="Channel views and followers growth trend">
                    {[0, 0.5, 1].map(frac => {
                      const yy = h - padY - frac * (h - padY * 2);
                      const label = Math.round(maxV * frac).toLocaleString();
                      return (
                        <g key={frac}>
                          <line x1={padL} y1={yy} x2={w - padR} y2={yy} stroke="currentColor" strokeOpacity="0.09" strokeDasharray={frac > 0 ? "3 3" : undefined} />
                          <text x={padL - 8} y={yy + 3} textAnchor="end" fill="currentColor" fillOpacity="0.45" fontSize="10" fontFamily="JetBrains Mono, monospace">
                            {label}
                          </text>
                        </g>
                      );
                    })}
                    {trendSeries.length >= 2 && (
                      <>
                        <polyline fill="none" stroke="#3b82f6" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" points={viewPts} />
                        <polyline fill="none" stroke="#10b981" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" strokeDasharray="4 3" points={folPts} />
                      </>
                    )}
                    {trendSeries.map((d, i) => (
                      <g key={d.day}>
                        <circle cx={xAt(i)} cy={yView(d.views)} r="4" fill="#3b82f6">
                          <title>{`${d.day}: ${d.views.toLocaleString()} views`}</title>
                        </circle>
                        <circle cx={xAt(i)} cy={yFol(d.followers)} r="3.5" fill="#10b981">
                          <title>{`${d.day}: ${d.followers.toLocaleString()} followers`}</title>
                        </circle>
                      </g>
                    ))}
                  </svg>
                  <div className="flex justify-between pl-10 pr-2 font-mono-num text-[10px] text-[var(--text-muted)]">
                    <span>{trendSeries[0]?.day}</span>
                    {trendSeries.length > 2 && <span>{trendSeries[Math.floor(trendSeries.length / 2)]?.day}</span>}
                    <span>{trendSeries[trendSeries.length - 1]?.day}</span>
                  </div>
                </div>
              );
            })()
          )}
        </div>

        <div className="vsp-card rounded-xl p-4">
          <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <Sparkles className="h-4 w-4 text-[var(--accent-primary)]" />
            Intelligence Brief
          </h3>
          <ul className="space-y-2 text-xs leading-relaxed text-[var(--text-secondary)]">
            {report.takeaways.map((t, idx) => (
              <li key={idx} className="vsp-subcard rounded-lg px-3 py-2">
                {t}
              </li>
            ))}
          </ul>

          {report.titleInsights.length > 0 && (
            <div className="mt-4 border-t border-[var(--border-subtle)] pt-3">
              <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Title &amp; Hook Performance
              </div>
              <div className="space-y-1.5 text-xs">
                {report.titleInsights.map(ti => (
                  <div key={ti.bucket} className="flex items-center justify-between gap-2">
                    <span className="truncate text-[var(--text-secondary)]">{ti.bucket} ({ti.count})</span>
                    <span className="shrink-0 font-mono-num font-semibold">{ti.avgViews.toLocaleString()} avg</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Top Performing Content Responsive Table */}
      <div className="vsp-card overflow-hidden rounded-xl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-[var(--accent-primary)]" />
            <h3 id="top-videos-heading" className="text-sm font-semibold">Top Performing Content</h3>
            <span className="font-mono-num text-[11px] text-[var(--text-muted)]">({visibleVideos.length})</span>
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
                All Platforms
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

        <div tabIndex={0} role="region" aria-labelledby="top-videos-heading" className="vsp-table-wrap">
          <table className="vsp-table text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                <th scope="col" className="px-4 py-2.5">Content</th>
                <th scope="col" className="px-3 py-2.5">Channel</th>
                <th scope="col" className="px-3 py-2.5">Platform</th>
                <th scope="col" className="px-3 py-2.5 text-right">Views</th>
                <th scope="col" className="px-3 py-2.5 text-right">Likes</th>
                <th scope="col" className="px-3 py-2.5 text-right">Comments</th>
                <th scope="col" className="px-4 py-2.5 text-right">Engagement</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {visibleVideos.map(v => (
                <tr key={v.id} className="hover:bg-[var(--bg-hover)]">
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      {v.coverAvailable && v.matchedJobId && (
                        <img
                          src={`/api/media/thumb/${v.matchedJobId}`}
                          alt=""
                          className="h-9 w-6 shrink-0 rounded object-cover border border-[var(--border-subtle)]"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="truncate font-medium max-w-[340px]">{v.title}</div>
                      </div>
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
                  <td data-label="Comments" className="px-3 py-2.5 text-right font-mono-num">{v.comments.toLocaleString()}</td>
                  <td data-label="Engagement" className="px-4 py-2.5 text-right font-mono-num text-emerald-400">{v.engagementRate}%</td>
                </tr>
              ))}
              {visibleVideos.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-[var(--text-muted)]">
                    No synced video metrics match this filter yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {report.crossPlatformGaps.length > 0 && (
        <div className="vsp-card rounded-xl p-4">
          <h3 className="mb-2 text-sm font-semibold">Cross-Platform Coverage Gaps ({report.crossPlatformGaps.length})</h3>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {report.crossPlatformGaps.slice(0, 6).map(gap => (
              <div key={`${gap.channelId}:${gap.videoId}`} className="vsp-subcard rounded-lg p-3 text-xs">
                <div className="truncate font-medium">{gap.title}</div>
                <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Missing on: <span className="font-semibold text-amber-400">{gap.missingOn.join(", ")}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

import { CalendarDays, ChevronLeft, ChevronRight, Eye, Film, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { formatTime12h, statusColorClasses } from "../api";
import {
  buildVideoMetricIndex,
  formatCompactMetric,
  groupJobsByVideo,
  resolveGroupPerformance,
  statusDotClass,
  type VideoGroup,
} from "../jobGroups";
import type { BootstrapPayload, PlatformDefinition, PublishJob } from "../types";
import { PlatformIcon } from "./PlatformIcon";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  onSelectChannel: (channelId: string) => void;
  onSelectJob: (job: PublishJob) => void;
  onOpenNewPost: (defaultDate?: string) => void;
}

function addDaysIso(startIso: string, days: number): string {
  const [y, m, d] = startIso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function getMondayIso(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  const dow = dt.getUTCDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;
  dt.setUTCDate(dt.getUTCDate() + offset);
  return dt.toISOString().slice(0, 10);
}

function formatDayHeading(isoDate: string): { dow: string; label: string } {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  return {
    dow: dt.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
    label: dt.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }),
  };
}

function formatWeekRangeLabel(startIso: string, endIso: string): string {
  const start = formatDayHeading(startIso);
  const end = formatDayHeading(endIso);
  const year = endIso.slice(0, 4);
  return `${start.label} - ${end.label}, ${year}`;
}

const WEEKDAY_HEADERS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function CalendarView({ data, activeChannelId, onSelectChannel, onSelectJob, onOpenNewPost }: Props) {
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [viewMode, setViewMode] = useState<"agenda" | "month">("agenda");
  const [showCancelled, setShowCancelled] = useState(false);

  const todayIso = new Date().toLocaleDateString("en-CA");
  const currentMondayIso = useMemo(() => getMondayIso(todayIso), [todayIso]);

  const [weekOffset, setWeekOffset] = useState(0);
  const [monthOffset, setMonthOffset] = useState(0);

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformDefinition>();
    for (const p of data.platforms) map.set(p.id, p);
    return map;
  }, [data.platforms]);

  const channelNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of data.channels) map.set(c.id, c.name);
    return map;
  }, [data.channels]);

  const metricIndex = useMemo(
    () => buildVideoMetricIndex(data.analytics.videos ?? []),
    [data.analytics.videos],
  );

  const scopedBaseJobs = useMemo(() => {
    return data.jobs.filter(job => {
      if (activeChannelId !== "all" && job.channelId !== activeChannelId) return false;
      if (platformFilter !== "all" && job.platform !== platformFilter) return false;
      return true;
    });
  }, [data.jobs, activeChannelId, platformFilter]);

  const allScopedGroups = useMemo(() => groupJobsByVideo(scopedBaseJobs), [scopedBaseJobs]);

  const cancelledCount = useMemo(
    () => allScopedGroups.filter(g => g.hasCancelled).length,
    [allScopedGroups],
  );

  const visibleGroups = useMemo(() => {
    const filtered = showCancelled
      ? scopedBaseJobs
      : scopedBaseJobs.filter(j => j.status !== "cancelled");
    return groupJobsByVideo(filtered);
  }, [scopedBaseJobs, showCancelled]);

  const episodesByDate = useMemo(() => {
    const map = new Map<string, VideoGroup[]>();
    for (const grp of visibleGroups) {
      const list = map.get(grp.targetDate) ?? [];
      list.push(grp);
      map.set(grp.targetDate, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.publishAt.localeCompare(b.publishAt) || a.channelId.localeCompare(b.channelId));
    }
    return map;
  }, [visibleGroups]);

  const weekStart = addDaysIso(currentMondayIso, weekOffset * 7);
  const weekDates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDaysIso(weekStart, i)), [weekStart]);
  const weekEnd = weekDates[6] ?? weekStart;

  const monthMeta = useMemo(() => {
    const [ty, tm] = todayIso.split("-").map(Number);
    const firstOfMonth = new Date(Date.UTC(ty, (tm || 1) - 1 + monthOffset, 1));
    const y = firstOfMonth.getUTCFullYear();
    const m = firstOfMonth.getUTCMonth() + 1;
    const anchor = `${y}-${String(m).padStart(2, "0")}`;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const jsDow = firstOfMonth.getUTCDay();
    const leadingBlanks = jsDow === 0 ? 6 : jsDow - 1;
    const dates = Array.from({ length: daysInMonth }, (_, i) => `${anchor}-${String(i + 1).padStart(2, "0")}`);
    const title = firstOfMonth.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    return { anchor, title, leadingBlanks, dates };
  }, [todayIso, monthOffset]);

  const isCurrentPeriod = viewMode === "agenda" ? weekOffset === 0 : monthOffset === 0;

  return (
    <div className="space-y-2.5">
      {/* Slim Toolbar */}
      <div className="vsp-card flex flex-wrap items-center justify-between gap-2 p-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex flex-wrap items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => onSelectChannel("all")}
              className={`rounded-md px-2.5 py-1 font-medium ${
                activeChannelId === "all"
                  ? "bg-[var(--accent-primary)] text-white font-semibold"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              All
            </button>
            {data.channels.map(ch => (
              <button
                key={ch.id}
                type="button"
                onClick={() => onSelectChannel(ch.id)}
                className={`rounded-md px-2.5 py-1 font-medium ${
                  activeChannelId === ch.id
                    ? "bg-[var(--accent-primary)] text-white font-semibold"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {ch.name}
              </button>
            ))}
          </div>

          <select
            aria-label="Filter by platform"
            value={platformFilter}
            onChange={e => setPlatformFilter(e.target.value)}
            className="vsp-input rounded-lg px-2.5 py-1 text-[11px]"
          >
            <option value="all">All Platforms</option>
            {data.platforms
              .filter(p => p.featuredOrder || p.category === "custom")
              .map(p => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>

          {cancelledCount > 0 && (
            <button
              type="button"
              onClick={() => setShowCancelled(v => !v)}
              className={`rounded-lg border px-2 py-1 text-[11px] font-medium ${
                showCancelled
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-hover)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {showCancelled ? `Hide Cancelled (${cancelledCount})` : `Cancelled (${cancelledCount})`}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => (viewMode === "agenda" ? setWeekOffset(w => w - 1) : setMonthOffset(m => m - 1))}
              aria-label={viewMode === "agenda" ? "Previous week" : "Previous month"}
              className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <span className="whitespace-nowrap px-2 font-mono-num text-[11px] text-[var(--text-secondary)]">
              {viewMode === "agenda" ? formatWeekRangeLabel(weekStart, weekEnd) : monthMeta.title}
            </span>
            <button
              type="button"
              onClick={() => (viewMode === "agenda" ? setWeekOffset(w => w + 1) : setMonthOffset(m => m + 1))}
              aria-label={viewMode === "agenda" ? "Next week" : "Next month"}
              className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          {!isCurrentPeriod && (
            <button
              type="button"
              onClick={() => {
                setWeekOffset(0);
                setMonthOffset(0);
              }}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-hover)] hover:bg-[var(--bg-hover)]"
            >
              Today
            </button>
          )}

          <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setViewMode("agenda")}
              className={`rounded-md px-2.5 py-1 font-medium ${
                viewMode === "agenda" ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold" : "text-[var(--text-muted)]"
              }`}
            >
              Week
            </button>
            <button
              type="button"
              onClick={() => setViewMode("month")}
              className={`rounded-md px-2.5 py-1 font-medium ${
                viewMode === "month" ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold" : "text-[var(--text-muted)]"
              }`}
            >
              Month
            </button>
          </div>
        </div>
      </div>

      {viewMode === "agenda" ? (
        <div className="space-y-1.5">
          {weekDates.map(date => {
            const { dow, label } = formatDayHeading(date);
            const dayVideos = episodesByDate.get(date) ?? [];
            const isToday = date === todayIso;
            const perfByKey = new Map(
              dayVideos.map(g => [g.key, resolveGroupPerformance(g, metricIndex)]),
            );
            let dayTotalViews = 0;
            let dayHasSyncedMetrics = false;
            for (const g of dayVideos) {
              const p = perfByKey.get(g.key);
              if (p) {
                dayTotalViews += p.views;
                dayHasSyncedMetrics = true;
              }
            }

            return (
              <section
                key={date}
                id={`cal-day-${date}`}
                className={`vsp-card overflow-hidden ${isToday ? "border-[var(--accent-primary)]/60" : ""}`}
              >
                <div className="flex items-center justify-between gap-2 bg-[var(--bg-elevated)]/60 px-3 py-1.5 border-b border-[var(--border-subtle)]">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono-num text-[10px] font-semibold uppercase ${
                        isToday ? "bg-[var(--accent-primary)] text-white" : "bg-[var(--accent-soft)] text-[var(--accent-hover)]"
                      }`}
                    >
                      {dow}
                    </span>
                    <h3 className="text-xs font-semibold text-[var(--text-primary)] tabular-nums">
                      {label}{isToday ? " · Today" : ""}
                    </h3>
                    <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
                      {dayVideos.length === 0 ? "No videos" : `${dayVideos.length} video${dayVideos.length === 1 ? "" : "s"}`}
                    </span>
                    {dayHasSyncedMetrics && (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-emerald-300">
                        <Eye className="h-2.5 w-2.5" />
                        {dayTotalViews.toLocaleString()} views
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenNewPost(date)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <Plus className="h-2.5 w-2.5" />
                    Add
                  </button>
                </div>

                {dayVideos.length > 0 && (
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {dayVideos.map(group => {
                      const perf = perfByKey.get(group.key);
                      const visiblePlatforms = showCancelled ? group.jobs : group.activeJobs;
                      const perfTitle = perf
                        ? perf.breakdown
                            .map(
                              b =>
                                `${platformById.get(b.platform)?.name ?? b.platform}: ${b.views.toLocaleString()} views, ${b.likes} likes${b.retentionPct !== undefined ? `, ${b.retentionPct}% avg viewed` : ""}`,
                            )
                            .join(" · ")
                        : "";
                      return (
                        <div
                          key={group.key}
                          onClick={() => onSelectJob(group.primaryJob)}
                          className="vsp-transition flex cursor-pointer items-center justify-between gap-3 px-3 py-1.5 hover:bg-[var(--bg-hover)]"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            <div className="flex h-8 w-5 shrink-0 items-center justify-center overflow-hidden rounded border border-[var(--border-subtle)] bg-black/50">
                              {group.primaryJob.coverPath ? (
                                <img
                                  src={`/api/media/thumb/${group.primaryJob.id}`}
                                  alt=""
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <Film className="h-3 w-3 text-[var(--text-muted)]" />
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                                {group.title}
                              </div>
                              <div className="flex items-center gap-1.5 font-mono-num text-[10px] text-[var(--text-muted)]">
                                <span className="font-sans font-semibold text-[var(--accent-hover)]">
                                  {channelNameById.get(group.channelId) ?? group.channelId}
                                </span>
                                {group.episode && <span>· {group.episode}</span>}
                                <span>· {formatTime12h(group.publishAt)}</span>
                              </div>
                            </div>
                          </div>

                          <div
                            className="flex shrink-0 items-center gap-2.5"
                            onClick={e => e.stopPropagation()}
                          >
                            {perf && (perf.views > 0 || group.status === "published") && (
                              <div
                                title={perfTitle}
                                className="hidden sm:flex items-center gap-1.5 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-mono-num text-[10px]"
                              >
                                <Eye className="h-2.5 w-2.5 text-emerald-400" />
                                <span className="font-semibold text-emerald-300">
                                  {perf.views.toLocaleString()}
                                </span>
                                {perf.retentionPct !== undefined ? (
                                  <span className="text-[var(--text-muted)]">· {perf.retentionPct}%</span>
                                ) : perf.likes > 0 ? (
                                  <span className="text-[var(--text-muted)]">· {perf.likes}♥</span>
                                ) : null}
                              </div>
                            )}

                            <div className="flex items-center gap-1">
                              {visiblePlatforms.map(job => {
                                const pDef = platformById.get(job.platform);
                                return (
                                  <button
                                    key={job.id}
                                    type="button"
                                    onClick={() => onSelectJob(job)}
                                    title={`${pDef?.name ?? job.platform} (${job.handle}) · ${job.status.replace(/_/g, " ")}`}
                                    className="relative rounded p-0.5 hover:bg-[var(--bg-elevated)]"
                                  >
                                    <PlatformIcon platformId={job.platform} platform={pDef} size="xs" />
                                    <span
                                      className={`absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full ring-1 ring-[var(--bg-surface)] ${statusDotClass(job.status)}`}
                                    />
                                  </button>
                                );
                              })}
                            </div>

                            <button
                              type="button"
                              onClick={() => onSelectJob(group.primaryJob)}
                              className={`rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase ${statusColorClasses(group.status)}`}
                            >
                              {group.isOverdue
                                ? "Overdue"
                                : group.status === "published"
                                  ? "Live"
                                  : group.status.replace(/_/g, " ")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="vsp-card p-3">
          <div className="mb-2 flex items-center justify-between gap-2 text-xs font-semibold text-[var(--text-secondary)]">
            <div className="flex items-center gap-2">
              <CalendarDays className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
              <span>{monthMeta.title}</span>
            </div>
            <span className="font-mono-num text-[10px] font-normal text-[var(--text-muted)]">
              Grouped by video · views shown on published days
            </span>
          </div>

          <div className="mb-1.5 hidden lg:grid grid-cols-7 gap-1.5 px-1 text-center font-mono-num text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            {WEEKDAY_HEADERS.map(d => (
              <div key={d}>{d}</div>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-7">
            {Array.from({ length: monthMeta.leadingBlanks }).map((_, i) => (
              <div key={`blank-${i}`} className="hidden lg:block min-h-[84px] rounded-lg border border-dashed border-[var(--border-subtle)]/40 bg-[var(--bg-elevated)]/20" />
            ))}
            {monthMeta.dates.map(date => {
              const eps = episodesByDate.get(date) ?? [];
              const isToday = date === todayIso;
              let dayViews = 0;
              const perfByKey = new Map(
                eps.map(g => [g.key, resolveGroupPerformance(g, metricIndex)]),
              );
              for (const g of eps) {
                dayViews += perfByKey.get(g.key)?.views ?? 0;
              }
              return (
                <div
                  key={date}
                  className={`vsp-subcard min-h-[84px] p-1.5 ${
                    isToday ? "border-[var(--accent-primary)] bg-[var(--accent-soft)]/35" : ""
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between gap-1">
                    <span className={`font-mono-num text-[11px] font-semibold ${isToday ? "text-[var(--accent-hover)]" : ""}`}>
                      {Number(date.slice(8))}
                      {isToday ? " · Today" : ""}
                    </span>
                    <div className="flex items-center gap-1">
                      {dayViews > 0 && (
                        <span className="rounded bg-emerald-500/12 px-1 font-mono-num text-[9px] font-semibold text-emerald-300">
                          {formatCompactMetric(dayViews)}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenNewPost(date)}
                        aria-label={`Schedule post on ${date}`}
                        className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Plus className="h-2.5 w-2.5" />
                      </button>
                    </div>
                  </div>
                  <div className="space-y-0.5">
                    {eps.slice(0, 3).map(grp => {
                      const perf = perfByKey.get(grp.key);
                      const visiblePlats = showCancelled ? grp.jobs : grp.activeJobs;
                      return (
                        <button
                          key={grp.key}
                          type="button"
                          onClick={() => onSelectJob(grp.primaryJob)}
                          title={`${grp.title}${perf ? ` · ${perf.views.toLocaleString()} views` : ""}`}
                          className="flex w-full items-center justify-between gap-1 rounded px-1 py-0.5 text-left text-[10px] hover:bg-[var(--bg-hover)]"
                        >
                          <div className="flex min-w-0 items-center gap-1">
                            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(grp.status)}`} />
                            <span className="truncate text-[var(--text-primary)]">{grp.title || grp.episode}</span>
                          </div>
                          {perf && perf.views > 0 ? (
                            <span className="shrink-0 font-mono-num text-[9px] text-emerald-300">
                              {formatCompactMetric(perf.views)}
                            </span>
                          ) : (
                            <span className="shrink-0 font-mono-num text-[9px] text-[var(--text-muted)]">
                              {visiblePlats.length}p
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {eps.length > 3 && (
                      <div className="px-1 text-[9px] text-[var(--text-muted)]">+{eps.length - 3} more</div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

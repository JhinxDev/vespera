import { Calendar, CheckSquare, Eye, Film, Monitor, Play, RefreshCw, Search, ShieldAlert, Trash2, XCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  buildChannelZonedIso,
  diagnoseJobError,
  formatFriendlyError,
  formatRelativeDateLabel,
  formatRelativeTime,
  formatTime12h,
  statusColorClasses,
} from "../api";
import { usePauseAfterChange } from "../doubleClick";
import {
  buildVideoMetricIndex,
  countPosts,
  describeBulkResult,
  describeCancel,
  formatCompactMetric,
  groupJobsByVideo,
  jobStatusLabel,
  jobUrgencyRank,
  resolveGroupPerformance,
  statusDotClass,
  type VideoGroup,
} from "../jobGroups";
import type { BootstrapPayload, LiveBrowserSession, PlatformDefinition, PublishJob } from "../types";
import { closeQuestion, ConfirmQuestion } from "./ConfirmQuestion";
import { PlatformIcon } from "./PlatformIcon";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  initialStatusFilter?: QueueStatusFilter;
  initialStatusFilterNonce?: number;
  onSelectChannel: (channelId: string) => void;
  onSelectJob: (job: PublishJob) => void;
  onOpenLiveBrowser?: (session: LiveBrowserSession) => void;
  onNotify: (tone: "info" | "success" | "warning" | "error", text: string) => void;
  onRefresh: () => Promise<void>;
}

export type QueueStatusFilter = "all" | "queued" | "held" | "published" | "attention" | "failed" | "draft" | "cancelled";

export function QueueView({
  data,
  activeChannelId,
  initialStatusFilter,
  initialStatusFilterNonce,
  onSelectJob,
  onOpenLiveBrowser,
  onNotify,
  onRefresh,
}: Props) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<QueueStatusFilter>(initialStatusFilter ?? "all");

  useEffect(() => {
    if (initialStatusFilter && initialStatusFilterNonce) {
      setStatusFilter(initialStatusFilter);
      setSelectedGroupKeys([]);
    }
  }, [initialStatusFilter, initialStatusFilterNonce]);
  const [platformFilter, setPlatformFilter] = useState("all");
  const [schedulerBusy, setSchedulerBusy] = useState(false);
  const [selectedGroupKeys, setSelectedGroupKeys] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [question, setQuestion] = useState<{ action: "cancel" | "delete"; jobIds: string[]; askedAt: number } | null>(null);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState(() => new Date().toLocaleDateString("en-CA"));
  const [rescheduleTime, setRescheduleTime] = useState("10:00");
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [showAllPublishedSplit, setShowAllPublishedSplit] = useState(false);

  const scheduler = data.scheduler;

  async function handleRunDueNow() {
    setSchedulerBusy(true);
    try {
      const res = await api.post<{ ok: boolean; ran?: number }>(
        "/api/scheduler",
        { runNow: true, dryRun: false },
      );
      await onRefresh();
      onNotify("success", `Executed ${res.ran ?? 0} due job(s) live.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  }

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformDefinition>();
    for (const p of data.platforms) map.set(p.id, p);
    return map;
  }, [data.platforms]);

  const channelById = useMemo(() => {
    return new Map(data.channels.map(c => [c.id, c]));
  }, [data.channels]);

  const metricIndex = useMemo(
    () => buildVideoMetricIndex(data.analytics.videos ?? []),
    [data.analytics.videos],
  );

  const todayIso = new Date().toLocaleDateString("en-CA");

  const scopedBaseJobs = useMemo(() => {
    return data.jobs.filter(j => {
      if (platformFilter !== "all" && j.platform !== platformFilter) return false;
      if (activeChannelId !== "all" && j.channelId !== activeChannelId) return false;
      return true;
    });
  }, [data.jobs, platformFilter, activeChannelId]);

  const groupedVideos = useMemo(() => groupJobsByVideo(scopedBaseJobs), [scopedBaseJobs]);

  const queueCounts = useMemo(() => {
    let queued = 0;
    let held = 0;
    let published = 0;
    let attention = 0;
    let failed = 0;
    let draft = 0;
    let cancelled = 0;
    let allCancelled = 0;
    let nextSlot: string | undefined;

    for (const g of groupedVideos) {
      if (g.hasCancelled) cancelled += 1;
      if (g.jobs.every(j => j.status === "cancelled")) {
        allCancelled += 1;
        continue;
      }
      if (g.hasQueued) {
        queued += 1;
        if (g.nextPublishAt && (!nextSlot || g.nextPublishAt < nextSlot)) nextSlot = g.nextPublishAt;
      } else if (g.status === "published") {
        published += 1;
      }
      if (g.hasHeld) held += 1;
      if (g.hasAttention) attention += 1;
      if (g.hasFailed) failed += 1;
      if (g.hasDraft) draft += 1;
    }

    return {
      all: groupedVideos.length - allCancelled,
      queued,
      held,
      published,
      attention,
      failed,
      draft,
      cancelled,
      nextSlot,
    };
  }, [groupedVideos]);

  const rows = useMemo<VideoGroup[]>(() => {
    const q = query.trim().toLowerCase();
    return groupedVideos
      .filter(g => {
        const allCancelled = g.jobs.every(j => j.status === "cancelled");
        if (statusFilter === "cancelled") {
          if (!g.hasCancelled) return false;
        } else if (allCancelled) {
          return false;
        }

        if (statusFilter === "attention" && !g.hasAttention) return false;
        else if (statusFilter === "queued" && !g.hasQueued) return false;
        else if (statusFilter === "held" && !g.hasHeld) return false;
        else if (statusFilter === "published" && (g.status !== "published" || g.hasQueued || g.hasAttention)) return false;
        else if (statusFilter === "failed" && !g.hasFailed) return false;
        else if (statusFilter === "draft" && !g.hasDraft) return false;

        if (q) {
          const chName = channelById.get(g.channelId)?.name ?? g.channelId;
          const platBlob = g.jobs.map(j => `${j.platform} ${j.handle} ${j.lastError ?? ""}`).join(" ");
          const hay = `${g.title} ${g.episode} ${g.targetDate} ${chName} ${platBlob}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .slice()
      .sort((a, b) => {
        const ra = jobUrgencyRank(a.status);
        const rb = jobUrgencyRank(b.status);
        if (ra !== rb) return ra - rb;
        if (ra <= jobUrgencyRank("draft")) return a.publishAt.localeCompare(b.publishAt);
        return b.publishAt.localeCompare(a.publishAt);
      });
  }, [groupedVideos, query, statusFilter, channelById]);

  const upcomingRows = useMemo(
    () => rows.filter(g => g.status !== "published" && g.status !== "cancelled"),
    [rows],
  );
  const heldRowCount = upcomingRows.filter(g => g.hasHeld).length;
  const waitingRowCount = upcomingRows.filter(g => !g.hasHeld || g.hasQueued || g.hasAttention).length;
  const publishedRows = useMemo(
    () => rows.filter(g => g.status === "published" && !g.hasQueued && !g.hasAttention),
    [rows],
  );
  const visiblePublishedSplit = showAllPublishedSplit ? publishedRows : publishedRows.slice(0, 14);

  const selectedSet = useMemo(() => new Set(selectedGroupKeys), [selectedGroupKeys]);
  const allVisibleSelected = rows.length > 0 && rows.every(r => selectedSet.has(r.key));

  const selectedJobs = useMemo(() => {
    const byKey = new Map(rows.map(r => [r.key, r]));
    return selectedGroupKeys.flatMap(key => {
      const grp = byKey.get(key);
      if (!grp) return [];
      return statusFilter === "cancelled" ? grp.jobs : grp.activeJobs;
    });
  }, [rows, selectedGroupKeys, statusFilter]);

  /** What is public stays public, so there is nothing to cancel any more. */
  const jobsFor = (action: "cancel" | "delete") =>
    action === "delete" ? selectedJobs : selectedJobs.filter(j => j.status !== "published" && j.status !== "cancelled");

  const questionJobs = question ? jobsFor(question.action) : [];
  const questionHint =
    question?.action === "cancel" ? describeCancel(questionJobs) : "This cannot be undone. What is public already stays online.";
  usePauseAfterChange(question ? `${question.askedAt} ${questionHint}` : "");
  // An answer counts only for exactly the posts it was asked for.
  if (question && !bulkBusy && question.jobIds.join() !== questionJobs.map(j => j.id).join()) setQuestion(null);

  function toggleRow(key: string) {
    setSelectedGroupKeys(prev => (prev.includes(key) ? prev.filter(x => x !== key) : [...prev, key]));
  }

  function toggleKeysBatch(targetKeys: string[]) {
    const allChecked = targetKeys.length > 0 && targetKeys.every(k => selectedSet.has(k));
    if (allChecked) {
      const rem = new Set(targetKeys);
      setSelectedGroupKeys(prev => prev.filter(k => !rem.has(k)));
    } else {
      setSelectedGroupKeys(Array.from(new Set([...selectedGroupKeys, ...targetKeys])));
    }
  }

  async function runBulkAction(action: "retry" | "cancel" | "delete" | "reschedule", overrideIds?: string[]) {
    const targetIds = overrideIds ?? selectedJobs.map(j => j.id);
    if (action !== "retry" && targetIds.length === 0) return;
    setBulkBusy(true);
    try {
      const tz = activeChannelId !== "all" ? channelById.get(activeChannelId)?.timezone : data.channels[0]?.timezone;
      const body: Record<string, unknown> = {
        action,
        jobIds: targetIds,
      };
      if (action === "retry" && targetIds.length === 0) {
        body.filterStatus = "failed";
        if (activeChannelId !== "all") body.channelId = activeChannelId;
      }
      if (action === "reschedule") {
        body.targetDate = rescheduleDate;
        body.publishAt = buildChannelZonedIso(rescheduleDate, rescheduleTime, tz);
      }
      const result = describeBulkResult(action, await api.post("/api/jobs/bulk", body));
      setSelectedGroupKeys([]);
      setQuestion(null);
      setRescheduleOpen(false);
      await onRefresh();
      onNotify(result.tone, result.text);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  }

  function askBulk(action: "cancel" | "delete") {
    const jobIds = jobsFor(action).map(j => j.id);
    if (jobIds.length > 0) setQuestion({ action, jobIds, askedAt: performance.now() });
    else onNotify("info", "Nothing to cancel: these posts are public or cancelled already.");
  }

  function closeAsked(action: "cancel" | "delete") {
    closeQuestion(() => setQuestion(null), `bulk-${action}`, () => {
      document.querySelector("main")?.focus({ preventScroll: true });
    });
  }

  async function handleGroupFixLogin(job: PublishJob) {
    setRowBusyId(job.id);
    try {
      const res = await api.post<{ ok: boolean; session?: LiveBrowserSession }>("/api/live-browser/start", {
        channelId: job.channelId,
        platform: job.platform,
      });
      if (res.session && onOpenLiveBrowser) {
        onOpenLiveBrowser(res.session);
      }
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setRowBusyId(null);
    }
  }

  async function handleGroupRetry(group: VideoGroup) {
    const retryIds = group.issueJobs.length > 0 ? group.issueJobs.map(j => j.id) : group.activeJobs.map(j => j.id);
    setRowBusyId(group.key);
    try {
      const result = describeBulkResult("retry", await api.post("/api/jobs/bulk", { action: "retry", jobIds: retryIds }));
      await onRefresh();
      onNotify(result.tone, result.text);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setRowBusyId(null);
    }
  }

  function renderVideoRow(group: VideoGroup) {
    const isSelected = selectedSet.has(group.key);
    const visiblePlatforms = statusFilter === "cancelled" ? group.jobs : group.activeJobs;
    const issueJob = group.issueJobs[0];
    const isAuthIssue =
      issueJob && (issueJob.status === "needs_login" || issueJob.status === "needs_human_action");
    const isFailed = issueJob?.status === "failed";
    const diagnosis = issueJob ? diagnoseJobError(issueJob) : null;
    const friendlyErr = diagnosis?.headline ?? (group.firstError ? formatFriendlyError(group.firstError) : "");
    const liveSiblingCount = group.activeJobs.filter(j => j.status === "published").length;
    const perf = resolveGroupPerformance(group, metricIndex);
    const perfTooltip = perf
      ? perf.breakdown
          .map(
            b =>
              `${platformById.get(b.platform)?.name ?? b.platform}: ${b.views.toLocaleString()} views${b.retentionPct !== undefined ? ` (${b.retentionPct}% avg)` : ""}`,
          )
          .join(" · ")
      : "";
    const badgePrefix =
      group.issueJobs.length > 0 && visiblePlatforms.length > 1
        ? `${group.issueJobs.map(j => platformById.get(j.platform)?.shortCode ?? j.platform.toUpperCase()).join("/")} · `
        : "";
    const chName = channelById.get(group.channelId)?.name ?? group.channelId;

    return (
      <div
        key={group.key}
        onClick={() => onSelectJob(issueJob ?? group.primaryJob)}
        className={`vsp-transition flex flex-col sm:flex-row cursor-pointer sm:items-center sm:justify-between gap-2 sm:gap-3 px-4 py-2.5 hover:bg-[var(--bg-hover)] ${
          isSelected ? "bg-[var(--accent-soft)]/45" : ""
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <input
            type="checkbox"
            aria-label={`Select ${group.title}`}
            checked={isSelected}
            onClick={e => e.stopPropagation()}
            onChange={() => toggleRow(group.key)}
            className="h-4 w-4 shrink-0 rounded accent-[var(--accent-primary)]"
          />
          <div className="flex h-12 w-8 shrink-0 items-center justify-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-black/40">
            {group.primaryJob.coverPath ? (
              <img src={`/api/media/thumb/${group.primaryJob.id}`} alt="" className="h-full w-full object-cover" />
            ) : (
              <Film className="h-4 w-4 text-[var(--text-muted)]" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-[var(--text-primary)]">{group.title}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono-num text-xs text-[var(--text-muted)]">
              <span className="font-semibold text-[var(--accent-hover)]">{chName}</span>
              {group.episode && <span>· {group.episode}</span>}
              <span>· {formatRelativeDateLabel(group.targetDate, todayIso)} {formatTime12h(group.publishAt)}</span>
              {group.isOverdue && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold uppercase text-amber-300">
                  Overdue
                </span>
              )}
            </div>
            {friendlyErr && (() => {
              const pName = issueJob ? platformById.get(issueJob.platform)?.name ?? issueJob.platform.toUpperCase() : "";
              const startsWithPlat =
                Boolean(pName) && friendlyErr.toLowerCase().startsWith(pName.toLowerCase());
              return (
                <div className="mt-1 flex items-start gap-1.5 text-xs text-rose-300">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                  <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">
                      {pName && !startsWithPlat ? `${pName}: ` : ""}
                      {friendlyErr}
                    </span>
                    {liveSiblingCount > 0 && visiblePlatforms.length > 1 && (
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-300">
                        {liveSiblingCount}/{visiblePlatforms.length} live
                      </span>
                    )}
                  </div>
                </div>
              );
            })()}
          </div>
        </div>

        <div className="flex flex-wrap sm:flex-nowrap shrink-0 items-center justify-between sm:justify-end gap-2 pl-[4.25rem] sm:pl-0" onClick={e => e.stopPropagation()}>
          {perf && (perf.views > 0 || group.status === "published") && (
            <span
              title={perfTooltip}
              className="inline-flex items-center gap-1 rounded border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-mono-num text-xs font-semibold text-emerald-300"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>{formatCompactMetric(perf.views)}</span>
              {perf.retentionPct !== undefined && (
                <span className="hidden sm:inline text-[var(--text-muted)] font-normal">· {Math.round(perf.retentionPct)}%</span>
              )}
            </span>
          )}

          <div className="flex items-center gap-1">
            {visiblePlatforms.map(j => {
              const pDef = platformById.get(j.platform);
              return (
                <button
                  key={j.id}
                  type="button"
                  onClick={() => onSelectJob(j)}
                  title={`${pDef?.name ?? j.platform} (${j.handle}) · ${jobStatusLabel(j.status)}`}
                  className="vsp-transition relative rounded p-0.5 hover:bg-[var(--bg-elevated)]"
                >
                  <PlatformIcon platformId={j.platform} platform={pDef} size="sm" />
                  <span
                    className={`absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-1 ring-[var(--bg-surface)] ${statusDotClass(j.status)}`}
                  />
                </button>
              );
            })}
          </div>

          {group.nextRetryAt && (
            <span className="hidden sm:inline rounded-full border border-indigo-500/35 bg-indigo-500/12 px-2 py-0.5 text-[11px] font-medium text-indigo-300 font-mono-num">
              Retry {formatRelativeTime(group.nextRetryAt)}
            </span>
          )}
          {(isAuthIssue || isFailed) && issueJob && onOpenLiveBrowser && (
            <button
              type="button"
              disabled={rowBusyId === issueJob.id}
              onClick={() => void handleGroupFixLogin(issueJob)}
              title={`Open ${platformById.get(issueJob.platform)?.name ?? issueJob.platform} in Live Browser`}
              className="inline-flex items-center gap-1 rounded bg-rose-500 px-2 py-1 text-xs font-semibold text-white hover:bg-rose-400 disabled:opacity-50"
            >
              <Monitor className="h-3 w-3" />
              {isAuthIssue ? "Fix" : "Browser"}
            </button>
          )}
          {(isFailed || Boolean(group.nextRetryAt)) && (
            <button
              type="button"
              disabled={rowBusyId === group.key}
              onClick={() => void handleGroupRetry(group)}
              title="Retry failed platform"
              className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${rowBusyId === group.key ? "animate-spin" : ""}`} />
            </button>
          )}

          <button
            type="button"
            onClick={() => onSelectJob(issueJob ?? group.primaryJob)}
            className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase ${statusColorClasses(group.status)}`}
          >
            {badgePrefix}
            {group.status === "published" ? "Live" : jobStatusLabel(group.status)}
          </button>
        </div>
      </div>
    );
  }

  const filterTabs: Array<{ id: QueueStatusFilter; label: string; count: number }> = [
    { id: "all", label: "All", count: queueCounts.all },
    { id: "queued", label: "Queued", count: queueCounts.queued },
    ...(queueCounts.held > 0 || statusFilter === "held"
      ? [{ id: "held" as const, label: "On Hold", count: queueCounts.held }]
      : []),
    { id: "published", label: "Published", count: queueCounts.published },
    ...(queueCounts.attention > 0 || statusFilter === "attention"
      ? [{ id: "attention" as const, label: "Needs Attention", count: queueCounts.attention }]
      : []),
    ...(queueCounts.failed > 0 || statusFilter === "failed"
      ? [{ id: "failed" as const, label: "Failed", count: queueCounts.failed }]
      : []),
    ...(queueCounts.draft > 0 || statusFilter === "draft"
      ? [{ id: "draft" as const, label: "Draft", count: queueCounts.draft }]
      : []),
    ...(queueCounts.cancelled > 0 || statusFilter === "cancelled"
      ? [{ id: "cancelled" as const, label: "Cancelled", count: queueCounts.cancelled }]
      : []),
  ];

  return (
    <div className="space-y-3.5">
      {/* Unified Compact Toolbar */}
      <div className="vsp-card flex flex-wrap items-center justify-between gap-2.5 p-3">
        <div className="flex flex-wrap items-center gap-2">
          {filterTabs.map(pill => {
            const active = statusFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => {
                  setStatusFilter(pill.id);
                  setSelectedGroupKeys([]);
                }}
                className={`vsp-transition vsp-press inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] font-medium ${
                  active
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-hover)] font-semibold"
                    : "border-transparent bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span>{pill.label}</span>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono-num text-xs font-semibold ${
                    pill.id === "attention" && pill.count > 0
                      ? "bg-rose-500/20 text-rose-400"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  {pill.count}
                </span>
              </button>
            );
          })}

          {queueCounts.nextSlot && (
            <span className="hidden md:inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2.5 py-1.5 font-mono-num text-xs text-[var(--text-muted)]">
              Next: <strong className="text-[var(--text-primary)]">{formatRelativeDateLabel(queueCounts.nextSlot.slice(0, 10), todayIso)} {formatTime12h(queueCounts.nextSlot)}</strong>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[170px] sm:w-48">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search videos..."
              aria-label="Search queued or published videos"
              className="vsp-input w-full rounded-lg pl-8 pr-2.5 py-1 text-xs"
            />
          </div>
          <select
            aria-label="Platform filter"
            value={platformFilter}
            onChange={e => setPlatformFilter(e.target.value)}
            className="vsp-input rounded-lg px-2.5 py-1 text-xs"
          >
            <option value="all">All Platforms</option>
            {data.platforms
              .filter(p => p.featuredOrder || p.category === "custom")
              .map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
          </select>
          {queueCounts.failed > 0 && (
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("retry", [])}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-300 hover:bg-amber-500/25 disabled:opacity-60"
            >
              <RefreshCw className={`h-3 w-3 ${bulkBusy ? "animate-spin" : ""}`} />
              Retry Failed ({queueCounts.failed})
            </button>
          )}
          {scheduler && (
            <button
              type="button"
              disabled={schedulerBusy}
              onClick={() => void handleRunDueNow()}
              className="vsp-transition vsp-press inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-60"
            >
              <Play className="h-3 w-3" />
              <span>Run Due</span>
            </button>
          )}
        </div>
      </div>

      {/* Bulk action bar when videos are selected */}
      {question && (
        <div className="vsp-card border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3.5 py-2.5">
          <ConfirmQuestion
            key={question.askedAt}
            title={`${question.action === "cancel" ? "Cancel" : "Delete"} ${question.jobIds.length === 1 ? "this post" : countPosts(question.jobIds.length)}?`}
            confirmLabel={
              bulkBusy
                ? question.action === "cancel" ? "Cancelling..." : "Deleting..."
                : `${question.action === "cancel" ? "Cancel" : "Delete"} ${question.jobIds.length === 1 ? "post" : countPosts(question.jobIds.length)}`
            }
            keepLabel={question.jobIds.length === 1 ? "Keep post" : "Keep posts"}
            isDanger={question.action === "delete"}
            busy={bulkBusy}
            askedAt={question.askedAt}
            onConfirm={() => void runBulkAction(question.action, question.jobIds).then(() => closeAsked(question.action))}
            onKeep={() => closeAsked(question.action)}
          >
            {questionHint}
          </ConfirmQuestion>
        </div>
      )}
      {selectedGroupKeys.length > 0 && !question && (
        <div className="vsp-card flex flex-wrap items-center justify-between gap-2 border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-3.5 py-2 text-xs">
          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <CheckSquare className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span className="font-mono-num">{selectedGroupKeys.length}</span>
            <span>video{selectedGroupKeys.length === 1 ? "" : "s"} selected</span>
            <button
              type="button"
              onClick={() => setSelectedGroupKeys([])}
              className="ml-2 text-[11px] font-normal text-[var(--text-secondary)] underline hover:text-[var(--text-primary)]"
            >
              Clear
            </button>
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("retry")}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              <RefreshCw className="h-3 w-3" />
              Retry
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => setRescheduleOpen(v => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
            >
              <Calendar className="h-3 w-3" />
              Reschedule
            </button>
            <button
              type="button"
              id="bulk-cancel"
              disabled={bulkBusy}
              onClick={() => askBulk("cancel")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <XCircle className="h-3 w-3" />
              Cancel
            </button>
            <button
              type="button"
              id="bulk-delete"
              disabled={bulkBusy}
              onClick={() => askBulk("delete")}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-50"
            >
              <Trash2 className="h-3 w-3" />
              Delete
            </button>
          </div>

          {rescheduleOpen && (
            <div className="flex w-full flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2">
              <span className="text-[11px] text-[var(--text-secondary)]">New slot:</span>
              <input
                type="date"
                value={rescheduleDate}
                onChange={e => setRescheduleDate(e.target.value)}
                className="vsp-input rounded-lg px-2 py-1 text-xs font-mono-num"
              />
              <input
                type="time"
                value={rescheduleTime}
                onChange={e => setRescheduleTime(e.target.value)}
                className="vsp-input rounded-lg px-2 py-1 text-xs font-mono-num"
              />
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => void runBulkAction("reschedule")}
                className="rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                Apply Slot
              </button>
            </div>
          )}
        </div>
      )}

      {statusFilter === "all" ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 items-start">
          {/* Left Panel: Up Next / Queued */}
          <section className="vsp-card overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  aria-label="Select all upcoming queued videos"
                  checked={upcomingRows.length > 0 && upcomingRows.every(r => selectedSet.has(r.key))}
                  onChange={() => toggleKeysBatch(upcomingRows.map(r => r.key))}
                  className="h-4 w-4 rounded accent-[var(--accent-primary)]"
                />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">Up Next · Queued</h2>
                <span className="rounded bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-xs font-semibold text-[var(--accent-hover)]">
                  {waitingRowCount}
                </span>
                {heldRowCount > 0 && (
                  <span className="rounded bg-[var(--status-violet)]/12 px-2 py-0.5 text-xs font-semibold tabular-nums text-[var(--status-violet)]">
                    {heldRowCount} on hold
                  </span>
                )}
              </div>
              {queueCounts.nextSlot && (
                <span className="font-mono-num text-xs text-[var(--text-muted)]">
                  Next {formatRelativeDateLabel(queueCounts.nextSlot.slice(0, 10), todayIso)} · {formatTime12h(queueCounts.nextSlot)}
                </span>
              )}
            </div>
            {upcomingRows.length === 0 ? (
              <div className="px-4 py-8 text-center text-sm text-[var(--text-muted)]">
                No queued or scheduled videos.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {upcomingRows.map(g => renderVideoRow(g))}
              </div>
            )}
          </section>

          {/* Right Panel: Recently Published + Views */}
          <section className="vsp-card overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <input
                  type="checkbox"
                  aria-label="Select visible published videos"
                  checked={visiblePublishedSplit.length > 0 && visiblePublishedSplit.every(r => selectedSet.has(r.key))}
                  onChange={() => toggleKeysBatch(visiblePublishedSplit.map(r => r.key))}
                  className="h-4 w-4 rounded accent-[var(--accent-primary)]"
                />
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">Published</h2>
                <span className="rounded bg-emerald-500/12 px-2 py-0.5 font-mono-num text-xs font-semibold text-emerald-300">
                  {publishedRows.length}
                </span>
              </div>
              <span className="font-mono-num text-xs text-[var(--text-muted)]">
                Views &amp; Retention
              </span>
            </div>
            {visiblePublishedSplit.length === 0 ? (
              <div className="px-4 py-8 text-center text-sm text-[var(--text-muted)]">
                No published videos match this filter.
              </div>
            ) : (
              <>
                <div className="divide-y divide-[var(--border-subtle)]">
                  {visiblePublishedSplit.map(g => renderVideoRow(g))}
                </div>
                {publishedRows.length > 14 && (
                  <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-2 text-center">
                    <button
                      type="button"
                      onClick={() => setShowAllPublishedSplit(v => !v)}
                      className="text-xs font-medium text-[var(--accent-hover)] hover:underline"
                    >
                      {showAllPublishedSplit
                        ? "Show top 14 recent published"
                        : `Show all ${publishedRows.length} published`}
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      ) : (
        <section className="vsp-card overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-4 py-2.5">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                aria-label="Select all visible videos"
                checked={allVisibleSelected}
                onChange={() => toggleKeysBatch(rows.map(r => r.key))}
                className="h-4 w-4 rounded accent-[var(--accent-primary)]"
              />
              <span className="text-sm font-semibold capitalize text-[var(--text-primary)]">
                {statusFilter === "held" ? "On Hold" : statusFilter} ({rows.length})
              </span>
            </div>
            <span className="font-mono-num text-xs text-[var(--text-muted)]">
              {rows.length <= 1 ? "Single-column view" : "2-column compact view"}
            </span>
          </div>
          {rows.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-[var(--text-muted)]">
              No matching videos.
            </div>
          ) : rows.length <= 1 ? (
            <div className="divide-y divide-[var(--border-subtle)]">
              {rows.map(g => renderVideoRow(g))}
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 divide-y divide-[var(--border-subtle)] lg:divide-y-0 lg:gap-px lg:bg-[var(--border-subtle)]">
              {rows.map(g => (
                <div key={g.key} className="bg-[var(--bg-surface)]">
                  {renderVideoRow(g)}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

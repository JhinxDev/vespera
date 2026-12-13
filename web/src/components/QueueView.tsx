import { Calendar, CheckSquare, Monitor, Pause, Play, RefreshCw, Search, Sparkles, Trash2, XCircle } from "lucide-react";
import { useMemo, useState } from "react";
import { api, buildChannelZonedIso, formatBytesCompact, formatFriendlyError, formatRelativeDateLabel, formatRelativeTime, formatTime12h, statusColorClasses } from "../api";
import type { BootstrapPayload, LiveBrowserSession, PlatformDefinition, PublishJob } from "../types";
import { PlatformBadge } from "./PlatformPill";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  onSelectChannel: (channelId: string) => void;
  onSelectJob: (job: PublishJob) => void;
  onOpenLiveBrowser?: (session: LiveBrowserSession) => void;
  onNotify: (tone: "info" | "success" | "warning" | "error", text: string) => void;
  onRefresh: () => Promise<void>;
}

const QUICK_FILTERS = [
  { id: "all", label: "All" },
  { id: "attention", label: "Needs Attention" },
  { id: "queued", label: "Queued" },
  { id: "published", label: "Published" },
  { id: "failed", label: "Failed" },
  { id: "draft", label: "Draft" },
] as const;

export function QueueView({
  data,
  activeChannelId,
  onSelectChannel,
  onSelectJob,
  onOpenLiveBrowser,
  onNotify,
  onRefresh,
}: Props) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [platformFilter, setPlatformFilter] = useState("all");
  const [schedulerBusy, setSchedulerBusy] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState(() => new Date().toLocaleDateString("en-CA"));
  const [rescheduleTime, setRescheduleTime] = useState("10:00");
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);

  const scheduler = data.scheduler;

  async function handleToggleScheduler() {
    if (!scheduler) return;
    setSchedulerBusy(true);
    try {
      const nextEnabled = !scheduler.enabled;
      await api.post("/api/scheduler", { enabled: nextEnabled });
      await onRefresh();
      onNotify(
        nextEnabled ? "success" : "info",
        nextEnabled
          ? "Auto-Post enabled: Vespera will check due jobs every 60 seconds."
          : "Auto-Post paused: queued jobs will wait until triggered manually.",
      );
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  }

  async function handleDryRunDue() {
    setSchedulerBusy(true);
    try {
      const res = await api.post<{ ok: boolean; ran?: number }>(
        "/api/scheduler",
        { runNow: true, dryRun: true },
      );
      await onRefresh();
      onNotify("info", `Dry-run completed across ${res.ran ?? 0} due job(s).`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  }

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
    const map = new Map(data.channels.map(c => [c.id, c]));
    return map;
  }, [data.channels]);

  const todayIso = new Date().toLocaleDateString("en-CA");

  const scopedBaseJobs = useMemo(() => {
    return data.jobs.filter(j => {
      if (platformFilter !== "all" && j.platform !== platformFilter) return false;
      if (activeChannelId !== "all" && j.channelId !== activeChannelId) return false;
      return true;
    });
  }, [data.jobs, platformFilter, activeChannelId]);

  const queueCounts = useMemo(() => {
    let queued = 0;
    let published = 0;
    let attention = 0;
    let failed = 0;
    let draft = 0;
    let nextSlot: string | undefined;
    for (const j of scopedBaseJobs) {
      if (j.status === "queued" || j.status === "scheduled" || j.status === "running") {
        queued += 1;
        if (!nextSlot || j.publishAt < nextSlot) nextSlot = j.publishAt;
      } else if (j.status === "published") {
        published += 1;
      } else if (j.status === "draft") {
        draft += 1;
      } else if (j.status === "failed" || j.status === "needs_login" || j.status === "needs_human_action") {
        attention += 1;
        if (j.status === "failed") failed += 1;
      }
    }
    return {
      all: scopedBaseJobs.length,
      queued,
      published,
      attention,
      failed,
      draft,
      nextSlot,
    };
  }, [scopedBaseJobs]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const urgencyRank = (s: PublishJob["status"]) => {
      if (s === "failed" || s === "needs_login" || s === "needs_human_action") return 0;
      if (s === "running") return 1;
      if (s === "queued" || s === "scheduled") return 2;
      if (s === "draft") return 3;
      if (s === "published") return 4;
      return 5;
    };
    return scopedBaseJobs
      .filter(j => {
        if (statusFilter === "attention") {
          if (j.status !== "failed" && j.status !== "needs_login" && j.status !== "needs_human_action") return false;
        } else if (statusFilter !== "all" && j.status !== statusFilter) {
          return false;
        }
        if (q && !`${j.title} ${j.episode} ${j.platform} ${j.handle} ${channelById.get(j.channelId)?.name ?? j.channelId} ${j.lastError ?? ""}`.toLowerCase().includes(q)) return false;
        return true;
      })
      .slice()
      .sort((a, b) => {
        const ra = urgencyRank(a.status);
        const rb = urgencyRank(b.status);
        if (ra !== rb) return ra - rb;
        if (ra <= 3) return a.publishAt.localeCompare(b.publishAt);
        return b.publishAt.localeCompare(a.publishAt);
      });
  }, [scopedBaseJobs, query, statusFilter, channelById]);

  const attentionCount = queueCounts.attention;
  const failedCount = queueCounts.failed;

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allVisibleSelected = rows.length > 0 && rows.every(r => selectedSet.has(r.id));

  function toggleRow(id: string) {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  }

  function toggleSelectAllVisible() {
    if (allVisibleSelected) {
      const visibleSet = new Set(rows.map(r => r.id));
      setSelectedIds(prev => prev.filter(id => !visibleSet.has(id)));
    } else {
      setSelectedIds(Array.from(new Set([...selectedIds, ...rows.map(r => r.id)])));
    }
  }

  async function runBulkAction(action: "retry" | "cancel" | "delete" | "reschedule", overrideIds?: string[]) {
    const targetIds = overrideIds ?? selectedIds;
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
      const res = await api.post<{ ok: boolean; affected: number }>("/api/jobs/bulk", body);
      setSelectedIds([]);
      setRescheduleOpen(false);
      await onRefresh();
      onNotify("success", `Bulk ${action}: updated ${res.affected} job(s).`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleRowFixLogin(job: PublishJob) {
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

  async function handleRowRetry(job: PublishJob) {
    setRowBusyId(job.id);
    try {
      await api.post("/api/jobs/bulk", { action: "retry", jobIds: [job.id] });
      await onRefresh();
      onNotify("success", `Re-queued '${job.title}' (${job.platform}).`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setRowBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
          <input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Filter by title, episode, handle, error..."
            className="vsp-input w-full rounded-xl pl-8 pr-3 py-1.5 text-xs"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Workspace filter"
            value={activeChannelId}
            onChange={e => onSelectChannel(e.target.value)}
            className="vsp-input rounded-xl px-2.5 py-1.5 text-xs"
          >
            <option value="all">All Workspaces</option>
            {data.channels.map(c => (
              <option key={c.id} value={c.id}>{c.name}</option>
            ))}
          </select>
          <select
            aria-label="Platform filter"
            value={platformFilter}
            onChange={e => setPlatformFilter(e.target.value)}
            className="vsp-input rounded-xl px-2.5 py-1.5 text-xs"
          >
            <option value="all">All Platforms</option>
            {data.platforms
              .filter(p => p.featuredOrder || p.category === "custom")
              .map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
          </select>
          <select
            aria-label="Status filter"
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            className="vsp-input rounded-xl px-2.5 py-1.5 text-xs"
          >
            <option value="all">All Statuses ({data.jobs.length})</option>
            <option value="attention">Needs Attention ({attentionCount})</option>
            {["queued", "running", "scheduled", "published", "draft", "needs_login", "needs_human_action", "failed", "cancelled"].map(s => (
              <option key={s} value={s}>
                {s.replace(/_/g, " ")} ({data.summary.jobsByStatus[s] ?? 0})
              </option>
            ))}
          </select>
          {failedCount > 0 && (
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("retry", [])}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:bg-amber-500/25 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${bulkBusy ? "animate-spin" : ""}`} />
              Retry All Failed ({failedCount})
            </button>
          )}
          {scheduler && (
            <>
              <button
                type="button"
                disabled={schedulerBusy}
                onClick={() => void handleToggleScheduler()}
                className={`vsp-transition inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium disabled:opacity-60 ${
                  scheduler.enabled
                    ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {scheduler.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                <span>{scheduler.enabled ? "Auto-Post: ON" : "Auto-Post: Paused"}</span>
              </button>
              <button
                type="button"
                disabled={schedulerBusy}
                onClick={() => void handleDryRunDue()}
                className="vsp-transition inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-60"
              >
                <Sparkles className="h-3.5 w-3.5" />
                <span>Dry-Run Due</span>
              </button>
              <button
                type="button"
                disabled={schedulerBusy}
                onClick={() => void handleRunDueNow()}
                className="vsp-transition inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-60"
              >
                <Play className="h-3.5 w-3.5" />
                <span>Run Due Now</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Compact Summary Strip */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="vsp-card px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">Queued</div>
          <div className="mt-0.5 font-mono-num text-lg font-semibold text-amber-400">{queueCounts.queued}</div>
        </div>
        <div className="vsp-card px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">Published</div>
          <div className="mt-0.5 font-mono-num text-lg font-semibold text-emerald-400">{queueCounts.published}</div>
        </div>
        <div className="vsp-card px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">Needs Attention</div>
          <div className={`mt-0.5 font-mono-num text-lg font-semibold ${queueCounts.attention > 0 ? "text-rose-400" : "text-[var(--text-secondary)]"}`}>
            {queueCounts.attention}
          </div>
        </div>
        <div className="vsp-card px-3.5 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">Next Slot</div>
          <div className="mt-0.5 truncate font-mono-num text-sm font-semibold text-[var(--text-primary)]">
            {queueCounts.nextSlot
              ? `${formatRelativeDateLabel(queueCounts.nextSlot.slice(0, 10), todayIso)} ${formatTime12h(queueCounts.nextSlot)}`
              : "None scheduled"}
          </div>
        </div>
      </div>

      {/* Quick status filter pills with scoped counts */}
      <div className="flex flex-wrap items-center gap-1.5">
        {QUICK_FILTERS.map(pill => {
          const active = statusFilter === pill.id;
          const count = queueCounts[pill.id];
          return (
            <button
              key={pill.id}
              type="button"
              onClick={() => setStatusFilter(pill.id)}
              className={`vsp-transition inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium ${
                active
                  ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-primary)] font-semibold"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span>{pill.label}</span>
              <span
                className={`rounded-full px-1.5 font-mono-num text-[10px] font-semibold ${
                  pill.id === "attention" && count > 0
                    ? "bg-rose-500/20 text-rose-400"
                    : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Bulk action bar when rows are selected */}
      {selectedIds.length > 0 && (
        <div className="vsp-card flex flex-wrap items-center justify-between gap-3 border border-[var(--accent-primary)]/40 bg-[var(--accent-soft)] px-4 py-2.5 text-xs">
          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <CheckSquare className="h-4 w-4 text-[var(--accent-primary)]" />
            <span className="font-mono-num">{selectedIds.length}</span>
            <span>selected</span>
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="ml-2 text-[11px] font-normal text-[var(--text-secondary)] underline hover:text-[var(--text-primary)]"
            >
              Clear
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("retry")}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              <RefreshCw className="h-3 w-3" />
              Retry Selected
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
              disabled={bulkBusy}
              onClick={() => void runBulkAction("cancel")}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-amber-300 hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <XCircle className="h-3 w-3" />
              Cancel
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulkAction("delete")}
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

      <div className="vsp-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px] uppercase tracking-wider text-[var(--text-muted)]">
                <th className="w-9 px-3 py-2.5">
                  <input
                    type="checkbox"
                    aria-label="Select all visible jobs"
                    checked={allVisibleSelected}
                    onChange={toggleSelectAllVisible}
                    className="h-3.5 w-3.5 rounded accent-[var(--accent-primary)]"
                  />
                </th>
                <th className="px-3 py-2.5 font-medium">Media / Title</th>
                <th className="px-3 py-2.5 font-medium">Workspace</th>
                <th className="px-3 py-2.5 font-medium">Platform</th>
                <th className="px-3 py-2.5 font-medium">Target Slot</th>
                <th className="px-3 py-2.5 font-medium">Status &amp; Recovery</th>
                <th className="px-3 py-2.5 font-medium text-right">Size</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {rows.map(job => {
                const isSelected = selectedSet.has(job.id);
                const hasRetryScheduled =
                  job.status === "queued" && job.nextRetryAt && Date.parse(job.nextRetryAt) > Date.now();
                const isAuthIssue = job.status === "needs_login" || job.status === "needs_human_action";
                const isFailed = job.status === "failed";
                const friendlyErr = job.lastError ? formatFriendlyError(job.lastError) : "";

                return (
                  <tr
                    key={job.id}
                    onClick={() => onSelectJob(job)}
                    className={`vsp-transition cursor-pointer hover:bg-[var(--bg-hover)] ${
                      isSelected ? "bg-[var(--accent-soft)]/50" : ""
                    }`}
                  >
                    <td className="px-3 py-2.5" onClick={e => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Select ${job.title}`}
                        checked={isSelected}
                        onChange={() => toggleRow(job.id)}
                        className="h-3.5 w-3.5 rounded accent-[var(--accent-primary)]"
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-3">
                        <div className="h-10 w-7 shrink-0 overflow-hidden rounded border border-[var(--border-subtle)] bg-black/30">
                          {job.coverPath && (
                            <img src={`/api/media/thumb/${job.id}`} alt="" className="h-full w-full object-cover" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-medium max-w-[300px]">{job.title}</div>
                          <div className="text-[11px] text-[var(--text-muted)] font-mono-num">
                            {job.episode}
                            {job.attemptsCount > 0 ? ` · ${job.attemptsCount} attempt${job.attemptsCount === 1 ? "" : "s"}` : ""}
                          </div>
                          {friendlyErr && (
                            <div className="mt-0.5 truncate max-w-[340px] text-[11px] text-rose-400" title={friendlyErr}>
                              {friendlyErr}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 font-medium text-[var(--text-secondary)]">
                      {channelById.get(job.channelId)?.name ?? job.channelId}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <PlatformBadge platformId={job.platform} platform={platformById.get(job.platform)} size="xs" />
                        <span className="text-[var(--text-secondary)]">{job.handle}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5 font-mono-num text-[var(--text-secondary)]">
                      <span>{formatRelativeDateLabel(job.targetDate, todayIso)} · {formatTime12h(job.publishAt)}</span>
                      {job.status === "queued" && !hasRetryScheduled && Number.isFinite(Date.parse(job.publishAt)) && Date.parse(job.publishAt) < Date.now() - 60_000 && (
                        <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-amber-300">
                          Overdue
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5" onClick={e => e.stopPropagation()}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => onSelectJob(job)}
                          className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${statusColorClasses(job.status)}`}
                        >
                          {job.status.replace(/_/g, " ")}
                        </button>
                        {hasRetryScheduled && (
                          <span className="rounded-full border border-indigo-500/35 bg-indigo-500/12 px-2 py-0.5 text-[10px] font-medium text-indigo-300 font-mono-num">
                            Retry {formatRelativeTime(job.nextRetryAt)}
                          </span>
                        )}
                        {isAuthIssue && onOpenLiveBrowser && (
                          <button
                            type="button"
                            disabled={rowBusyId === job.id}
                            onClick={() => void handleRowFixLogin(job)}
                            className="inline-flex items-center gap-1 rounded-lg bg-rose-500 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-rose-400 disabled:opacity-50"
                          >
                            <Monitor className="h-2.5 w-2.5" />
                            Fix Login
                          </button>
                        )}
                        {(isFailed || hasRetryScheduled) && (
                          <button
                            type="button"
                            disabled={rowBusyId === job.id}
                            onClick={() => void handleRowRetry(job)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                          >
                            <RefreshCw className={`h-2.5 w-2.5 ${rowBusyId === job.id ? "animate-spin" : ""}`} />
                            Retry
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono-num text-[var(--text-muted)]">
                      {formatBytesCompact(job.videoBytes)}
                    </td>
                  </tr>
                );
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-[var(--text-muted)]">
                    No matching queue items.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

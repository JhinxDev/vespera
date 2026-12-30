import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { formatRelativeDateLabel } from "../format";
import {
  buildVideoMetricIndex,
  describeBulkResult,
  groupJobsByVideo,
  listActiveAccounts,
  resolveGroupPerformance,
  type VideoGroup,
} from "../jobGroups";
import type { BootstrapPayload, LiveBrowserSession, PublishJob } from "../types";
import { clockLabel, todayFor } from "./calendar/days";
import { BulkBar } from "./queue/BulkBar";
import { QueuePanel } from "./queue/QueuePanel";
import { QueueRow, type RowActions } from "./queue/QueueRow";
import { QueueToolbar } from "./queue/QueueToolbar";
import {
  countFilters,
  failedPosts,
  matchesFilter,
  matchesSearch,
  missingPostIds,
  pruneSelection,
  QUEUE_FILTERS,
  selectedPosts,
  sortByUrgency,
  sortNewestFirst,
  splitRows,
  type QueueStatusFilter,
} from "./queue/rows";
import { RunDue } from "./queue/RunDue";
import type { NotifyFn } from "./ToastStack";

export type { QueueStatusFilter };

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  initialStatusFilter?: QueueStatusFilter;
  initialStatusFilterNonce?: number;
  onSelectJob: (job: PublishJob) => void;
  onOpenLiveBrowser?: (session: LiveBrowserSession) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

/** How many published videos the list of everything shows before "Show all". */
const PUBLISHED_SHOWN = 20;

/** The same function for the whole life of the view, which always calls the newest version of `fn`. */
function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current(...args), []);
}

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
  const [search, setSearch] = useState("");
  const query = useDeferredValue(search);
  const [filter, setFilter] = useState<QueueStatusFilter>(initialStatusFilter ?? "all");
  const [platform, setPlatform] = useState("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [showPaused, setShowPaused] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    if (initialStatusFilter && initialStatusFilterNonce) {
      setFilter(initialStatusFilter);
      setSelected([]);
    }
  }, [initialStatusFilter, initialStatusFilterNonce]);

  const channelById = useMemo(() => new Map(data.channels.map(channel => [channel.id, channel])), [data.channels]);
  const platformById = useMemo(() => new Map(data.platforms.map(item => [item.id, item])), [data.platforms]);
  const groups = useMemo(() => {
    const jobs = data.jobs.filter(
      job =>
        (activeChannelId === "all" || job.channelId === activeChannelId) &&
        (platform === "all" || job.platform === platform),
    );
    return groupJobsByVideo(jobs, listActiveAccounts(data.channels));
  }, [data.jobs, data.channels, activeChannelId, platform]);
  const missing = useMemo(() => missingPostIds(data.analytics.accountChecks), [data.analytics.accountChecks]);
  const counts = useMemo(() => countFilters(groups, missing), [groups, missing]);
  const performanceByKey = useMemo(() => {
    const index = buildVideoMetricIndex(data.analytics.videos);
    return new Map(groups.map(group => [group.key, resolveGroupPerformance(group, index)]));
  }, [groups, data.analytics.videos]);

  const panels = useMemo(() => {
    const rows = groups.filter(
      group =>
        matchesFilter(group, filter, missing) &&
        matchesSearch(group, query, channelById.get(group.channelId)?.name ?? group.channelId),
    );
    if (filter === "all") return splitRows(rows);
    const sorted = filter === "published" || filter === "missing" ? sortNewestFirst(rows) : sortByUrgency(rows);
    return { upcoming: sorted, paused: [], published: [] };
  }, [groups, filter, missing, query, channelById]);

  const published = showAll ? panels.published : panels.published.slice(0, PUBLISHED_SHOWN);
  // A search opens the paused part, so that a match in it is not hidden.
  const pausedOpen = showPaused || Boolean(query.trim());
  const visible = [...panels.upcoming, ...(pausedOpen ? panels.paused : []), ...published];
  // Nothing stays selected that is not on screen.
  const kept = pruneSelection(selected, new Set(visible.map(group => group.key)));
  if (kept !== selected) setSelected(kept);
  const selectedSet = new Set(kept);
  const failed = failedPosts(visible);

  const toggle = useCallback((key: string) => {
    setSelected(keys => (keys.includes(key) ? keys.filter(other => other !== key) : [...keys, key]));
  }, []);
  const toggleAll = (keys: string[]) => {
    setSelected(current =>
      keys.every(key => current.includes(key))
        ? current.filter(key => !keys.includes(key))
        : [...new Set([...current, ...keys])],
    );
  };

  async function retry(key: string, jobs: PublishJob[]) {
    setBusyKey(key);
    try {
      const result = describeBulkResult(
        "retry",
        await api.post("/api/jobs/bulk", { action: "retry", jobIds: jobs.map(job => job.id) }),
      );
      await onRefresh();
      onNotify(result.tone, result.text);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function fixLogin(job: PublishJob) {
    try {
      const res = await api.post<{ session?: LiveBrowserSession }>("/api/live-browser/start", {
        channelId: job.channelId,
        platform: job.platform,
      });
      if (res.session) onOpenLiveBrowser?.(res.session);
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  const onOpen = useStable(onSelectJob);
  const onRetry = useStable((group: VideoGroup) => void retry(group.key, group.issueJobs));
  const onFixLogin = useStable((job: PublishJob) => void fixLogin(job));
  const onNotifyStable = useStable(onNotify);
  const onRefreshStable = useStable(onRefresh);
  const canOpenBrowser = Boolean(onOpenLiveBrowser);
  const actions = useMemo<RowActions>(
    () => ({
      onToggle: toggle,
      onOpen,
      onRetry,
      onFixLogin: canOpenBrowser ? onFixLogin : undefined,
      onNotify: onNotifyStable,
      onRefresh: onRefreshStable,
    }),
    [toggle, onOpen, onRetry, onFixLogin, canOpenBrowser, onNotifyStable, onRefreshStable],
  );

  const today = todayFor(data.channels);
  const renderRow = (group: VideoGroup) => (
    <QueueRow
      key={group.key}
      group={group}
      posts={filter === "cancelled" ? group.jobs : group.activeJobs}
      channelName={channelById.get(group.channelId)?.name ?? group.channelId}
      zone={channelById.get(group.channelId)?.timezone}
      dateLabel={formatRelativeDateLabel(group.targetDate, today)}
      selected={selectedSet.has(group.key)}
      busy={busyKey === group.key}
      performance={performanceByKey.get(group.key)}
      platformById={platformById}
      missing={missing}
      actions={actions}
    />
  );

  const next = panels.upcoming.find(group => group.nextPublishAt);
  const nextNote =
    next?.nextPublishAt &&
    `Next: ${formatRelativeDateLabel(next.targetDate, today)} ${clockLabel(next.nextPublishAt, channelById.get(next.channelId)?.timezone)}`;
  const nothing = query.trim() ? "No video matches your search" : undefined;
  const pausedPosts = panels.paused.flatMap(group => group.pausedJobs);
  const switchedOff = [...new Set(pausedPosts.map(job => platformById.get(job.platform)?.name ?? job.platform))];
  const filterName = QUEUE_FILTERS.find(item => item.id === filter)?.label ?? "Videos";

  return (
    <div className="space-y-3">
      <QueueToolbar
        filter={filter}
        counts={counts}
        search={search}
        platform={platform}
        platforms={data.platforms.filter(item => item.featuredOrder || item.category === "custom")}
        failedCount={failed.length}
        busy={busyKey === "failed"}
        onFilter={id => {
          setFilter(id);
          setSelected([]);
        }}
        onSearch={setSearch}
        onPlatform={setPlatform}
        onRetryFailed={() => void retry("failed", failed)}
      >
        {data.scheduler && (
          <RunDue
            due={data.scheduler.dueCount}
            channelName={activeChannelId === "all" ? undefined : channelById.get(activeChannelId)?.name}
            onNotify={onNotify}
            onRefresh={onRefresh}
          />
        )}
      </QueueToolbar>

      {kept.length > 0 && (
        <BulkBar
          videoCount={kept.length}
          posts={selectedPosts(visible, kept, filter)}
          filter={filter}
          missing={missing}
          channels={data.channels}
          onClear={() => setSelected([])}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}

      {filter === "all" ? (
        <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-3">
            <QueuePanel
              heading="Up next"
              total={panels.upcoming.length}
              rows={panels.upcoming}
              selected={selectedSet}
              note={nextNote}
              emptyTitle={nothing ?? "Nothing waiting"}
              onToggleAll={toggleAll}
            >
              {renderRow}
            </QueuePanel>
            {panels.paused.length > 0 && (
              <QueuePanel
                heading="Paused"
                total={panels.paused.length}
                rows={panels.paused}
                selected={selectedSet}
                note={`${switchedOff.join(" and ")} ${switchedOff.length === 1 ? "is" : "are"} switched off`}
                emptyTitle="Nothing paused"
                fold={{ open: pausedOpen, onToggle: () => setShowPaused(!pausedOpen) }}
                onToggleAll={toggleAll}
              >
                {renderRow}
              </QueuePanel>
            )}
          </div>
          <QueuePanel
            heading="Published"
            total={panels.published.length}
            rows={published}
            selected={selectedSet}
            emptyTitle={nothing ?? "Nothing published yet"}
            onToggleAll={toggleAll}
            footer={
              panels.published.length > PUBLISHED_SHOWN && (
                <button
                  type="button"
                  onClick={() => setShowAll(value => !value)}
                  className="vsp-tap px-3 text-[13px] font-medium text-[var(--accent-text)] underline-offset-2 hover:underline"
                >
                  {showAll ? `Show the newest ${PUBLISHED_SHOWN}` : `Show all ${panels.published.length}`}
                </button>
              )
            }
          >
            {renderRow}
          </QueuePanel>
        </div>
      ) : (
        <QueuePanel
          heading={filterName}
          total={panels.upcoming.length}
          rows={panels.upcoming}
          selected={selectedSet}
          emptyTitle={nothing ?? "No videos here"}
          columns
          onToggleAll={toggleAll}
        >
          {renderRow}
        </QueuePanel>
      )}
    </div>
  );
}

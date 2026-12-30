import { Check, Copy, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api, copyTextSafely } from "../api";
import { formatDateTime, formatRelativeTime } from "../format";
import type { AnalyticsGranularity, AnalyticsRange, BootstrapPayload, VideoIntelligenceReport } from "../types";
import { AnalyticsBenchmarksTab } from "./AnalyticsBenchmarksTab";
import { AnalyticsPlaybookTab } from "./AnalyticsPlaybookTab";
import { ChannelTabs, SectionTabs } from "./analytics/Tabs";
import { Overview } from "./analytics/Overview";
import { plainDates, reportUrl } from "./analytics/report";
import { Segmented } from "./analytics/Segmented";
import { useReport } from "./analytics/useReport";
import { EmptyState } from "./EmptyState";
import { Skeleton } from "./Skeleton";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  onSelectChannel: (channelId: string) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const RANGES = [
  ["7d", "7 days"],
  ["30d", "30 days"],
  ["90d", "90 days"],
  ["all", "All time"],
] as const;

interface SyncAnswer {
  snapshots: unknown[];
  videosUpserted: number;
  errors?: Array<{ channelId: string; platform: string; message: string }>;
}

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function AnalyticsView({ data, activeChannelId, onSelectChannel, onNotify, onRefresh }: Props) {
  const [section, setSection] = useState<"overview" | "benchmarks" | "playbook">("overview");
  const [range, setRange] = useState<AnalyticsRange>("7d");
  const [granularity, setGranularity] = useState<AnalyticsGranularity>("daily");
  const [syncing, setSyncing] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const scope = { channelId: activeChannelId, range, granularity };
  const { report, error, retry } = useReport(scope, data.analytics.intelligence);
  const platformName = (id: string) => data.platforms.find(p => p.id === id)?.name ?? id;
  const channelName = (id: string) => data.channels.find(c => c.id === id)?.name ?? id;
  const inScope = <T extends { channelId: string }>(items: T[] = []) =>
    items.filter(item => activeChannelId === "all" || item.channelId === activeChannelId);
  const benchmarks = inScope(data.analytics.benchmarks);
  const learnings = inScope(data.analytics.learnings);
  const lastRead = data.automationSettings?.analyticsAutoSyncLastAt;
  const lastError = data.automationSettings?.analyticsAutoSyncLastError;
  const newest = data.analytics.intelligence.channelBreakdown
    .filter(g => activeChannelId === "all" || g.channelId === activeChannelId)
    .flatMap(g => g.platforms.map(p => p.lastCapturedAt ?? ""))
    .sort()
    .at(-1);

  async function readNumbers(channelId?: string) {
    setSyncing(channelId ?? "all");
    try {
      const answer = await api.post<SyncAnswer>("/api/analytics/sync", { channelId });
      await onRefresh();
      const failed = answer.errors ?? [];
      if (failed.length > 0) {
        const names = failed.map(f => `${platformName(f.platform)} (${channelName(f.channelId)})`).join(", ");
        onNotify("warning", `Could not sync ${names}. ${failed[0].message}`);
      } else {
        onNotify("success", `Synced ${answer.snapshots.length} accounts and ${answer.videosUpserted} videos.`);
      }
    } catch (err) {
      onNotify("error", failure(err));
    } finally {
      setSyncing(null);
    }
  }

  async function copyBrief() {
    try {
      const answer = await api.getFresh<{ report: VideoIntelligenceReport }>(reportUrl(scope));
      if (!(await copyTextSafely(answer.report.markdownBrief))) throw new Error("This browser did not allow copying.");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      onNotify("success", "Brief copied.");
    } catch (err) {
      onNotify("error", `The brief was not copied. ${failure(err)}`);
    }
  }

  return (
    <div className="space-y-4">
      <ChannelTabs channels={data.channels} active={activeChannelId} onSelect={onSelectChannel} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionTabs
          active={section}
          onSelect={setSection}
          options={[
            ["overview", "Overview"],
            ["benchmarks", `Similar channels (${benchmarks.length})`],
            ["playbook", `Playbook (${learnings.filter(l => l.status === "active").length})`],
          ]}
        />
        <div className="flex flex-wrap gap-2">
          <button type="button" className="vsp-button" onClick={() => void copyBrief()}>
            {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
            {copied ? "Copied" : "Copy brief"}
          </button>
          <button
            type="button"
            className="vsp-button"
            disabled={Boolean(syncing)}
            onClick={() => void readNumbers(activeChannelId === "all" ? undefined : activeChannelId)}
          >
            <RefreshCw className={`h-4 w-4 ${syncing ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
            {syncing ? "Syncing..." : "Sync now"}
          </button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {section === "overview" && <Segmented label="Time range" value={range} options={RANGES} onChange={setRange} />}
        <p className="text-[13px] text-[var(--text-muted)]">
          {newest ? `Last synced ${formatRelativeTime(newest).toLowerCase()}.` : "Nothing has been synced yet."}
          {lastRead && <span title={formatDateTime(lastRead)}> Last automatic sync {formatRelativeTime(lastRead).toLowerCase()}.</span>}
          {lastError && <span className="text-[var(--text-warning)]"> It failed: {plainDates(lastError)}</span>}
        </p>
      </div>

      {section === "overview" && (
        <>
          {error && report && (
            <p role="alert" className="text-[13px] text-[var(--text-warning)]">
              These numbers could not be refreshed: {error}{" "}
              <button type="button" className="vsp-button ml-2" onClick={retry}>
                Try again
              </button>
            </p>
          )}
          {!report ? (
            error ? (
              <EmptyState title="These numbers could not be loaded" action={<button type="button" className="vsp-button" onClick={retry}>Try again</button>}>
                {error}
              </EmptyState>
            ) : (
              <div role="status" aria-label="Loading numbers" className="grid gap-4 xl:grid-cols-12">
                <Skeleton className="h-96 xl:col-span-7" />
                <Skeleton className="h-96 xl:col-span-5" />
              </div>
            )
          ) : (
            <Overview
              data={data}
              report={report}
              channelId={activeChannelId}
              range={range}
              granularity={granularity}
              syncing={syncing}
              onGranularity={setGranularity}
              onSync={id => void readNumbers(id)}
              onSelectChannel={onSelectChannel}
              onOpenPlaybook={() => setSection("playbook")}
            />
          )}
        </>
      )}

      {section === "benchmarks" && (
        <AnalyticsBenchmarksTab
          channels={data.channels}
          activeChannelId={activeChannelId}
          benchmarks={benchmarks}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
      {section === "playbook" && (
        <AnalyticsPlaybookTab
          channels={data.channels}
          activeChannelId={activeChannelId}
          playbooks={inScope(data.analytics.playbooks)}
          learnings={learnings}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
}

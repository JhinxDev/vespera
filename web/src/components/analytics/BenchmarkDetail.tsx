import { ExternalLink, Pencil, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api } from "../../api";
import { formatCompact, formatRelativeTime } from "../../format";
import type { ChannelBenchmark } from "../../types";
import { DeleteButton } from "../DeleteButton";
import type { NotifyFn } from "../ToastStack";

interface Props {
  benchmark: ChannelBenchmark;
  ownerName: string;
  reading: boolean;
  onRead: () => void;
  onEdit: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function BenchmarkDetail({ benchmark, ownerName, reading, onRead, onEdit, onNotify, onRefresh }: Props) {
  const [saving, setSaving] = useState<string | null>(null);

  async function useAsRule(idea: string) {
    setSaving(idea);
    try {
      await api.post(`/api/channels/${encodeURIComponent(benchmark.channelId)}/learnings`, {
        category: "hook",
        confidence: "medium",
        status: "testing",
        title: idea.length > 72 ? `${idea.slice(0, 69)}...` : idea,
        insight: idea,
        evidence: `Seen on ${benchmark.displayName} (${benchmark.handle})`,
        actionRule: idea,
      });
      await onRefresh();
      onNotify("success", `Added to the playbook of ${ownerName} as being tested.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  }

  return (
    <article className="min-w-0 space-y-4">
      <div>
        <h3 className="text-base font-semibold break-words text-[var(--text-primary)]">{benchmark.displayName}</h3>
        <a href={benchmark.channelUrl} target="_blank" rel="noreferrer" className="vsp-tap inline-flex items-center gap-1 text-[13px] text-[var(--accent-text)] hover:underline">
          {benchmark.handle}
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
        <p className="text-[13px] text-[var(--text-secondary)]">
          Watched for {ownerName}. {benchmark.nicheNote}
        </p>
        <p className="text-xs tabular-nums text-[var(--text-muted)]">
          {formatCompact(benchmark.subscribers)} subscribers, {formatCompact(benchmark.avgRecentViews)} views on a typical recent
          Short, {formatCompact(benchmark.totalViews)} views in total.
          {benchmark.lastSyncedAt ? ` Synced ${formatRelativeTime(benchmark.lastSyncedAt).toLowerCase()}.` : " Not synced yet."}
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        <button type="button" className="vsp-button" disabled={reading} onClick={onRead}>
          <RefreshCw className={`h-4 w-4 ${reading ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
          Sync now
        </button>
        <button type="button" className="vsp-button" onClick={onEdit}>
          <Pencil className="h-4 w-4" aria-hidden="true" />
          Edit notes
        </button>
        <DeleteButton
          label={`Stop watching ${benchmark.displayName}`}
          title={`Stop watching ${benchmark.displayName}?`}
          description="Its numbers and your notes on it are removed."
          confirmLabel="Remove"
          doneMessage="Channel removed."
          className="vsp-button text-[var(--text-danger)]"
          onNotify={onNotify}
          onDelete={async () => {
            await api.del(`/api/benchmarks/${encodeURIComponent(benchmark.id)}`);
            await onRefresh();
          }}
        >
          Remove
        </DeleteButton>
      </div>

      {benchmark.takeaways.length > 0 && (
        <div>
          <h4 className="text-[13px] font-semibold text-[var(--text-secondary)]">What to try</h4>
          <ul className="divide-y divide-[var(--border-subtle)]">
            {benchmark.takeaways.map(idea => (
              <li key={idea} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="min-w-48 flex-1 text-sm break-words text-[var(--text-primary)]">{idea}</span>
                <button type="button" className="vsp-button" disabled={saving === idea} onClick={() => void useAsRule(idea)}>
                  Add to playbook
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {benchmark.topVideos.length > 0 && (
        <div>
          <h4 className="text-[13px] font-semibold text-[var(--text-secondary)]">Its most viewed videos</h4>
          <ul className="divide-y divide-[var(--border-subtle)]">
            {benchmark.topVideos.slice(0, 5).map(video => (
              <li key={video.id}>
                <a href={video.url} target="_blank" rel="noreferrer" className="vsp-tap -mx-2 flex items-start gap-3 rounded-lg px-2 py-2 hover:bg-[var(--bg-hover)]">
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm break-words text-[var(--text-primary)]">{video.title}</span>
                    <span className="block text-xs text-[var(--text-muted)]">{video.hookStyle}</span>
                  </span>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-[var(--text-primary)]">{formatCompact(video.views)}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}

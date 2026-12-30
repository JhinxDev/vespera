import { Plus, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { api } from "../api";
import { formatCompact } from "../format";
import type { ChannelBenchmark, ChannelConfig } from "../types";
import { BenchmarkDetail } from "./analytics/BenchmarkDetail";
import { BenchmarkDialog } from "./analytics/BenchmarkDialog";
import { EmptyState } from "./EmptyState";
import type { NotifyFn } from "./ToastStack";

interface Props {
  channels: ChannelConfig[];
  activeChannelId: string;
  benchmarks: ChannelBenchmark[];
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function AnalyticsBenchmarksTab({ channels, activeChannelId, benchmarks, onNotify, onRefresh }: Props) {
  /** Keeps the channel that the notes are for. A sync can change the order of the list behind the dialog. */
  const [dialog, setDialog] = useState<"add" | ChannelBenchmark | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const detail = useRef<HTMLDivElement>(null);
  const picked = benchmarks.find(b => b.id === pickedId) ?? benchmarks[0];
  const channelName = (id: string) => channels.find(c => c.id === id)?.name ?? id;

  async function read(key: string, url: string, body: unknown) {
    setReading(key);
    try {
      const { errors = [] } = await api.post<{ errors?: Array<{ handle: string; message: string }> }>(url, body);
      await onRefresh();
      if (errors.length > 0) {
        onNotify("error", `Could not read ${errors.map(error => error.handle).join(", ")}: ${errors[0].message}`);
      } else {
        onNotify("success", "Synced.");
      }
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setReading(null);
    }
  }

  function pick(id: string) {
    setPickedId(id);
    // One column on a phone: the chosen channel is below the list.
    if (window.matchMedia("(max-width: 1023px)").matches) {
      requestAnimationFrame(() => detail.current?.scrollIntoView({ block: "start" }));
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="vsp-button-primary" onClick={() => setDialog("add")}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          Watch a channel
        </button>
        {benchmarks.length > 0 && (
          <button
            type="button"
            className="vsp-button"
            disabled={Boolean(reading)}
            onClick={() =>
              void read("all", "/api/analytics/benchmarks/sync", {
                channelId: activeChannelId === "all" ? undefined : activeChannelId,
              })
            }
          >
            <RefreshCw className={`h-4 w-4 ${reading === "all" ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
            Sync all
          </button>
        )}
      </div>

      {!picked ? (
        <EmptyState title="No similar channels yet" className="vsp-card">
          Add a channel that does well in your niche to see which of its videos got the most views.
        </EmptyState>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(18rem,26rem)_minmax(0,1fr)]">
          <ul aria-label="Watched channels" className="vsp-card min-w-0 space-y-1 p-2">
            {benchmarks.map(b => (
              <li key={b.id}>
                <button
                  type="button"
                  aria-current={b.id === picked.id ? "true" : undefined}
                  onClick={() => pick(b.id)}
                  className={`vsp-tap w-full rounded-lg px-3 py-2 text-left ${b.id === picked.id ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--bg-hover)]"}`}
                >
                  <span className="block text-sm font-semibold break-words text-[var(--text-primary)]">{b.displayName}</span>
                  <span className="block text-xs tabular-nums text-[var(--text-secondary)]">
                    {formatCompact(b.subscribers)} subscribers, typical Short {formatCompact(b.avgRecentViews)} views
                  </span>
                  {activeChannelId === "all" && (
                    <span className="block text-xs text-[var(--text-muted)]">For {channelName(b.channelId)}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
          <div ref={detail} className="vsp-card min-w-0 p-4 sm:p-5">
            <div className="max-w-3xl">
              <BenchmarkDetail
                key={picked.id}
                benchmark={picked}
                ownerName={channelName(picked.channelId)}
                reading={reading === picked.id}
                onRead={() => void read(picked.id, `/api/benchmarks/${encodeURIComponent(picked.id)}/sync`, {})}
                onEdit={() => setDialog(picked)}
                onNotify={onNotify}
                onRefresh={onRefresh}
              />
            </div>
          </div>
        </div>
      )}

      {dialog && (
        <BenchmarkDialog
          benchmark={dialog === "add" ? undefined : dialog}
          channels={channels}
          channelId={activeChannelId}
          onClose={() => setDialog(null)}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
}

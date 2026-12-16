import { ExternalLink, Lightbulb, Pencil, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import type { ChannelBenchmark, ChannelConfig } from "../types";
import type { NotifyFn } from "./ToastStack";

interface Props {
  channels: ChannelConfig[];
  activeChannelId: string;
  benchmarks: ChannelBenchmark[];
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

function formatCompact(n?: number): string {
  if (n === undefined) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}K`;
  return n.toLocaleString();
}

export function AnalyticsBenchmarksTab({
  channels,
  activeChannelId,
  benchmarks,
  onNotify,
  onRefresh,
}: Props) {
  const [showAdd, setShowAdd] = useState(false);
  const [channelId, setChannelId] = useState(
    activeChannelId !== "all" ? activeChannelId : channels[0]?.id ?? "",
  );
  const [handleInput, setHandleInput] = useState("");
  const [nicheNoteInput, setNicheNoteInput] = useState("");
  const [takeawaysInput, setTakeawaysInput] = useState("");
  const [savingNew, setSavingNew] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editNote, setEditNote] = useState("");
  const [editTakeaways, setEditTakeaways] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [promotingKey, setPromotingKey] = useState<string | null>(null);

  async function handleAddBenchmark(e: React.FormEvent) {
    e.preventDefault();
    const targetCh = activeChannelId === "all" ? channelId : activeChannelId;
    if (!targetCh || !handleInput.trim()) return;
    setSavingNew(true);
    try {
      await api.post(`/api/channels/${encodeURIComponent(targetCh)}/benchmarks`, {
        handle: handleInput.trim(),
        nicheNote: nicheNoteInput.trim(),
        takeaways: takeawaysInput
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean),
      });
      setShowAdd(false);
      setHandleInput("");
      setNicheNoteInput("");
      setTakeawaysInput("");
      await onRefresh();
      onNotify("success", "Added niche reference channel and synced public outlier videos.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNew(false);
    }
  }

  async function handleSyncOne(id: string) {
    setSyncingId(id);
    try {
      await api.post(`/api/benchmarks/${encodeURIComponent(id)}/sync`, {});
      await onRefresh();
      onNotify("success", "Synced niche benchmark metrics.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingId(null);
    }
  }

  async function handleSyncAll() {
    setSyncingId("all");
    try {
      await api.post("/api/analytics/benchmarks/sync", {
        channelId: activeChannelId === "all" ? undefined : activeChannelId,
      });
      await onRefresh();
      onNotify("success", "Synced all tracked niche benchmarks.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSyncingId(null);
    }
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editingId) return;
    setSavingEdit(true);
    try {
      await api.put(`/api/benchmarks/${encodeURIComponent(editingId)}`, {
        nicheNote: editNote.trim(),
        takeaways: editTakeaways
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean),
      });
      setEditingId(null);
      await onRefresh();
      onNotify("success", "Updated benchmark adaptation notes.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleDelete(id: string) {
    try {
      await api.del(`/api/benchmarks/${encodeURIComponent(id)}`);
      await onRefresh();
      onNotify("success", "Removed benchmark channel.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handlePromoteToLearning(b: ChannelBenchmark, takeaway: string, idx: number) {
    const key = `${b.id}:${idx}`;
    setPromotingKey(key);
    try {
      await api.post(`/api/channels/${encodeURIComponent(b.channelId)}/learnings`, {
        category: "hook",
        confidence: "medium",
        status: "testing",
        title: takeaway.length > 72 ? `${takeaway.slice(0, 69)}...` : takeaway,
        insight: takeaway,
        evidence: `Niche benchmark: ${b.displayName} (${b.handle})`,
        actionRule: takeaway,
      });
      await onRefresh();
      onNotify("success", "Added benchmark takeaway to Playbook & Learnings as 'testing'.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setPromotingKey(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">Niche Reference Channels</h2>
          <p className="text-xs text-[var(--text-muted)]">
            Track breakout peers in your niche, study their top Shorts hooks, and adapt proven patterns cleanly.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {benchmarks.length > 0 && (
            <button
              type="button"
              disabled={Boolean(syncingId)}
              onClick={() => void handleSyncAll()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingId === "all" ? "animate-spin" : ""}`} />
              {syncingId === "all" ? "Syncing..." : "Sync Peers"}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (activeChannelId !== "all") setChannelId(activeChannelId);
              setShowAdd(v => !v);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
            {showAdd ? "Close" : "Track Channel"}
          </button>
        </div>
      </div>

      {showAdd && (
        <form onSubmit={handleAddBenchmark} className="vsp-card space-y-3 p-4 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {activeChannelId === "all" && (
              <label className="block space-y-1">
                <span className="text-[11px] text-[var(--text-muted)]">Your Target Channel</span>
                <select
                  value={channelId}
                  onChange={e => setChannelId(e.target.value)}
                  className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                >
                  {channels.map(ch => (
                    <option key={ch.id} value={ch.id}>
                      {ch.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={`block space-y-1 ${activeChannelId === "all" ? "sm:col-span-2" : "sm:col-span-3"}`}>
              <span className="text-[11px] text-[var(--text-muted)]">YouTube Handle or Channel URL</span>
              <input
                type="text"
                required
                placeholder="@ChannelHandle or https://www.youtube.com/@ChannelHandle"
                value={handleInput}
                onChange={e => setHandleInput(e.target.value)}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">Why Track This Peer</span>
              <input
                type="text"
                placeholder="e.g. Crisp stakes-first engineering hooks"
                value={nicheNoteInput}
                onChange={e => setNicheNoteInput(e.target.value)}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">What to Adapt (one per line)</span>
              <textarea
                rows={2}
                placeholder="Open with immediate visual consequence at 0.0s"
                value={takeawaysInput}
                onChange={e => setTakeawaysInput(e.target.value)}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs hover:bg-[var(--bg-hover)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingNew}
              className="rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              {savingNew ? "Syncing & Saving..." : "Save & Sync"}
            </button>
          </div>
        </form>
      )}

      {benchmarks.length === 0 ? (
        <div className="vsp-card px-5 py-10 text-center text-xs text-[var(--text-muted)]">
          No niche reference channels tracked yet. Click <span className="font-semibold text-[var(--text-primary)]">Track Channel</span> to pull top outlier hooks from strong peers in your niche.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {benchmarks.map(b => {
            const ownerName = channels.find(c => c.id === b.channelId)?.name ?? b.channelId;
            const isEditing = editingId === b.id;

            return (
              <article key={b.id} className="vsp-card flex flex-col justify-between gap-3 p-4">
                <div className="space-y-3">
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                          {b.displayName}
                        </h3>
                        <a
                          href={b.channelUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono-num text-[11px] text-[var(--accent-primary)] hover:underline"
                        >
                          {b.handle}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                        {activeChannelId === "all" && (
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--text-secondary)]">
                            for {ownerName}
                          </span>
                        )}
                      </div>
                      {b.nicheNote && (
                        <p className="mt-0.5 text-xs text-[var(--text-muted)]">{b.nicheNote}</p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(isEditing ? null : b.id);
                          setEditNote(b.nicheNote);
                          setEditTakeaways(b.takeaways.join("\n"));
                        }}
                        className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        aria-label={`Edit notes for ${b.displayName}`}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(syncingId)}
                        onClick={() => void handleSyncOne(b.id)}
                        className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                        aria-label={`Sync ${b.displayName}`}
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${syncingId === b.id ? "animate-spin" : ""}`} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(b.id)}
                        className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-rose-400"
                        aria-label={`Delete benchmark ${b.displayName}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Compact Peer Metrics Strip */}
                  <div className="grid grid-cols-3 gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 font-mono-num text-[13px]">
                    <div>
                      <div className="text-[11px] uppercase tracking-wider text-[var(--text-muted)]">Subscribers</div>
                      <div className="font-semibold text-[var(--text-primary)]">{formatCompact(b.subscribers)}</div>
                    </div>
                    <div>
                      <div className="text-[11px] uppercase tracking-wider text-[var(--text-muted)]">Median Short</div>
                      <div className="font-semibold text-[var(--status-sky)]">{formatCompact(b.avgRecentViews)}</div>
                    </div>
                    <div>
                      <div className="text-[11px] uppercase tracking-wider text-[var(--text-muted)]">Total Views</div>
                      <div className="font-semibold text-[var(--text-primary)]">{formatCompact(b.totalViews)}</div>
                    </div>
                  </div>

                  {/* Top Outlier Shorts/Videos */}
                  {b.topVideos.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        Top Outlier Hooks
                      </div>
                      <div className="space-y-1.5">
                        {b.topVideos.slice(0, 3).map(vid => (
                          <a
                            key={vid.id}
                            href={vid.url}
                            target="_blank"
                            rel="noreferrer"
                            className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/65 px-3 py-2 text-[13px] hover:bg-[var(--bg-hover)]"
                          >
                            <span className="min-w-0 truncate text-[var(--text-primary)]">{vid.title}</span>
                            <div className="flex shrink-0 items-center gap-1.5 font-mono-num">
                              <span className="rounded bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-muted)]">
                                {vid.hookStyle}
                              </span>
                              <span className="font-semibold text-[var(--status-green)]">{formatCompact(vid.views)}</span>
                            </div>
                          </a>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Edit Form or What to Adapt */}
                  {isEditing ? (
                    <form onSubmit={handleSaveEdit} className="vsp-subcard space-y-2 p-3 text-xs">
                      <input
                        type="text"
                        placeholder="Why track this channel"
                        value={editNote}
                        onChange={e => setEditNote(e.target.value)}
                        className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                      />
                      <textarea
                        rows={3}
                        placeholder="Takeaways to adapt (one per line)"
                        value={editTakeaways}
                        onChange={e => setEditTakeaways(e.target.value)}
                        className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={savingEdit}
                          className="rounded-lg bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                        >
                          {savingEdit ? "Saving..." : "Save"}
                        </button>
                      </div>
                    </form>
                  ) : (
                    b.takeaways.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--status-amber)]">
                          <Sparkles className="h-3 w-3" />
                          What to Adapt
                        </div>
                        <ul className="space-y-1 text-xs">
                          {b.takeaways.map((tk, idx) => (
                            <li
                              key={`${b.id}:tk:${idx}`}
                              className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-elevated)]/55 px-2.5 py-1.5 text-[var(--text-secondary)]"
                            >
                              <span className="min-w-0 leading-snug">{tk}</span>
                              <button
                                type="button"
                                disabled={promotingKey === `${b.id}:${idx}`}
                                onClick={() => void handlePromoteToLearning(b, tk, idx)}
                                title="Promote to Channel Learnings (testing)"
                                className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:text-amber-400"
                              >
                                <Lightbulb className="h-2.5 w-2.5" />
                                Adapt
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

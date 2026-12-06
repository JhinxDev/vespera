import { BookOpen, Lightbulb, Pencil, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../api";
import type {
  ChannelConfig,
  ChannelLearning,
  ChannelPlaybook,
  LearningCategory,
  LearningConfidence,
  LearningStatus,
} from "../types";
import type { NotifyFn } from "./ToastStack";

interface Props {
  channels: ChannelConfig[];
  activeChannelId: string;
  playbooks: ChannelPlaybook[];
  learnings: ChannelLearning[];
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function AnalyticsPlaybookTab({
  channels,
  activeChannelId,
  playbooks,
  learnings,
  onNotify,
  onRefresh,
}: Props) {
  const [editingPlaybookChannelId, setEditingPlaybookChannelId] = useState<string | null>(null);
  const [pbDraft, setPbDraft] = useState({
    targetDurationSec: "",
    hookFormula: "",
    winningLanes: "",
    avoidPatterns: "",
    visualRules: "",
    packagingNotes: "",
  });
  const [savingPlaybook, setSavingPlaybook] = useState(false);

  const [statusFilter, setStatusFilter] = useState<"active" | "testing" | "retired" | "all">("active");
  const [addingLearning, setAddingLearning] = useState(false);
  const [learningDraft, setLearningDraft] = useState<{
    channelId: string;
    category: LearningCategory;
    confidence: LearningConfidence;
    title: string;
    insight: string;
    evidence: string;
    actionRule: string;
    sourcePeriod: string;
  }>({
    channelId: channels[0]?.id ?? "",
    category: "hook",
    confidence: "high",
    title: "",
    insight: "",
    evidence: "",
    actionRule: "",
    sourcePeriod: "",
  });
  const [savingLearning, setSavingLearning] = useState(false);

  const filteredLearnings = useMemo(() => {
    if (statusFilter === "all") return learnings;
    return learnings.filter(l => l.status === statusFilter);
  }, [learnings, statusFilter]);

  function startEditPlaybook(channelId: string) {
    const existing = playbooks.find(p => p.channelId === channelId);
    setPbDraft({
      targetDurationSec: existing?.targetDurationSec ?? "",
      hookFormula: existing?.hookFormula ?? "",
      winningLanes: (existing?.winningLanes ?? []).join(", "),
      avoidPatterns: (existing?.avoidPatterns ?? []).join(", "),
      visualRules: (existing?.visualRules ?? []).join(", "),
      packagingNotes: existing?.packagingNotes ?? "",
    });
    setEditingPlaybookChannelId(channelId);
  }

  async function handleSavePlaybook(e: React.FormEvent) {
    e.preventDefault();
    if (!editingPlaybookChannelId) return;
    setSavingPlaybook(true);
    try {
      await api.put(`/api/channels/${encodeURIComponent(editingPlaybookChannelId)}/playbook`, pbDraft);
      setEditingPlaybookChannelId(null);
      await onRefresh();
      onNotify("success", "Updated channel creative playbook.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPlaybook(false);
    }
  }

  async function handleAddLearning(e: React.FormEvent) {
    e.preventDefault();
    const targetCh = activeChannelId === "all" ? learningDraft.channelId : activeChannelId;
    if (!targetCh || !learningDraft.title.trim() || !learningDraft.insight.trim()) return;
    setSavingLearning(true);
    try {
      await api.post(`/api/channels/${encodeURIComponent(targetCh)}/learnings`, {
        category: learningDraft.category,
        confidence: learningDraft.confidence,
        title: learningDraft.title.trim(),
        insight: learningDraft.insight.trim(),
        evidence: learningDraft.evidence.trim(),
        actionRule: learningDraft.actionRule.trim(),
        sourcePeriod: learningDraft.sourcePeriod.trim(),
      });
      setAddingLearning(false);
      setLearningDraft(prev => ({ ...prev, title: "", insight: "", evidence: "", actionRule: "", sourcePeriod: "" }));
      await onRefresh();
      onNotify("success", "Saved analytics learning to channel playbook.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLearning(false);
    }
  }

  async function handleCycleLearningStatus(l: ChannelLearning) {
    const nextStatus: LearningStatus = l.status === "active" ? "testing" : l.status === "testing" ? "retired" : "active";
    try {
      await api.post(`/api/channels/${encodeURIComponent(l.channelId)}/learnings`, {
        id: l.id,
        category: l.category,
        status: nextStatus,
        title: l.title,
        insight: l.insight,
        evidence: l.evidence,
        actionRule: l.actionRule,
        confidence: l.confidence,
        sourcePeriod: l.sourcePeriod,
      });
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDeleteLearning(id: string) {
    try {
      await api.del(`/api/learnings/${encodeURIComponent(id)}`);
      await onRefresh();
      onNotify("success", "Removed learning.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
      {/* Creative Playbook Card(s) */}
      <div className="vsp-card rounded-xl p-4 xl:col-span-2">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <BookOpen className="h-4 w-4 text-[var(--accent-primary)]" />
            Channel Playbook
          </h3>
          {activeChannelId !== "all" && !editingPlaybookChannelId && (
            <button
              type="button"
              onClick={() => startEditPlaybook(activeChannelId)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
            >
              <Pencil className="h-3 w-3" />
              Edit
            </button>
          )}
        </div>

        {editingPlaybookChannelId ? (
          <form onSubmit={handleSavePlaybook} className="space-y-2.5 text-xs">
            <div className="font-mono-num text-[11px] font-semibold text-[var(--accent-primary)]">
              Editing: {channels.find(c => c.id === editingPlaybookChannelId)?.name ?? editingPlaybookChannelId}
            </div>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">Target Duration</span>
              <input
                type="text"
                value={pbDraft.targetDurationSec}
                onChange={e => setPbDraft(d => ({ ...d, targetDurationSec: e.target.value }))}
                placeholder="e.g. 44-49s"
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">Hook Formula</span>
              <textarea
                rows={2}
                value={pbDraft.hookFormula}
                onChange={e => setPbDraft(d => ({ ...d, hookFormula: e.target.value }))}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">Winning Lanes (comma-separated)</span>
              <input
                type="text"
                value={pbDraft.winningLanes}
                onChange={e => setPbDraft(d => ({ ...d, winningLanes: e.target.value }))}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">Avoid Patterns (comma-separated)</span>
              <input
                type="text"
                value={pbDraft.avoidPatterns}
                onChange={e => setPbDraft(d => ({ ...d, avoidPatterns: e.target.value }))}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">Visual &amp; Motion Rules (comma-separated)</span>
              <input
                type="text"
                value={pbDraft.visualRules}
                onChange={e => setPbDraft(d => ({ ...d, visualRules: e.target.value }))}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">Packaging Notes</span>
              <textarea
                rows={2}
                value={pbDraft.packagingNotes}
                onChange={e => setPbDraft(d => ({ ...d, packagingNotes: e.target.value }))}
                className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
              />
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setEditingPlaybookChannelId(null)}
                className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingPlaybook}
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {savingPlaybook ? "Saving..." : "Save Playbook"}
              </button>
            </div>
          </form>
        ) : playbooks.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-4 py-6 text-center text-xs text-[var(--text-muted)]">
            No creative playbook saved yet{activeChannelId !== "all" ? ". Click Edit to define winning hooks and pacing." : "."}
          </div>
        ) : (
          <div className="space-y-3">
            {playbooks.map(pb => {
              const chName = channels.find(c => c.id === pb.channelId)?.name ?? pb.channelId;
              return (
                <div key={pb.channelId} className="vsp-subcard space-y-2.5 rounded-lg p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--text-primary)]">{chName}</span>
                    <div className="flex items-center gap-2">
                      {pb.targetDurationSec && (
                        <span className="rounded bg-[var(--accent-soft)] px-2 py-0.5 font-mono-num text-[10px] font-semibold text-[var(--accent-primary)]">
                          {pb.targetDurationSec}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => startEditPlaybook(pb.channelId)}
                        className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        aria-label={`Edit ${chName} playbook`}
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                  {pb.hookFormula && (
                    <p className="leading-relaxed text-[var(--text-secondary)]">{pb.hookFormula}</p>
                  )}
                  {pb.winningLanes.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {pb.winningLanes.map(lane => (
                        <span key={lane} className="rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[11px] text-[var(--status-green)]">
                          + {lane}
                        </span>
                      ))}
                    </div>
                  )}
                  {pb.avoidPatterns.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {pb.avoidPatterns.map(pat => (
                        <span key={pat} className="rounded border border-rose-500/35 bg-rose-500/10 px-1.5 py-0.5 text-[11px] text-[var(--status-rose)]">
                          × {pat}
                        </span>
                      ))}
                    </div>
                  )}
                  {(pb.visualRules.length > 0 || pb.packagingNotes) && (
                    <details className="vsp-details border-t border-[var(--border-subtle)] pt-2">
                      <summary className="text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                        <span>Visual &amp; packaging rules ({pb.visualRules.length})</span>
                      </summary>
                      <div className="mt-2 space-y-1.5 text-[11px] text-[var(--text-secondary)]">
                        {pb.visualRules.length > 0 && (
                          <ul className="list-disc space-y-0.5 pl-4">
                            {pb.visualRules.map(rule => (
                              <li key={rule}>{rule}</li>
                            ))}
                          </ul>
                        )}
                        {pb.packagingNotes && (
                          <div className="rounded bg-[var(--bg-surface)]/70 px-2.5 py-1.5 text-[var(--text-muted)]">
                            {pb.packagingNotes}
                          </div>
                        )}
                      </div>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Compact Progressive Learnings Accordion */}
      <div className="vsp-card rounded-xl p-4 xl:col-span-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold">
              <Lightbulb className="h-4 w-4 text-amber-400" />
              Analytics Learnings ({filteredLearnings.length})
            </h3>
            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
              {(["active", "testing", "retired", "all"] as const).map(st => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  className={`rounded-md px-2 py-0.5 text-[10px] font-medium capitalize ${
                    statusFilter === st
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              if (activeChannelId !== "all") {
                setLearningDraft(prev => ({ ...prev, channelId: activeChannelId }));
              }
              setAddingLearning(v => !v);
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3 w-3" />
            {addingLearning ? "Close" : "Add Learning"}
          </button>
        </div>

        {addingLearning && (
          <form onSubmit={handleAddLearning} className="vsp-subcard mb-3 space-y-2.5 rounded-lg p-3 text-xs">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {activeChannelId === "all" && (
                <select
                  value={learningDraft.channelId}
                  onChange={e => setLearningDraft(d => ({ ...d, channelId: e.target.value }))}
                  className="vsp-input rounded-lg px-2 py-1.5 text-xs"
                >
                  {channels.map(ch => (
                    <option key={ch.id} value={ch.id}>{ch.name}</option>
                  ))}
                </select>
              )}
              <select
                value={learningDraft.category}
                onChange={e => setLearningDraft(d => ({ ...d, category: e.target.value as LearningCategory }))}
                className="vsp-input rounded-lg px-2 py-1.5 text-xs"
              >
                <option value="hook">Hook</option>
                <option value="topic">Topic</option>
                <option value="pacing">Pacing</option>
                <option value="visual">Visual</option>
                <option value="packaging">Packaging</option>
                <option value="distribution">Distribution</option>
                <option value="experiment">Experiment</option>
              </select>
              <select
                value={learningDraft.confidence}
                onChange={e => setLearningDraft(d => ({ ...d, confidence: e.target.value as LearningConfidence }))}
                className="vsp-input rounded-lg px-2 py-1.5 text-xs"
              >
                <option value="high">High confidence</option>
                <option value="medium">Medium confidence</option>
                <option value="low">Low confidence</option>
              </select>
            </div>
            <input
              type="text"
              required
              placeholder="Learning headline"
              value={learningDraft.title}
              onChange={e => setLearningDraft(d => ({ ...d, title: e.target.value }))}
              className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
            />
            <textarea
              rows={2}
              required
              placeholder="What the data showed..."
              value={learningDraft.insight}
              onChange={e => setLearningDraft(d => ({ ...d, insight: e.target.value }))}
              className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="text"
                placeholder="Evidence (e.g. 1,194 vs 47 median)"
                value={learningDraft.evidence}
                onChange={e => setLearningDraft(d => ({ ...d, evidence: e.target.value }))}
                className="vsp-input rounded-lg px-2.5 py-1.5 text-xs"
              />
              <input
                type="text"
                placeholder="Action rule for next videos..."
                value={learningDraft.actionRule}
                onChange={e => setLearningDraft(d => ({ ...d, actionRule: e.target.value }))}
                className="vsp-input rounded-lg px-2.5 py-1.5 text-xs"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="submit"
                disabled={savingLearning}
                className="rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {savingLearning ? "Saving..." : "Save Learning"}
              </button>
            </div>
          </form>
        )}

        {filteredLearnings.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-4 py-8 text-center text-xs text-[var(--text-muted)]">
            No {statusFilter === "all" ? "" : statusFilter + " "}learnings recorded yet.
          </div>
        ) : (
          <div className="space-y-2">
            {filteredLearnings.map(l => {
              const chName = channels.find(c => c.id === l.channelId)?.name ?? l.channelId;
              return (
                <details key={l.id} className="vsp-details vsp-subcard rounded-lg px-3 py-2.5 text-xs">
                  <summary className="justify-between">
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono-num text-[10px] font-semibold uppercase text-[var(--accent-primary)]">
                        {l.category}
                      </span>
                      <span className="truncate font-semibold text-[var(--text-primary)]">{l.title}</span>
                    </span>
                    <span className="shrink-0 font-mono-num text-[10px] text-[var(--text-muted)]">
                      {activeChannelId === "all" ? `${chName} · ` : ""}{l.confidence}
                    </span>
                  </summary>
                  <div className="mt-2.5 space-y-2 border-t border-[var(--border-subtle)] pt-2">
                    <p className="leading-relaxed text-[var(--text-secondary)]">{l.insight}</p>
                    {l.evidence && (
                      <div className="font-mono-num text-[11px] text-[var(--text-muted)]">
                        Evidence: {l.evidence}
                      </div>
                    )}
                    {l.actionRule && (
                      <div className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-2.5 py-1.5 text-[11px] text-[var(--text-primary)]">
                        <span className="font-semibold text-[var(--status-amber)]">Rule: </span>
                        {l.actionRule}
                      </div>
                    )}
                    <div className="flex items-center justify-between pt-0.5">
                      <button
                        type="button"
                        onClick={() => void handleCycleLearningStatus(l)}
                        className={`rounded px-2 py-0.5 font-mono-num text-[10px] ${
                          l.status === "active"
                            ? "border border-emerald-500/35 text-[var(--status-green)]"
                            : l.status === "testing"
                              ? "border border-sky-500/35 text-[var(--status-sky)]"
                              : "border border-[var(--border-subtle)] text-[var(--text-muted)] line-through"
                        }`}
                      >
                        Status: {l.status} (click to cycle)
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteLearning(l.id)}
                        className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-rose-400"
                        aria-label={`Delete learning ${l.title}`}
                      >
                        <Trash2 className="h-3 w-3" />
                        Remove
                      </button>
                    </div>
                  </div>
                </details>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

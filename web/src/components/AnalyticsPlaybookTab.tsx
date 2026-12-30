import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import type { ChannelConfig, ChannelLearning, ChannelPlaybook, LearningStatus } from "../types";
import { LearningDialog } from "./analytics/LearningDialog";
import { LearningItem } from "./analytics/LearningItem";
import { PlaybookDialog } from "./analytics/PlaybookDialog";
import { plainDates } from "./analytics/report";
import { Segmented } from "./analytics/Segmented";
import { STATUS_WORDS } from "./analytics/words";
import type { NotifyFn } from "./ToastStack";

interface Props {
  channels: ChannelConfig[];
  activeChannelId: string;
  playbooks: ChannelPlaybook[];
  learnings: ChannelLearning[];
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

function Facts({ name, items }: { name: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h4 className="text-xs font-semibold text-[var(--text-muted)]">{name}</h4>
      <ul className="list-disc pl-5 text-[13px] text-[var(--text-secondary)]">
        {items.map(item => (
          <li key={item} className="break-words">
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AnalyticsPlaybookTab({ channels, activeChannelId, playbooks, learnings, onNotify, onRefresh }: Props) {
  const [editing, setEditing] = useState<ChannelConfig | null>(null);
  const [adding, setAdding] = useState(false);
  const [status, setStatus] = useState<LearningStatus | "all">("active");
  const shownChannels = channels.filter(c => activeChannelId === "all" || c.id === activeChannelId);
  const shown = learnings.filter(l => status === "all" || l.status === status);

  return (
    <div className="grid items-start gap-4 xl:grid-cols-12">
      <section aria-labelledby="playbook" className="vsp-card min-w-0 space-y-4 p-4 sm:p-5 xl:col-span-5">
        <h2 id="playbook" className="text-base font-semibold text-[var(--text-primary)]">
          Playbook
        </h2>
        {shownChannels.map(channel => {
          const playbook = playbooks.find(p => p.channelId === channel.id);
          return (
            <div key={channel.id} className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="min-w-0 text-sm font-semibold break-words text-[var(--text-primary)]">{channel.name}</h3>
                <button type="button" className="vsp-button" onClick={() => setEditing(channel)}>
                  <Pencil className="h-4 w-4" aria-hidden="true" />
                  Edit
                </button>
              </div>
              {!playbook ? (
                <p className="text-[13px] text-[var(--text-muted)]">Nothing written down yet.</p>
              ) : (
                <details className="vsp-details" open={shownChannels.length === 1}>
                  <summary className="vsp-tap text-[13px] text-[var(--text-secondary)]">
                    {playbook.targetDurationSec ? `Aim for ${playbook.targetDurationSec}. ` : ""}Show the rules
                  </summary>
                  <div className="space-y-2 pt-2">
                    {playbook.hookFormula && <p className="text-[13px] break-words text-[var(--text-secondary)]">{plainDates(playbook.hookFormula)}</p>}
                    <Facts name="Topics that work" items={playbook.winningLanes} />
                    <Facts name="Avoid" items={playbook.avoidPatterns} />
                    <Facts name="Picture and motion" items={playbook.visualRules} />
                    <Facts name="Titles and covers" items={playbook.packagingNotes ? [playbook.packagingNotes] : []} />
                  </div>
                </details>
              )}
            </div>
          );
        })}
      </section>

      <section aria-labelledby="learned" className="vsp-card min-w-0 space-y-3 p-4 sm:p-5 xl:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="learned" className="text-base font-semibold text-[var(--text-primary)]">
            What you learned
          </h2>
          <button type="button" className="vsp-button-primary" onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add
          </button>
        </div>
        <Segmented
          label="Show"
          value={status}
          options={[...(Object.entries(STATUS_WORDS) as Array<[LearningStatus, string]>), ["all", "All"]]}
          onChange={setStatus}
        />
        {shown.length === 0 ? (
          <p className="py-6 text-sm text-[var(--text-muted)]">Nothing here yet.</p>
        ) : (
          <ul className="divide-y divide-[var(--border-subtle)]">
            {shown.map(learning => (
              <LearningItem
                key={learning.id}
                learning={learning}
                channelName={activeChannelId === "all" ? channels.find(c => c.id === learning.channelId)?.name : undefined}
                onNotify={onNotify}
                onRefresh={onRefresh}
              />
            ))}
          </ul>
        )}
      </section>

      {editing && (
        <PlaybookDialog
          channel={editing}
          playbook={playbooks.find(p => p.channelId === editing.id)}
          onClose={() => setEditing(null)}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
      {adding && (
        <LearningDialog
          channels={channels}
          channelId={activeChannelId}
          onClose={() => setAdding(false)}
          onNotify={onNotify}
          onRefresh={onRefresh}
        />
      )}
    </div>
  );
}

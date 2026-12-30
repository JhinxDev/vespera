import { api } from "../../api";
import type { ChannelLearning, LearningStatus } from "../../types";
import { DeleteButton } from "../DeleteButton";
import type { NotifyFn } from "../ToastStack";
import { plainDates } from "./report";
import { CATEGORY_WORDS, CONFIDENCE_WORDS, STATUS_WORDS } from "./words";

interface Props {
  learning: ChannelLearning;
  channelName?: string;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

export function LearningItem({ learning, channelName, onNotify, onRefresh }: Props) {
  async function setStatus(status: LearningStatus) {
    const { id, category, title, insight, evidence, actionRule, confidence, sourcePeriod } = learning;
    try {
      await api.post(`/api/channels/${encodeURIComponent(learning.channelId)}/learnings`, {
        id, category, title, insight, evidence, actionRule, confidence, sourcePeriod, status,
      });
      await onRefresh();
      onNotify("success", `Now marked: ${STATUS_WORDS[status]}.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <li>
      <details className="vsp-details py-2">
        <summary className="vsp-tap items-start">
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold break-words text-[var(--text-primary)]">{plainDates(learning.title)}</span>
            <span className="block text-xs text-[var(--text-muted)]">
              {[channelName, CATEGORY_WORDS[learning.category], CONFIDENCE_WORDS[learning.confidence], STATUS_WORDS[learning.status]]
                .filter(Boolean)
                .join(", ")}
            </span>
          </span>
        </summary>
        <div className="max-w-3xl space-y-2 pt-2 text-[13px] break-words text-[var(--text-secondary)]">
          <p>{plainDates(learning.insight)}</p>
          {learning.actionRule && (
            <p className="text-[var(--text-primary)]">
              <strong>Do next:</strong> {plainDates(learning.actionRule)}
            </p>
          )}
          {learning.evidence && <p className="text-xs text-[var(--text-muted)]">Numbers: {plainDates(learning.evidence)}</p>}
          {learning.sourcePeriod && <p className="text-xs text-[var(--text-muted)]">Period: {plainDates(learning.sourcePeriod)}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={`Status of ${learning.title}`}
              className="vsp-input vsp-field !w-auto"
              value={learning.status}
              onChange={e => void setStatus(e.target.value as LearningStatus)}
            >
              {Object.entries(STATUS_WORDS).map(([id, word]) => (
                <option key={id} value={id}>
                  {word}
                </option>
              ))}
            </select>
            <DeleteButton
              label={`Delete ${learning.title}`}
              title="Delete this entry?"
              description="It is removed from the playbook for good."
              confirmLabel="Delete"
              doneMessage="Entry deleted."
              className="vsp-button text-[var(--text-danger)]"
              onNotify={onNotify}
              onDelete={async () => {
                await api.del(`/api/learnings/${encodeURIComponent(learning.id)}`);
                await onRefresh();
              }}
            >
              Delete
            </DeleteButton>
          </div>
        </div>
      </details>
    </li>
  );
}

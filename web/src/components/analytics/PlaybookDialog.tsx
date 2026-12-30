import { useState, type FormEvent } from "react";
import { api } from "../../api";
import type { ChannelConfig, ChannelPlaybook } from "../../types";
import { Dialog } from "../Dialog";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";

interface Props {
  channel: ChannelConfig;
  playbook?: ChannelPlaybook;
  onClose: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const FIELDS = [
  ["targetDurationSec", "Length to aim for", "Such as 44-49s."],
  ["hookFormula", "How a video should open"],
  ["winningLanes", "Topics that work", "One per line."],
  ["avoidPatterns", "What to avoid", "One per line."],
  ["visualRules", "Picture and motion rules", "One per line."],
  ["packagingNotes", "Titles and covers"],
] as const;

const lines = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

export function PlaybookDialog({ channel, playbook, onClose, onNotify, onRefresh }: Props) {
  const [draft, setDraft] = useState({
    targetDurationSec: playbook?.targetDurationSec ?? "",
    hookFormula: playbook?.hookFormula ?? "",
    winningLanes: (playbook?.winningLanes ?? []).join("\n"),
    avoidPatterns: (playbook?.avoidPatterns ?? []).join("\n"),
    visualRules: (playbook?.visualRules ?? []).join("\n"),
    packagingNotes: playbook?.packagingNotes ?? "",
  });
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.put(`/api/channels/${encodeURIComponent(channel.id)}/playbook`, {
        ...draft,
        // As lists, because a rule may contain a comma.
        winningLanes: lines(draft.winningLanes),
        avoidPatterns: lines(draft.avoidPatterns),
        visualRules: lines(draft.visualRules),
      });
      onNotify("success", "Playbook saved.");
      onClose();
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={`Playbook for ${channel.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="vsp-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="playbook-form" className="vsp-button-primary" disabled={saving}>
            {saving ? "Saving" : "Save playbook"}
          </button>
        </>
      }
    >
      <form id="playbook-form" onSubmit={save} className="space-y-3">
        {FIELDS.map(([key, label, hint]) => (
          <Field key={key} label={label} hint={hint}>
            {control => (
              <textarea
                {...control}
                rows={key === "targetDurationSec" ? 1 : 3}
                className="vsp-input vsp-field"
                value={draft[key]}
                onChange={e => setDraft(current => ({ ...current, [key]: e.target.value }))}
              />
            )}
          </Field>
        ))}
      </form>
    </Dialog>
  );
}

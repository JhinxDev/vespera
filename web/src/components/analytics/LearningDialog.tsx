import { useState, type FormEvent } from "react";
import { api } from "../../api";
import type { ChannelConfig, LearningCategory, LearningConfidence } from "../../types";
import { Dialog } from "../Dialog";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { CATEGORY_WORDS, CONFIDENCE_WORDS } from "./words";

interface Props {
  channels: ChannelConfig[];
  channelId: string;
  onClose: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const TEXTS = [
  ["title", "What you learned, in one line", true],
  ["insight", "What the numbers showed", true],
  ["actionRule", "What to do in the next videos", false],
  ["evidence", "The numbers behind it", false],
  ["sourcePeriod", "Period it comes from", false],
] as const;

export function LearningDialog({ channels, channelId, onClose, onNotify, onRefresh }: Props) {
  const [target, setTarget] = useState(channelId === "all" ? channels[0]?.id ?? "" : channelId);
  const [category, setCategory] = useState<LearningCategory>("hook");
  const [confidence, setConfidence] = useState<LearningConfidence>("high");
  const [text, setText] = useState({ title: "", insight: "", actionRule: "", evidence: "", sourcePeriod: "" });
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!text.title.trim() || !text.insight.trim()) return;
    setSaving(true);
    try {
      await api.post(`/api/channels/${encodeURIComponent(target)}/learnings`, {
        category,
        confidence,
        ...Object.fromEntries(Object.entries(text).map(([key, value]) => [key, value.trim()])),
      });
      onNotify("success", "Added to the playbook.");
      onClose();
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  const choice = <T extends string>(label: string, value: T, words: Record<T, string>, onChange: (value: T) => void) => (
    <Field label={label} className="min-w-40 flex-1">
      {control => (
        <select {...control} className="vsp-input vsp-field" value={value} onChange={e => onChange(e.target.value as T)}>
          {(Object.entries(words) as Array<[T, string]>).map(([id, word]) => (
            <option key={id} value={id}>
              {word}
            </option>
          ))}
        </select>
      )}
    </Field>
  );

  return (
    <Dialog
      title="Add something you learned"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="vsp-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="learning-form" className="vsp-button-primary" disabled={saving}>
            {saving ? "Saving" : "Add"}
          </button>
        </>
      }
    >
      <form id="learning-form" onSubmit={save} className="space-y-3">
        <div className="flex flex-wrap gap-3">
          {channelId === "all" &&
            choice("Channel", target, Object.fromEntries(channels.map(c => [c.id, c.name])), setTarget)}
          {choice("About", category, CATEGORY_WORDS, setCategory)}
          {choice("How sure", confidence, CONFIDENCE_WORDS, setConfidence)}
        </div>
        {TEXTS.map(([key, label, required]) => (
          <Field key={key} label={label}>
            {control => (
              <textarea
                {...control}
                required={required}
                rows={key === "insight" ? 3 : 1}
                className="vsp-input vsp-field"
                value={text[key]}
                onChange={e => setText(current => ({ ...current, [key]: e.target.value }))}
              />
            )}
          </Field>
        ))}
      </form>
    </Dialog>
  );
}

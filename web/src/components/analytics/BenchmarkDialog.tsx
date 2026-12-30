import { useState, type FormEvent } from "react";
import { api } from "../../api";
import type { ChannelBenchmark, ChannelConfig } from "../../types";
import { Dialog } from "../Dialog";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";

interface Props {
  /** Edit these notes; leave out to add a channel. */
  benchmark?: ChannelBenchmark;
  channels: ChannelConfig[];
  channelId: string;
  onClose: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

export function BenchmarkDialog({ benchmark, channels, channelId, onClose, onNotify, onRefresh }: Props) {
  const [target, setTarget] = useState(channelId === "all" ? channels[0]?.id ?? "" : channelId);
  const [handle, setHandle] = useState("");
  const [note, setNote] = useState(benchmark?.nicheNote ?? "");
  const [takeaways, setTakeaways] = useState(benchmark?.takeaways.join("\n") ?? "");
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    const body = { nicheNote: note.trim(), takeaways: lines(takeaways) };
    try {
      if (benchmark) await api.put(`/api/benchmarks/${encodeURIComponent(benchmark.id)}`, body);
      else await api.post(`/api/channels/${encodeURIComponent(target)}/benchmarks`, { ...body, handle: handle.trim() });
      onNotify("success", benchmark ? "Notes saved." : "Channel added.");
      onClose();
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={benchmark ? `Notes on ${benchmark.displayName}` : "Watch a similar channel"}
      description={benchmark ? undefined : "Vespera reads its public YouTube numbers and best videos."}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="vsp-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="benchmark-form" className="vsp-button-primary" disabled={saving}>
            {saving ? "Saving" : benchmark ? "Save" : "Add channel"}
          </button>
        </>
      }
    >
      <form id="benchmark-form" onSubmit={save} className="space-y-3">
        {!benchmark && channelId === "all" && (
          <Field label="For your channel">
            {control => (
              <select {...control} className="vsp-input vsp-field" value={target} onChange={e => setTarget(e.target.value)}>
                {channels.map(c => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {!benchmark && (
          <Field label="YouTube @name or channel address">
            {control => (
              <input {...control} required data-autofocus className="vsp-input vsp-field" value={handle} onChange={e => setHandle(e.target.value)} />
            )}
          </Field>
        )}
        <Field label="Why you watch it">
          {control => <input {...control} className="vsp-input vsp-field" value={note} onChange={e => setNote(e.target.value)} />}
        </Field>
        <Field label="What to try yourself" hint="One idea per line.">
          {control => (
            <textarea {...control} rows={4} className="vsp-input vsp-field" value={takeaways} onChange={e => setTakeaways(e.target.value)} />
          )}
        </Field>
      </form>
    </Dialog>
  );
}

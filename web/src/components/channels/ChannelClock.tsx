import { useState, type FormEvent } from "react";
import { api } from "../../api";
import type { ChannelConfig } from "../../types";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { ZoneSelect } from "../ZoneSelect";
import { failure } from "./useChannelActions";

interface Props {
  channel: ChannelConfig;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

/** The clock that new posts of a channel follow. Posts that are planned already keep their moment. */
export function ChannelClock({ channel, onNotify, onRefresh }: Props) {
  const [time, setTime] = useState(channel.defaultPostTime);
  const [zone, setZone] = useState(channel.timezone);
  const [saving, setSaving] = useState(false);
  const changed = time !== channel.defaultPostTime || zone !== channel.timezone;

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.patch(`/api/channels/${encodeURIComponent(channel.id)}`, { defaultPostTime: time, timezone: zone });
      await onRefresh();
      onNotify("success", `Time of ${channel.name} saved. Posts that are planned already keep theirs.`);
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} className="flex flex-wrap items-end gap-2">
      <Field label="Usual time" className="min-w-28">
        {control => (
          <input {...control} type="time" required className="vsp-input vsp-field tabular-nums" value={time} onChange={e => setTime(e.target.value)} />
        )}
      </Field>
      <Field label="Time zone" className="min-w-48 flex-1">
        {control => <ZoneSelect control={control} value={zone} onChange={setZone} />}
      </Field>
      <button type="submit" className="vsp-button" disabled={!changed || !time || saving}>
        Save time
      </button>
    </form>
  );
}

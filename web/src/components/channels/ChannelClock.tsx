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
  // Only what someone chose here, so that a save does not bring back an older value of the other field.
  const [chosen, setChosen] = useState<{ defaultPostTime?: string; timezone?: string }>({});
  const [saving, setSaving] = useState(false);
  const { defaultPostTime: time, timezone: zone } = { defaultPostTime: channel.defaultPostTime, timezone: channel.timezone, ...chosen };
  const changed = time !== channel.defaultPostTime || zone !== channel.timezone;

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.patch(`/api/channels/${encodeURIComponent(channel.id)}`, chosen);
      await onRefresh();
      setChosen({});
      onNotify("success", `Time of ${channel.name} saved. Posts that are planned already keep theirs.`);
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save}>
      <fieldset disabled={saving} className="flex min-w-0 flex-wrap items-end gap-2">
        <Field label="Usual time" className="min-w-28">
          {control => (
            <input {...control} type="time" required className="vsp-input vsp-field tabular-nums" value={time} onChange={e => setChosen({ ...chosen, defaultPostTime: e.target.value })} />
          )}
        </Field>
        <Field label="Time zone" className="min-w-48 flex-1">
          {control => <ZoneSelect control={control} value={zone} onChange={timezone => setChosen({ ...chosen, timezone })} />}
        </Field>
        <button type="submit" className="vsp-button" disabled={!changed || !time || saving}>
          Save time
        </button>
      </fieldset>
    </form>
  );
}

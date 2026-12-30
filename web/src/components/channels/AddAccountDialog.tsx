import { useState, type FormEvent } from "react";
import { api } from "../../api";
import type { AdapterKind, ChannelConfig, PlatformDefinition } from "../../types";
import { Dialog } from "../Dialog";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { failure } from "./useChannelActions";

interface Props {
  channel: ChannelConfig;
  platforms: PlatformDefinition[];
  onClose: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const HOW: Array<[AdapterKind, string]> = [
  ["edge_studio", "Through a browser in Vespera"],
  ["instagram_graph_api", "Instagram's official API"],
  ["threads_api", "Threads' official API"],
  ["youtube_api", "YouTube's official API"],
  ["webhook", "Send to your own web address"],
];

export function AddAccountDialog({ channel, platforms, onClose, onNotify, onRefresh }: Props) {
  const [platform, setPlatform] = useState("instagram");
  const [handle, setHandle] = useState("");
  const [how, setHow] = useState<AdapterKind>("edge_studio");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const platformName = platforms.find(p => p.id === platform)?.name ?? platform;

  async function add(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.post(`/api/channels/${encodeURIComponent(channel.id)}/connections`, {
        platform,
        handle: handle.trim(),
        adapter: how,
        webhookUrl: how === "webhook" ? webhookUrl.trim() : undefined,
        enabled: true,
      });
      onNotify("success", `${platformName} added to ${channel.name}.`);
      onClose();
      await onRefresh();
    } catch (error) {
      onNotify("error", failure(error));
      setSaving(false);
    }
  }

  return (
    <Dialog
      title={`Add an account to ${channel.name}`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="vsp-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="add-account" className="vsp-button-primary" disabled={saving}>
            {saving ? "Adding" : "Add account"}
          </button>
        </>
      }
    >
      <form id="add-account" onSubmit={add} className="space-y-3">
        <Field label="Platform">
          {control => (
            <select {...control} className="vsp-input vsp-field" value={platform} onChange={e => setPlatform(e.target.value)}>
              {platforms.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Account name" hint="The @name or page name that you post as.">
          {control => (
            <input
              {...control}
              required
              data-autofocus
              className="vsp-input vsp-field"
              placeholder="@yourname"
              value={handle}
              onChange={e => setHandle(e.target.value)}
            />
          )}
        </Field>
        <Field label="How it posts">
          {control => (
            <select {...control} className="vsp-input vsp-field" value={how} onChange={e => setHow(e.target.value as AdapterKind)}>
              {HOW.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        {how === "webhook" && (
          <Field label="Web address">
            {control => (
              <input
                {...control}
                required
                type="url"
                className="vsp-input vsp-field"
                value={webhookUrl}
                onChange={e => setWebhookUrl(e.target.value)}
              />
            )}
          </Field>
        )}
      </form>
    </Dialog>
  );
}

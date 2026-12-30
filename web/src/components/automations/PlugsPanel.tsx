import { Copy, StickyNote } from "lucide-react";
import { api } from "../../api";
import type { BootstrapPayload } from "../../types";
import { DeleteButton } from "../DeleteButton";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { copyText } from "./copyText";
import { ListPage } from "./ListPage";
import { useAdd } from "./useAdd";
import { useKept } from "./useKept";

interface Props {
  data: BootstrapPayload;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const EMPTY = { name: "", comment: "", channelId: "" };

export function PlugsPanel({ data, onNotify, onRefresh }: Props) {
  const [form, setForm] = useKept("automations.plug", EMPTY);
  const { saving, submit } = useAdd(onNotify, onRefresh);

  return (
    <ListPage
      title="New comment note"
      about="A first comment that you want to add under your videos. Vespera does not post it. It is a note for you to post yourself once the video is out."
      submitLabel="Add note"
      saving={saving}
      onSubmit={submit("Note added.", async () => {
        await api.post("/api/plugs", {
          name: form.name.trim(),
          scope: form.channelId ? "internal" : "global",
          channelId: form.channelId || undefined,
          triggerType: "on_publish",
          actionType: "follow_up_comment",
          config: { comment: form.comment.trim() },
        });
        setForm(() => EMPTY);
      })}
      fields={
        <>
          <Field label="Name">
            {control => (
              <input
                {...control}
                required
                className="vsp-input vsp-field"
                placeholder="Link to the full video"
                value={form.name}
                onChange={e => setForm(current => ({ ...current, name: e.target.value }))}
              />
            )}
          </Field>
          <Field label="Comment">
            {control => (
              <textarea
                {...control}
                required
                rows={3}
                className="vsp-input vsp-field"
                value={form.comment}
                onChange={e => setForm(current => ({ ...current, comment: e.target.value }))}
              />
            )}
          </Field>
          <Field label="Channel">
            {control => (
              <select
                {...control}
                className="vsp-input vsp-field"
                value={form.channelId}
                onChange={e => setForm(current => ({ ...current, channelId: e.target.value }))}
              >
                <option value="">All channels</option>
                {data.channels.map(channel => (
                  <option key={channel.id} value={channel.id}>
                    {channel.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </>
      }
      icon={StickyNote}
      emptyTitle="No comment notes yet"
      count={data.plugs.length}
    >
      {data.plugs.map(plug => {
        const comment = typeof plug.config.comment === "string" ? plug.config.comment : "";
        const platforms = Array.isArray(plug.config.platforms) ? plug.config.platforms.map(String) : [];
        const channel = data.channels.find(c => c.id === plug.channelId)?.name ?? "All channels";
        const where = platforms.map(id => data.platforms.find(p => p.id === id)?.name ?? id).join(", ");
        return (
          <li key={plug.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold break-words text-[var(--text-primary)]">{plug.name}</p>
              <p className="text-xs text-[var(--text-muted)]">
                {channel}
                {where ? `, ${where} only` : ""}. {plug.enabled ? "" : "Switched off."}
              </p>
              <p className="mt-1 text-[13px] break-words whitespace-pre-wrap text-[var(--text-secondary)]">
                {comment || (plug.actionType === "webhook_notify" ? "Sends an alert after each post." : "This note has no text.")}
              </p>
              {comment && (
                <button type="button" className="vsp-button mt-2" onClick={() => void copyText(comment, onNotify, "Comment copied.")}>
                  <Copy className="h-4 w-4" aria-hidden="true" />
                  Copy comment
                </button>
              )}
            </div>
            <DeleteButton
              label={`Delete ${plug.name}`}
              title="Delete this note?"
              description="New posts no longer get this note."
              confirmLabel="Delete note"
              doneMessage="Note deleted."
              onNotify={onNotify}
              onDelete={async () => {
                await api.del(`/api/plugs/${plug.id}`);
                await onRefresh();
              }}
            />
          </li>
        );
      })}
    </ListPage>
  );
}

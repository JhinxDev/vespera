import { RefreshCw, Rss } from "lucide-react";
import { useState } from "react";
import { api } from "../../api";
import { formatRelativeTime } from "../../format";
import type { BootstrapPayload } from "../../types";
import { DeleteButton } from "../DeleteButton";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { ListPage } from "./ListPage";
import { useAdd } from "./useAdd";
import { useKept } from "./useKept";

interface Props {
  data: BootstrapPayload;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const EMPTY = { name: "", url: "", channelId: "" };

export function FeedsPanel({ data, onNotify, onRefresh }: Props) {
  const [form, setForm] = useKept("automations.feed", EMPTY);
  const { saving, submit } = useAdd(onNotify, onRefresh);
  const [reading, setReading] = useState<string | null>(null);
  const channelId = form.channelId || data.channels[0]?.id || "";

  async function read(id: string) {
    setReading(id);
    try {
      const { outcome } = await api.post<{ outcome: { queued: number; error?: string } }>(`/api/rss/${id}/sync`);
      if (outcome.error) onNotify("error", outcome.error);
      else onNotify("success", outcome.queued === 1 ? "1 new draft." : `${outcome.queued} new drafts.`);
      await onRefresh();
    } catch (error) {
      onNotify("error", error instanceof Error ? error.message : String(error));
    } finally {
      setReading(null);
    }
  }

  return (
    <ListPage
      title="Add a feed"
      about="New items in an RSS or Atom feed become drafts for X. Nothing is posted until you say so."
      submitLabel="Add feed"
      saving={saving}
      onSubmit={submit("Feed added.", async () => {
        await api.post("/api/rss", {
          name: form.name.trim(),
          feedUrl: form.url.trim(),
          channelId,
          platforms: ["x"],
          autoPublish: false,
        });
        setForm(current => ({ ...current, name: "", url: "" }));
      })}
      fields={
        <>
          <Field label="Name">
            {control => (
              <input
                {...control}
                required
                className="vsp-input vsp-field"
                placeholder="My blog"
                value={form.name}
                onChange={e => setForm(current => ({ ...current, name: e.target.value }))}
              />
            )}
          </Field>
          <Field label="Feed address">
            {control => (
              <input
                {...control}
                required
                type="url"
                className="vsp-input vsp-field"
                placeholder="https://example.com/rss.xml"
                value={form.url}
                onChange={e => setForm(current => ({ ...current, url: e.target.value }))}
              />
            )}
          </Field>
          <Field label="Channel">
            {control => (
              <select
                {...control}
                className="vsp-input vsp-field"
                value={channelId}
                onChange={e => setForm(current => ({ ...current, channelId: e.target.value }))}
              >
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
      icon={Rss}
      emptyTitle="No feeds yet"
      count={data.rssFeeds.length}
    >
      {data.rssFeeds.map(feed => (
        <li key={feed.id} className="space-y-1 py-3">
          <p className="text-sm font-semibold break-words text-[var(--text-primary)]">{feed.name}</p>
          <p className="text-xs break-all text-[var(--text-muted)]">{feed.feedUrl}</p>
          <p className="text-xs text-[var(--text-secondary)]">
            {data.channels.find(c => c.id === feed.channelId)?.name ?? feed.channelId}.{" "}
            {feed.lastCheckedAt ? `Read ${formatRelativeTime(feed.lastCheckedAt).toLowerCase()}.` : "Not read yet."}
          </p>
          {feed.lastError && (
            <p role="alert" className="text-xs break-words text-[var(--text-danger)]">
              The last read failed: {feed.lastError}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button type="button" className="vsp-button" disabled={reading === feed.id} onClick={() => void read(feed.id)}>
              <RefreshCw className={`h-4 w-4 ${reading === feed.id ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
              {reading === feed.id ? "Reading" : "Read now"}
            </button>
            <DeleteButton
              label={`Delete ${feed.name}`}
              title="Delete this feed?"
              description="Vespera stops reading it. Drafts that it made stay."
              confirmLabel="Delete feed"
              doneMessage="Feed deleted."
              onNotify={onNotify}
              onDelete={async () => {
                await api.del(`/api/rss/${feed.id}`);
                await onRefresh();
              }}
            />
          </div>
        </li>
      ))}
    </ListPage>
  );
}

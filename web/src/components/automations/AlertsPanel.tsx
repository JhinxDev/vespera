import { Send } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api } from "../../api";
import { formatRelativeTime } from "../../format";
import type { BootstrapPayload } from "../../types";
import { DeleteButton } from "../DeleteButton";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { useKept } from "./useKept";

interface Props {
  webhooks: BootstrapPayload["webhooks"];
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const EVENTS: Array<[string, string]> = [
  ["job.failed", "A post failed"],
  ["job.needs_login", "A post needs a sign-in"],
  ["job.needs_human_action", "A post waits for something only you can do"],
  ["job.held", "Posts were put on hold"],
  ["session.expired", "An account was signed out"],
  ["session.challenge", "A platform asks you to prove it is you"],
  ["job.retrying", "A post is tried again"],
  ["job.published", "A post went out"],
  ["comment.received", "A viewer commented"],
];

const DEFAULT_EVENTS = ["job.failed", "job.needs_login", "job.needs_human_action", "job.held", "session.expired"];

const EMPTY_ALERT = { url: "", name: "", events: DEFAULT_EVENTS };

const isDiscord = (url: string) => /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\//i.test(url.trim());

const eventNames = (events: string[]) =>
  events.includes("*") ? "Everything" : events.map(id => EVENTS.find(([event]) => event === id)?.[1] ?? id).join(", ");

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function AlertsPanel({ webhooks, onNotify, onRefresh }: Props) {
  const [form, setForm] = useKept("automations.alert", EMPTY_ALERT);
  const { url, name, events } = form;
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const first = webhooks.length === 0;

  async function add(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await api.post("/api/webhooks", {
        name: name.trim() || (isDiscord(url) ? "Discord" : "Alerts"),
        targetUrl: url.trim(),
        events,
      });
      setForm(() => EMPTY_ALERT);
      onNotify("success", "Alerts are on. Send a test to check the address.");
      await onRefresh();
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setSaving(false);
    }
  }

  async function test(id: string) {
    setTesting(id);
    try {
      const answer = await api.post<{ ok: boolean; status: number; body?: string }>(`/api/webhooks/${id}/test`);
      if (answer.ok) onNotify("success", "The test message arrived.");
      else onNotify("error", `The test was refused with error ${answer.status}. Check the address. ${answer.body ?? ""}`.trim());
      await onRefresh();
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setTesting(null);
    }
  }

  const toggle = (id: string) =>
    setForm(current => ({
      ...current,
      events: current.events.includes(id) ? current.events.filter(event => event !== id) : [...current.events, id],
    }));

  return (
    <section aria-labelledby="alerts-title" className="vsp-card space-y-4 p-5">
      <div>
        <h2 id="alerts-title" className="text-base font-semibold text-[var(--text-primary)]">
          Get alerts
        </h2>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          Vespera can tell you on Discord when a post fails, waits for a sign-in or is put on hold.
        </p>
        {first && (
          <p className="mt-2 text-sm font-semibold text-[var(--text-warning)]">
            No alerts are set up, so a failed post stays silent until you open Vespera.
          </p>
        )}
      </div>

      {!first && (
        <ul className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
          {webhooks.map(hook => {
            const failed = typeof hook.lastStatus === "number" && (hook.lastStatus < 200 || hook.lastStatus >= 300);
            return (
              <li key={hook.id} className="space-y-1 py-3">
                <p className="text-sm font-semibold break-words text-[var(--text-primary)]">{hook.name}</p>
                <p className="text-xs break-all text-[var(--text-muted)]">{hook.targetUrl}</p>
                <p className="text-xs text-[var(--text-secondary)]">{eventNames(hook.events)}</p>
                {hook.lastDeliveredAt && (
                  <p className={`text-xs ${failed ? "text-[var(--text-danger)]" : "text-[var(--text-success)]"}`}>
                    {failed ? `The last message was refused with error ${hook.lastStatus}` : "The last message arrived"},{" "}
                    {formatRelativeTime(hook.lastDeliveredAt).toLowerCase()}.
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button type="button" className="vsp-button" disabled={testing === hook.id} onClick={() => void test(hook.id)}>
                    <Send className="h-4 w-4" aria-hidden="true" />
                    {testing === hook.id ? "Sending" : "Send test"}
                  </button>
                  <DeleteButton
                    label={`Delete ${hook.name}`}
                    title="Delete this alert address?"
                    description="Vespera sends nothing there any more."
                    confirmLabel="Delete address"
                    doneMessage="Alert address deleted."
                    onNotify={onNotify}
                    onDelete={async () => {
                      await api.del(`/api/webhooks/${hook.id}`);
                      await onRefresh();
                    }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <form onSubmit={add} className="space-y-3">
        <ol className="list-decimal space-y-0.5 pl-5 text-[13px] text-[var(--text-secondary)]">
          <li>In Discord, open the settings of the channel that should get the alerts.</li>
          <li>Open Integrations, then Webhooks, and make a new webhook.</li>
          <li>Press Copy Webhook URL and paste the address here.</li>
        </ol>
        <Field label={first ? "Discord webhook address" : "Add another address"}>
          {control => (
            <input
              {...control}
              type="url"
              required
              autoComplete="off"
              placeholder="https://discord.com/api/webhooks/..."
              className="vsp-input vsp-field"
              value={url}
              onChange={e => setForm(current => ({ ...current, url: e.target.value }))}
            />
          )}
        </Field>
        <details className="vsp-details">
          <summary className="vsp-tap py-1 text-[13px] text-[var(--text-secondary)]">Name and what to send</summary>
          <div className="space-y-3 pt-2">
            <Field label="Name (optional)">
              {control => (
                <input {...control} type="text" className="vsp-input vsp-field" value={name} onChange={e => setForm(current => ({ ...current, name: e.target.value }))} />
              )}
            </Field>
            <fieldset className="grid gap-x-4 sm:grid-cols-2">
              <legend className="sr-only">What to send</legend>
              {EVENTS.map(([id, label]) => (
                <label key={id} className="vsp-check">
                  <input type="checkbox" checked={events.includes(id)} onChange={() => toggle(id)} />
                  {label}
                </label>
              ))}
            </fieldset>
          </div>
        </details>
        <button type="submit" className={first ? "vsp-button-primary" : "vsp-button"} disabled={saving || events.length === 0}>
          {first ? "Turn on alerts" : "Add address"}
        </button>
        {events.length === 0 && <p className="text-xs text-[var(--text-warning)]">Choose at least one thing to send.</p>}
      </form>
    </section>
  );
}

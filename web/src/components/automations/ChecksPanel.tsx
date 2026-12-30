import { RefreshCw } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { api } from "../../api";
import { formatRelativeTime } from "../../format";
import type { AutomationSettings } from "../../types";
import type { NotifyFn } from "../ToastStack";
import { checksForm, checksPatch, type ChecksForm, type NumberField, type SwitchField } from "./checks";
import { hasEdits, shownValues, withEdit, withoutSent, type Edits } from "./edits";
import { useKept } from "./useKept";

interface Props {
  settings: AutomationSettings | undefined;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

interface Job {
  name: string;
  about: string;
  enabled: SwitchField;
  every: NumberField;
  unit: "hours" | "minutes";
  lastAt?: string;
  lastError?: string;
  lastSummary?: string;
}

const NONE: Edits<ChecksForm> = {};
const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

function jobs(settings: AutomationSettings | undefined): Job[] {
  return [
    {
      name: "Check that accounts are signed in",
      about: "Warns you before a scheduled post would fail.",
      enabled: "sessionWatchdogEnabled",
      every: "sessionWatchdogHours",
      unit: "hours",
      lastAt: settings?.sessionWatchdogLastAt,
      lastError: settings?.sessionWatchdogLastError,
      lastSummary: settings?.sessionWatchdogLastSummary,
    },
    {
      name: "Sync views and followers",
      about: "Keeps the numbers on the Analytics page current.",
      enabled: "analyticsAutoSyncEnabled",
      every: "analyticsAutoSyncHours",
      unit: "hours",
      lastAt: settings?.analyticsAutoSyncLastAt,
      lastError: settings?.analyticsAutoSyncLastError,
    },
    {
      name: "Read feeds",
      about: "Looks for new items in the feeds you added.",
      enabled: "rssAutoSyncEnabled",
      every: "rssAutoSyncMinutes",
      unit: "minutes",
      lastAt: settings?.rssAutoSyncLastAt,
      lastError: settings?.rssAutoSyncLastError,
    },
    {
      name: "Read new comments",
      about: "Brings viewer comments from YouTube, TikTok and Reddit into Comments.",
      enabled: "commentsAutoSyncEnabled",
      every: "commentsAutoSyncMinutes",
      unit: "minutes",
      lastAt: settings?.commentsAutoSyncLastAt,
      lastError: settings?.commentsAutoSyncLastError,
    },
  ];
}

export function ChecksPanel({ settings, onNotify, onRefresh }: Props) {
  const saved = useMemo(() => checksForm(settings), [settings]);
  const [edits, setEdits] = useKept("automations.checks", NONE);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const values = shownValues(saved, edits);
  const { errors } = checksPatch(edits);
  const unsaved = hasEdits(edits);

  const set = <K extends keyof ChecksForm>(key: K, value: ChecksForm[K]) =>
    setEdits(current => withEdit(current, saved, key, value));

  async function save(e: FormEvent) {
    e.preventDefault();
    const sent = edits;
    const { patch, errors: wrong } = checksPatch(sent);
    if (hasEdits(wrong)) return;
    setSaving(true);
    try {
      await api.patch("/api/automation-settings", patch);
      await onRefresh();
      setEdits(current => withoutSent(current, sent));
      onNotify("success", "Background checks saved.");
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setSaving(false);
    }
  }

  async function checkNow() {
    setChecking(true);
    try {
      const answer = await api.post<{ summary: string; degraded: number }>("/api/watchdog/run");
      onNotify(answer.degraded === 0 ? "success" : "warning", `Sign-in check finished: ${answer.summary}.`);
      await onRefresh();
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setChecking(false);
    }
  }

  const number = (field: NumberField, label: string) => (
    <input
      type="number"
      inputMode="numeric"
      aria-label={label}
      aria-invalid={errors[field] ? true : undefined}
      className="vsp-input vsp-field !w-20 text-center tabular-nums"
      value={values[field]}
      onChange={e => set(field, e.target.value)}
    />
  );

  return (
    <form onSubmit={save} noValidate aria-labelledby="checks-title" className="vsp-card p-5">
      <h2 id="checks-title" className="text-base font-semibold text-[var(--text-primary)]">
        Background checks
      </h2>
      <p className="mt-1 text-sm text-[var(--text-secondary)]">Vespera does these on its own, between posts.</p>

      <ul className="mt-2 divide-y divide-[var(--border-subtle)]">
        {jobs(settings).map(job => (
          <li key={job.enabled} className="py-3">
            <label className="vsp-check !text-sm">
              <input type="checkbox" checked={values[job.enabled]} onChange={e => set(job.enabled, e.target.checked)} />
              <span>
                <span className="block font-semibold text-[var(--text-primary)]">{job.name}</span>
                <span className="block text-[13px] text-[var(--text-secondary)]">{job.about}</span>
              </span>
            </label>
            <div className="mt-1 space-y-1 pl-6">
              <p className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--text-secondary)]">
                Every {number(job.every, `${job.name}: every how many ${job.unit}`)} {job.unit}
              </p>
              {errors[job.every] && <p className="text-xs text-[var(--text-danger)]">{errors[job.every]}</p>}
              <p className="text-xs text-[var(--text-muted)]">
                {job.lastAt ? `Last run ${formatRelativeTime(job.lastAt).toLowerCase()}` : "Not run yet"}
                {job.lastSummary ? `. ${job.lastSummary}` : ""}
              </p>
              {job.lastError && (
                <p role="alert" className="text-xs break-words text-[var(--text-danger)]">
                  The last run failed: {job.lastError}
                </p>
              )}
            </div>
          </li>
        ))}
        <li className="py-3">
          <p className="text-sm font-semibold text-[var(--text-primary)]">Hold missed posts</p>
          <p className="text-[13px] text-[var(--text-secondary)]">
            When Vespera was off for longer than this, posts that came due wait until you release them.
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-[var(--text-secondary)]">
            After {number("holdAfterOfflineMinutes", "Hold missed posts after how many minutes off")} minutes
          </p>
          {errors.holdAfterOfflineMinutes && (
            <p className="mt-1 text-xs text-[var(--text-danger)]">{errors.holdAfterOfflineMinutes}</p>
          )}
        </li>
      </ul>

      <p className="text-xs text-[var(--text-muted)]">
        A post that fails for a passing reason is tried again after 5, 15 and 30 minutes.
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-3">
        <button type="submit" className={unsaved ? "vsp-button-primary" : "vsp-button"} disabled={!unsaved || saving || hasEdits(errors)}>
          {saving ? "Saving" : "Save changes"}
        </button>
        {unsaved && (
          <button type="button" className="vsp-button" disabled={saving} onClick={() => setEdits(() => NONE)}>
            Discard
          </button>
        )}
        <button type="button" className="vsp-button" disabled={checking} onClick={() => void checkNow()}>
          <RefreshCw className={`h-4 w-4 ${checking ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
          {checking ? "Checking" : "Check sign-ins now"}
        </button>
        {unsaved && <span className="text-xs text-[var(--text-warning)]">Not saved yet.</span>}
      </div>
    </form>
  );
}

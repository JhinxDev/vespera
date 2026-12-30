import { CalendarClock, FileClock, RotateCw, Trash2, XCircle } from "lucide-react";
import { useState } from "react";
import { api, buildChannelZonedIso, mayBePublic } from "../../api";
import { usePauseAfterChange } from "../../doubleClick";
import { asShown, countPosts, describeBulkResult, describeCancel } from "../../jobGroups";
import type { ChannelConfig, PublishJob } from "../../types";
import { closeQuestion, ConfirmQuestion } from "../ConfirmQuestion";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { setBackToDraft } from "./draft";
import { cancelTargets, groupByZone, isPastSlot, nextDayFor, retryTargets, type QueueStatusFilter } from "./rows";

type Action = "cancel" | "delete" | "draft";
type BulkResult = Parameters<typeof describeBulkResult>[1];

interface BulkBarProps {
  videoCount: number;
  /** The posts of the selected videos that are on screen. */
  posts: PublishJob[];
  filter: QueueStatusFilter;
  missing: ReadonlySet<string>;
  channels: ChannelConfig[];
  onClear: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function BulkBar({ videoCount, posts, filter, missing, channels, onClear, onNotify, onRefresh }: BulkBarProps) {
  const [question, setQuestion] = useState<{ action: Action; jobIds: string[]; askedAt: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [date, setDate] = useState("");
  const [time, setTime] = useState("10:00");

  const retryable = retryTargets(posts, filter);
  const movable = posts.filter(job => job.status !== "published" && !mayBePublic(job));
  const zoneOf = new Map(channels.map(channel => [channel.id, channel.timezone]));
  const moves = groupByZone(movable, id => zoneOf.get(id));
  const zones = moves.map(move => move.zone);
  const isPast = rescheduleOpen && Boolean(date && time) && isPastSlot(date, time, zones, Date.now());
  // A post that waits for a sign-in moves, but the server does not put it back in the queue.
  const revived = movable.filter(job => !["queued", "held", "needs_login"].includes(job.status)).length;
  const targets: Record<Action, PublishJob[]> = {
    cancel: cancelTargets(posts),
    delete: posts,
    draft: posts.filter(job => job.status === "published" && missing.has(job.id)),
  };

  const asked = question ? targets[question.action] : [];
  const many = countPosts(question?.jobIds.length ?? 0);
  const one = question?.jobIds.length === 1;
  const wording = {
    cancel: {
      title: `Cancel ${one ? "this post" : many}?`,
      hint: describeCancel(asked),
      confirm: `Cancel ${one ? "post" : many}`,
      working: "Cancelling...",
    },
    delete: {
      title: `Delete ${one ? "this post" : many}?`,
      hint: "This cannot be undone. What is public already stays online.",
      confirm: `Delete ${one ? "post" : many}`,
      working: "Deleting...",
    },
    draft: {
      title: `Set ${one ? "this post" : many} back to draft?`,
      hint: "The platform does not list them. As drafts they can be checked and planned again. Nothing is published.",
      confirm: "Set to draft",
      working: "Saving...",
    },
  };
  const current = question ? wording[question.action] : null;
  usePauseAfterChange(question ? `${question.askedAt} ${current?.hint}` : "");
  // An answer counts only for exactly the posts it was asked for.
  if (question && !busy && question.jobIds.join() !== asked.map(job => job.id).join()) setQuestion(null);

  function close(action: Action) {
    closeQuestion(() => setQuestion(null), `bulk-${action}`, () => {
      document.querySelector("main")?.focus({ preventScroll: true });
    });
  }

  function ask(action: Action) {
    const jobIds = targets[action].map(job => job.id);
    if (jobIds.length > 0) setQuestion({ action, jobIds, askedAt: performance.now() });
    else onNotify("info", "Nothing to cancel: these posts are public or cancelled already.");
  }

  async function finish(tone: Parameters<NotifyFn>[0], text: string) {
    await onRefresh();
    onNotify(tone, text);
  }

  async function run(body: { action: "retry" | "cancel" | "delete"; jobIds: string[]; expectedStatuses?: Record<string, string> }) {
    setBusy(true);
    try {
      const result = describeBulkResult(body.action, await api.post<BulkResult>("/api/jobs/bulk", body));
      onClear();
      setQuestion(null);
      await finish(result.tone, result.text);
    } catch (err) {
      onNotify("error", errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function toDraft(jobIds: string[]) {
    setBusy(true);
    const results = await Promise.allSettled(jobIds.map(setBackToDraft));
    const failed = results.filter(result => result.status === "rejected");
    const done = countPosts(jobIds.length - failed.length);
    onClear();
    setQuestion(null);
    await finish(
      failed.length > 0 ? "warning" : "success",
      failed.length > 0
        ? `${done} set to draft. ${countPosts(failed.length)} did not change: ${errorText(failed[0].reason)}`
        : `${done} set to draft.`,
    );
    setBusy(false);
  }

  /** Starts with a time that is still to come. One that has passed would publish the posts right away. */
  function toggleReschedule() {
    if (!rescheduleOpen) {
      const usual = channels.find(channel => channel.id === movable[0]?.channelId)?.defaultPostTime ?? "";
      const start = /^\d{2}:\d{2}$/.test(usual) ? usual : "10:00";
      setTime(start);
      setDate(nextDayFor(start, zones, Date.now()));
    }
    setRescheduleOpen(open => !open);
  }

  /** One request per time zone, so each channel gets the chosen time on its own clock. */
  async function reschedule() {
    if (isPastSlot(date, time, zones, Date.now())) {
      onNotify("warning", "This time has passed. Choose a later one.");
      return;
    }
    setBusy(true);
    const total = { affected: 0, onHold: 0, uploading: 0, maybePublic: 0, changed: 0 };
    const { expectedStatuses } = asShown(movable);
    const problems: string[] = [];
    for (const { zone, jobIds } of moves) {
      try {
        const result = await api.post<BulkResult>("/api/jobs/bulk", {
          action: "reschedule",
          jobIds,
          expectedStatuses,
          targetDate: date,
          publishAt: buildChannelZonedIso(date, time, zone),
        });
        for (const key of ["affected", "onHold", "uploading", "maybePublic", "changed"] as const) total[key] += result[key] ?? 0;
      } catch (err) {
        problems.push(errorText(err));
      }
    }
    const result = describeBulkResult("reschedule", total);
    if (problems.length === 0) {
      onClear();
      await finish(result.tone, result.text);
    } else {
      await finish("error", total.affected > 0 ? `${result.text} ${problems.join(" ")}` : problems.join(" "));
    }
    setBusy(false);
  }

  return (
    <div className="sticky top-16 z-20 rounded-xl border border-[var(--accent-primary)]/50 bg-[var(--bg-elevated)] px-3 py-2">
      {question && current ? (
        <ConfirmQuestion
          key={question.askedAt}
          title={current.title}
          confirmLabel={busy ? current.working : current.confirm}
          keepLabel={question.action === "draft" ? "Leave them" : one ? "Keep post" : "Keep posts"}
          isDanger={question.action === "delete"}
          busy={busy}
          askedAt={question.askedAt}
          onConfirm={() =>
            void (question.action === "draft"
              ? toDraft(question.jobIds)
              : run({ action: question.action, jobIds: question.jobIds })
            ).then(() => close(question.action))
          }
          onKeep={() => close(question.action)}
        >
          {current.hint}
        </ConfirmQuestion>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
            {videoCount === 1 ? "1 video selected" : `${videoCount} videos selected`}
          </p>
          <button
            type="button"
            onClick={onClear}
            className="vsp-tap px-1 text-[13px] text-[var(--text-secondary)] underline pointer-coarse:min-w-11"
          >
            Clear
          </button>
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            {retryable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run({ action: "retry", ...asShown(retryable) })}
                className="vsp-button-primary"
              >
                <RotateCw aria-hidden="true" className="h-3.5 w-3.5" />
                {filter === "cancelled" ? "Put back" : "Retry"} ({retryable.length})
              </button>
            )}
            {targets.draft.length > 0 && (
              <button type="button" id="bulk-draft" disabled={busy} onClick={() => ask("draft")} className="vsp-button">
                <FileClock aria-hidden="true" className="h-3.5 w-3.5" />
                Set to draft ({targets.draft.length})
              </button>
            )}
            {movable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                aria-expanded={rescheduleOpen}
                onClick={toggleReschedule}
                className="vsp-button"
              >
                <CalendarClock aria-hidden="true" className="h-3.5 w-3.5" />
                Reschedule
              </button>
            )}
            <button type="button" id="bulk-cancel" disabled={busy} onClick={() => ask("cancel")} className="vsp-button">
              <XCircle aria-hidden="true" className="h-3.5 w-3.5" />
              Cancel
            </button>
            <button
              type="button"
              id="bulk-delete"
              disabled={busy}
              onClick={() => ask("delete")}
              className="vsp-button !text-[var(--text-danger)]"
            >
              <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
              Delete
            </button>
          </div>

          {rescheduleOpen && movable.length > 0 && (
            <form
              onSubmit={event => {
                event.preventDefault();
                void reschedule();
              }}
              className="flex w-full flex-wrap items-end gap-2 border-t border-[var(--border-subtle)] pt-2"
            >
              <Field label="New date">
                {control => (
                  <input {...control} type="date" required value={date} onChange={e => setDate(e.target.value)} className="vsp-input vsp-field tabular-nums" />
                )}
              </Field>
              <Field label="Time">
                {control => (
                  <input {...control} type="time" required value={time} onChange={e => setTime(e.target.value)} className="vsp-input vsp-field tabular-nums" />
                )}
              </Field>
              <button type="submit" disabled={busy || isPast} className="vsp-button-primary">
                Move {countPosts(movable.length)}
              </button>
              <p className={`w-full text-xs ${isPast ? "font-semibold text-[var(--text-warning)]" : "text-[var(--text-muted)]"}`}>
                {isPast
                  ? "This time has passed. Choose a later one."
                  : `Each channel gets this time on its own clock.${
                      revived > 0
                        ? ` ${countPosts(revived)} (drafts, failed or cancelled) ${revived === 1 ? "goes" : "go"} back into the queue and out at that time.`
                        : ""
                    }`}
              </p>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

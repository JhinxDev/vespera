import { ChevronDown, CirclePause, Film } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { api, formatRelativeDateLabel, formatTime12h } from "../api";
import { groupJobsByVideo } from "../jobGroups";
import type { BootstrapPayload, OfflineBreak, PublishJob } from "../types";
import { PlatformIcon } from "./PlatformIcon";
import type { NotifyFn } from "./ToastStack";

export const HELD_POSTS_ID = "held-posts";

const countPosts = (count: number) => (count === 1 ? "1 post" : `${count} posts`);

function formatMoment(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function describeBreak(held: PublishJob[], lastBreak?: OfflineBreak): string {
  const [these, them] = held.length === 1 ? ["this post", "it"] : ["these posts", "them"];
  const outcome = `so it held ${these} instead of publishing ${them} late.`;
  // Posts from an earlier break can still be on hold, so name the times only when they fit all of them.
  const fitsAll = lastBreak && held.every(job => (job.heldAt ?? "") >= lastBreak.endedAt);
  if (!fitsAll) return `Vespera was off for a while, ${outcome}`;
  const end = formatMoment(lastBreak.endedAt);
  return lastBreak.startedAt
    ? `Vespera was off from ${formatMoment(lastBreak.startedAt)} to ${end}, ${outcome}`
    : `Vespera was off for a while before it started on ${end}, ${outcome}`;
}

function isAccountPaused(job: PublishJob, channels: BootstrapPayload["channels"]): boolean {
  const channel = channels.find(c => c.id === job.channelId);
  return !channel?.connections.find(c => c.platform === job.platform)?.enabled;
}

/** Says what releasing these posts does, so nobody publishes something without knowing it. */
export function describeRelease(jobs: PublishJob[], data: BootstrapPayload): string {
  const [they, wait, are, go] = jobs.length === 1 ? ["it", "waits", "is", "goes"] : ["they", "wait", "are", "go"];
  if (!data.scheduler?.enabled) {
    return `Auto-Post is paused, so ${they} ${wait} in the queue until you turn it on or click Run Due.`;
  }
  const goingOut = jobs.filter(
    job => Date.parse(job.publishAt) <= Date.now() && !isAccountPaused(job, data.channels),
  ).length;
  if (goingOut === 0) return "Nothing goes out yet: the time has not come, or the account is paused.";
  const check = `Make sure ${they} ${are} not public yet.`;
  return goingOut === jobs.length
    ? `Auto-Post is on, so ${they} ${go} public within a few minutes. ${check}`
    : `Auto-Post is on, so ${goingOut} of them ${goingOut === 1 ? "goes" : "go"} public within a few minutes. The rest wait for their time or a paused account. ${check}`;
}

interface HeldPostsActionsProps {
  jobs: PublishJob[];
  releaseHint: string;
  /** Stands next to the buttons until one of them is pressed. */
  children: ReactNode;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
  onDone?: () => void;
}

/** Release and cancel, for the list and for a single post. Both ask first. */
export function HeldPostsActions({ jobs, releaseHint, children, onNotify, onRefresh, onDone }: HeldPostsActionsProps) {
  const [question, setQuestion] = useState<{ action: "release" | "cancel"; jobIds: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  const jobIds = jobs.map(job => job.id).join();
  // An answer counts only for exactly the posts it was asked for.
  const asking = question?.jobIds === jobIds ? question.action : null;
  const isOne = jobs.length === 1;
  const posts = isOne ? "post" : "posts";
  const verb = asking === "release" ? "Release" : "Cancel";

  function keepOnHold() {
    flushSync(() => setQuestion(null));
    document.getElementById(`${id}-${asking}`)?.focus();
  }

  async function apply() {
    setBusy(true);
    try {
      const res = await api.post<{ message: string }>(`/api/held-posts/${asking}`, { jobIds: jobs.map(job => job.id) });
      await onRefresh();
      onNotify("success", res.message);
      onDone?.();
    } catch (err) {
      await onRefresh();
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
    setQuestion(null);
    setBusy(false);
  }

  const button =
    "vsp-transition vsp-press flex-1 rounded-lg px-3 py-2.5 text-[13px] disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none sm:py-2";
  const primary = `${button} bg-[var(--accent-primary)] font-semibold text-white enabled:hover:brightness-110`;
  const secondary = `${button} border border-[var(--border-strong)] bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)] enabled:hover:bg-[var(--bg-hover)]`;

  // The two keys stop React from reusing the buttons: "Keep on hold" takes the place and the focus of
  // "Release", so pressing twice never publishes anything.
  if (!asking) {
    return (
      <div key="actions" className="flex flex-wrap items-center justify-between gap-3">
        {children}
        <div className="flex w-full gap-2 sm:w-auto">
          <button
            type="button"
            id={`${id}-cancel`}
            disabled={jobs.length === 0}
            onClick={() => setQuestion({ action: "cancel", jobIds })}
            className={secondary}
          >
            Cancel {posts}
          </button>
          <button
            type="button"
            id={`${id}-release`}
            disabled={jobs.length === 0}
            onClick={() => setQuestion({ action: "release", jobIds })}
            className={primary}
          >
            Release {posts}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      key="question"
      role="group"
      aria-labelledby={`${id}-question`}
      onKeyDown={e => {
        if (e.key !== "Escape" || busy) return;
        e.stopPropagation();
        keepOnHold();
      }}
      className="flex flex-wrap items-center justify-between gap-3"
    >
      <p id={`${id}-question`} className="min-w-0 max-w-[75ch] leading-relaxed text-[var(--text-secondary)]">
        <strong className="font-semibold text-[var(--text-primary)]">
          {verb} {isOne ? "this post" : countPosts(jobs.length)}?
        </strong>{" "}
        {asking === "release"
          ? releaseHint
          : `Vespera will not publish ${isOne ? "it" : "them"}. You find ${isOne ? "it" : "them"} in the queue under Cancelled.`}
      </p>
      <div className="flex w-full gap-2 sm:w-auto">
        <button type="button" disabled={busy} onClick={() => void apply()} className={primary}>
          {busy
            ? asking === "release" ? "Releasing..." : "Cancelling..."
            : `${verb} ${isOne ? "post" : countPosts(jobs.length)}`}
        </button>
        <button type="button" autoFocus disabled={busy} onClick={keepOnHold} className={secondary}>
          Keep on hold
        </button>
      </div>
    </div>
  );
}

interface HeldPostsNoticeProps {
  data: BootstrapPayload;
  open: boolean;
  onToggle: () => void;
  onSelectJob: (job: PublishJob) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

/** Posts that Vespera missed while it was off. None of them goes out until someone releases it. */
export function HeldPostsNotice({ data, open, onToggle, onSelectJob, onNotify, onRefresh }: HeldPostsNoticeProps) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());

  const held = useMemo(() => data.jobs.filter(job => job.status === "held"), [data.jobs]);
  const videos = useMemo(
    () => groupJobsByVideo(held).sort((a, b) => a.publishAt.localeCompare(b.publishAt)),
    [held],
  );
  const platformById = useMemo(() => new Map(data.platforms.map(p => [p.id, p])), [data.platforms]);
  const channelNameById = useMemo(() => new Map(data.channels.map(c => [c.id, c.name])), [data.channels]);

  if (held.length === 0) return null;

  // Someone else may have handled a selected post in the meantime.
  const selected = held.filter(job => selectedIds.has(job.id));

  function select(jobs: PublishJob[], checked: boolean) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      for (const job of jobs) {
        if (checked) next.add(job.id);
        else next.delete(job.id);
      }
      return next;
    });
  }

  return (
    <section
      id={HELD_POSTS_ID}
      tabIndex={-1}
      aria-labelledby={`${HELD_POSTS_ID}-title`}
      className="mb-3 overflow-hidden rounded-xl border border-[var(--status-violet)]/40 bg-[var(--bg-surface)] text-[13px]"
    >
      <div className="bg-[var(--status-violet)]/8 px-4 py-3">
        <div className="flex items-center gap-3">
          <CirclePause className="h-4 w-4 shrink-0 text-[var(--status-violet)]" aria-hidden="true" />
          <h2 id={`${HELD_POSTS_ID}-title`} className="min-w-0 flex-1 text-sm font-semibold text-[var(--text-primary)]">
            {countPosts(held.length)} on hold
          </h2>
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-controls={`${HELD_POSTS_ID}-list`}
            className="vsp-transition -my-1 -mr-1.5 inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {open ? "Hide" : "Show"}
            <ChevronDown className={`vsp-transition h-4 w-4 ${open ? "rotate-180" : ""}`} aria-hidden="true" />
          </button>
        </div>
        {open && (
          <p className="mt-1.5 max-w-[80ch] leading-relaxed text-[var(--text-secondary)] sm:pl-7">
            {describeBreak(held, data.scheduler?.lastBreak)} If you restored a backup,{" "}
            {held.length === 1 ? "it" : "they"} may be public already, and posts planned for later may be out of date.
          </p>
        )}
      </div>

      <div id={`${HELD_POSTS_ID}-list`} hidden={!open}>
        <ul className="grid max-h-[22rem] grid-cols-1 gap-px overflow-y-auto border-y border-[var(--border-subtle)] bg-[var(--border-subtle)] xl:grid-cols-2">
          {videos.map(video => {
            const chosen = video.jobs.filter(job => selectedIds.has(job.id)).length;
            const cover = video.jobs.find(job => job.coverPath);
            return (
              <li key={video.key} className="flex gap-3 bg-[var(--bg-surface)] px-4 py-3 xl:last:odd:col-span-2">
                <label className="flex shrink-0 cursor-pointer items-start gap-3">
                  <input
                    type="checkbox"
                    aria-label={`Select ${video.title}`}
                    checked={chosen === video.jobs.length}
                    ref={box => {
                      if (box) box.indeterminate = chosen > 0 && chosen < video.jobs.length;
                    }}
                    onChange={e => select(video.jobs, e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-[var(--accent-primary)]"
                  />
                  <span className="flex h-12 w-8 items-center justify-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-black/40">
                    {cover ? (
                      <img src={`/api/media/thumb/${cover.id}`} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <Film className="h-4 w-4 text-[var(--text-muted)]" aria-hidden="true" />
                    )}
                  </span>
                </label>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => onSelectJob(video.primaryJob)}
                    className="line-clamp-2 text-left text-sm font-semibold text-[var(--text-primary)] hover:underline"
                  >
                    {video.title}
                  </button>
                  <div className="mt-0.5 text-xs tabular-nums text-[var(--text-secondary)]">
                    {channelNameById.get(video.channelId) ?? video.channelId} ·{" "}
                    {formatRelativeDateLabel(video.targetDate)} {formatTime12h(video.publishAt)}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {video.jobs.map(job => {
                      const platform = platformById.get(job.platform);
                      const name = platform?.name ?? job.platform;
                      const content = (
                        <>
                          <PlatformIcon platformId={job.platform} platform={platform} size="xs" />
                          {name}
                          {isAccountPaused(job, data.channels) && " (account paused)"}
                        </>
                      );
                      if (video.jobs.length === 1) {
                        return (
                          <span key={job.id} className="inline-flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                            {content}
                          </span>
                        );
                      }
                      return (
                        <label
                          key={job.id}
                          className="vsp-transition inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:border-[var(--border-strong)] has-checked:border-[var(--accent-primary)] has-checked:text-[var(--text-primary)]"
                        >
                          <input
                            type="checkbox"
                            aria-label={`Select ${video.title} on ${name}`}
                            checked={selectedIds.has(job.id)}
                            onChange={e => select([job], e.target.checked)}
                            className="h-3.5 w-3.5 accent-[var(--accent-primary)]"
                          />
                          {content}
                        </label>
                      );
                    })}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>

        <div className="px-4 py-3">
          <HeldPostsActions
            jobs={selected}
            releaseHint={describeRelease(selected, data)}
            onNotify={onNotify}
            onRefresh={onRefresh}
            onDone={() => {
              setSelectedIds(new Set());
              document.getElementById(HELD_POSTS_ID)?.focus({ preventScroll: true });
            }}
          >
            <label className="flex cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={selected.length === held.length}
                ref={box => {
                  if (box) box.indeterminate = selected.length > 0 && selected.length < held.length;
                }}
                onChange={e => select(held, e.target.checked)}
                className="h-4 w-4 accent-[var(--accent-primary)]"
              />
              Select all
              <span className="tabular-nums text-[var(--text-secondary)]">
                {selected.length} of {held.length} selected
              </span>
            </label>
          </HeldPostsActions>
        </div>
      </div>
    </section>
  );
}

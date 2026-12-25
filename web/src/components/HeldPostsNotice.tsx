import { ChevronDown, CirclePause, Film } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { api, formatRelativeDateLabel, formatTime12h } from "../api";
import { DOUBLE_CLICK_MS, ignoreTapsBriefly } from "../doubleClick";
import { groupJobsByVideo } from "../jobGroups";
import type { BootstrapPayload, OfflineBreak, PublishJob } from "../types";
import { PlatformIcon } from "./PlatformIcon";
import type { NotifyFn, ToastTone } from "./ToastStack";

export const HELD_POSTS_ID = "held-posts";

const countPosts = (count: number) => (count === 1 ? "1 post" : `${count} posts`);

function formatMoment(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function describeBreak(held: PublishJob[], lastBreak?: OfflineBreak): string {
  const isOne = held.length === 1;
  // Posts from an earlier break can still be on hold, so name the times only when they fit all of them.
  if (!lastBreak || held.some(job => (job.heldAt ?? "") < lastBreak.endedAt)) {
    return isOne
      ? "It was overdue when Vespera came back, so it did not go out by itself."
      : "They were overdue when Vespera came back, so they did not go out by themselves.";
  }
  const outcome = `so it held ${isOne ? "this post" : "these posts"} instead of publishing ${isOne ? "it" : "them"} late.`;
  const end = formatMoment(lastBreak.endedAt);
  return lastBreak.startedAt
    ? `Vespera was off from ${formatMoment(lastBreak.startedAt)} to ${end}, ${outcome}`
    : `Vespera started on ${end} and could not tell how long it was off, ${outcome}`;
}

function isAccountPaused(job: PublishJob, channels: BootstrapPayload["channels"]): boolean {
  const channel = channels.find(c => c.id === job.channelId);
  return !channel?.connections.find(c => c.platform === job.platform)?.enabled;
}

/** The browser may be in another time zone than Vespera, so a time without an offset counts as due. */
function isDue(job: PublishJob): boolean {
  return !/(z|[+-]\d\d:?\d\d)$/i.test(job.publishAt) || Date.parse(job.publishAt) <= Date.now();
}

/** Says what releasing these posts does, so nobody publishes something without knowing it. */
function describeRelease(jobs: PublishJob[], data: BootstrapPayload): string {
  const isOne = jobs.length === 1;
  const goingOut = jobs.filter(job => isDue(job) && !isAccountPaused(job, data.channels)).length;
  if (goingOut === 0) return "Nothing goes out yet: the time has not come, or the account is paused.";
  if (!data.scheduler?.enabled) {
    return `Auto-Post is paused, so ${isOne ? "it waits" : "they wait"} in the queue until you turn it on or click Run Due.`;
  }
  const when = goingOut === 1 ? "within a few minutes" : "one after another, starting within a few minutes";
  const check = `Make sure ${isOne ? "it is" : "they are"} not public yet.`;
  return goingOut === jobs.length
    ? `Auto-Post is on, so ${isOne ? "it goes" : "they go"} public ${when}. ${check}`
    : `Auto-Post is on, so ${goingOut} of them ${goingOut === 1 ? "goes" : "go"} public ${when}. The rest wait for their time or a paused account. ${check}`;
}

interface Question {
  action: "release" | "cancel";
  jobIds: string[];
  askedAt: number;
  /** The question shows what is true now, and there was a pause to read it. */
  isReady: boolean;
}

interface HeldPostsActionsProps {
  jobs: PublishJob[];
  data: BootstrapPayload;
  /** Something else to know before a release. */
  releaseNote?: string;
  /** Stands next to the buttons until one of them is pressed. */
  children: ReactNode;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
  /** Gives the keyboard focus a new place when the button that had it is gone. */
  onFocusLost: () => void;
}

/** Release and cancel, for the list and for a single post. Both ask first. */
export function HeldPostsActions({
  jobs,
  data,
  releaseNote,
  children,
  onNotify,
  onRefresh,
  onFocusLost,
}: HeldPostsActionsProps) {
  const [question, setQuestion] = useState<Question | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const releaseHint = describeRelease(jobs, data);

  // An answer counts only for exactly the posts it was asked for.
  if (question && !busy && question.jobIds.join() !== jobs.map(job => job.id).join()) setQuestion(null);

  async function ask(action: Question["action"]) {
    const asked = { action, jobIds: jobs.map(job => job.id), askedAt: performance.now(), isReady: false };
    setQuestion(asked);
    // What a release does depends on Auto-Post, and someone may have switched it elsewhere. So nobody
    // can say yes before the question shows what is true now.
    await onRefresh();
    await ignoreTapsBriefly();
    setQuestion(current => (current === asked ? { ...asked, isReady: true } : current));
  }

  /** The page may be out of date by now, for example when it was in the background for a while. */
  async function isStillTrue({ jobIds }: Question): Promise<boolean> {
    const latest = await api.getFresh<BootstrapPayload>("/api/bootstrap");
    return describeRelease(latest.jobs.filter(job => jobIds.includes(job.id)), latest) === releaseHint;
  }

  function close({ action }: Question) {
    flushSync(() => {
      setQuestion(null);
      setBusy(false);
    });
    // What was below comes up now, and it can hold a button that publishes.
    void ignoreTapsBriefly();
    if (document.activeElement !== document.body) return;
    const button = document.getElementById(`${id}-${action}`);
    if (button instanceof HTMLButtonElement && !button.disabled) button.focus();
    else onFocusLost();
  }

  async function apply(asked: Question) {
    setBusy(true);
    let tone: ToastTone;
    let text: string;
    try {
      if (asked.action === "release" && !(await isStillTrue(asked))) {
        setBusy(false);
        onNotify("warning", "Something changed in the meantime, so please read the question again.");
        await ask(asked.action);
        return;
      }
      const res = await api.post<{ message: string; skippedIds: string[] }>(`/api/held-posts/${asked.action}`, {
        jobIds: asked.jobIds,
      });
      tone = res.skippedIds.length > 0 ? "warning" : "success";
      text = res.message;
    } catch (err) {
      tone = "error";
      text = err instanceof Error ? err.message : String(err);
    }
    await onRefresh();
    onNotify(tone, text);
    close(asked);
  }

  const button =
    "vsp-transition vsp-press flex-1 rounded-lg px-3 py-2.5 text-[13px] disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 sm:flex-none sm:py-2";
  const primary = `${button} bg-[var(--accent-primary)] font-semibold text-white not-aria-disabled:enabled:hover:brightness-110`;
  const secondary = `${button} border border-[var(--border-strong)] bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)] enabled:hover:bg-[var(--bg-hover)]`;

  // The keys stop React from reusing the buttons for something else.
  if (!question) {
    const posts = jobs.length === 1 ? "post" : "posts";
    return (
      <div key="actions" className="flex flex-wrap items-center justify-between gap-3">
        {children}
        <div className="ml-auto flex w-full gap-2 sm:w-auto">
          <button
            type="button"
            id={`${id}-cancel`}
            disabled={jobs.length === 0}
            onClick={() => void ask("cancel")}
            className={secondary}
          >
            Cancel {posts}
          </button>
          <button
            type="button"
            id={`${id}-release`}
            disabled={jobs.length === 0}
            onClick={() => void ask("release")}
            className={primary}
          >
            Release {posts}
          </button>
        </div>
      </div>
    );
  }

  const isOne = question.jobIds.length === 1;
  const isRelease = question.action === "release";
  const verb = isRelease ? "Release" : "Cancel";
  const repeating = jobs.filter(job => job.payload.repeatIntervalDays).length;

  // Until it is ready this one is only marked as off. A button that is really off gets no taps, and
  // ignoreTapsBriefly has to see them.
  const confirmButton = (
    <button
      type="button"
      disabled={busy}
      aria-disabled={!question.isReady}
      onClick={() => {
        if (question.isReady) void apply(question);
      }}
      className={primary}
    >
      {busy
        ? isRelease ? "Releasing..." : "Cancelling..."
        : `${verb} ${isOne ? "post" : countPosts(question.jobIds.length)}`}
    </button>
  );
  const keepButton = (
    <button
      type="button"
      autoFocus
      disabled={busy}
      onClick={() => {
        if (performance.now() - question.askedAt >= DOUBLE_CLICK_MS) close(question);
      }}
      className={secondary}
    >
      Keep on hold
    </button>
  );

  return (
    <div
      key={`question-${question.askedAt}`}
      role="group"
      aria-labelledby={`${id}-question`}
      onKeyDown={e => {
        if (e.key !== "Escape" || busy) return;
        e.stopPropagation();
        close(question);
      }}
      className="flex flex-wrap items-center justify-between gap-3"
    >
      <p id={`${id}-question`} className="min-w-0 max-w-[75ch] leading-relaxed text-[var(--text-secondary)]">
        <strong className="font-semibold text-[var(--text-primary)]">
          {verb} {isOne ? "this post" : countPosts(question.jobIds.length)}?
        </strong>{" "}
        {isRelease
          ? [releaseHint, releaseNote].filter(Boolean).join(" ")
          : `Vespera will not publish ${isOne ? "it" : "them"}. You find ${isOne ? "it" : "them"} in the queue under Cancelled.`}
        {!isRelease && repeating > 0 && ` That also ends ${isOne ? "its repeats" : `the repeats of ${countPosts(repeating)}`}.`}
      </p>
      {/* "Keep on hold" takes the place of the button that asked, so clicking there again changes nothing. */}
      <div className="ml-auto flex w-full gap-2 sm:w-auto">
        {!isRelease && keepButton}
        {confirmButton}
        {isRelease && keepButton}
      </div>
    </div>
  );
}

interface HeldPostsNoticeProps {
  data: BootstrapPayload;
  activeChannelId: string;
  open: boolean;
  onToggle: () => void;
  onSelectJob: (job: PublishJob) => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

/** Posts that Vespera missed while it was off. None of them goes out until someone releases it. */
export function HeldPostsNotice({
  data,
  activeChannelId,
  open,
  onToggle,
  onSelectJob,
  onNotify,
  onRefresh,
}: HeldPostsNoticeProps) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());

  const held = useMemo(() => data.jobs.filter(job => job.status === "held"), [data.jobs]);
  const videos = useMemo(
    () => groupJobsByVideo(held).sort((a, b) => a.publishAt.localeCompare(b.publishAt)),
    [held],
  );
  const platformById = useMemo(() => new Map(data.platforms.map(p => [p.id, p])), [data.platforms]);
  const channelNameById = useMemo(() => new Map(data.channels.map(c => [c.id, c.name])), [data.channels]);

  // Forget posts that are no longer on hold, or one that comes back later would be selected already.
  const selected = held.filter(job => selectedIds.has(job.id));
  if (selected.length < selectedIds.size) setSelectedIds(new Set(selected.map(job => job.id)));

  if (held.length === 0) return null;

  // The list always shows every workspace, also while the rest of the page shows only one.
  const isMoreThanActive = activeChannelId !== "all" && held.some(job => job.channelId !== activeChannelId);

  function platformLabel(job: PublishJob): string {
    const name = platformById.get(job.platform)?.name ?? job.platform;
    return isAccountPaused(job, data.channels) ? `${name} (account paused)` : name;
  }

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
                    aria-label={`Select ${video.title} on ${video.jobs.map(platformLabel).join(", ")}`}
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
                      const content = (
                        <>
                          <PlatformIcon platformId={job.platform} platform={platformById.get(job.platform)} size="xs" />
                          {platformLabel(job)}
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
                            aria-label={`Select ${video.title} on ${platformLabel(job)}`}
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
            data={data}
            onNotify={onNotify}
            onRefresh={onRefresh}
            onFocusLost={() => {
              const place = document.getElementById(HELD_POSTS_ID) ?? document.querySelector("main");
              place?.focus({ preventScroll: true });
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
              {isMoreThanActive ? "Select all in every workspace" : "Select all"}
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

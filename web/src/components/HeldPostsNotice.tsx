import { ChevronDown, CirclePause } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { api, formatRelativeDateLabel, formatTime12h } from "../api";
import { usePauseAfterChange } from "../doubleClick";
import { countPosts, describeCancel, groupJobsByVideo, isPausedJob, listActiveAccounts } from "../jobGroups";
import type { BootstrapPayload, OfflineBreak, PublishJob } from "../types";
import { closeQuestion, ConfirmQuestion, primaryButton, secondaryButton } from "./ConfirmQuestion";
import { PlatformIcon } from "./PlatformIcon";
import { Thumb } from "./Thumb";
import type { NotifyFn, ToastTone } from "./ToastStack";

export const HELD_POSTS_ID = "held-posts";

/**
 * The posts the notice is about. Posts on a switched-off account wait for nothing, so when only those are on
 * hold there is no notice; Overview and Queue show them as paused.
 */
export function heldPostsToReview(data: BootstrapPayload): PublishJob[] {
  const held = data.jobs.filter(job => job.status === "held");
  const active = listActiveAccounts(data.channels);
  return held.every(job => isPausedJob(job, active)) ? [] : held;
}

function formatMoment(iso: string): string {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function describeBreak(held: PublishJob[], lastBreak?: OfflineBreak): string {
  const isOne = held.length === 1;
  // Posts from an earlier break or from an account that was off can be on hold too. Name the times only when
  // they fit all of them.
  if (!lastBreak || held.some(job => job.heldAt !== lastBreak.endedAt)) {
    return isOne
      ? "It was due while Vespera or its account was off, so it did not go out by itself."
      : "They were due while Vespera or their account was off, so they did not go out by themselves.";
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
    return `Auto-Post is paused, so ${isOne ? "it waits" : "they wait"} in the queue until you turn it on or click Run due posts.`;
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
  usePauseAfterChange(question ? `${question.askedAt} ${releaseHint}` : "");

  // An answer counts only for exactly the posts it was asked for.
  if (question && !busy && question.jobIds.join() !== jobs.map(job => job.id).join()) setQuestion(null);

  function ask(action: Question["action"]) {
    setQuestion({ action, jobIds: jobs.map(job => job.id), askedAt: performance.now() });
    // What a release does depends on Auto-Post, and someone may have switched it elsewhere.
    void onRefresh();
  }

  /** The page can be out of date, for example when it was in the background for a while. */
  async function isStillTrue({ jobIds }: Question): Promise<boolean> {
    const latest = await api.getFresh<BootstrapPayload>("/api/bootstrap");
    return describeRelease(latest.jobs.filter(job => jobIds.includes(job.id)), latest) === releaseHint;
  }

  function close({ action }: Question) {
    const hide = () => {
      setQuestion(null);
      setBusy(false);
    };
    closeQuestion(hide, `${id}-${action}`, onFocusLost);
  }

  async function apply(asked: Question) {
    setBusy(true);
    let tone: ToastTone;
    let text: string;
    try {
      if (asked.action === "release" && !(await isStillTrue(asked))) {
        await onRefresh();
        onNotify("warning", "Something changed in the meantime, so nothing was released. Please check again.");
        setBusy(false);
        setQuestion({ ...asked, askedAt: performance.now() });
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

  if (!question) {
    const posts = jobs.length === 1 ? "post" : "posts";
    return (
      <div className="flex flex-wrap items-center justify-between gap-3">
        {children}
        <div className="ml-auto flex w-full gap-2 sm:w-auto">
          <button
            type="button"
            id={`${id}-cancel`}
            disabled={jobs.length === 0}
            onClick={() => ask("cancel")}
            className={secondaryButton}
          >
            Cancel {posts}
          </button>
          <button
            type="button"
            id={`${id}-release`}
            disabled={jobs.length === 0}
            onClick={() => ask("release")}
            className={primaryButton}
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
  const busyLabel = isRelease ? "Releasing..." : "Cancelling...";

  return (
    <ConfirmQuestion
      key={question.askedAt}
      title={`${verb} ${isOne ? "this post" : countPosts(question.jobIds.length)}?`}
      confirmLabel={busy ? busyLabel : `${verb} ${isOne ? "post" : countPosts(question.jobIds.length)}`}
      keepLabel="Keep on hold"
      keepFirst={!isRelease}
      busy={busy}
      askedAt={question.askedAt}
      onConfirm={() => void apply(question)}
      onKeep={() => close(question)}
    >
      {isRelease ? [releaseHint, releaseNote].filter(Boolean).join(" ") : describeCancel(jobs)}
    </ConfirmQuestion>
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

  const held = useMemo(() => heldPostsToReview(data), [data]);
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
      <div className="flex items-center gap-3 bg-[var(--status-violet)]/8 px-4 py-2">
        <CirclePause className="h-4 w-4 shrink-0 text-[var(--status-violet)]" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-[var(--text-secondary)]">
          <strong id={`${HELD_POSTS_ID}-title`} className="font-semibold text-[var(--text-primary)]">
            {countPosts(held.length)} on hold.
          </strong>{" "}
          {held.length === 1 ? "Its time has" : "Their time has"} passed, so you decide what happens.
        </p>
        <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={`${HELD_POSTS_ID}-list`} className="vsp-button shrink-0">
          {open ? "Hide" : "Review"}
          <ChevronDown className={`vsp-transition h-4 w-4 ${open ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>
      </div>

      <div id={`${HELD_POSTS_ID}-list`} hidden={!open}>
        <p className="max-w-[90ch] px-4 py-2.5 leading-relaxed text-[var(--text-secondary)]">
          {describeBreak(held, data.scheduler?.lastBreak)} If you restored a backup,{" "}
          {held.length === 1 ? "it" : "they"} may be public already, and posts planned for later may be out of date.
        </p>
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
                    className="mt-0.5 h-5 w-5 accent-[var(--accent-primary)]"
                  />
                  <Thumb jobId={(cover ?? video.primaryJob).id} hasImage={Boolean(cover)} width={32} height={48} />
                </label>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => onSelectJob(video.primaryJob)}
                    className="vsp-tap line-clamp-2 min-h-7 text-left text-sm font-semibold text-[var(--text-primary)] hover:underline"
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
                          className="vsp-transition vsp-tap inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:border-[var(--border-strong)] has-checked:border-[var(--accent-primary)] has-checked:text-[var(--text-primary)]"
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
            <label className="vsp-tap flex min-h-7 cursor-pointer items-center gap-2.5 text-[var(--text-primary)]">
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

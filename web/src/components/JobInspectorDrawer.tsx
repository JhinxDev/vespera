import { CheckCircle2, ChevronDown, ChevronRight, CirclePause, Copy, ExternalLink, Monitor, Play, RefreshCw, ShieldAlert, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import {
  api,
  buildChannelZonedIso,
  diagnoseJobError,
  formatFriendlyError,
  mayBePublic,
  saysMaybePublic,
  uploadMedia,
  copyTextSafely,
} from "../api";
import { usePauseAfterChange } from "../doubleClick";
import { instagramPostsComment } from "../followUp";
import { formatBytes, formatRelativeTime } from "../format";
import { isPausedJob, jobStatusLabel, listActiveAccounts, statusDotClass } from "../jobGroups";
import type {
  BootstrapPayload,
  JobStatus,
  LiveBrowserSession,
  PlatformDefinition,
  PublishAttempt,
  PublishJob,
  YouTubeVisibility,
} from "../types";
import { isWallTime, wallTimeOf } from "../zonedTime";
import { AttemptHistory, isSafeEvidenceName, type History } from "./AttemptHistory";
import { closeQuestion, ConfirmQuestion } from "./ConfirmQuestion";
import { Dialog } from "./Dialog";
import { Field } from "./Field";
import { HeldPostsActions } from "./HeldPostsNotice";
import { PlatformIcon } from "./PlatformIcon";
import { PlatformBadge } from "./PlatformPill";
import { StatusChip } from "./StatusChip";
import type { NotifyFn } from "./ToastStack";
import { cutForX, X_LIMIT, XCutNote } from "./XLimitNote";
import { YouTubeActions } from "./YouTubeActions";

/**
 * Set while the open post has unsaved edits. Calling it asks whether to discard them, and `proceed` runs
 * after a yes.
 */
export type LeaveGuard = MutableRefObject<((proceed: () => void) => void) | null>;

interface Props {
  job: PublishJob | null;
  data: BootstrapPayload | null;
  platformDef?: PlatformDefinition;
  siblingJobs?: PublishJob[];
  platforms?: PlatformDefinition[];
  onSwitchJob?: (job: PublishJob) => void;
  onClose: () => void;
  onOpenLiveBrowser?: (session: LiveBrowserSession) => void;
  onNotify?: NotifyFn;
  onUpdated: () => Promise<void>;
  /** Lets the page around it ask before it takes the post away, such as on Back. */
  leaveRef?: LeaveGuard;
}

const JOB_STATUS_OPTIONS: JobStatus[] = [
  "queued",
  "draft",
  "scheduled",
  "published",
  "needs_human_action",
  "needs_login",
  "failed",
  "cancelled",
];

/** Says what happens to the post itself, because deleting it here removes only what Vespera knows about it. */
function describeDelete(job: PublishJob, platformName: string): string {
  if (job.status === "published") return "It only disappears from Vespera. What is public stays online.";
  if (job.status === "scheduled") {
    return `It only disappears from Vespera. ${platformName} already has it and still publishes it.`;
  }
  const ending = job.payload.repeatIntervalDays ? "This cannot be undone and also ends its repeats." : "This cannot be undone.";
  return mayBePublic(job)
    ? `${ending} If it is public already, it stays online.`
    : `Vespera will not publish it. ${ending}`;
}

/** Says why a post should not simply go out again. */
function describeAgain(job: PublishJob, platformName: string): string {
  if (job.status === "published") return "It is public already, so it goes out twice.";
  if (job.status === "scheduled") return `${platformName} already has it and publishes it, so it goes out twice.`;
  return `It may be public already. Check that it is not on ${platformName} yet, or it goes out twice.`;
}

/** A list from the post. An edit through the API can leave plain text there, which must not break the drawer. */
const joined = (value: unknown, separator: string) => (Array.isArray(value) ? value.join(separator) : typeof value === "string" ? value : "");

/** The fields someone can edit, as they stand on the post. */
function formOf(job: PublishJob, timeZone?: string) {
  const { payload } = job;
  const copy =
    job.platform === "youtube"
      ? payload.description ?? payload.caption ?? payload.postText
      : job.platform === "x"
        ? payload.postText ?? payload.caption ?? payload.description
        : payload.caption ?? payload.description ?? payload.postText;
  const when = wallTimeOf(job.publishAt, timeZone);
  return {
    title: payload.title ?? job.title,
    copy: copy ?? "",
    hashtags: joined(payload.hashtags, " "),
    tags: joined(payload.tags, ", "),
    category: payload.category ?? "",
    videoLanguage: payload.videoLanguage ?? "",
    visibility: payload.visibility ?? ("public" as YouTubeVisibility),
    subreddit: payload.subreddit ?? "",
    status: job.status,
    date: when.date || job.targetDate,
    time: when.time,
    publishNowIfPastSlot: job.publishNowIfPastSlot,
    aiDisclosure: payload.aiDisclosure ?? true,
  };
}

type PostForm = ReturnType<typeof formOf>;

/** Changes when a new video would replace another one than before, or none at all. */
const videoOf = (job: PublishJob) => [job.status, job.remoteId, job.payload.remoteDeletedAt].join();

/** Takes what changed elsewhere and keeps what someone is typing here. */
function mergeForm(typed: PostForm, before: PostForm, next: PostForm): PostForm {
  const keys = Object.keys(next) as Array<keyof PostForm>;
  const kept = Object.fromEntries(keys.filter(key => typed[key] !== before[key]).map(key => [key, typed[key]]));
  // A status was picked for what the post was then.
  return { ...next, ...kept, ...(before.status !== next.status && { status: next.status }) };
}

export function JobInspectorDrawer(props: Props) {
  const ownGuard = useRef<((proceed: () => void) => void) | null>(null);
  const leaveRef = props.leaveRef ?? ownGuard;
  const { job, onClose } = props;
  if (!job) return null;

  const leave = (proceed: () => void) => (leaveRef.current ? leaveRef.current(proceed) : proceed());

  return (
    <Dialog label={`Inspect ${job.title}`} placement="right" onClose={() => leave(onClose)}>
      {/* A new post starts with nothing left over from the one before. */}
      <PostEditor key={job.id} {...props} job={job} leaveRef={leaveRef} leave={leave} />
    </Dialog>
  );
}

type Question = "delete" | "publish" | "save";

function PostEditor({
  job,
  data,
  platformDef,
  siblingJobs,
  platforms,
  onSwitchJob,
  onClose,
  onOpenLiveBrowser,
  onNotify,
  onUpdated,
  leaveRef,
  leave,
}: Props & { job: PublishJob; leaveRef: LeaveGuard; leave: (proceed: () => void) => void }) {
  const channel = data?.channels.find(c => c.id === job.channelId);
  const timeZone = channel?.timezone;
  const [saved, setSaved] = useState(() => ({ at: job.updatedAt, form: formOf(job, timeZone), video: videoOf(job) }));
  const [form, setForm] = useState(saved.form);
  const [history, setHistory] = useState<History>("loading");
  const [historyTry, setHistoryTry] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [lightboxShot, setLightboxShot] = useState<string | null>(null);
  const [showRawError, setShowRawError] = useState(false);
  const [replaceFile, setReplaceFile] = useState<File | null>(null);
  const [uploaded, setUploaded] = useState<number | null>(null);
  const [question, setQuestion] = useState<{ about: Question; updatedAt: string; askedAt: number } | null>(null);
  const [discard, setDiscard] = useState<{ proceed: () => void; askedAt: number } | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);

  // Every refresh of the page brings a new copy.
  if (saved.at !== job.updatedAt) {
    const next = formOf(job, timeZone);
    setSaved({ at: job.updatedAt, form: next, video: videoOf(job) });
    setForm(mergeForm(form, saved.form, next));
    // The chosen file was meant for the video that was there then.
    if (saved.video !== videoOf(job)) setReplaceFile(null);
  }

  const textChanged = JSON.stringify(form) !== JSON.stringify(saved.form);
  const dirty = replaceFile !== null || textChanged;
  const platformName = platformDef?.name ?? job.platform.toUpperCase();
  // An answer counts only as long as the post stays the same.
  const asked = question?.updatedAt === job.updatedAt ? question : null;
  const deleteHint = describeDelete(job, platformName);
  usePauseAfterChange(asked ? `${asked.askedAt} ${deleteHint}` : "");
  usePauseAfterChange(discard ? String(discard.askedAt) : "");
  const paused = data ? isPausedJob(job, listActiveAccounts(data.channels)) : false;
  const followUp = job.payload.followUpComment?.trim();
  const commentPostedByInstagram = data
    ? instagramPostsComment(data, job.channelId, channel?.connections.find(c => c.platform === job.platform))
    : false;

  useLayoutEffect(() => {
    leaveRef.current = dirty ? proceed => setDiscard({ proceed, askedAt: performance.now() }) : null;
    return () => {
      leaveRef.current = null;
    };
  }, [dirty, leaveRef]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    api
      .getFresh<{ attempts?: PublishAttempt[] }>(`/api/jobs/${job.id}`)
      .then(res => current && setHistory(res.attempts ?? []))
      .catch(() => current && setHistory("failed"));
    return () => {
      current = false;
    };
  }, [job.id, job.updatedAt, historyTry]);

  function edit(patch: Partial<typeof form>) {
    setForm(prev => ({ ...prev, ...patch }));
    setFeedback(current => (current?.ok ? null : current));
  }

  /** What came of an action. If someone moved on to another post meanwhile, a toast says it. */
  function report(ok: boolean, text: string) {
    if (mounted.current) setFeedback({ ok, text });
    else onNotify?.(ok ? "success" : "error", text);
  }

  const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

  async function copyFollowUp(text: string) {
    if (await copyTextSafely(text)) onNotify?.("success", "Follow-up comment copied.");
    else onNotify?.("error", "Copying failed. Select the text and copy it.");
  }

  async function handleSave(publishAgain = false) {
    const moved = form.date !== saved.form.date || form.time !== saved.form.time;
    if (moved && !isWallTime(form)) {
      setFeedback({ ok: false, text: "Choose a date and a time before saving." });
      return;
    }
    const wasOut = job.status === "published" || job.status === "scheduled" || mayBePublic(job);
    if (form.status === "queued" && wasOut && !publishAgain) {
      ask("save");
      return;
    }
    setBusy("save");
    setFeedback(null);
    try {
      const hashtags = form.hashtags
        .split(/[\s,]+/)
        .map(t => t.trim())
        .filter(Boolean);
      const tags = form.tags
        .split(",")
        .map(t => t.trim())
        .filter(Boolean);
      const copyPatch =
        job.platform === "youtube"
          ? { description: form.copy }
          : job.platform === "x"
            ? { postText: cutForX(form.copy).kept }
            : { caption: form.copy };
      const { notice } = await api.patch<{ notice?: string }>(`/api/jobs/${job.id}`, {
        title: form.title,
        // The calendar reads the date and the scheduler the time, so both come from the same two fields.
        ...(isWallTime(form) && { targetDate: form.date }),
        ...(moved && { publishAt: buildChannelZonedIso(form.date, form.time, timeZone) }),
        publishNowIfPastSlot: form.publishNowIfPastSlot,
        // Only a status that someone picked. The one that was there before could put a post back in the
        // queue that has gone out in the meantime.
        ...(form.status !== job.status && { status: form.status, expectedStatus: job.status }),
        ...(publishAgain && { publishAgain }),
        ...(form.status !== job.status &&
          (form.status === "queued" || form.status === "published") && { lastError: null, nextRetryAt: null }),
        payload: {
          title: form.title,
          ...copyPatch,
          hashtags,
          // An empty string clears a field; a missing one would keep what the post has.
          ...(job.platform === "youtube" && {
            tags,
            category: form.category.trim(),
            videoLanguage: form.videoLanguage.trim(),
            visibility: form.visibility,
          }),
          ...(hasSubreddit && { subreddit: form.subreddit.trim() }),
          aiDisclosure: form.aiDisclosure,
        },
      });
      // From here on this is what the post has, so the refresh may replace it.
      setSaved(current => ({ ...current, form }));
      await onUpdated();
      report(!notice, notice ?? "Saved changes to job.");
    } catch (err) {
      report(false, messageOf(err));
      await onUpdated();
    } finally {
      setBusy(null);
    }
  }

  async function handleOpenLiveBrowser() {
    setBusy("liveBrowser");
    setFeedback(null);
    try {
      const res = await api.post<{ ok: boolean; session: LiveBrowserSession }>("/api/live-browser/start", {
        channelId: job.channelId,
        platform: job.platform,
      });
      if (res.session && onOpenLiveBrowser) {
        onOpenLiveBrowser(res.session);
        // With unsaved edits the post stays open behind the browser.
        if (!leaveRef.current) onClose();
      }
      await onUpdated();
    } catch (err) {
      report(false, messageOf(err));
      onNotify?.("error", messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  /**
   * The server only knows the saved version, so nothing goes out while there is a newer one on screen. The
   * fields stay open during the question, so the answer comes through here too.
   */
  async function start(dryRun: boolean, publishAgain = false) {
    if (dirty) {
      const what = replaceFile ? "Upload the new video or remove it first" : "Save your changes first";
      setFeedback({ ok: false, text: `${what}. ${dryRun ? "A dry run uses" : "Vespera would publish"} the saved version.` });
      document.getElementById("inspector-save")?.focus();
      return;
    }
    if (!dryRun && !publishAgain && mayBePublic(job)) ask("publish");
    else await handleRun(dryRun, publishAgain);
  }

  async function handleRun(dryRun: boolean, publishAgain = false) {
    setBusy(dryRun ? "dryRun" : "run");
    setFeedback(null);
    try {
      const res = await api.post<{
        ok: boolean;
        result: { status: string; message: string };
        attempts?: PublishAttempt[];
      }>(`/api/jobs/${job.id}/run`, { dryRun, expectedStatus: job.status, ...(publishAgain && { publishAgain }) });
      if (res.attempts) setHistory(res.attempts);
      await onUpdated();
      const { status: outcome, message } = res.result;
      report(
        outcome === "published" || outcome === "scheduled" || outcome === "queued",
        saysMaybePublic(message) ? formatFriendlyError(message) : message,
      );
    } catch (err) {
      report(false, messageOf(err));
      await onUpdated();
    } finally {
      setBusy(null);
    }
  }

  async function handleSkipSlot() {
    setBusy("skip");
    setFeedback(null);
    try {
      const { notice } = await api.patch<{ notice?: string }>(`/api/jobs/${job.id}`, {
        status: "cancelled",
        expectedStatus: job.status,
      });
      await onUpdated();
      const text = notice ?? `Skipped ${platformName} slot for '${job.title}'.`;
      report(!notice, text);
      onNotify?.(notice ? "warning" : "info", text);
    } catch (err) {
      report(false, messageOf(err));
      await onUpdated();
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    setBusy("delete");
    try {
      await api.del(`/api/jobs/${job.id}`);
      await onUpdated();
      onClose();
    } catch (err) {
      report(false, messageOf(err));
      onNotify?.("error", messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleRemoteDelete() {
    setBusy("remoteDelete");
    setFeedback(null);
    try {
      const res = await api.post<{
        ok: boolean;
        result: { status: string; message: string };
        attempts?: PublishAttempt[];
      }>(`/api/jobs/${job.id}/delete-remote`, { confirm: true });
      if (res.attempts) setHistory(res.attempts);
      await onUpdated();
      report(res.ok, res.result.message);
      onNotify?.(res.ok ? "success" : "error", res.result.message);
    } catch (err) {
      report(false, messageOf(err));
      onNotify?.("error", messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleReplaceVideo(deleteOld: boolean) {
    if (!replaceFile) return;
    if (textChanged) {
      setFeedback({ ok: false, text: "Save your changes first. The new video would go out with the saved text." });
      return;
    }
    setBusy("replace");
    setFeedback(null);
    try {
      const media = await uploadMedia("video", replaceFile, { onProgress: setUploaded });
      const res = await api.post<{
        ok: boolean;
        result: { status: string; message: string; newRemoteUrl?: string };
      }>(`/api/jobs/${job.id}/replace-video`, {
        videoPath: media.path,
        videoSha256: media.sha256,
        videoBytes: media.bytes,
        deleteOld,
      });
      setReplaceFile(null);
      await onUpdated();
      report(res.ok, res.result.message);
      onNotify?.(res.ok ? "success" : "error", res.result.message);
    } catch (err) {
      report(false, messageOf(err));
      onNotify?.("error", messageOf(err));
    } finally {
      setUploaded(null);
      setBusy(null);
    }
  }

  function ask(about: Question) {
    setQuestion({ about, updatedAt: job.updatedAt, askedAt: performance.now() });
  }

  const focusBody = () => bodyRef.current?.focus();
  const closeAsked = (about: Question) => closeQuestion(() => setQuestion(null), `inspector-${about}`, focusBody);
  const keepEditing = () => closeQuestion(() => setDiscard(null), "inspector-close", focusBody);

  function discardEdits() {
    if (!discard) return;
    leaveRef.current = null;
    setDiscard(null);
    setForm(saved.form);
    setReplaceFile(null);
    discard.proceed();
  }

  const hasSubreddit = job.platform === "reddit" || Boolean(platformDef?.supportsSubreddit);
  const textInput = "vsp-input vsp-field";

  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <PlatformBadge platformId={job.platform} platform={platformDef} size="md" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-semibold">{job.handle}</span>
              <StatusChip status={job.status} paused={paused} />
              {job.platform === "youtube" && job.payload.visibility && job.payload.visibility !== "public" && (
                <span className="rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-xs font-semibold capitalize text-[var(--text-warning)]">
                  {job.payload.visibility}
                </span>
              )}
            </div>
            <p className="truncate text-xs tabular-nums text-[var(--text-muted)]">
              {channel?.name ?? job.channelId} · {job.episode} ·{" "}
              {job.videoBytes ? formatBytes(job.videoBytes) : job.videoPath ? "Video on the server" : "No video"}
            </p>
          </div>
        </div>
        <button type="button" id="inspector-close" onClick={() => leave(onClose)} aria-label="Close inspector" className="vsp-icon-button -mr-2">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {siblingJobs && siblingJobs.length > 1 && onSwitchJob && (
        <div
          role="group"
          aria-label="Platforms of this video"
          className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-5 py-2"
        >
          {siblingJobs.map(sib => {
            const pDef = platforms?.find(p => p.id === sib.platform);
            const isCurrent = sib.id === job.id;
            const name = `${pDef?.name ?? sib.platform} (${sib.handle}) · ${jobStatusLabel(sib.status)}`;
            return (
              <button
                key={sib.id}
                type="button"
                aria-current={isCurrent || undefined}
                onClick={() => !isCurrent && leave(() => onSwitchJob(sib))}
                title={name}
                className={`vsp-transition vsp-tap inline-flex min-h-7 items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-medium ${
                  isCurrent
                    ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-semibold"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                }`}
              >
                <PlatformIcon platformId={sib.platform} platform={pDef} size="xs" />
                <span>{pDef?.shortCode ?? sib.platform.toUpperCase()}</span>
                <span className={`h-1.5 w-1.5 rounded-full ${statusDotClass(sib.status)}`} aria-hidden="true" />
                <span className="sr-only">{jobStatusLabel(sib.status)}</span>
              </button>
            );
          })}
        </div>
      )}

      <div ref={bodyRef} tabIndex={-1} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 outline-none">
        {job.videoPath ? (
          <div className="h-[300px] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-black">
            <video
              controls
              preload="metadata"
              poster={job.coverPath ? `/api/media/thumb/${job.id}?w=480` : undefined}
              src={`/api/media/video/${job.id}`}
              className="h-full w-full object-contain"
            />
          </div>
        ) : job.coverPath ? (
          <img
            src={`/api/media/thumb/${job.id}?w=480`}
            alt={`Cover of ${job.title}`}
            className="mx-auto h-[240px] rounded-xl border border-[var(--border-subtle)] object-contain"
          />
        ) : null}

        {job.remoteUrl && (
          <a
            href={job.remoteUrl}
            target="_blank"
            rel="noreferrer"
            className="vsp-tap flex items-center justify-between rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-[var(--text-success)] hover:bg-emerald-500/15"
          >
            <span className="truncate tabular-nums">{job.remoteUrl}</span>
            <ExternalLink className="h-3.5 w-3.5 shrink-0 ml-2" aria-hidden="true" />
          </a>
        )}

        {paused && (
          <p className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs text-[var(--text-secondary)]">
            <strong className="font-semibold text-[var(--text-primary)]">Paused.</strong> This account is switched off,
            so the post does not go out. Turn it on under Channels.
          </p>
        )}

        {job.status === "held" && data && (
          <div className="flex items-start gap-2.5 rounded-xl border border-[var(--status-violet)]/40 bg-[var(--status-violet)]/8 p-3.5 text-[13px]">
            <CirclePause className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-violet)]" aria-hidden="true" />
            <HeldPostsActions
              jobs={[job]}
              data={data}
              releaseNote={dirty ? "Save your changes below first, or they are lost." : undefined}
              onNotify={(tone, text) => onNotify?.(tone, text)}
              onRefresh={onUpdated}
              onFocusLost={focusBody}
            >
              <p className="leading-relaxed text-[var(--text-secondary)]">
                <strong className="font-semibold text-[var(--text-primary)]">This post is on hold.</strong> It was due
                while Vespera or its account was off, so it did not go out by itself. Check that it is not public yet,
                then release or cancel it.
              </p>
            </HeldPostsActions>
          </div>
        )}

        {job.nextRetryAt && job.status === "queued" && Date.parse(job.nextRetryAt) > Date.now() && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-3 py-2 text-xs text-[var(--text-info)]">
            <span>
              <strong>Auto-retry scheduled</strong> ({formatRelativeTime(job.nextRetryAt)} · attempt {job.attemptsCount}/3)
            </span>
            <button type="button" disabled={busy !== null} onClick={() => void start(false)} className="vsp-button">
              Retry Now
            </button>
          </div>
        )}

        {job.lastError && (() => {
          const diagnosis = diagnoseJobError(job);
          const liveSiblings = (siblingJobs ?? []).filter(s => s.id !== job.id && s.status === "published");
          const latestShot =
            (Array.isArray(history) ? history.find(a => isSafeEvidenceName(a.screenshotFile))?.screenshotFile : undefined) ??
            [...(job.evidencePaths ?? [])].reverse().find(p => isSafeEvidenceName(p));
          return (
            <div className="space-y-3 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3.5 text-xs text-[var(--text-secondary)]">
              {liveSiblings.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 font-medium text-[var(--text-success)]">
                  <span>
                    Live on {liveSiblings.map(s => platforms?.find(p => p.id === s.platform)?.name ?? s.platform).join(", ")}
                  </span>
                  <span>· Only {platformName} needs attention</span>
                </div>
              )}
              <div className="flex items-start gap-2.5">
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-[var(--text-danger)]" aria-hidden="true" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="text-[13px] font-semibold text-[var(--text-danger)]">
                    {diagnosis?.headline ?? formatFriendlyError(job.lastError)}
                  </div>
                  {diagnosis?.detail && <p className="leading-relaxed">{diagnosis.detail}</p>}
                  {diagnosis && diagnosis.nextSteps.length > 0 && job.status !== "held" && (
                    <ol className="list-decimal space-y-1 pl-4">
                      {diagnosis.nextSteps.map((step, idx) => (
                        <li key={idx}>{step}</li>
                      ))}
                    </ol>
                  )}
                </div>
              </div>

              {latestShot && (
                <button
                  type="button"
                  onClick={() => setLightboxShot(`/api/evidence/${latestShot}`)}
                  className="group block w-full overflow-hidden rounded-lg border border-rose-500/25 text-left"
                >
                  <img
                    src={`/api/evidence/${latestShot}`}
                    alt={`Latest ${platformName} failure screenshot`}
                    className="h-36 w-full object-cover object-top"
                  />
                  <span className="flex items-center justify-between gap-2 bg-black/75 px-2.5 py-1.5 text-white">
                    <span className="truncate">Latest browser capture ({latestShot})</span>
                    <span className="shrink-0 font-semibold group-hover:underline">Expand</span>
                  </span>
                </button>
              )}

              {job.status !== "held" && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  {(diagnosis?.suggestRetry ?? true) && (
                    <button type="button" disabled={busy !== null} onClick={() => void start(false)} className="vsp-button-primary">
                      <RefreshCw className={`h-3.5 w-3.5 ${busy === "run" ? "animate-spin" : ""}`} aria-hidden="true" />
                      {busy === "run" ? `Retrying ${platformName}...` : `Retry ${platformName} Now`}
                    </button>
                  )}
                  {onOpenLiveBrowser && (job.status === "failed" || job.status === "needs_human_action" || job.status === "needs_login") && (
                    <button type="button" disabled={busy !== null} onClick={() => void handleOpenLiveBrowser()} className="vsp-button">
                      <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                      {busy === "liveBrowser" ? "Starting Live Browser..." : `Open ${platformName} in Live Browser`}
                    </button>
                  )}
                  {job.status !== "cancelled" && (
                    <button type="button" disabled={busy !== null} onClick={() => void handleSkipSlot()} className="vsp-button text-[var(--text-danger)]">
                      {busy === "skip" ? "Skipping..." : `Skip ${platformName} Slot`}
                    </button>
                  )}
                </div>
              )}

              <div className="border-t border-rose-500/20 pt-2">
                <button
                  type="button"
                  onClick={() => setShowRawError(v => !v)}
                  aria-expanded={showRawError}
                  className="vsp-tap inline-flex min-h-7 items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {showRawError ? <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />}
                  Technical details
                </button>
                {showRawError && (
                  <pre className="mt-1.5 max-h-32 overflow-auto rounded bg-[var(--bg-canvas)] p-2 text-xs whitespace-pre-wrap">
                    {job.lastError}
                  </pre>
                )}
              </div>
            </div>
          );
        })()}

        <div role="status">
          {feedback && (
            <div
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                feedback.ok
                  ? "border-emerald-500/30 bg-emerald-500/10 text-[var(--text-success)]"
                  : "border-rose-500/30 bg-rose-500/10 text-[var(--text-danger)]"
              }`}
            >
              {feedback.ok ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <span>{feedback.text}</span>
            </div>
          )}
        </div>

        {/* The new video goes out with the saved text, so nobody types more while it uploads. */}
        <fieldset disabled={busy === "replace"} className="min-w-0 space-y-3">
          <Field label="Title / Hook">
            {control => (
              <input {...control} type="text" value={form.title} onChange={e => edit({ title: e.target.value })} className={textInput} />
            )}
          </Field>

          <div>
            <Field
              label="Caption / Description"
              aside={job.platform === "x" ? `${form.copy.length} / ${X_LIMIT}` : undefined}
            >
              {control => (
                <textarea
                  {...control}
                  rows={4}
                  value={form.copy}
                  onChange={e => edit({ copy: e.target.value })}
                  className={`${textInput} leading-relaxed`}
                />
              )}
            </Field>
            {job.platform === "x" && <XCutNote text={form.copy} />}
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <Field label="Status" className="col-span-2 sm:col-span-1">
              {control => (
                <select
                  {...control}
                  aria-label="Job status"
                  value={form.status}
                  onChange={e => edit({ status: e.target.value as JobStatus })}
                  className={textInput}
                >
                  {/* Only a release puts a held post back in the queue. */}
                  {[...new Set([job.status, ...JOB_STATUS_OPTIONS])]
                    .filter(opt => !(job.status === "held" && opt === "queued"))
                    .map(opt => (
                      <option key={opt} value={opt}>
                        {jobStatusLabel(opt)}
                      </option>
                    ))}
                </select>
              )}
            </Field>
            <Field label="Date" error={form.date ? undefined : "Enter a full date."}>
              {control => (
                <input {...control} type="date" value={form.date} onChange={e => edit({ date: e.target.value })} className={textInput} />
              )}
            </Field>
            <Field label="Time" error={form.time || !saved.form.time ? undefined : "Enter a full time."}>
              {control => (
                <input {...control} type="time" value={form.time} onChange={e => edit({ time: e.target.value })} className={textInput} />
              )}
            </Field>
          </div>
          {timeZone && <p className="-mt-1.5 text-xs text-[var(--text-muted)]">Date and time in {timeZone.replace(/_/g, " ")}.</p>}

          {job.platform === "youtube" && (
            <fieldset className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
              <legend className="sr-only">YouTube Studio metadata</legend>
              <p className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]" aria-hidden="true">
                YouTube Studio metadata
              </p>
              <Field label="Tags (comma-separated)">
                {control => (
                  <input
                    {...control}
                    type="text"
                    placeholder="coding, docker, shorts"
                    value={form.tags}
                    onChange={e => edit({ tags: e.target.value })}
                    className={textInput}
                  />
                )}
              </Field>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <Field label="Category">
                  {control => (
                    <input
                      {...control}
                      type="text"
                      placeholder="Science & Technology"
                      value={form.category}
                      onChange={e => edit({ category: e.target.value })}
                      className={textInput}
                    />
                  )}
                </Field>
                <Field label="Video Language">
                  {control => (
                    <input
                      {...control}
                      type="text"
                      placeholder="English"
                      value={form.videoLanguage}
                      onChange={e => edit({ videoLanguage: e.target.value })}
                      className={textInput}
                    />
                  )}
                </Field>
                <Field label="Visibility">
                  {control => (
                    <select
                      {...control}
                      aria-label="YouTube visibility"
                      value={form.visibility}
                      onChange={e => edit({ visibility: e.target.value as YouTubeVisibility })}
                      className={textInput}
                    >
                      <option value="public">Public</option>
                      <option value="unlisted">Unlisted</option>
                      <option value="private">Private</option>
                    </select>
                  )}
                </Field>
              </div>
            </fieldset>
          )}

          <Field label="Hashtags">
            {control => (
              <input
                {...control}
                type="text"
                placeholder="#shorts #history"
                value={form.hashtags}
                onChange={e => edit({ hashtags: e.target.value })}
                className={textInput}
              />
            )}
          </Field>

          {followUp && (
            <div className="vsp-subcard space-y-1.5 rounded-lg p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold text-[var(--text-primary)]">Follow-up comment</p>
                <button type="button" onClick={() => void copyFollowUp(followUp)} className="vsp-button min-h-7 px-2.5 py-1 text-xs">
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  Copy
                </button>
              </div>
              <p className="whitespace-pre-wrap break-words text-[13px] text-[var(--text-primary)]">{followUp}</p>
              <p className="text-[var(--text-muted)]">
                {commentPostedByInstagram
                  ? "Instagram posts it as the first comment, together with the post."
                  : "Vespera does not post this. Copy it and post it yourself."}
              </p>
            </div>
          )}

          {hasSubreddit && (
            <Field label="Subreddit">
              {control => (
                <input
                  {...control}
                  type="text"
                  placeholder="r/videos"
                  value={form.subreddit}
                  onChange={e => edit({ subreddit: e.target.value })}
                  className={textInput}
                />
              )}
            </Field>
          )}

          <label className="vsp-check">
            <input
              type="checkbox"
              checked={form.publishNowIfPastSlot}
              onChange={e => edit({ publishNowIfPastSlot: e.target.checked })}
            />
            Publish immediately if scheduled slot has passed
          </label>

          <label className="vsp-check">
            <input type="checkbox" checked={form.aiDisclosure} onChange={e => edit({ aiDisclosure: e.target.checked })} />
            Mark Altered / AI-Generated Content disclosure where supported
          </label>
        </fieldset>

        <YouTubeActions
          job={job}
          busy={busy !== null}
          file={replaceFile}
          onPickFile={setReplaceFile}
          uploaded={uploaded}
          running={busy === "replace" || busy === "remoteDelete" ? busy : null}
          onReplace={handleReplaceVideo}
          onDelete={handleRemoteDelete}
          onFocusLost={focusBody}
        />

        <AttemptHistory
          history={history}
          onRetry={() => {
            setHistory("loading");
            setHistoryTry(n => n + 1);
          }}
          onShowEvidence={setLightboxShot}
        />
      </div>

      {discard ? (
        <div className="border-t border-[var(--border-subtle)] px-5 py-3.5">
          <ConfirmQuestion
            key={discard.askedAt}
            title="Discard your changes?"
            confirmLabel="Discard changes"
            keepLabel="Keep editing"
            keepFirst
            isDanger
            busy={false}
            askedAt={discard.askedAt}
            onConfirm={discardEdits}
            onKeep={keepEditing}
          >
            What you changed on this post is not saved yet.
          </ConfirmQuestion>
        </div>
      ) : asked?.about === "delete" ? (
        <div className="border-t border-[var(--border-subtle)] px-5 py-3.5">
          <ConfirmQuestion
            key={asked.askedAt}
            title="Delete this post?"
            confirmLabel={busy === "delete" ? "Deleting..." : "Delete post"}
            keepLabel="Keep post"
            keepFirst
            isDanger
            busy={busy !== null}
            askedAt={asked.askedAt}
            onConfirm={() => void handleDelete().then(() => closeAsked("delete"))}
            onKeep={() => closeAsked("delete")}
          >
            {deleteHint}
          </ConfirmQuestion>
        </div>
      ) : asked?.about === "publish" ? (
        <div className="border-t border-[var(--border-subtle)] px-5 py-3.5">
          <ConfirmQuestion
            key={asked.askedAt}
            title="Publish this post again?"
            confirmLabel={busy === "run" ? "Publishing..." : "Publish again"}
            keepLabel="Do not publish"
            busy={busy !== null}
            askedAt={asked.askedAt}
            onConfirm={() => void start(false, true).then(() => closeAsked("publish"))}
            onKeep={() => closeAsked("publish")}
          >
            {describeAgain(job, platformName)}
          </ConfirmQuestion>
        </div>
      ) : asked?.about === "save" ? (
        <div className="border-t border-[var(--border-subtle)] px-5 py-3.5">
          <ConfirmQuestion
            key={asked.askedAt}
            title="Put this post back in the queue?"
            confirmLabel={busy === "save" ? "Saving..." : "Put in queue"}
            keepLabel="Do not publish"
            keepFirst
            busy={busy !== null}
            askedAt={asked.askedAt}
            onConfirm={() => void handleSave(true).then(() => closeAsked("save"))}
            onKeep={() => closeAsked("save")}
          >
            {describeAgain(job, platformName)}
          </ConfirmQuestion>
        </div>
      ) : null}
      <div
        hidden={asked !== null || discard !== null}
        className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-5 py-3"
      >
        <div className="flex items-center gap-2">
          <button type="button" id="inspector-save" disabled={busy !== null} onClick={() => void handleSave()} className="vsp-button">
            {busy === "save" ? "Saving..." : "Save"}
          </button>
          <button type="button" disabled={busy !== null} onClick={() => void start(true)} className="vsp-button">
            <RefreshCw className={`h-3 w-3 ${busy === "dryRun" ? "animate-spin" : ""}`} aria-hidden="true" />
            Dry-Run
          </button>
          <button
            type="button"
            id="inspector-delete"
            disabled={busy !== null}
            onClick={() => ask("delete")}
            aria-label="Delete post"
            className="vsp-icon-button border border-rose-500/30 text-[var(--text-danger)] disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
        {/* A post that is out or on its way would go out a second time. Whoever wants that sets it back to queued first. */}
        {job.status !== "held" && job.status !== "scheduled" && job.status !== "published" && !job.uploadingSince && (
          <button
            type="button"
            id="inspector-publish"
            disabled={busy !== null}
            onClick={() => void start(false)}
            className="vsp-button-primary ml-auto"
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
            {busy === "run" ? "Running..." : "Publish / Schedule"}
          </button>
        )}
      </div>

      {lightboxShot && (
        <Dialog label="Execution evidence screenshot" placement="full" onClose={() => setLightboxShot(null)}>
          <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
            <button type="button" data-autofocus onClick={() => setLightboxShot(null)} className="vsp-button self-end">
              Close screenshot
            </button>
            <img src={lightboxShot} alt="Execution evidence screenshot" className="min-h-0 w-full flex-1 object-contain" />
          </div>
        </Dialog>
      )}
    </>
  );
}

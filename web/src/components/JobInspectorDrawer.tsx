import { CheckCircle2, ChevronDown, ChevronRight, CirclePause, ExternalLink, Monitor, Play, RefreshCw, ShieldAlert, Trash2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  diagnoseJobError,
  formatBytesCompact,
  formatFriendlyError,
  formatRelativeTime,
  mayBePublic,
  saysMaybePublic,
  statusColorClasses,
} from "../api";
import { usePauseAfterChange } from "../doubleClick";
import { jobStatusLabel, statusDotClass } from "../jobGroups";
import type {
  BootstrapPayload,
  JobStatus,
  LiveBrowserSession,
  PlatformDefinition,
  PublishAttempt,
  PublishJob,
  YouTubeVisibility,
} from "../types";
import { closeQuestion, ConfirmQuestion } from "./ConfirmQuestion";
import { HeldPostsActions } from "./HeldPostsNotice";
import { PlatformIcon } from "./PlatformIcon";
import { PlatformBadge } from "./PlatformPill";
import type { NotifyFn } from "./ToastStack";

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

function isSafeEvidenceName(name?: string): name is string {
  return Boolean(name && /^[a-zA-Z0-9._-]+$/.test(name));
}

export function JobInspectorDrawer({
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
}: Props) {
  const [attempts, setAttempts] = useState<PublishAttempt[]>([]);
  const [title, setTitle] = useState("");
  const [copy, setCopy] = useState("");
  const [hashtags, setHashtags] = useState("");
  const [tags, setTags] = useState("");
  const [category, setCategory] = useState("");
  const [videoLanguage, setVideoLanguage] = useState("");
  const [visibility, setVisibility] = useState<YouTubeVisibility>("public");
  const [subreddit, setSubreddit] = useState("");
  const [status, setStatus] = useState<JobStatus>("queued");
  const [targetDate, setTargetDate] = useState("");
  const [publishAt, setPublishAt] = useState("");
  const [publishNowIfPastSlot, setPublishNowIfPastSlot] = useState(true);
  const [aiDisclosure, setAiDisclosure] = useState(true);
  const [hasUnsavedEdits, setHasUnsavedEdits] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [lightboxShot, setLightboxShot] = useState<string | null>(null);
  const [showRawError, setShowRawError] = useState(false);
  const [replaceFile, setReplaceFile] = useState<File | null>(null);
  const [replaceDeleteOld, setReplaceDeleteOld] = useState(true);
  const [confirmRemoteDelete, setConfirmRemoteDelete] = useState(false);
  const [question, setQuestion] = useState<{
    about: "delete" | "publish" | "save";
    jobId: string;
    updatedAt: string;
    askedAt: number;
  } | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const platformName = platformDef?.name ?? job?.platform.toUpperCase() ?? "";
  // An answer counts only for the post it was asked for, and only as long as that post stays the same.
  const asked = question?.jobId === job?.id && question?.updatedAt === job?.updatedAt ? question : null;
  const deleteHint = job ? describeDelete(job, platformName) : "";
  usePauseAfterChange(asked ? `${asked.askedAt} ${deleteHint}` : "");

  useEffect(() => {
    if (!job) return;
    setTitle(job.payload.title ?? job.title);
    const initialCopy =
      job.platform === "youtube"
        ? job.payload.description ?? job.payload.caption ?? job.payload.postText ?? ""
        : job.platform === "x"
          ? job.payload.postText ?? job.payload.caption ?? job.payload.description ?? ""
          : job.payload.caption ?? job.payload.description ?? job.payload.postText ?? "";
    setCopy(initialCopy);
    setHashtags((job.payload.hashtags ?? []).join(" "));
    setTags((job.payload.tags ?? []).join(", "));
    setCategory(job.payload.category ?? "");
    setVideoLanguage(job.payload.videoLanguage ?? "");
    setVisibility(job.payload.visibility ?? "public");
    setSubreddit(job.payload.subreddit ?? "");
    setStatus(job.status);
    setTargetDate(job.targetDate);
    setPublishAt(job.publishAt);
    setPublishNowIfPastSlot(job.publishNowIfPastSlot);
    setAiDisclosure(job.payload.aiDisclosure ?? true);
    setHasUnsavedEdits(false);
    setReplaceFile(null);
    setReplaceDeleteOld(true);
    setConfirmRemoteDelete(false);

    api
      .get<{ ok: boolean; attempts: PublishAttempt[] }>(`/api/jobs/${job.id}`)
      .then(res => setAttempts(res.attempts ?? []))
      .catch(() => setAttempts([]));
    // Every refresh of the page brings a new copy. Only a post that really changed may replace what
    // someone is typing.
  }, [job?.id, job?.updatedAt]);

  // Saving or running a post changes it, so what came of that stays until another post is opened.
  useEffect(() => setFeedback(null), [job?.id]);

  useEffect(() => {
    if (!job) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [job, onClose]);

  if (!job) return null;

  async function handleSave(publishAgain = false) {
    if (!job) return;
    const wasOut = job.status === "published" || job.status === "scheduled" || mayBePublic(job);
    if (status === "queued" && wasOut && !publishAgain) {
      ask("save");
      return;
    }
    setBusy("save");
    setFeedback(null);
    try {
      const parsedHashtags = hashtags
        .split(/[\s,]+/)
        .map(t => t.trim())
        .filter(Boolean);
      const parsedTags = tags
        .split(",")
        .map(t => t.trim())
        .filter(Boolean);
      const copyPatch =
        job.platform === "youtube"
          ? { description: copy }
          : job.platform === "x"
            ? { postText: copy.slice(0, 280) }
            : { caption: copy };
      const { notice } = await api.patch<{ notice?: string }>(`/api/jobs/${job.id}`, {
        title,
        targetDate,
        publishAt,
        publishNowIfPastSlot,
        // Only a status that someone picked. The one that was there before could put a post back in the
        // queue that has gone out in the meantime.
        ...(status !== job.status && { status, expectedStatus: job.status }),
        ...(publishAgain && { publishAgain }),
        ...(status !== job.status && (status === "queued" || status === "published") && { lastError: null, nextRetryAt: null }),
        payload: {
          title,
          ...copyPatch,
          hashtags: parsedHashtags,
          ...(job.platform === "youtube"
            ? {
                tags: parsedTags,
                category: category.trim() || undefined,
                videoLanguage: videoLanguage.trim() || undefined,
                visibility,
              }
            : {}),
          subreddit: subreddit.trim() || undefined,
          aiDisclosure,
        },
      });
      await onUpdated();
      setFeedback(notice ? { ok: false, text: notice } : { ok: true, text: "Saved changes to job." });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
      await onUpdated();
    } finally {
      setBusy(null);
    }
  }

  async function handleOpenLiveBrowser() {
    if (!job) return;
    setBusy("liveBrowser");
    setFeedback(null);
    try {
      const res = await api.post<{ ok: boolean; session: LiveBrowserSession }>("/api/live-browser/start", {
        channelId: job.channelId,
        platform: job.platform,
      });
      if (res.session && onOpenLiveBrowser) {
        onOpenLiveBrowser(res.session);
        onClose();
      }
      await onUpdated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ ok: false, text: msg });
      onNotify?.("error", msg);
    } finally {
      setBusy(null);
    }
  }

  async function handleRun(dryRun: boolean, publishAgain = false) {
    if (!job) return;
    setBusy(dryRun ? "dryRun" : "run");
    setFeedback(null);
    try {
      const res = await api.post<{
        ok: boolean;
        result: { status: string; message: string };
        attempts?: PublishAttempt[];
      }>(`/api/jobs/${job.id}/run`, { dryRun, expectedStatus: job.status, ...(publishAgain && { publishAgain }) });
      if (res.attempts) setAttempts(res.attempts);
      await onUpdated();
      const { status: outcome, message } = res.result;
      setFeedback({
        ok: outcome === "published" || outcome === "scheduled" || outcome === "queued",
        text: saysMaybePublic(message) ? formatFriendlyError(message) : message,
      });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
      await onUpdated();
    } finally {
      setBusy(null);
    }
  }

  async function handleSkipSlot() {
    if (!job) return;
    const jobId = job.id;
    const jobTitle = job.title;
    const label = platformDef?.name ?? job.platform.toUpperCase();
    setBusy("skip");
    setFeedback(null);
    try {
      const { notice } = await api.patch<{ notice?: string }>(`/api/jobs/${jobId}`, {
        status: "cancelled",
        expectedStatus: job.status,
      });
      await onUpdated();
      const text = notice ?? `Skipped ${label} slot for '${jobTitle}'.`;
      setFeedback({ ok: !notice, text });
      onNotify?.(notice ? "warning" : "info", text);
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
      await onUpdated();
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!job) return;
    setBusy("delete");
    try {
      await api.del(`/api/jobs/${job.id}`);
      await onUpdated();
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ ok: false, text: msg });
      onNotify?.("error", msg);
    } finally {
      setBusy(null);
    }
  }

  function ask(about: "delete" | "publish" | "save") {
    if (job) setQuestion({ about, jobId: job.id, updatedAt: job.updatedAt, askedAt: performance.now() });
  }

  function closeAsked(about: "delete" | "publish" | "save") {
    closeQuestion(() => setQuestion(null), `inspector-${about}`, () => dialogRef.current?.focus());
  }

  async function handleRemoteDelete() {
    if (!job) return;
    setBusy("remoteDelete");
    setFeedback(null);
    try {
      const res = await api.post<{
        ok: boolean;
        result: { status: string; message: string };
        attempts?: PublishAttempt[];
      }>(`/api/jobs/${job.id}/delete-remote`, { confirm: true });
      if (res.attempts) setAttempts(res.attempts);
      setConfirmRemoteDelete(false);
      await onUpdated();
      setFeedback({ ok: res.ok, text: res.result.message });
      onNotify?.(res.ok ? "success" : "error", res.result.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ ok: false, text: msg });
      onNotify?.("error", msg);
    } finally {
      setBusy(null);
    }
  }

  async function handleReplaceVideo() {
    if (!job || !replaceFile) return;
    setBusy("replace");
    setFeedback(null);
    try {
      const uploadUrl = `/api/media/upload?kind=video&filename=${encodeURIComponent(replaceFile.name)}`;
      const upRes = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: replaceFile,
      });
      const upData = (await upRes.json()) as {
        ok?: boolean;
        error?: string;
        path?: string;
        sha256?: string;
        bytes?: number;
      };
      if (!upRes.ok || !upData.ok || !upData.path) {
        throw new Error(upData.error ?? `Upload failed (HTTP ${upRes.status}).`);
      }

      const res = await api.post<{
        ok: boolean;
        result: { status: string; message: string; newRemoteUrl?: string };
      }>(`/api/jobs/${job.id}/replace-video`, {
        videoPath: upData.path,
        videoSha256: upData.sha256,
        videoBytes: upData.bytes,
        deleteOld: replaceDeleteOld,
      });
      setReplaceFile(null);
      await onUpdated();
      setFeedback({ ok: res.ok, text: res.result.message });
      onNotify?.(res.ok ? "success" : "error", res.result.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ ok: false, text: msg });
      onNotify?.("error", msg);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[2px]" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-label={`Inspect ${job.title}`}
        onClick={e => e.stopPropagation()}
        className="flex h-full w-full max-w-[460px] flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-2xl outline-none"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <PlatformBadge platformId={job.platform} platform={platformDef} size="md" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-semibold">{job.handle}</span>
                <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${statusColorClasses(job.status)}`}>
                  {jobStatusLabel(job.status)}
                </span>
                {job.platform === "youtube" && job.payload.visibility && job.payload.visibility !== "public" && (
                  <span className="rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-300">
                    {job.payload.visibility}
                  </span>
                )}
              </div>
              <p className="text-xs text-[var(--text-muted)] font-mono-num">
                {job.channelId} · {job.episode} · {formatBytesCompact(job.videoBytes)}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector"
            className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {siblingJobs && siblingJobs.length > 1 && onSwitchJob && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-5 py-2">
            <span className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Platforms
            </span>
            {siblingJobs.map(sib => {
              const pDef = platforms?.find(p => p.id === sib.platform);
              const isCurrent = sib.id === job.id;
              return (
                <button
                  key={sib.id}
                  type="button"
                  onClick={() => onSwitchJob(sib)}
                  title={`${pDef?.name ?? sib.platform} (${sib.handle}) · ${jobStatusLabel(sib.status)}`}
                  className={`vsp-transition inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-medium ${
                    isCurrent
                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)] font-semibold"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <PlatformIcon platformId={sib.platform} platform={pDef} size="xs" />
                  <span>{pDef?.shortCode ?? sib.platform.toUpperCase()}</span>
                  <span className={`h-1.5 w-1.5 rounded-full ${statusDotClass(sib.status)}`} />
                </button>
              );
            })}
          </div>
        )}

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {job.videoPath ? (
            <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-black">
              <video
                key={job.id}
                controls
                preload="metadata"
                poster={job.coverPath ? `/api/media/thumb/${job.id}` : undefined}
                src={`/api/media/video/${job.id}`}
                className="mx-auto max-h-[300px] w-full object-contain"
              />
            </div>
          ) : job.coverPath ? (
            <img
              src={`/api/media/thumb/${job.id}`}
              alt={job.title}
              className="mx-auto max-h-[240px] rounded-xl border border-[var(--border-subtle)] object-cover"
            />
          ) : null}

          {job.remoteUrl && (
            <a
              href={job.remoteUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-between rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-400 hover:bg-emerald-500/15"
            >
              <span className="truncate tabular-nums">{job.remoteUrl}</span>
              <ExternalLink className="h-3.5 w-3.5 shrink-0 ml-2" />
            </a>
          )}

          {job.status === "held" && data && (
            <div className="flex items-start gap-2.5 rounded-xl border border-[var(--status-violet)]/40 bg-[var(--status-violet)]/8 p-3.5 text-[13px]">
              <CirclePause className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-violet)]" aria-hidden="true" />
              <HeldPostsActions
                key={job.id}
                jobs={[job]}
                data={data}
                releaseNote={hasUnsavedEdits ? "Save your changes below first, or they are lost." : undefined}
                onNotify={(tone, text) => onNotify?.(tone, text)}
                onRefresh={onUpdated}
                onFocusLost={() => dialogRef.current?.focus()}
              >
                <p className="leading-relaxed text-[var(--text-secondary)]">
                  <strong className="font-semibold text-[var(--text-primary)]">This post is on hold.</strong> It was
                  overdue when Vespera came back, so it did not go out by itself. Check that it is not public yet, then
                  release or cancel it.
                </p>
              </HeldPostsActions>
            </div>
          )}

          {job.nextRetryAt && job.status === "queued" && Date.parse(job.nextRetryAt) > Date.now() && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-3 py-2 text-xs text-indigo-200">
              <span>
                <strong>Auto-retry scheduled</strong> ({formatRelativeTime(job.nextRetryAt)} · attempt {job.attemptsCount}/3)
              </span>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void handleRun(false)}
                className="rounded-lg bg-indigo-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
              >
                Retry Now
              </button>
            </div>
          )}

          {job.lastError && (() => {
            const diagnosis = diagnoseJobError(job);
            const liveSiblings = (siblingJobs ?? []).filter(s => s.id !== job.id && s.status === "published");
            const latestShot =
              attempts.find(a => isSafeEvidenceName(a.screenshotFile))?.screenshotFile ??
              [...(job.evidencePaths ?? [])].reverse().find(p => isSafeEvidenceName(p));
            const pLabel = platformDef?.name ?? job.platform.toUpperCase();
            return (
              <div className="space-y-3 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3.5 text-xs text-rose-200">
                {liveSiblings.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-medium text-emerald-300">
                    <span>
                      Live on {liveSiblings.map(s => platforms?.find(p => p.id === s.platform)?.name ?? s.platform).join(", ")}
                    </span>
                    <span className="text-emerald-200/80">· Only {pLabel} needs attention</span>
                  </div>
                )}
                <div className="flex items-start gap-2.5">
                  <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-rose-400" />
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="text-[13px] font-semibold text-rose-100">
                      {diagnosis?.headline ?? formatFriendlyError(job.lastError)}
                    </div>
                    {diagnosis?.detail && (
                      <p className="text-xs leading-relaxed text-rose-200/90">{diagnosis.detail}</p>
                    )}
                    {diagnosis && diagnosis.nextSteps.length > 0 && job.status !== "held" && (
                      <ol className="list-decimal space-y-1 pl-4 text-xs text-rose-100/90">
                        {diagnosis.nextSteps.map((step, idx) => (
                          <li key={idx}>{step}</li>
                        ))}
                      </ol>
                    )}
                  </div>
                </div>

                {latestShot && (
                  <div className="overflow-hidden rounded-lg border border-rose-500/25 bg-black/50">
                    <button
                      type="button"
                      onClick={() => setLightboxShot(`/api/evidence/${latestShot}`)}
                      className="group relative block w-full text-left"
                    >
                      <img
                        src={`/api/evidence/${latestShot}`}
                        alt={`Latest ${pLabel} failure screenshot`}
                        className="max-h-36 w-full object-cover object-top"
                      />
                      <div className="flex items-center justify-between bg-black/75 px-2.5 py-1.5 text-[11px] text-rose-100">
                        <span>Latest browser capture ({latestShot})</span>
                        <span className="font-semibold text-[var(--accent-hover)] group-hover:underline">Expand →</span>
                      </div>
                    </button>
                  </div>
                )}

                {job.status !== "held" && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {(diagnosis?.suggestRetry ?? true) && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleRun(false)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-60"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${busy === "run" ? "animate-spin" : ""}`} />
                        {busy === "run" ? `Retrying ${pLabel}...` : `Retry ${pLabel} Now`}
                      </button>
                    )}
                    {onOpenLiveBrowser && (job.status === "failed" || job.status === "needs_human_action" || job.status === "needs_login") && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleOpenLiveBrowser()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
                      >
                        <Monitor className="h-3.5 w-3.5" />
                        {busy === "liveBrowser" ? "Starting Live Browser..." : `Open ${pLabel} in Live Browser`}
                      </button>
                    )}
                    {job.status !== "cancelled" && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleSkipSlot()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/35 bg-black/25 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20 disabled:opacity-60"
                      >
                        {busy === "skip" ? "Skipping..." : `Skip ${pLabel} Slot`}
                      </button>
                    )}
                  </div>
                )}

                <div className="border-t border-rose-500/20 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowRawError(v => !v)}
                    className="inline-flex items-center gap-1 text-xs text-rose-300/80 hover:text-rose-200"
                  >
                    {showRawError ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    Technical details
                  </button>
                  {showRawError && (
                    <pre className="mt-1.5 max-h-32 overflow-auto rounded bg-black/45 p-2 font-mono text-[11px] whitespace-pre-wrap text-rose-200/90">
                      {job.lastError}
                    </pre>
                  )}
                </div>
              </div>
            );
          })()}

          {feedback && (
            <div
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                feedback.ok
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-300"
              }`}
            >
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{feedback.text}</span>
            </div>
          )}

          <div
            className="space-y-3"
            onChange={() => {
              setHasUnsavedEdits(true);
              setFeedback(current => (current?.ok ? null : current));
            }}
          >
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">Title / Hook</label>
              <input
                type="text"
                value={title}
                onChange={e => setTitle(e.target.value)}
                className="vsp-input w-full rounded-lg px-3 py-2 text-sm"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">Caption / Description</label>
              <textarea
                rows={4}
                value={copy}
                onChange={e => setCopy(e.target.value)}
                className="vsp-input w-full rounded-lg px-3 py-2 text-sm leading-relaxed"
              />
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">Status</label>
                <select
                  aria-label="Job status"
                  value={status}
                  onChange={e => setStatus(e.target.value as JobStatus)}
                  className="vsp-input w-full rounded-lg px-2.5 py-2 text-xs"
                >
                  {/* Only a release puts a held post back in the queue. */}
                  {JOB_STATUS_OPTIONS.map(opt => (job.status === "held" && opt === "queued" ? "held" : opt)).map(opt => (
                    <option key={opt} value={opt}>
                      {jobStatusLabel(opt)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">Target Date</label>
                <input
                  type="date"
                  value={targetDate}
                  onChange={e => setTargetDate(e.target.value)}
                  className="vsp-input w-full rounded-lg px-2.5 py-2 text-xs font-mono-num"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">Publish Slot ISO</label>
                <input
                  type="text"
                  value={publishAt}
                  onChange={e => setPublishAt(e.target.value)}
                  className="vsp-input w-full rounded-lg px-2.5 py-2 text-xs font-mono-num"
                />
              </div>
            </div>

            {job.platform === "youtube" && (
              <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  YouTube Studio Metadata
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Tags (comma-separated)</label>
                  <input
                    type="text"
                    placeholder="coding, docker, shorts"
                    value={tags}
                    onChange={e => setTags(e.target.value)}
                    className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                  />
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Category</label>
                    <input
                      type="text"
                      placeholder="Science & Technology"
                      value={category}
                      onChange={e => setCategory(e.target.value)}
                      className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Video Language</label>
                    <input
                      type="text"
                      placeholder="English"
                      value={videoLanguage}
                      onChange={e => setVideoLanguage(e.target.value)}
                      className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Visibility</label>
                    <select
                      aria-label="YouTube visibility"
                      value={visibility}
                      onChange={e => setVisibility(e.target.value as YouTubeVisibility)}
                      className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                    >
                      <option value="public">Public</option>
                      <option value="unlisted">Unlisted</option>
                      <option value="private">Private</option>
                    </select>
                  </div>
                </div>
              </div>
            )}

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">Hashtags</label>
              <input
                type="text"
                placeholder="#shorts #history"
                value={hashtags}
                onChange={e => setHashtags(e.target.value)}
                className="vsp-input w-full rounded-lg px-3 py-2 text-xs"
              />
            </div>

            {(job.platform === "reddit" || platformDef?.supportsSubreddit) && (
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">Subreddit</label>
                <input
                  type="text"
                  placeholder="r/videos"
                  value={subreddit}
                  onChange={e => setSubreddit(e.target.value)}
                  className="vsp-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            )}

            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={publishNowIfPastSlot}
                onChange={e => setPublishNowIfPastSlot(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[var(--accent-primary)]"
              />
              Publish immediately if scheduled slot has passed
            </label>

            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={aiDisclosure}
                onChange={e => setAiDisclosure(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[var(--accent-primary)]"
              />
              Mark Altered / AI-Generated Content disclosure where supported
            </label>
          </div>

          {job.platform === "youtube" && job.payload.remoteDeletedAt && (
            <div className="vsp-subcard rounded-xl px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
              <span className="font-semibold text-[var(--text-primary)]">Deleted from YouTube</span>
              <span className="tabular-nums text-[var(--text-muted)]">
                {" · "}{job.payload.remoteDeletedAt.slice(0, 10)}
                {job.payload.deletedRemoteId ? ` (${job.payload.deletedRemoteId})` : ""}
              </span>
              {job.payload.replacedByRemoteId && (
                <div className="mt-1 text-xs text-[var(--text-muted)]">
                  Replaced by{" "}
                  <a
                    href={`https://youtu.be/${job.payload.replacedByRemoteId}`}
                    target="_blank"
                    rel="noreferrer"
                    className="font-medium text-[var(--accent-primary)] hover:underline"
                  >
                    https://youtu.be/{job.payload.replacedByRemoteId}
                  </a>
                </div>
              )}
            </div>
          )}

          {job.platform === "youtube"
            && job.remoteId
            && !job.payload.remoteDeletedAt
            && (job.status === "published" || job.status === "scheduled") && (
              <div className="vsp-subcard space-y-3 rounded-xl p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    YouTube Live Actions
                  </h4>
                  <span className="tabular-nums text-xs text-[var(--text-muted)]">{job.remoteId}</span>
                </div>

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-[var(--text-secondary)]">
                    Safe Upload-First Replace
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">
                      <Upload className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                      <span className="max-w-[180px] truncate">{replaceFile ? replaceFile.name : "Choose replacement video"}</span>
                      <input
                        type="file"
                        accept=".mp4,.mov,.webm,.m4v"
                        className="sr-only"
                        onChange={e => setReplaceFile(e.target.files?.[0] ?? null)}
                      />
                    </label>
                    <button
                      type="button"
                      disabled={busy !== null || !replaceFile}
                      onClick={handleReplaceVideo}
                      className="rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-45"
                    >
                      {busy === "replace" ? "Replacing..." : "Upload & Replace"}
                    </button>
                  </div>
                  <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={replaceDeleteOld}
                      onChange={e => setReplaceDeleteOld(e.target.checked)}
                      className="h-3.5 w-3.5 rounded accent-[var(--accent-primary)]"
                    />
                    Delete previous YouTube video after new upload succeeds
                  </label>
                </div>

                <div className="border-t border-[var(--border-subtle)] pt-2.5">
                  {!confirmRemoteDelete ? (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => setConfirmRemoteDelete(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete from YouTube
                    </button>
                  ) : (
                    <div className="space-y-2 rounded-lg border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs">
                      <p className="text-rose-200">
                        Permanently delete <span className="font-semibold tabular-nums">{job.remoteId}</span> from YouTube? This cannot be undone.
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={handleRemoteDelete}
                          className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                        >
                          {busy === "remoteDelete" ? "Deleting..." : "Confirm Delete Forever"}
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => setConfirmRemoteDelete(false)}
                          className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

          <div className="border-t border-[var(--border-subtle)] pt-3">
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Execution History ({attempts.length})
            </h4>
            {attempts.length === 0 ? (
              <p className="text-xs text-[var(--text-muted)]">No execution attempts recorded yet.</p>
            ) : (
              <div className="space-y-2">
                {attempts.map(att => (
                  <div key={att.id} className="vsp-subcard rounded-lg p-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-num font-semibold text-[var(--text-primary)]">{att.outcome}</span>
                      <span className="text-[11px] text-[var(--text-muted)] font-mono-num">
                        {att.finishedAt.slice(0, 19).replace("T", " ")}
                      </span>
                    </div>
                    <p className="mt-1 text-[var(--text-secondary)]">{att.message}</p>
                    {isSafeEvidenceName(att.screenshotFile) && (
                      <button
                        type="button"
                        onClick={() => setLightboxShot(`/api/evidence/${att.screenshotFile}`)}
                        className="mt-1.5 text-[11px] font-medium text-[var(--accent-primary)] hover:underline"
                      >
                        View screenshot evidence ({att.screenshotFile})
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {asked?.about === "delete" && (
          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5">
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
        )}
        {asked?.about === "publish" && (
          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5">
            <ConfirmQuestion
              key={asked.askedAt}
              title="Publish this post again?"
              confirmLabel={busy === "run" ? "Publishing..." : "Publish again"}
              keepLabel="Do not publish"
              busy={busy !== null}
              askedAt={asked.askedAt}
              onConfirm={() => void handleRun(false, true).then(() => closeAsked("publish"))}
              onKeep={() => closeAsked("publish")}
            >
              {describeAgain(job, platformName)}
            </ConfirmQuestion>
          </div>
        )}
        {asked?.about === "save" && (
          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5">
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
        )}
        <div
          hidden={asked !== null}
          className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5"
        >
          <div className="flex items-center gap-2">
            <button
              type="button"
              id="inspector-save"
              disabled={busy !== null}
              onClick={() => void handleSave()}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              {busy === "save" ? "Saving..." : "Save"}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => handleRun(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${busy === "dryRun" ? "animate-spin" : ""}`} />
              Dry-Run
            </button>
            <button
              type="button"
              id="inspector-delete"
              disabled={busy !== null}
              onClick={() => ask("delete")}
              aria-label="Delete post"
              className="rounded-lg border border-rose-500/30 px-2.5 py-1.5 text-xs text-rose-400 hover:bg-rose-500/10 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
          {/* A post that is out or on its way would go out a second time. Whoever wants that sets it back to queued first. */}
          {job.status !== "held" && job.status !== "scheduled" && job.status !== "published" && !job.uploadingSince && (
            <button
              type="button"
              id="inspector-publish"
              disabled={busy !== null}
              onClick={() => (mayBePublic(job) ? ask("publish") : void handleRun(false))}
              className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              {busy === "run" ? "Running..." : "Publish / Schedule"}
            </button>
          )}
        </div>
      </div>

      {lightboxShot && (
        <div
          className="fixed inset-0 z-60 flex items-center justify-center bg-black/85 p-6"
          onClick={() => setLightboxShot(null)}
        >
          <img
            src={lightboxShot}
            alt="Execution evidence screenshot"
            className="max-h-[90vh] max-w-[90vw] rounded-xl border border-[var(--border-subtle)] shadow-2xl"
          />
        </div>
      )}
    </div>
  );
}

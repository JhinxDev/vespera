import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extractYouTubeVideoId, formatFriendlyError, type EdgeStudioAdapter } from "./adapters/edge-studio.js";
import type { AdapterExecutionOptions } from "./adapters/types.js";
import type { MetaApiAdapter } from "./adapters/meta-api.js";
import type { WebhookAdapter } from "./adapters/webhook.js";
import type { YouTubeApiAdapter } from "./adapters/youtube-api.js";
import {
  announceHeldPosts,
  applyChannelSignature,
  applyPostPublishAutomations,
  dispatchWebhookEvent,
} from "./automations/engine.js";
import type { VesperaStore } from "./db.js";
import { HELD_POST_MESSAGE } from "./held-posts.js";
import { submitRedditPostViaOAuth } from "./oauth.js";
import {
  isOut,
  maybePublic,
  mayBePublic,
  reasonOf,
  saysMaybePublic,
  STOPPED_HERE_MESSAGE,
  UPLOADING_MESSAGE,
} from "./publish-once.js";
import type {
  ExecutionResult,
  JobStatus,
  PublishJob,
  RemoteDeleteResult,
  ReplaceVideoResult,
  YouTubeVisibility,
} from "./types.js";

async function computeFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const bytes = statSync(filePath).size;
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve());
  });
  return { sha256: hash.digest("hex"), bytes };
}

export const AUTO_RETRY_BACKOFF_MINUTES = [5, 15, 30] as const;

export function isTransientRetryableError(message: string): boolean {
  if (!message) return false;
  if (
    /missing video file|sha-256 mismatch|unknown channel|missing or disabled|connection '.*' is disabled|already said|rejected post|unsupported|wrong youtube channel|wrong_account|does not match expected|daily upload limit|verify your phone|copyright.*block|duplicate upload|processing abandoned|violates/i.test(
      message,
    )
  ) {
    return false;
  }
  return /timeout|timed out|oops,\s*something went wrong|unexpected problems|net::|err_|econnreset|etimedout|target closed|execution context|navigation|locked|busy|locator\.waitfor/i.test(
    message,
  );
}

/** The answer for a post that someone held, cancelled, deleted or started before this run could start it. */
function notStarted(job?: PublishJob): ExecutionResult {
  const status = job?.status ?? "cancelled";
  if (status === "held") return { status, message: HELD_POST_MESSAGE };
  return { status, message: `Not started: ${job?.uploadingSince ? UPLOADING_MESSAGE : `this post is '${status}' now.`}` };
}

export interface WorkerRunOptions extends AdapterExecutionOptions {
  channelId?: string;
  platform?: string;
  jobId?: string;
  /** At most this many posts. A whole number from 1. */
  limit?: number;
  nowIso?: string;
  isChannelBusy?: (channelId: string) => boolean;
  /** Off for an upload that someone waits for and starts again by hand. */
  autoRetry?: boolean;
  /** Runs right before a post goes out, after its file was checked. If it throws, nothing goes out. */
  beforeStart?: () => void;
}

export class PublishWorker {
  private channelBusyCheck?: (channelId: string) => boolean;
  /** The posts whose video is being replaced right now. */
  private readonly replacing = new Set<string>();

  constructor(
    private readonly store: VesperaStore,
    private readonly edgeAdapter: EdgeStudioAdapter,
    private readonly youtubeApiAdapter: YouTubeApiAdapter,
    private readonly webhookAdapter: WebhookAdapter,
    private readonly metaApiAdapter?: MetaApiAdapter,
  ) {}

  setChannelBusyGuard(check: (channelId: string) => boolean): void {
    this.channelBusyCheck = check;
  }

  async runSingleJob(job: PublishJob, options: WorkerRunOptions = {}): Promise<ExecutionResult> {
    const channel = this.store.getChannel(job.channelId);
    if (!channel) {
      return { status: "failed", message: `Unknown channel '${job.channelId}'.` };
    }
    // Read it again: the caller may have loaded the post before it was put on hold or started.
    const jobNow = this.store.getJob(job.id);
    if (!options.dryRun && (jobNow?.uploadingSince || jobNow?.status === "held" || jobNow?.status === "running")) {
      return notStarted(jobNow);
    }
    const busyFn = options.isChannelBusy ?? this.channelBusyCheck;
    if (busyFn?.(channel.id)) {
      return {
        status: "queued",
        message: `Skipped because Live Browser is currently active on '${channel.id}'.`,
      };
    }
    const connection = channel.connections.find(c => c.platform === job.platform && c.enabled);
    if (!connection) {
      return { status: "failed", message: `Connection '${job.platform}' missing or disabled on '${channel.id}'.` };
    }

    console.log(
      `[worker] ${options.dryRun ? "dry-run" : "start"} channel=${channel.id} platform=${job.platform} episode=${job.episode} job=${job.id}`,
    );

    const integrity = await this.store.verifyMediaIntegrity(job);
    if (!integrity.ok) {
      const finishedAt = new Date().toISOString();
      const updated: PublishJob = {
        ...job,
        // A dry run may find a problem, but it must not take a post off hold. And one that is out or on
        // its way stays that way: as 'failed', the next retry of everything that failed would publish it
        // again. The same goes for one that may be public, and that also keeps saying so.
        status:
          job.status === "held" || job.status === "running" || isOut(job) || mayBePublic(job) ? job.status : "failed",
        lastError: mayBePublic(job) ? job.lastError : integrity.reason,
        attemptsCount: job.attemptsCount + 1,
        updatedAt: finishedAt,
      };
      if (this.store.saveJobIfUnchanged(updated, job)) {
        this.store.recordAttempt({
          jobId: job.id,
          adapter: job.adapter,
          startedAt: finishedAt,
          finishedAt,
          outcome: "failed",
          message: integrity.reason ?? "Integrity failure",
        });
      }
      return { status: "failed", message: integrity.reason ?? "Integrity check failed" };
    }

    const preparedJob = applyChannelSignature(this.store, job);
    const startedAt = new Date().toISOString();
    if (!options.dryRun) {
      // Checking a large file takes a while. If the post was held, cancelled, moved or started
      // elsewhere in the meantime, it must not go out from here.
      options.beforeStart?.();
      const running: PublishJob = { ...preparedJob, status: "running", updatedAt: startedAt };
      if (!this.store.startUpload(running, job)) {
        const changed = this.store.getJob(job.id);
        return changed?.status === job.status && !changed.uploadingSince
          ? { status: changed.status, message: "Not started: someone changed this post a moment ago." }
          : notStarted(changed);
      }
    }

    let stopped: ExecutionResult | undefined;
    const adapterOptions: AdapterExecutionOptions = {
      ...options,
      stopBeforeStart: () => (stopped = this.whyNotWanted(job.id, connection.id, startedAt)),
      savedRemoteIds: () =>
        this.store
          .listJobs({ channelId: channel.id, platform: job.platform })
          .flatMap(other => (other.id !== job.id && other.remoteId ? [other.remoteId] : [])),
    };
    let result: ExecutionResult;
    try {
      if (connection.adapter === "webhook") {
        result = await this.webhookAdapter.execute(preparedJob, channel, connection, options);
      } else if (connection.adapter === "youtube_api") {
        result = await this.youtubeApiAdapter.execute(preparedJob, channel, connection, options);
      } else if (
        connection.adapter === "instagram_graph_api"
        || (connection.platform === "instagram" && this.store.getOAuthToken(channel.id, "instagram"))
      ) {
        result = this.metaApiAdapter
          ? await this.metaApiAdapter.executeInstagram(preparedJob, channel, connection, options)
          : { status: "needs_login", message: "Instagram Graph API adapter is not configured on this worker." };
      } else if (
        connection.adapter === "threads_api"
        || (connection.platform === "threads" && this.store.getOAuthToken(channel.id, "threads"))
      ) {
        result = this.metaApiAdapter
          ? await this.metaApiAdapter.executeThreads(preparedJob, channel, connection, options)
          : { status: "needs_login", message: "Threads API adapter is not configured on this worker." };
      } else if (connection.platform === "reddit" && this.store.getOAuthToken(channel.id, "reddit")) {
        result = await submitRedditPostViaOAuth(this.store, preparedJob, channel, Boolean(options.dryRun));
      } else {
        result = await this.edgeAdapter.execute(preparedJob, channel, connection, adapterOptions);
      }
    } catch (err) {
      if (options.dryRun) throw err;
      // Nobody can tell from here whether it is public, so no automatic retry. Left as 'running',
      // nobody could run it again before the next restart either.
      result = maybePublic(`Publishing broke off: ${err instanceof Error ? err.message : String(err)}`);
    }

    const finishedAt = new Date().toISOString();
    const evidencePaths = result.screenshotFile
      ? Array.from(new Set([...job.evidencePaths, result.screenshotFile]))
      : job.evidencePaths;

    if (options.dryRun) {
      this.store.recordAttempt({
        jobId: job.id,
        adapter: connection.adapter,
        startedAt,
        finishedAt,
        outcome: "dry_run_ok",
        screenshotFile: result.screenshotFile,
        message: result.message,
      });
      return result;
    }

    // Truthful session sync based on actual execution outcome. A post that never started says nothing about it.
    if (stopped) {
      // Nothing to save.
    } else if (result.status === "needs_login") {
      this.store.saveSessionCheck({
        channelId: channel.id,
        platform: job.platform,
        status: "logged_out",
        expectedHandle: connection.handle,
        checkedAt: finishedAt,
        screenshotFile: result.screenshotFile,
        note: formatFriendlyError(result.message),
      });
      await dispatchWebhookEvent(this.store, "session.expired", {
        channelId: channel.id,
        platform: job.platform,
        handle: connection.handle,
        jobId: job.id,
        title: job.title,
        message: formatFriendlyError(result.message),
      }).catch(() => {});
    } else if (
      result.status === "needs_human_action"
      && (result.wrongAccount || /wrong\s+(?:youtube\s+channel|\w+\s+account)|wrong_account|does not match expected/i.test(result.message))
    ) {
      this.store.saveSessionCheck({
        channelId: channel.id,
        platform: job.platform,
        status: "wrong_account",
        expectedHandle: connection.handle,
        observedHandle: result.observedHandle,
        observedChannelId: result.observedChannelId,
        checkedAt: finishedAt,
        screenshotFile: result.screenshotFile,
        note: formatFriendlyError(result.message),
      });
      await dispatchWebhookEvent(this.store, "session.wrong_account", {
        channelId: channel.id,
        platform: job.platform,
        handle: connection.handle,
        jobId: job.id,
        title: job.title,
        message: formatFriendlyError(result.message),
      }).catch(() => {});
    } else if (
      result.status === "needs_human_action"
      && /verify it's you|confirm it's really you|challenge|captcha|security check|suspended/i.test(result.message)
    ) {
      const note = formatFriendlyError(reasonOf(result.message));
      this.store.saveSessionCheck({
        channelId: channel.id,
        platform: job.platform,
        status: "challenge",
        expectedHandle: connection.handle,
        checkedAt: finishedAt,
        screenshotFile: result.screenshotFile,
        note,
      });
      await dispatchWebhookEvent(this.store, "session.challenge", {
        channelId: channel.id,
        platform: job.platform,
        handle: connection.handle,
        jobId: job.id,
        title: job.title,
        message: note,
      }).catch(() => {});
    } else if (result.status === "published" || result.status === "scheduled") {
      if (result.observedChannelId) {
        this.store.setConnectionMetadata(channel.id, job.platform, {
          youtubeChannelId: result.observedChannelId,
        });
      }
      this.store.touchConnectionVerified(channel.id, job.platform, finishedAt);
    }

    // Someone cancelled or deleted this post during the upload. Unless it is public now, that counts:
    // an automatic retry or the next sign-in would publish it after all. 'queued' does not count. It can
    // come along when someone saves the post, and another upload right away could publish it twice.
    const wentOut = !stopped && isOut(result);
    const latest = this.store.getJob(job.id);
    const statusAfter = latest?.status;
    if (!wentOut && statusAfter !== "running" && statusAfter !== "queued") {
      if (latest) {
        // It may be public all the same, and whoever cancelled it has to know that.
        const lastError = result.status === "needs_human_action" ? result.message : latest.lastError;
        this.store.finishUpload({ ...latest, lastError, updatedAt: finishedAt });
        this.store.recordAttempt({
          jobId: job.id,
          adapter: connection.adapter,
          startedAt,
          finishedAt,
          outcome: result.status,
          screenshotFile: result.screenshotFile,
          message: result.message,
        });
      }
      if (result.status === "needs_human_action") {
        await dispatchWebhookEvent(this.store, "job.needs_human_action", {
          jobId: job.id,
          channelId: job.channelId,
          platform: job.platform,
          title: job.title,
          message: formatFriendlyError(result.message) || result.message,
        }).catch(() => {});
      }
      return result;
    }

    // A post that went out is saved the way it is public now. Any other keeps what someone changed during
    // the upload, or a retry would publish the old text at the old time.
    const current = wentOut || !latest ? preparedJob : latest;

    const shouldAutoRetry =
      options.autoRetry !== false
      && result.status === "failed"
      && isTransientRetryableError(result.message)
      && job.attemptsCount < AUTO_RETRY_BACKOFF_MINUTES.length;

    if (shouldAutoRetry) {
      const delayMin = AUTO_RETRY_BACKOFF_MINUTES[job.attemptsCount] ?? 30;
      const nextRetryAt = new Date(Date.now() + delayMin * 60_000).toISOString();
      const attemptNum = job.attemptsCount + 1;
      const retryNote = `${result.message} (Auto-retry ${attemptNum}/${AUTO_RETRY_BACKOFF_MINUTES.length} scheduled in ${delayMin}m)`;
      const retryJob: PublishJob = {
        ...current,
        status: "queued",
        lastError: retryNote,
        nextRetryAt,
        evidencePaths,
        attemptsCount: attemptNum,
        executedAt: finishedAt,
        updatedAt: finishedAt,
      };
      this.store.finishUpload(retryJob);
      this.store.recordAttempt({
        jobId: job.id,
        adapter: connection.adapter,
        startedAt,
        finishedAt,
        outcome: "failed",
        screenshotFile: result.screenshotFile,
        message: retryNote,
      });
      await dispatchWebhookEvent(this.store, "job.retrying", {
        jobId: retryJob.id,
        channelId: retryJob.channelId,
        platform: retryJob.platform,
        title: retryJob.title,
        attempt: attemptNum,
        maxAttempts: AUTO_RETRY_BACKOFF_MINUTES.length,
        nextRetryAt,
        message: formatFriendlyError(result.message),
      }).catch(() => {});

      console.log(
        `[worker] retry-scheduled channel=${retryJob.channelId} platform=${retryJob.platform} job=${retryJob.id} attempt=${attemptNum}/${AUTO_RETRY_BACKOFF_MINUTES.length} nextRetryAt=${nextRetryAt}`,
      );
      return result;
    }

    const nextJob: PublishJob = {
      ...current,
      // Someone may have deleted an earlier upload of it. This one is there.
      payload: wentOut ? { ...current.payload, remoteDeletedAt: undefined, deletedRemoteId: undefined } : current.payload,
      status: result.status,
      remoteId: result.remoteId ?? job.remoteId,
      remoteUrl: result.remoteUrl ?? job.remoteUrl,
      lastError: result.status === "scheduled" || result.status === "published" ? undefined : result.message,
      nextRetryAt: undefined,
      evidencePaths,
      attemptsCount: job.attemptsCount + 1,
      executedAt: finishedAt,
      updatedAt: finishedAt,
    };
    this.store.finishUpload(nextJob);
    this.store.recordAttempt({
      jobId: job.id,
      adapter: connection.adapter,
      startedAt,
      finishedAt,
      outcome: result.status,
      remoteId: nextJob.remoteId,
      remoteUrl: nextJob.remoteUrl,
      screenshotFile: result.screenshotFile,
      message: result.message,
    });

    applyPostPublishAutomations(this.store, nextJob);
    await dispatchWebhookEvent(this.store, `job.${nextJob.status}`, {
      jobId: nextJob.id,
      channelId: nextJob.channelId,
      platform: nextJob.platform,
      title: nextJob.title,
      remoteUrl: nextJob.remoteUrl,
      message: formatFriendlyError(result.message) || result.message,
    }).catch(() => {});

    console.log(
      `[worker] done channel=${nextJob.channelId} platform=${nextJob.platform} job=${nextJob.id} status=${nextJob.status} msg=${JSON.stringify(result.message)}`,
    );

    return result;
  }

  /**
   * A post can wait up to half an hour for the browser of its channel. What someone did in that time
   * counts, because nothing has been sent yet.
   */
  private whyNotWanted(jobId: string, connectionId: string, startedAt: string): ExecutionResult | undefined {
    const job = this.store.getJob(jobId);
    if (!job) return { status: "cancelled", message: "Not sent: this post was deleted." };
    if (job.status !== "running" && job.status !== "queued") {
      return { status: job.status, message: `Not sent: someone set this post to '${job.status}' before it started.` };
    }
    const account = this.store.getChannel(job.channelId)?.connections.find(c => c.id === connectionId);
    if (!account?.enabled) return { status: "queued", message: "Not sent: the account was switched off before it started." };
    // With another text or time it starts again from the queue.
    if (job.updatedAt !== startedAt) return { status: "queued", message: "Not sent yet: someone changed this post before it started." };
    return undefined;
  }

  /**
   * For the start of the server: marks the posts whose upload was cut off, and sends the same alert as
   * for any other upload that broke off.
   */
  recoverInterruptedUploads(): PublishJob[] {
    const recovered = this.store.recoverStaleRunningJobs();
    for (const job of recovered) {
      void dispatchWebhookEvent(this.store, "job.needs_human_action", {
        jobId: job.id,
        channelId: job.channelId,
        platform: job.platform,
        title: job.title,
        message: formatFriendlyError(job.lastError),
      }).catch(() => {});
    }
    return recovered;
  }

  async runDueJobs(options: WorkerRunOptions = {}): Promise<Array<{ jobId: string; platform: string; result: ExecutionResult }>> {
    const { limit } = options;
    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
      // Never read it as "no limit": a typo would publish everything that is due.
      throw Object.assign(new Error("The limit has to be a whole number from 1. Nothing was published."), { statusCode: 400 });
    }
    const busyFn = options.isChannelBusy ?? this.channelBusyCheck;
    const nowIso = options.nowIso ?? new Date().toISOString();
    // Always first, and never caught here: if Vespera cannot tell what it missed, nothing may go out.
    // A dry run changes nothing, so it only leaves out what a real run would put on hold.
    const checkIn = () => (options.dryRun ? [] : this.store.checkIn(options.nowIso));
    checkIn();
    const missedIds = new Set(options.dryRun ? this.store.findMissedJobs(nowIso).jobs.map(job => job.id) : []);
    const runnable = this.store
      .listRunnableJobs(nowIso, {
        channelId: options.channelId,
        platform: options.platform,
        jobId: options.jobId,
      })
      .filter(job => !missedIds.has(job.id) && !busyFn?.(job.channelId));
    const limited = runnable.slice(0, limit);
    const results: Array<{ jobId: string; platform: string; result: ExecutionResult }> = [];
    // The scheduler does this too, but the CLI and stdio MCP run without it. A long upload would look
    // like a break there, and the rest of the list would go on hold.
    const everyMinute = setInterval(() => {
      try {
        checkIn();
      } catch (err) {
        console.error(`[worker] check-in error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, 60_000);
    everyMinute.unref?.();
    try {
      for (const { id } of limited) {
        // Earlier posts in this list can take minutes, and the computer can go to sleep in between.
        // Skip this one if it was cancelled, moved or put on hold in the meantime.
        checkIn();
        const [job] = this.store.listRunnableJobs(nowIso, { jobId: id });
        if (!job) continue;
        const result = await this.runSingleJob(job, { ...options, beforeStart: checkIn });
        results.push({ jobId: job.id, platform: job.platform, result });
      }
    } finally {
      clearInterval(everyMinute);
    }
    // Last, because it waits for a receiver, and nothing may come between a check and its post.
    if (!options.dryRun) await announceHeldPosts(this.store);
    return results;
  }

  async deleteRemoteVideo(params: {
    jobId?: string;
    channelId?: string;
    remoteId?: string;
    dryRun?: boolean;
    headless?: boolean;
    markJobCancelled?: boolean;
    isChannelBusy?: (channelId: string) => boolean;
  }): Promise<RemoteDeleteResult> {
    let job: PublishJob | undefined;
    if (params.jobId) {
      job = this.store.getJob(params.jobId);
      if (!job) {
        return {
          ok: false,
          status: "failed",
          channelId: params.channelId ?? "",
          platform: "youtube",
          remoteId: params.remoteId ?? "",
          jobId: params.jobId,
          message: `Job '${params.jobId}' not found.`,
        };
      }
      if (job.platform !== "youtube") {
        return {
          ok: false,
          status: "failed",
          channelId: job.channelId,
          platform: job.platform,
          remoteId: job.remoteId ?? params.remoteId ?? "",
          jobId: job.id,
          message: `Remote video delete is currently supported for YouTube only (got '${job.platform}').`,
        };
      }
    }

    const channelId = job?.channelId ?? params.channelId;
    if (!channelId) {
      return {
        ok: false,
        status: "failed",
        channelId: "",
        platform: "youtube",
        remoteId: params.remoteId ?? "",
        message: "Provide either jobId or both channelId and remoteId.",
      };
    }

    const channel = this.store.getChannel(channelId);
    if (!channel) {
      return {
        ok: false,
        status: "failed",
        channelId,
        platform: "youtube",
        remoteId: params.remoteId ?? job?.remoteId ?? "",
        jobId: job?.id,
        message: `Unknown channel '${channelId}'.`,
      };
    }

    const busyFn = params.isChannelBusy ?? this.channelBusyCheck;
    if (busyFn?.(channel.id)) {
      return {
        ok: false,
        status: "failed",
        channelId: channel.id,
        platform: "youtube",
        remoteId: params.remoteId ?? job?.remoteId ?? "",
        jobId: job?.id,
        message: `Skipped because Live Browser is currently active on '${channel.id}'.`,
      };
    }

    const rawRemote = params.remoteId ?? job?.remoteId ?? job?.remoteUrl ?? "";
    const cleanId = extractYouTubeVideoId(rawRemote);
    if (!cleanId) {
      return {
        ok: false,
        status: "failed",
        channelId: channel.id,
        platform: "youtube",
        remoteId: rawRemote,
        jobId: job?.id,
        message: rawRemote
          ? `Invalid YouTube video ID or URL: '${rawRemote}'.`
          : `No YouTube remote video ID recorded for job '${job?.id ?? "(none)"}'.`,
      };
    }

    if (!job) {
      job = this.store
        .listJobs({ channelId: channel.id, platform: "youtube" })
        .find(j => extractYouTubeVideoId(j.remoteId ?? j.remoteUrl ?? "") === cleanId);
    }

    const connection = channel.connections.find(c => c.platform === "youtube" && c.enabled);
    if (!connection) {
      return {
        ok: false,
        status: "failed",
        channelId: channel.id,
        platform: "youtube",
        remoteId: cleanId,
        jobId: job?.id,
        message: `Connection 'youtube' missing or disabled on '${channel.id}'.`,
      };
    }

    const startedAt = new Date().toISOString();
    const deleteRes = await this.edgeAdapter.deleteYouTubeVideo({
      channel,
      connection,
      remoteId: cleanId,
      dryRun: Boolean(params.dryRun),
      headless: params.headless,
    });
    const finishedAt = new Date().toISOString();

    const result: RemoteDeleteResult = {
      ...deleteRes,
      jobId: job?.id,
    };

    if (params.dryRun) {
      if (job) {
        this.store.recordAttempt({
          jobId: job.id,
          adapter: connection.adapter,
          startedAt,
          finishedAt,
          outcome: "dry_run_ok",
          remoteId: cleanId,
          screenshotFile: result.screenshotFile,
          message: result.message,
        });
      }
      return result;
    }

    if (result.status === "needs_login") {
      this.store.saveSessionCheck({
        channelId: channel.id,
        platform: "youtube",
        status: "logged_out",
        expectedHandle: connection.handle,
        checkedAt: finishedAt,
        screenshotFile: result.screenshotFile,
        note: formatFriendlyError(result.message),
      });
    } else if (result.status === "needs_human_action" && result.wrongAccount) {
      this.store.saveSessionCheck({
        channelId: channel.id,
        platform: "youtube",
        status: "wrong_account",
        expectedHandle: connection.handle,
        observedHandle: result.observedHandle,
        observedChannelId: result.observedChannelId,
        checkedAt: finishedAt,
        screenshotFile: result.screenshotFile,
        note: formatFriendlyError(result.message),
      });
    }

    if (job && (result.status === "deleted" || result.status === "already_missing")) {
      const evidencePaths = result.screenshotFile
        ? Array.from(new Set([...job.evidencePaths, result.screenshotFile]))
        : job.evidencePaths;
      const updatedJob: PublishJob = {
        ...job,
        status: params.markJobCancelled === false ? job.status : "cancelled",
        lastError: job.lastError === STOPPED_HERE_MESSAGE ? undefined : job.lastError,
        evidencePaths,
        payload: {
          ...job.payload,
          remoteDeletedAt: finishedAt,
          deletedRemoteId: cleanId,
        },
        updatedAt: finishedAt,
      };
      this.store.saveJob(updatedJob);
      this.store.recordAttempt({
        jobId: job.id,
        adapter: connection.adapter,
        startedAt,
        finishedAt,
        outcome: "remote_deleted",
        remoteId: cleanId,
        screenshotFile: result.screenshotFile,
        message: result.message,
      });
      await dispatchWebhookEvent(this.store, "job.remote_deleted", {
        jobId: updatedJob.id,
        channelId: updatedJob.channelId,
        platform: "youtube",
        title: updatedJob.title,
        remoteId: cleanId,
        message: result.message,
      }).catch(() => {});
    } else if (job) {
      this.store.recordAttempt({
        jobId: job.id,
        adapter: connection.adapter,
        startedAt,
        finishedAt,
        outcome: "failed",
        remoteId: cleanId,
        screenshotFile: result.screenshotFile,
        message: result.message,
      });
    }

    return result;
  }

  async replaceYouTubeVideo(params: {
    jobId: string;
    videoPath: string;
    videoSha256?: string;
    videoBytes?: number;
    coverPath?: string;
    coverSha256?: string;
    title?: string;
    description?: string;
    visibility?: YouTubeVisibility;
    deleteOld?: boolean;
    dryRun?: boolean;
    headless?: boolean;
    isChannelBusy?: (channelId: string) => boolean;
  }): Promise<ReplaceVideoResult> {
    // This takes minutes. Whoever gets no answer in time and asks again must not publish a second copy.
    if (this.replacing.has(params.jobId)) {
      return {
        ok: false,
        status: "failed",
        oldJobId: params.jobId,
        oldVideoPreserved: true,
        message: "This video is being replaced right now. Wait until that has ended.",
      };
    }
    this.replacing.add(params.jobId);
    try {
      return await this.uploadReplacement(params);
    } finally {
      this.replacing.delete(params.jobId);
    }
  }

  /** Why the video of this post must not be replaced now: an earlier new version is out or may be out. */
  private describeEarlierReplacement(oldJob: PublishJob): string | undefined {
    const copies = this.store
      .listJobs({ channelId: oldJob.channelId, platform: "youtube" })
      .filter(post => post.payload.replacesJobId === oldJob.id);
    if (copies.some(post => post.uploadingSince)) {
      return "The new video is being uploaded right now. Wait until that has ended.";
    }
    const unclear = copies.find(mayBePublic);
    if (unclear) {
      return `An earlier new version may be public already. Check YouTube. If it is not there, delete the post ${unclear.id} in Vespera and try again.`;
    }
    const { replacedByJobId, replacedByRemoteId, remoteDeletedAt } = oldJob.payload;
    const isCopyKnown = Boolean(replacedByJobId && this.store.getJob(replacedByJobId));
    const copy = copies.find(isOut);
    const newId = copy ? copy.remoteId ?? `the post ${copy.id}` : isCopyKnown ? undefined : replacedByRemoteId;
    if (!newId) return undefined;
    return `This video was replaced already, by ${newId}. ${
      remoteDeletedAt ? "Replace that one instead." : "The old one is still online. If it should go, delete it instead of replacing it again."
    }`;
  }

  private async uploadReplacement(
    params: Parameters<PublishWorker["replaceYouTubeVideo"]>[0],
  ): Promise<ReplaceVideoResult> {
    const oldJob = this.store.getJob(params.jobId);
    if (!oldJob) {
      return {
        ok: false,
        status: "failed",
        oldJobId: params.jobId,
        oldVideoPreserved: true,
        message: `Job '${params.jobId}' not found.`,
      };
    }
    if (oldJob.platform !== "youtube") {
      return {
        ok: false,
        status: "failed",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        oldVideoPreserved: true,
        message: `Safe upload-first replace is currently supported for YouTube only (got '${oldJob.platform}').`,
      };
    }
    const replacedAlready = this.describeEarlierReplacement(oldJob);
    if (replacedAlready) {
      return {
        ok: false,
        status: "failed",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        oldVideoPreserved: !oldJob.payload.remoteDeletedAt,
        message: replacedAlready,
      };
    }
    const videoPath = params.videoPath.trim();
    if (!videoPath || !existsSync(videoPath)) {
      return {
        ok: false,
        status: "failed",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        oldVideoPreserved: true,
        message: `Replacement video file not found: '${videoPath || "(empty)"}'.`,
      };
    }

    const busyFn = params.isChannelBusy ?? this.channelBusyCheck;
    if (busyFn?.(oldJob.channelId)) {
      return {
        ok: false,
        status: "failed",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        oldVideoPreserved: true,
        message: `Skipped because Live Browser is currently active on '${oldJob.channelId}'.`,
      };
    }

    const computedVideo =
      params.videoSha256 && typeof params.videoBytes === "number"
        ? { sha256: params.videoSha256, bytes: params.videoBytes }
        : await computeFileSha256(videoPath);

    let coverPath = params.coverPath?.trim() || oldJob.coverPath;
    let coverSha256 = params.coverSha256 || (params.coverPath ? undefined : oldJob.coverSha256);
    if (params.coverPath && !coverSha256 && existsSync(params.coverPath)) {
      coverSha256 = (await computeFileSha256(params.coverPath)).sha256;
    }

    const nextTitle = params.title?.trim() || oldJob.payload.title || oldJob.title;
    const nextDescription =
      params.description !== undefined
        ? params.description
        : oldJob.payload.description ?? oldJob.payload.caption;
    const nextVisibility = params.visibility ?? oldJob.payload.visibility ?? "public";
    const deleteOld = params.deleteOld !== false;

    const nowMs = Date.now();
    const pastSlotIso = new Date(nowMs - 60_000).toISOString();
    const targetDate = pastSlotIso.slice(0, 10);

    if (params.dryRun) {
      const candidateJob: PublishJob = {
        ...oldJob,
        id: `${oldJob.id}-dryrun-replace`,
        title: nextTitle,
        targetDate,
        publishAt: pastSlotIso,
        publishNowIfPastSlot: true,
        videoPath,
        videoSha256: computedVideo.sha256,
        videoBytes: computedVideo.bytes,
        coverPath,
        coverSha256,
        status: "queued",
        payload: {
          ...oldJob.payload,
          title: nextTitle,
          description: nextDescription,
          visibility: nextVisibility,
          replacesJobId: oldJob.id,
          replacesRemoteId: oldJob.remoteId,
        },
      };
      const pubDry = await this.runSingleJob(candidateJob, { dryRun: true, headless: params.headless, isChannelBusy: busyFn });
      const delDry =
        deleteOld && oldJob.remoteId
          ? await this.deleteRemoteVideo({
              jobId: oldJob.id,
              dryRun: true,
              headless: params.headless,
              isChannelBusy: busyFn,
            })
          : undefined;
      const ok = pubDry.status === "queued" && (!delDry || delDry.ok);
      return {
        ok,
        status: ok ? "dry_run_ok" : "failed",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        oldVideoPreserved: true,
        publishResult: pubDry,
        deleteResult: delDry,
        message: ok
          ? `Dry-run passed: replacement upload and ${deleteOld && oldJob.remoteId ? `delete of '${oldJob.remoteId}'` : "keep-old"} are ready.`
          : `Dry-run failed: ${!delDry?.ok && delDry ? delDry.message : pubDry.message}`,
      };
    }

    const { job: newJob } = this.store.enqueueJob({
      idempotencyKey: `${oldJob.videoId}-replace-${nowMs}:youtube`,
      channelId: oldJob.channelId,
      videoId: `${oldJob.videoId}-replace-${nowMs}`,
      currentVersionId: oldJob.currentVersionId,
      episode: oldJob.episode,
      title: nextTitle,
      platform: "youtube",
      handle: oldJob.handle,
      adapter: oldJob.adapter,
      targetDate,
      publishAt: pastSlotIso,
      publishNowIfPastSlot: true,
      videoPath,
      videoSha256: computedVideo.sha256,
      videoBytes: computedVideo.bytes,
      coverPath,
      coverSha256,
      // It starts right below. In the queue, the scheduler could take it first.
      status: "draft",
      payload: {
        ...oldJob.payload,
        title: nextTitle,
        description: nextDescription,
        visibility: nextVisibility,
        replacesJobId: oldJob.id,
        replacesRemoteId: oldJob.remoteId,
        remoteDeletedAt: undefined,
        deletedRemoteId: undefined,
        replacedByJobId: undefined,
        replacedByRemoteId: undefined,
      },
    });

    const publishResult = await this.runSingleJob(newJob, {
      dryRun: false,
      headless: params.headless,
      isChannelBusy: busyFn,
      autoRetry: false,
    });
    const savedNewJob = this.store.getJob(newJob.id);

    const publishSucceeded =
      (publishResult.status === "published" || publishResult.status === "scheduled")
      && Boolean(savedNewJob?.remoteId)
      && savedNewJob?.remoteId !== oldJob.remoteId;

    if (!publishSucceeded) {
      // This copy must not go out later by itself, for example after the next sign-in. The old video is
      // still online, and whoever starts the replacement again would publish the new one twice.
      if (savedNewJob && !isOut(savedNewJob) && !mayBePublic(savedNewJob)) {
        this.store.updateJob(newJob.id, { status: "cancelled" });
      }
      const isNewVideoOut = isOut(publishResult) || saysMaybePublic(publishResult.message);
      return {
        ok: false,
        status:
          publishResult.status === "needs_login"
            ? "needs_login"
            : publishResult.status === "needs_human_action"
              ? "needs_human_action"
              : "failed",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        newJobId: newJob.id,
        newRemoteId: savedNewJob?.remoteId,
        newRemoteUrl: savedNewJob?.remoteUrl,
        oldVideoPreserved: true,
        publishResult,
        message: isNewVideoOut
          ? "The new video may be public already, but Vespera could not confirm it. Check YouTube before you upload it again. The old video is still online."
          : `Replacement upload did not complete (${publishResult.message}); original YouTube video was preserved.`,
      };
    }

    const newRemoteId = savedNewJob!.remoteId!;
    const newRemoteUrl = savedNewJob!.remoteUrl;

    // Annotate old job linkage right away so history is traceable even if delete fails.
    const latestOldBeforeDelete = this.store.getJob(oldJob.id) ?? oldJob;
    this.store.saveJob({
      ...latestOldBeforeDelete,
      payload: {
        ...latestOldBeforeDelete.payload,
        replacedByJobId: newJob.id,
        replacedByRemoteId: newRemoteId,
      },
      updatedAt: new Date().toISOString(),
    });

    if (!deleteOld || !oldJob.remoteId) {
      await dispatchWebhookEvent(this.store, "job.replaced", {
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        newJobId: newJob.id,
        newRemoteId,
        newRemoteUrl,
        oldVideoPreserved: true,
      }).catch(() => {});
      return {
        ok: true,
        status: "replaced",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        newJobId: newJob.id,
        newRemoteId,
        newRemoteUrl,
        oldVideoPreserved: true,
        publishResult,
        message: `Published replacement (${newRemoteUrl ?? newRemoteId}) and kept previous YouTube video.`,
      };
    }

    const deleteResult = await this.deleteRemoteVideo({
      jobId: oldJob.id,
      dryRun: false,
      headless: params.headless,
      markJobCancelled: true,
      isChannelBusy: busyFn,
    });

    await dispatchWebhookEvent(this.store, "job.replaced", {
      oldJobId: oldJob.id,
      oldRemoteId: oldJob.remoteId,
      newJobId: newJob.id,
      newRemoteId,
      newRemoteUrl,
      oldVideoPreserved: !deleteResult.ok,
    }).catch(() => {});

    if (!deleteResult.ok) {
      return {
        ok: false,
        status: "published_old_delete_failed",
        oldJobId: oldJob.id,
        oldRemoteId: oldJob.remoteId,
        newJobId: newJob.id,
        newRemoteId,
        newRemoteUrl,
        oldVideoPreserved: true,
        publishResult,
        deleteResult,
        message: `Replacement published (${newRemoteUrl ?? newRemoteId}), but deleting old video ('${oldJob.remoteId}') did not complete: ${deleteResult.message}`,
      };
    }

    return {
      ok: true,
      status: "replaced",
      oldJobId: oldJob.id,
      oldRemoteId: oldJob.remoteId,
      newJobId: newJob.id,
      newRemoteId,
      newRemoteUrl,
      oldVideoPreserved: false,
      publishResult,
      deleteResult,
      message: `Published replacement (${newRemoteUrl ?? newRemoteId}) and deleted previous YouTube video ('${oldJob.remoteId}').`,
    };
  }
}

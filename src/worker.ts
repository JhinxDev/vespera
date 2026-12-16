import { formatFriendlyError, type EdgeStudioAdapter } from "./adapters/edge-studio.js";
import type { AdapterExecutionOptions } from "./adapters/types.js";
import type { WebhookAdapter } from "./adapters/webhook.js";
import type { YouTubeApiAdapter } from "./adapters/youtube-api.js";
import { applyChannelSignature, applyPostPublishAutomations, dispatchWebhookEvent } from "./automations/engine.js";
import type { VesperaStore } from "./db.js";
import { submitRedditPostViaOAuth } from "./oauth.js";
import type { ExecutionResult, PublishJob } from "./types.js";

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

export interface WorkerRunOptions extends AdapterExecutionOptions {
  channelId?: string;
  platform?: string;
  jobId?: string;
  limit?: number;
  nowIso?: string;
  isChannelBusy?: (channelId: string) => boolean;
}

export class PublishWorker {
  private channelBusyCheck?: (channelId: string) => boolean;

  constructor(
    private readonly store: VesperaStore,
    private readonly edgeAdapter: EdgeStudioAdapter,
    private readonly youtubeApiAdapter: YouTubeApiAdapter,
    private readonly webhookAdapter: WebhookAdapter,
  ) {}

  setChannelBusyGuard(check: (channelId: string) => boolean): void {
    this.channelBusyCheck = check;
  }

  async runSingleJob(job: PublishJob, options: WorkerRunOptions = {}): Promise<ExecutionResult> {
    const channel = this.store.getChannel(job.channelId);
    if (!channel) {
      return { status: "failed", message: `Unknown channel '${job.channelId}'.` };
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
        status: "failed",
        lastError: integrity.reason,
        attemptsCount: job.attemptsCount + 1,
        updatedAt: finishedAt,
      };
      this.store.saveJob(updated);
      this.store.recordAttempt({
        jobId: job.id,
        adapter: job.adapter,
        startedAt: finishedAt,
        finishedAt,
        outcome: "failed",
        message: integrity.reason ?? "Integrity failure",
      });
      return { status: "failed", message: integrity.reason ?? "Integrity check failed" };
    }

    const preparedJob = applyChannelSignature(this.store, job);
    const startedAt = new Date().toISOString();
    if (!options.dryRun) {
      this.store.saveJob({
        ...preparedJob,
        status: "running",
        updatedAt: startedAt,
      });
    }

    let result: ExecutionResult;
    if (connection.adapter === "webhook") {
      result = await this.webhookAdapter.execute(preparedJob, channel, connection, options);
    } else if (connection.adapter === "youtube_api") {
      result = await this.youtubeApiAdapter.execute(preparedJob, channel, connection, options);
    } else if (connection.platform === "reddit" && this.store.getOAuthToken(channel.id, "reddit")) {
      result = await submitRedditPostViaOAuth(this.store, preparedJob, channel, Boolean(options.dryRun));
    } else {
      result = await this.edgeAdapter.execute(preparedJob, channel, connection, options);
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

    // Truthful session sync based on actual execution outcome.
    if (result.status === "needs_login") {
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
      this.store.saveSessionCheck({
        channelId: channel.id,
        platform: job.platform,
        status: "challenge",
        expectedHandle: connection.handle,
        checkedAt: finishedAt,
        screenshotFile: result.screenshotFile,
        note: formatFriendlyError(result.message),
      });
      await dispatchWebhookEvent(this.store, "session.challenge", {
        channelId: channel.id,
        platform: job.platform,
        handle: connection.handle,
        jobId: job.id,
        title: job.title,
        message: formatFriendlyError(result.message),
      }).catch(() => {});
    } else if (result.status === "published" || result.status === "scheduled") {
      if (result.observedChannelId) {
        this.store.setConnectionMetadata(channel.id, job.platform, {
          youtubeChannelId: result.observedChannelId,
        });
      }
      this.store.touchConnectionVerified(channel.id, job.platform, finishedAt);
    }

    const shouldAutoRetry =
      result.status === "failed"
      && isTransientRetryableError(result.message)
      && job.attemptsCount < AUTO_RETRY_BACKOFF_MINUTES.length;

    if (shouldAutoRetry) {
      const delayMin = AUTO_RETRY_BACKOFF_MINUTES[job.attemptsCount] ?? 30;
      const nextRetryAt = new Date(Date.now() + delayMin * 60_000).toISOString();
      const attemptNum = job.attemptsCount + 1;
      const retryNote = `${result.message} (Auto-retry ${attemptNum}/${AUTO_RETRY_BACKOFF_MINUTES.length} scheduled in ${delayMin}m)`;
      const retryJob: PublishJob = {
        ...preparedJob,
        status: "queued",
        lastError: retryNote,
        nextRetryAt,
        evidencePaths,
        attemptsCount: attemptNum,
        executedAt: finishedAt,
        updatedAt: finishedAt,
      };
      this.store.saveJob(retryJob);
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
      ...preparedJob,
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
    this.store.saveJob(nextJob);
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

  async runDueJobs(options: WorkerRunOptions = {}): Promise<Array<{ jobId: string; platform: string; result: ExecutionResult }>> {
    const busyFn = options.isChannelBusy ?? this.channelBusyCheck;
    const runnable = this.store
      .listRunnableJobs(options.nowIso, {
        channelId: options.channelId,
        platform: options.platform,
        jobId: options.jobId,
      })
      .filter(job => !busyFn?.(job.channelId));
    const limited = options.limit && options.limit > 0 ? runnable.slice(0, options.limit) : runnable;
    const results: Array<{ jobId: string; platform: string; result: ExecutionResult }> = [];
    for (const job of limited) {
      const result = await this.runSingleJob(job, options);
      results.push({ jobId: job.id, platform: job.platform, result });
    }
    return results;
  }
}

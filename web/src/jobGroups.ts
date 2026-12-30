import { formatCompact } from "./format";
import type { ChannelConfig, JobStatus, PublishJob, VideoAnalyticsMetric } from "./types";

export const PLATFORM_ORDER = ["youtube", "tiktok", "instagram", "x", "reddit", "facebook", "threads"] as const;

export function platformSortRank(platformId: string): number {
  const idx = PLATFORM_ORDER.indexOf(platformId as (typeof PLATFORM_ORDER)[number]);
  return idx >= 0 ? idx : 100;
}

export function normalizeTitleKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function videoGroupKey(job: Pick<PublishJob, "channelId" | "targetDate" | "episode" | "videoId" | "title">): string {
  const identity = (job.episode || job.videoId || job.title || "").trim().toLowerCase();
  return `${job.channelId}:${job.targetDate}:${identity}`;
}

const accountKey = (channelId: string, platform: string) => `${channelId}:${platform}`;

/** Accounts that can publish. Everything else is switched off, or was removed from the channel. */
export type ActiveAccounts = ReadonlySet<string>;

export function listActiveAccounts(channels: ChannelConfig[]): ActiveAccounts {
  return new Set(
    channels.flatMap(ch => ch.connections.filter(c => c.enabled).map(c => accountKey(ch.id, c.platform))),
  );
}

/**
 * A waiting post whose account is switched off never goes out, however late it is. So it is neither
 * the next post nor overdue, and nobody has to act on it until the account is back.
 */
export function isPausedJob(job: Pick<PublishJob, "channelId" | "platform" | "status">, active: ActiveAccounts): boolean {
  return (job.status === "queued" || job.status === "held") && !active.has(accountKey(job.channelId, job.platform));
}

export function jobUrgencyRank(status: JobStatus): number {
  switch (status) {
    case "needs_login":
    case "needs_human_action":
      return 0;
    case "failed":
      return 1;
    case "held":
      return 2;
    case "running":
      return 3;
    case "queued":
      return 4;
    case "scheduled":
      return 5;
    case "draft":
      return 6;
    case "published":
      return 7;
    case "cancelled":
      return 8;
    default:
      return 9;
  }
}

export const countPosts = (count: number) => (count === 1 ? "1 post" : `${count} posts`);

/** Says what cancelling these posts does. */
export function describeCancel(jobs: PublishJob[]): string {
  const isOne = jobs.length === 1;
  const them = isOne ? "it" : "them";
  const repeating = jobs.filter(job => job.payload.repeatIntervalDays).length;
  const scheduled = jobs.filter(job => job.status === "scheduled").length;
  return [
    `Vespera will not publish ${them}. You find ${them} in the queue under Cancelled.`,
    repeating > 0 && `That also ends ${isOne ? "its repeats" : `the repeats of ${countPosts(repeating)}`}.`,
    scheduled > 0
      && `${isOne ? "Its platform already has it" : `The platform already has ${scheduled} of them`} and still publishes ${scheduled === 1 ? "it" : "them"} unless you delete ${scheduled === 1 ? "it" : "them"} there.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** For a bulk request: the posts and what this page shows for them, so that the server can tell if that is old. */
export const asShown = (posts: PublishJob[]) => ({
  jobIds: posts.map(post => post.id),
  expectedStatuses: Object.fromEntries(posts.map(post => [post.id, post.status])),
});

/** Says what a bulk action did, and names the posts that it left alone. */
export function describeBulkResult(
  action: "retry" | "cancel" | "delete" | "reschedule",
  result: { affected: number; onHold: number; uploading: number; maybePublic: number; changed?: number },
): { tone: "success" | "info" | "warning"; text: string } {
  const { affected, onHold, uploading, maybePublic, changed = 0 } = result;
  const done = {
    retry: affected === 1 ? "is back in the queue" : "are back in the queue",
    cancel: "cancelled",
    delete: "deleted",
    reschedule: "moved",
  }[action];
  const notes = [
    changed > 0 && `${countPosts(changed)} ${changed === 1 ? "was" : "were"} changed elsewhere, so nothing happened to ${changed === 1 ? "it" : "them"}.`,
    onHold > 0 && `${countPosts(onHold)} ${onHold === 1 ? "stays on hold until you release it" : "stay on hold until you release them"}.`,
    uploading > 0
      && `${countPosts(uploading)} ${uploading === 1 ? "is" : "are"} being uploaded right now${action === "delete" ? " and cannot be deleted before that has ended" : ", so the version from before may still go out"}.`,
    maybePublic > 0
      && `${countPosts(maybePublic)} may be public already. Open ${maybePublic === 1 ? "it and check it" : "them and check each one"} on the platform first.`,
  ].filter(Boolean);
  return {
    tone: notes.length > 0 ? "warning" : affected > 0 ? "success" : "info",
    text: [`${countPosts(affected)} ${done}.`, ...notes].join(" "),
  };
}

export function jobStatusLabel(status: JobStatus): string {
  return status === "held" ? "on hold" : status.replace(/_/g, " ");
}

export function statusDotClass(status: JobStatus): string {
  switch (status) {
    case "published":
      return "bg-emerald-400";
    case "scheduled":
      return "bg-sky-400";
    case "held":
      return "bg-[var(--status-violet)]";
    case "queued":
      return "bg-amber-400";
    case "running":
      return "bg-indigo-400";
    case "needs_login":
    case "needs_human_action":
    case "failed":
      return "bg-rose-500";
    default:
      return "bg-zinc-500";
  }
}

export const formatCompactMetric = formatCompact;

export interface VideoGroup {
  key: string;
  channelId: string;
  targetDate: string;
  publishAt: string;
  episode: string;
  title: string;
  primaryJob: PublishJob;
  jobs: PublishJob[];
  activeJobs: PublishJob[];
  /** Waiting posts of this video whose account is switched off. The fields below leave them out. */
  pausedJobs: PublishJob[];
  /** Nothing of this video is left but posts whose account is switched off. */
  isPaused: boolean;
  status: JobStatus;
  hasAttention: boolean;
  hasFailed: boolean;
  hasHeld: boolean;
  hasQueued: boolean;
  /** When the next post of this video goes out. Leaves out posts on hold and published ones. */
  nextPublishAt?: string;
  hasPublished: boolean;
  hasDraft: boolean;
  hasCancelled: boolean;
  isOverdue: boolean;
  nextRetryAt?: string;
  videoBytes: number;
  maxAttempts: number;
  firstError?: string;
  issueJobs: PublishJob[];
}

/** Without `active`, every post counts as if its account were on. */
export function groupJobsByVideo(jobs: PublishJob[], active?: ActiveAccounts, nowMs = Date.now()): VideoGroup[] {
  const buckets = new Map<string, PublishJob[]>();
  for (const job of jobs) {
    const key = videoGroupKey(job);
    const list = buckets.get(key);
    if (list) list.push(job);
    else buckets.set(key, [job]);
  }

  const groups: VideoGroup[] = [];
  for (const [key, rawList] of buckets.entries()) {
    const sortedJobs = rawList
      .slice()
      .sort(
        (a, b) =>
          platformSortRank(a.platform) - platformSortRank(b.platform) ||
          a.platform.localeCompare(b.platform),
      );
    const nonCancelled = sortedJobs.filter(j => j.status !== "cancelled");
    const activeJobs = nonCancelled.length > 0 ? nonCancelled : sortedJobs;

    const pausedJobs = active ? activeJobs.filter(j => isPausedJob(j, active)) : [];
    const isPaused = pausedJobs.length === activeJobs.length;
    const liveJobs = isPaused ? [] : activeJobs.filter(j => !pausedJobs.includes(j));

    const primaryJob =
      (isPaused ? activeJobs : liveJobs)
        .slice()
        .sort(
          (a, b) =>
            jobUrgencyRank(a.status) - jobUrgencyRank(b.status) ||
            Number(Boolean(b.coverPath)) - Number(Boolean(a.coverPath)) ||
            platformSortRank(a.platform) - platformSortRank(b.platform),
        )[0] ?? sortedJobs[0];

    const issueJobs = liveJobs.filter(
      j => j.status === "needs_login" || j.status === "needs_human_action" || j.status === "failed",
    );
    const hasAttention = issueJobs.length > 0;
    const hasFailed = liveJobs.some(j => j.status === "failed");
    const hasHeld = liveJobs.some(j => j.status === "held");
    const waitingJobs = liveJobs.filter(
      j => j.status === "queued" || j.status === "scheduled" || j.status === "running",
    );
    const hasQueued = waitingJobs.length > 0;
    const nextPublishAt = waitingJobs.map(j => j.publishAt).filter(Boolean).sort()[0];
    const hasPublished = activeJobs.some(j => j.status === "published");
    const hasDraft = activeJobs.some(j => j.status === "draft");
    const hasCancelled = sortedJobs.some(j => j.status === "cancelled");

    const status = primaryJob.status;
    const nextRetryAt = liveJobs
      .filter(j => j.status === "queued" && j.nextRetryAt && Date.parse(j.nextRetryAt) > nowMs)
      .map(j => j.nextRetryAt!)
      .sort()[0];

    const isOverdue = liveJobs.some(j => {
      if (j.status !== "queued") return false;
      if (j.nextRetryAt && Date.parse(j.nextRetryAt) > nowMs) return false;
      const ms = Date.parse(j.publishAt);
      return Number.isFinite(ms) && ms < nowMs - 60_000;
    });

    const earliestPublishAt =
      activeJobs.map(j => j.publishAt).filter(Boolean).sort()[0] ?? primaryJob.publishAt;
    const videoBytes = sortedJobs.reduce((mx, j) => Math.max(mx, j.videoBytes ?? 0), 0);
    const maxAttempts = sortedJobs.reduce((mx, j) => Math.max(mx, j.attemptsCount ?? 0), 0);
    const firstError = issueJobs.find(j => j.lastError)?.lastError ?? activeJobs.find(j => j.lastError)?.lastError;

    groups.push({
      key,
      channelId: primaryJob.channelId,
      targetDate: primaryJob.targetDate,
      publishAt: earliestPublishAt,
      episode: primaryJob.episode,
      title: primaryJob.title,
      primaryJob,
      jobs: sortedJobs,
      activeJobs,
      pausedJobs,
      isPaused,
      status,
      hasAttention,
      hasFailed,
      hasHeld,
      hasQueued,
      nextPublishAt,
      hasPublished,
      hasDraft,
      hasCancelled,
      isOverdue,
      nextRetryAt,
      videoBytes,
      maxAttempts,
      firstError,
      issueJobs,
    });
  }

  return groups;
}

export function getSiblingJobs(allJobs: PublishJob[], targetJob: PublishJob): PublishJob[] {
  const targetKey = videoGroupKey(targetJob);
  return allJobs
    .filter(j => videoGroupKey(j) === targetKey)
    .sort(
      (a, b) =>
        platformSortRank(a.platform) - platformSortRank(b.platform) ||
        a.platform.localeCompare(b.platform),
    );
}

export interface VideoMetricIndex {
  byRemote: Map<string, VideoAnalyticsMetric>;
  byTitle: Map<string, VideoAnalyticsMetric>;
}

export function buildVideoMetricIndex(videos: VideoAnalyticsMetric[] = []): VideoMetricIndex {
  const byRemote = new Map<string, VideoAnalyticsMetric>();
  const byTitle = new Map<string, VideoAnalyticsMetric>();
  for (const m of videos) {
    if (m.remoteId) {
      byRemote.set(`${m.channelId}:${m.platform}:${m.remoteId}`, m);
    }
    const titleKey = normalizeTitleKey(m.title);
    if (titleKey) {
      const tk = `${m.channelId}:${m.platform}:${titleKey}`;
      const existing = byTitle.get(tk);
      if (!existing || m.views > existing.views) {
        byTitle.set(tk, m);
      }
    }
  }
  return { byRemote, byTitle };
}

export interface GroupPerformanceSummary {
  views: number;
  likes: number;
  comments: number;
  retentionPct?: number;
  avgWatchSeconds?: number;
  breakdown: Array<{ platform: string; views: number; likes: number; retentionPct?: number }>;
}

export function resolveGroupPerformance(
  group: Pick<VideoGroup, "jobs" | "channelId">,
  index: VideoMetricIndex,
): GroupPerformanceSummary | undefined {
  const matchedById = new Map<string, VideoAnalyticsMetric>();
  for (const j of group.jobs) {
    const m =
      (j.remoteId ? index.byRemote.get(`${j.channelId}:${j.platform}:${j.remoteId}`) : undefined) ??
      index.byTitle.get(`${j.channelId}:${j.platform}:${normalizeTitleKey(j.title)}`);
    if (m && !matchedById.has(m.id)) {
      matchedById.set(m.id, m);
    }
  }

  if (matchedById.size === 0) return undefined;

  const list = Array.from(matchedById.values()).sort(
    (a, b) => platformSortRank(a.platform) - platformSortRank(b.platform),
  );
  const views = list.reduce((s, m) => s + m.views, 0);
  const likes = list.reduce((s, m) => s + m.likes, 0);
  const comments = list.reduce((s, m) => s + m.comments, 0);
  const yt = list.find(m => m.platform === "youtube");
  const retentionPct =
    yt?.retentionPct ?? list.find(m => typeof m.retentionPct === "number")?.retentionPct;
  const avgWatchSeconds =
    yt?.avgWatchSeconds ?? list.find(m => typeof m.avgWatchSeconds === "number")?.avgWatchSeconds;

  return {
    views,
    likes,
    comments,
    retentionPct,
    avgWatchSeconds,
    breakdown: list.map(m => ({
      platform: m.platform,
      views: m.views,
      likes: m.likes,
      retentionPct: m.retentionPct,
    })),
  };
}

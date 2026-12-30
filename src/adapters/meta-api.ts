import { existsSync } from "node:fs";
import type { VesperaStore } from "../db.js";
import { maybePublic } from "../publish-once.js";
import { buildPublicMediaUrl } from "../media-signing.js";
import {
  ensureFreshMetaToken,
  INSTAGRAM_GRAPH_BASE,
  isExpectedAccount,
  lookupAccount,
  PUBLISH_TIMEOUT_MS,
  THREADS_GRAPH_BASE,
  timeLimited,
  wrongAccountMessage,
  type MetaOAuthPlatform,
} from "../oauth.js";
import type {
  ChannelAnalyticsSnapshot,
  ChannelConfig,
  ChannelConnection,
  CommentReplyItem,
  ExecutionResult,
  PublishJob,
} from "../types.js";
import type { AdapterExecutionOptions } from "./types.js";
import { decidePublishTiming } from "./edge-studio.js";

export interface MetaApiAdapterOptions {
  fetchImpl?: typeof fetch;
  mediaSigningSecret: string;
  resolvePublicBaseUrl: () => string | undefined;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
}

export interface MetaCommentDraft {
  remoteCommentId: string;
  videoRemoteId: string;
  videoTitle: string;
  videoUrl: string;
  commentUrl: string;
  authorName: string;
  authorHandle: string;
  authorAvatarUrl: string;
  text: string;
  publishedLabel: string;
  publishedAt?: string;
  likeCount: number;
  replyCount: number;
  likedByOwner: boolean;
  heartedByOwner: boolean;
  repliedByOwner: boolean;
  replies: CommentReplyItem[];
  authoritativeReplyState?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function composeCaptionText(job: PublishJob): string {
  const base = (job.payload.caption ?? job.payload.postText ?? job.payload.description ?? job.title ?? "").trim();
  const tags = Array.isArray(job.payload.hashtags)
    ? job.payload.hashtags.map(t => t.trim()).filter(Boolean).join(" ")
    : "";
  if (!tags) return base;
  return base ? `${base}\n\n${tags}` : tags;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function formatMetaError(status: number, body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const errObj = (body as { error?: { message?: string; code?: number; error_subcode?: number }; error_message?: string }).error;
    if (errObj?.message) {
      const code = errObj.code !== undefined ? ` code=${errObj.code}` : "";
      const sub = errObj.error_subcode !== undefined ? ` subcode=${errObj.error_subcode}` : "";
      return `${fallback} (HTTP ${status}${code}${sub}): ${errObj.message}`;
    }
    const em = (body as { error_message?: string }).error_message;
    if (em) return `${fallback} (HTTP ${status}): ${em}`;
  }
  return `${fallback} (HTTP ${status})`;
}

/**
 * The answer to the request that makes a post public had no id. Apart from a missing sign-in, an error
 * here does not prove that nothing went out.
 */
function publishStepFailed(status: number, body: unknown, fallback: string): ExecutionResult {
  const message = formatMetaError(status, body, fallback);
  return status === 401 ? { status: "needs_login", message } : maybePublic(message);
}

/**
 * Says why nothing may be published: the token no longer works, belongs to another account than the
 * channel names, or the platform does not answer. Undefined when the account is the right one.
 */
async function refuseOtherAccount(
  platform: MetaOAuthPlatform,
  accessToken: string,
  connection: ChannelConnection,
  fetchImpl: typeof fetch,
): Promise<ExecutionResult | undefined> {
  const name = platform === "instagram" ? "Instagram" : "Threads";
  const account = await lookupAccount(platform, accessToken, fetchImpl);
  if (account.state === "invalid_token") {
    return { status: "needs_login", message: `${name} no longer accepts the saved sign-in. Connect again.` };
  }
  if (account.state === "unavailable") {
    // "Timed out" lets the automatic retry take it up again.
    return { status: "failed", message: `Timed out: ${name} did not answer (${account.detail}). Nothing was published.` };
  }
  if (isExpectedAccount(account, connection)) return undefined;
  return {
    status: "needs_human_action",
    wrongAccount: true,
    observedHandle: account.label,
    message: `${wrongAccountMessage(account.label, connection.handle)} Nothing was published.`,
  };
}

/** A number the API really sent. Anything else is unknown, not zero. */
function metricValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The sum of the known numbers, or nothing when none is known. */
function knownSum(values: Array<number | undefined>): number | undefined {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length ? known.reduce((sum, value) => sum + value, 0) : undefined;
}

/** The numbers saved before, so that one the API leaves out does not turn into zero. */
function savedMetrics(store: VesperaStore, channelId: string, platform: MetaOAuthPlatform) {
  return new Map(store.listVideoMetrics({ channelId, platform }).map(metric => [metric.remoteId, metric]));
}

function assertHttpsBaseUrl(rawUrl: string | undefined): { ok: true; url: string } | { ok: false; message: string } {
  const clean = (rawUrl ?? "").trim().replace(/\/+$/, "");
  if (!clean) {
    return {
      ok: false,
      message: "Set VESPERA_PUBLIC_BASE_URL (e.g. https://vespera.example.com) so Meta can fetch signed media URLs.",
    };
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        message: `Meta requires an HTTPS public media URL (got '${clean}'). Set VESPERA_PUBLIC_BASE_URL to your HTTPS origin.`,
      };
    }
    return { ok: true, url: clean };
  } catch {
    return {
      ok: false,
      message: `Invalid VESPERA_PUBLIC_BASE_URL '${clean}'.`,
    };
  }
}

export class MetaApiAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;

  constructor(
    private readonly store: VesperaStore,
    private readonly opts: MetaApiAdapterOptions,
  ) {
    this.fetchImpl = timeLimited(opts.fetchImpl ?? fetch);
    this.pollIntervalMs = opts.pollIntervalMs ?? 3_000;
    this.pollTimeoutMs = opts.pollTimeoutMs ?? 90_000;
  }

  async executeInstagram(
    job: PublishJob,
    channel: ChannelConfig,
    connection: ChannelConnection,
    options: AdapterExecutionOptions = {},
  ): Promise<ExecutionResult> {
    const timing = decidePublishTiming(job);
    if (timing.mode === "too_early") {
      return {
        status: "queued",
        message: timing.reason ?? `Skipped Instagram Reel because slot (${job.publishAt}) is still in the future.`,
      };
    }
    if (timing.mode === "past_slot_blocked") {
      return { status: "needs_human_action", message: timing.reason ?? "Scheduled slot has passed." };
    }

    const tokenInfo = await ensureFreshMetaToken(this.store, channel.id, "instagram", this.fetchImpl);
    if (!tokenInfo?.accessToken) {
      return {
        status: "needs_login",
        message: "Instagram OAuth token missing. Click Connect on Instagram to authorize via official Meta OAuth.",
      };
    }
    const igUserId = tokenInfo.userId;
    if (!igUserId) {
      return {
        status: "needs_login",
        message: "Instagram user ID could not be resolved from OAuth token. Re-authorize Instagram OAuth.",
      };
    }

    const refused = await refuseOtherAccount("instagram", tokenInfo.accessToken, connection, this.fetchImpl);
    if (refused) return refused;

    if (!job.videoPath || !existsSync(job.videoPath)) {
      return {
        status: "failed",
        message: `Missing video file for Instagram Reel: '${job.videoPath}'.`,
      };
    }

    const baseCheck = assertHttpsBaseUrl(this.opts.resolvePublicBaseUrl());
    if (!baseCheck.ok) {
      return { status: "needs_human_action", message: baseCheck.message };
    }

    if (options.dryRun) {
      return {
        status: "queued",
        dryRun: true,
        message: `Dry-run passed: Instagram Graph API ready (${connection.handle}, user=${igUserId}).`,
      };
    }

    const videoUrl = buildPublicMediaUrl(baseCheck.url, job.videoPath, this.opts.mediaSigningSecret, 2700);
    const caption = truncateText(composeCaptionText(job), 2200);
    const form = new URLSearchParams({
      media_type: "REELS",
      video_url: videoUrl,
      caption,
      share_to_feed: "true",
      access_token: tokenInfo.accessToken,
    });
    if (job.coverPath && existsSync(job.coverPath)) {
      form.set(
        "cover_url",
        buildPublicMediaUrl(baseCheck.url, job.coverPath, this.opts.mediaSigningSecret, 2700),
      );
    }

    // Step 1: Create Reel container
    const createRes = await this.fetchImpl(`${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(igUserId)}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const createJson = (await createRes.json().catch(() => ({}))) as { id?: string; error?: unknown };
    if (!createRes.ok || !createJson.id) {
      return {
        status: createRes.status === 401 ? "needs_login" : "failed",
        message: formatMetaError(createRes.status, createJson, "Instagram media container creation failed"),
      };
    }
    const creationId = String(createJson.id);

    // Step 2: Poll container processing status until FINISHED
    const deadline = Date.now() + this.pollTimeoutMs;
    let ready = false;
    while (Date.now() <= deadline) {
      const statusUrl =
        `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(creationId)}`
        + `?fields=status_code,status&access_token=${encodeURIComponent(tokenInfo.accessToken)}`;
      // A status read that gets no answer changes nothing, so it is asked again.
      const statusRes = await this.fetchImpl(statusUrl).catch(() => undefined);
      if (!statusRes) {
        await sleep(this.pollIntervalMs);
        continue;
      }
      const statusJson = (await statusRes.json().catch(() => ({}))) as {
        status_code?: string;
        status?: string;
        error?: unknown;
      };
      if (!statusRes.ok) {
        return {
          status: "failed",
          message: formatMetaError(statusRes.status, statusJson, "Instagram container status check failed"),
        };
      }
      const code = (statusJson.status_code ?? "").toUpperCase();
      if (code === "FINISHED" || code === "PUBLISHED") {
        ready = true;
        break;
      }
      if (code === "ERROR" || code === "EXPIRED") {
        return {
          status: "failed",
          message: `Instagram Reel processing failed (${code}): ${statusJson.status ?? "unknown error"}.`,
        };
      }
      await sleep(this.pollIntervalMs);
    }

    if (!ready) {
      return {
        status: "failed",
        message: `Instagram Reel container '${creationId}' timed out waiting for FINISHED status.`,
      };
    }

    // Step 3: Publish container
    const publishRes = await this.fetchImpl(`${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(igUserId)}/media_publish`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        creation_id: creationId,
        access_token: tokenInfo.accessToken,
      }),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });
    const publishJson = (await publishRes.json().catch(() => ({}))) as { id?: string; error?: unknown };
    if (!publishRes.ok || !publishJson.id) {
      return publishStepFailed(publishRes.status, publishJson, "Instagram Reel publish failed");
    }
    const mediaId = String(publishJson.id);

    // Step 4: Resolve permalink
    let permalink: string | undefined;
    try {
      const metaRes = await this.fetchImpl(
        `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(mediaId)}?fields=id,permalink&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
      );
      if (metaRes.ok) {
        const metaJson = (await metaRes.json()) as { permalink?: string };
        permalink = metaJson.permalink;
      }
    } catch {
      // Permalink lookup is best-effort after verified publish.
    }

    // Optional follow-up first comment
    const followUp = job.payload.followUpComment?.trim();
    if (followUp) {
      await this.fetchImpl(`${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(mediaId)}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          message: followUp,
          access_token: tokenInfo.accessToken,
        }),
      }).catch(() => {});
    }

    return {
      status: "published",
      remoteId: mediaId,
      remoteUrl: permalink,
      message: `Published Instagram Reel for ${connection.handle} via official Instagram Graph API.`,
    };
  }

  async executeThreads(
    job: PublishJob,
    channel: ChannelConfig,
    connection: ChannelConnection,
    options: AdapterExecutionOptions = {},
  ): Promise<ExecutionResult> {
    const timing = decidePublishTiming(job);
    if (timing.mode === "too_early") {
      return {
        status: "queued",
        message: timing.reason ?? `Skipped Threads post because slot (${job.publishAt}) is still in the future.`,
      };
    }
    if (timing.mode === "past_slot_blocked") {
      return { status: "needs_human_action", message: timing.reason ?? "Scheduled slot has passed." };
    }

    const tokenInfo = await ensureFreshMetaToken(this.store, channel.id, "threads", this.fetchImpl);
    if (!tokenInfo?.accessToken) {
      return {
        status: "needs_login",
        message: "Threads OAuth token missing. Click Connect on Threads to authorize via official Meta OAuth.",
      };
    }
    const threadsUserId = tokenInfo.userId;
    if (!threadsUserId) {
      return {
        status: "needs_login",
        message: "Threads user ID could not be resolved from OAuth token. Re-authorize Threads OAuth.",
      };
    }

    const refused = await refuseOtherAccount("threads", tokenInfo.accessToken, connection, this.fetchImpl);
    if (refused) return refused;

    const hasVideo = Boolean(job.videoPath && existsSync(job.videoPath));
    const hasImage = !hasVideo && Boolean(job.coverPath && existsSync(job.coverPath));
    const text = truncateText(composeCaptionText(job), 500);

    if (hasVideo || hasImage) {
      const baseCheck = assertHttpsBaseUrl(this.opts.resolvePublicBaseUrl());
      if (!baseCheck.ok) {
        return { status: "needs_human_action", message: baseCheck.message };
      }
      if (options.dryRun) {
        return {
          status: "queued",
          dryRun: true,
          message: `Dry-run passed: Threads API ready (${connection.handle}, media=${hasVideo ? "VIDEO" : "IMAGE"}).`,
        };
      }
    } else if (options.dryRun) {
      return {
        status: "queued",
        dryRun: true,
        message: `Dry-run passed: Threads API ready (${connection.handle}, media=TEXT).`,
      };
    }

    const form = new URLSearchParams({
      text,
      access_token: tokenInfo.accessToken,
    });

    if (hasVideo) {
      const baseCheck = assertHttpsBaseUrl(this.opts.resolvePublicBaseUrl());
      if (!baseCheck.ok) return { status: "needs_human_action", message: baseCheck.message };
      form.set("media_type", "VIDEO");
      form.set("video_url", buildPublicMediaUrl(baseCheck.url, job.videoPath, this.opts.mediaSigningSecret, 2700));
    } else if (hasImage && job.coverPath) {
      const baseCheck = assertHttpsBaseUrl(this.opts.resolvePublicBaseUrl());
      if (!baseCheck.ok) return { status: "needs_human_action", message: baseCheck.message };
      form.set("media_type", "IMAGE");
      form.set("image_url", buildPublicMediaUrl(baseCheck.url, job.coverPath, this.opts.mediaSigningSecret, 2700));
    } else {
      form.set("media_type", "TEXT");
    }

    // Step 1: Create Threads container
    const createRes = await this.fetchImpl(`${THREADS_GRAPH_BASE}/${encodeURIComponent(threadsUserId)}/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const createJson = (await createRes.json().catch(() => ({}))) as { id?: string; error?: unknown };
    if (!createRes.ok || !createJson.id) {
      return {
        status: createRes.status === 401 ? "needs_login" : "failed",
        message: formatMetaError(createRes.status, createJson, "Threads container creation failed"),
      };
    }
    const creationId = String(createJson.id);

    // Step 2: Poll processing status for media containers
    if (hasVideo || hasImage) {
      const deadline = Date.now() + this.pollTimeoutMs;
      let ready = false;
      while (Date.now() <= deadline) {
        const statusUrl =
          `${THREADS_GRAPH_BASE}/${encodeURIComponent(creationId)}`
          + `?fields=status,error_message&access_token=${encodeURIComponent(tokenInfo.accessToken)}`;
        const statusRes = await this.fetchImpl(statusUrl).catch(() => undefined);
        if (!statusRes) {
          await sleep(this.pollIntervalMs);
          continue;
        }
        const statusJson = (await statusRes.json().catch(() => ({}))) as {
          status?: string;
          error_message?: string;
          error?: unknown;
        };
        if (!statusRes.ok) {
          return {
            status: "failed",
            message: formatMetaError(statusRes.status, statusJson, "Threads container status check failed"),
          };
        }
        const status = (statusJson.status ?? "").toUpperCase();
        if (status === "FINISHED" || status === "PUBLISHED") {
          ready = true;
          break;
        }
        if (status === "ERROR" || status === "EXPIRED") {
          return {
            status: "failed",
            message: `Threads media processing failed (${status}): ${statusJson.error_message ?? "unknown error"}.`,
          };
        }
        await sleep(this.pollIntervalMs);
      }
      if (!ready) {
        return {
          status: "failed",
          message: `Threads container '${creationId}' timed out waiting for FINISHED status.`,
        };
      }
    }

    // Step 3: Publish container
    const publishRes = await this.fetchImpl(
      `${THREADS_GRAPH_BASE}/${encodeURIComponent(threadsUserId)}/threads_publish`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          creation_id: creationId,
          access_token: tokenInfo.accessToken,
        }),
        signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
      },
    );
    const publishJson = (await publishRes.json().catch(() => ({}))) as { id?: string; error?: unknown };
    if (!publishRes.ok || !publishJson.id) {
      return publishStepFailed(publishRes.status, publishJson, "Threads publish failed");
    }
    const postId = String(publishJson.id);

    // Step 4: Resolve permalink
    let permalink: string | undefined;
    try {
      const metaRes = await this.fetchImpl(
        `${THREADS_GRAPH_BASE}/${encodeURIComponent(postId)}?fields=id,permalink&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
      );
      if (metaRes.ok) {
        const metaJson = (await metaRes.json()) as { permalink?: string };
        permalink = metaJson.permalink;
      }
    } catch {
      // Best-effort permalink lookup.
    }

    return {
      status: "published",
      remoteId: postId,
      remoteUrl: permalink,
      message: `Published Threads post for ${connection.handle} via official Threads API.`,
    };
  }
}

export async function collectInstagramApiAnalytics(
  store: VesperaStore,
  channel: ChannelConfig,
  conn: ChannelConnection,
  fetchImpl: typeof fetch = fetch,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  fetchImpl = timeLimited(fetchImpl);
  const tokenInfo = await ensureFreshMetaToken(store, channel.id, "instagram", fetchImpl);
  if (!tokenInfo?.accessToken) {
    const snapshot = store.recordChannelSnapshot({
      channelId: channel.id,
      platform: "instagram",
      capturedAt,
      note: "Instagram OAuth token missing",
      rawJson: { source: "instagram_graph_api", error: "missing_token" },
    });
    return { snapshot, videosUpserted: 0 };
  }

  const profileRes = await fetchImpl(
    `${INSTAGRAM_GRAPH_BASE}/me?fields=user_id,id,username,followers_count,media_count&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
  );
  if (!profileRes.ok) {
    const errJson = await profileRes.json().catch(() => ({}));
    const snapshot = store.recordChannelSnapshot({
      channelId: channel.id,
      platform: "instagram",
      capturedAt,
      note: formatMetaError(profileRes.status, errJson, "Instagram API profile read failed"),
      rawJson: { source: "instagram_graph_api", status: profileRes.status },
    });
    return { snapshot, videosUpserted: 0 };
  }

  const profile = (await profileRes.json()) as {
    user_id?: string | number;
    id?: string | number;
    username?: string;
    followers_count?: number;
    media_count?: number;
  };
  const userId = String(profile.user_id ?? profile.id ?? tokenInfo.userId ?? "me");
  if (userId && userId !== "me") {
    store.setConnectionMetadata(channel.id, "instagram", { instagramUserId: userId });
  }
  store.touchConnectionVerified(channel.id, "instagram", capturedAt);

  const saved = savedMetrics(store, channel.id, "instagram");
  const allViews: Array<number | undefined> = [];
  const allLikes: Array<number | undefined> = [];
  let videosUpserted = 0;

  const mediaRes = await fetchImpl(
    `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(userId)}/media`
      + `?fields=id,caption,permalink,timestamp,like_count,comments_count,media_type&limit=25`
      + `&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
  );
  if (mediaRes.ok) {
    const mediaJson = (await mediaRes.json()) as {
      data?: Array<{
        id: string;
        caption?: string;
        permalink?: string;
        timestamp?: string;
        like_count?: number;
        comments_count?: number;
        media_type?: string;
      }>;
    };
    for (const item of mediaJson.data ?? []) {
      let views: number | undefined;
      let shares: number | undefined;
      let saves: number | undefined;
      try {
        const insRes = await fetchImpl(
          `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(item.id)}/insights`
            + `?metric=views,reach,saved,shares&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
        );
        if (insRes.ok) {
          const insJson = (await insRes.json()) as {
            data?: Array<{ name: string; values?: Array<{ value?: number }> }>;
          };
          for (const metric of insJson.data ?? []) {
            const val = metricValue(metric.values?.[0]?.value);
            if (val === undefined) continue;
            if (metric.name === "views" || (metric.name === "reach" && views === undefined)) views = val;
            else if (metric.name === "shares") shares = val;
            else if (metric.name === "saved") saves = val;
          }
        }
      } catch {
        // Some media types leave out certain insight numbers. Those stay as they were.
      }
      const known = saved.get(String(item.id));
      views ??= known?.views;
      shares ??= known?.shares;
      saves ??= known?.saves;
      const likes = metricValue(item.like_count) ?? known?.likes;
      const comments = metricValue(item.comments_count) ?? known?.comments;
      allViews.push(views);
      allLikes.push(likes);
      const title = (item.caption ?? "").split(/\r?\n/)[0]?.trim().slice(0, 120) || `Instagram ${item.media_type ?? "Post"}`;
      store.upsertVideoMetric({
        channelId: channel.id,
        platform: "instagram",
        remoteId: String(item.id),
        title,
        url: item.permalink,
        publishedAt: item.timestamp,
        // The table has no "unknown", so a video without any number yet starts at 0.
        views: views ?? 0,
        likes: likes ?? 0,
        comments: comments ?? 0,
        shares: shares ?? 0,
        saves: saves ?? 0,
        capturedAt,
      });
      videosUpserted += 1;
    }
  }

  const snapshot = store.recordChannelSnapshot({
    channelId: channel.id,
    platform: "instagram",
    capturedAt,
    followers: typeof profile.followers_count === "number" ? profile.followers_count : undefined,
    totalViews: knownSum(allViews),
    totalLikes: knownSum(allLikes),
    totalVideos: metricValue(profile.media_count) ?? (mediaRes.ok ? videosUpserted : undefined),
    note: `Synced Instagram via Graph API (${profile.username ? `@${profile.username}` : conn.handle})`,
    rawJson: { source: "instagram_graph_api", username: profile.username, videosUpserted },
  });

  return { snapshot, videosUpserted };
}

export async function collectThreadsApiAnalytics(
  store: VesperaStore,
  channel: ChannelConfig,
  conn: ChannelConnection,
  fetchImpl: typeof fetch = fetch,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  fetchImpl = timeLimited(fetchImpl);
  const tokenInfo = await ensureFreshMetaToken(store, channel.id, "threads", fetchImpl);
  if (!tokenInfo?.accessToken) {
    const snapshot = store.recordChannelSnapshot({
      channelId: channel.id,
      platform: "threads",
      capturedAt,
      note: "Threads OAuth token missing",
      rawJson: { source: "threads_api", error: "missing_token" },
    });
    return { snapshot, videosUpserted: 0 };
  }

  const profileRes = await fetchImpl(
    `${THREADS_GRAPH_BASE}/me?fields=id,username&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
  );
  if (!profileRes.ok) {
    const errJson = await profileRes.json().catch(() => ({}));
    const snapshot = store.recordChannelSnapshot({
      channelId: channel.id,
      platform: "threads",
      capturedAt,
      note: formatMetaError(profileRes.status, errJson, "Threads API profile read failed"),
      rawJson: { source: "threads_api", status: profileRes.status },
    });
    return { snapshot, videosUpserted: 0 };
  }

  const profile = (await profileRes.json()) as { id?: string | number; username?: string };
  const userId = String(profile.id ?? tokenInfo.userId ?? "me");
  if (userId && userId !== "me") {
    store.setConnectionMetadata(channel.id, "threads", { threadsUserId: userId });
  }
  store.touchConnectionVerified(channel.id, "threads", capturedAt);

  let followers: number | undefined;
  let totalViews: number | undefined;
  let totalLikes: number | undefined;
  try {
    const insRes = await fetchImpl(
      `${THREADS_GRAPH_BASE}/${encodeURIComponent(userId)}/threads_insights`
        + `?metric=followers_count,views,likes,replies,reposts&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
    );
    if (insRes.ok) {
      const insJson = (await insRes.json()) as {
        data?: Array<{
          name: string;
          total_value?: { value?: number };
          values?: Array<{ value?: number }>;
        }>;
      };
      for (const m of insJson.data ?? []) {
        const val = m.total_value?.value ?? m.values?.[0]?.value;
        if (typeof val !== "number" || !Number.isFinite(val)) continue;
        if (m.name === "followers_count") followers = val;
        else if (m.name === "views") totalViews = val;
        else if (m.name === "likes") totalLikes = val;
      }
    }
  } catch {
    // Profile insights may not be available on brand-new accounts.
  }

  let videosUpserted = 0;
  const listRes = await fetchImpl(
    `${THREADS_GRAPH_BASE}/${encodeURIComponent(userId)}/threads`
      + `?fields=id,text,permalink,timestamp&limit=25&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
  );
  if (listRes.ok) {
    const listJson = (await listRes.json()) as {
      data?: Array<{ id: string; text?: string; permalink?: string; timestamp?: string }>;
    };
    const saved = savedMetrics(store, channel.id, "threads");
    for (const item of listJson.data ?? []) {
      // This list has no numbers, so what is saved stays.
      const known = saved.get(String(item.id));
      const title = (item.text ?? "").split(/\r?\n/)[0]?.trim().slice(0, 120) || "Threads Post";
      store.upsertVideoMetric({
        channelId: channel.id,
        platform: "threads",
        remoteId: String(item.id),
        title,
        url: item.permalink,
        publishedAt: item.timestamp,
        views: known?.views ?? 0,
        likes: known?.likes ?? 0,
        comments: known?.comments ?? 0,
        shares: known?.shares ?? 0,
        saves: known?.saves ?? 0,
        capturedAt,
      });
      videosUpserted += 1;
    }
  }

  const snapshot = store.recordChannelSnapshot({
    channelId: channel.id,
    platform: "threads",
    capturedAt,
    followers,
    totalViews,
    totalLikes,
    totalVideos: listRes.ok ? videosUpserted : undefined,
    note: `Synced Threads via official API (${profile.username ? `@${profile.username}` : conn.handle})`,
    rawJson: { source: "threads_api", username: profile.username, videosUpserted },
  });

  return { snapshot, videosUpserted };
}

export async function syncInstagramApiComments(
  store: VesperaStore,
  channel: ChannelConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ comments: MetaCommentDraft[]; error?: string }> {
  fetchImpl = timeLimited(fetchImpl);
  const tokenInfo = await ensureFreshMetaToken(store, channel.id, "instagram", fetchImpl);
  if (!tokenInfo?.accessToken) {
    return { comments: [], error: "Instagram OAuth token missing." };
  }
  const userId = tokenInfo.userId ?? "me";
  const mediaRes = await fetchImpl(
    `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(userId)}/media`
      + `?fields=id,caption,permalink&limit=15&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
  );
  if (!mediaRes.ok) {
    const err = await mediaRes.json().catch(() => ({}));
    return { comments: [], error: formatMetaError(mediaRes.status, err, "Instagram media list failed") };
  }
  const mediaJson = (await mediaRes.json()) as {
    data?: Array<{ id: string; caption?: string; permalink?: string }>;
  };

  const drafts: MetaCommentDraft[] = [];
  for (const media of mediaJson.data ?? []) {
    const cRes = await fetchImpl(
      `${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(media.id)}/comments`
        + `?fields=id,text,username,timestamp,like_count&limit=25&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
    );
    if (!cRes.ok) continue;
    const cJson = (await cRes.json()) as {
      data?: Array<{ id: string; text?: string; username?: string; timestamp?: string; like_count?: number }>;
    };
    const videoTitle = (media.caption ?? "").split(/\r?\n/)[0]?.trim().slice(0, 120) || "Instagram Reel";
    for (const item of cJson.data ?? []) {
      const username = (item.username ?? "instagram_user").trim();
      drafts.push({
        remoteCommentId: String(item.id),
        videoRemoteId: String(media.id),
        videoTitle,
        videoUrl: media.permalink ?? "https://www.instagram.com/",
        commentUrl: media.permalink ?? "https://www.instagram.com/",
        authorName: username,
        authorHandle: username.startsWith("@") ? username : `@${username}`,
        authorAvatarUrl: "",
        text: item.text ?? "",
        publishedLabel: item.timestamp ? item.timestamp.slice(0, 10) : "",
        publishedAt: item.timestamp,
        likeCount: Number(item.like_count ?? 0),
        replyCount: 0,
        likedByOwner: false,
        heartedByOwner: false,
        repliedByOwner: false,
        replies: [],
      });
    }
  }
  return { comments: drafts };
}

/** A reply is public too, so it only goes out from the account the channel names. */
async function assertReplyAccount(
  store: VesperaStore,
  channelId: string,
  platform: MetaOAuthPlatform,
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const connection = store.getChannel(channelId)?.connections.find(c => c.platform === platform);
  if (!connection) return;
  const refused = await refuseOtherAccount(platform, accessToken, connection, fetchImpl);
  if (refused) throw Object.assign(new Error(refused.message.replace("Nothing was published.", "No reply was sent.")), { statusCode: 409 });
}

export async function replyInstagramApiComment(
  store: VesperaStore,
  channelId: string,
  remoteCommentId: string,
  replyText: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ replyId?: string }> {
  fetchImpl = timeLimited(fetchImpl);
  const tokenInfo = await ensureFreshMetaToken(store, channelId, "instagram", fetchImpl);
  if (!tokenInfo?.accessToken) {
    throw new Error("Instagram OAuth token is required for direct comment replies.");
  }
  await assertReplyAccount(store, channelId, "instagram", tokenInfo.accessToken, fetchImpl);
  const res = await fetchImpl(`${INSTAGRAM_GRAPH_BASE}/${encodeURIComponent(remoteCommentId)}/replies`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      message: replyText,
      access_token: tokenInfo.accessToken,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as { id?: string; error?: unknown };
  if (!res.ok) {
    throw new Error(formatMetaError(res.status, json, "Instagram comment reply failed"));
  }
  return { replyId: json.id ? String(json.id) : undefined };
}

export async function syncThreadsApiComments(
  store: VesperaStore,
  channel: ChannelConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ comments: MetaCommentDraft[]; error?: string }> {
  fetchImpl = timeLimited(fetchImpl);
  const tokenInfo = await ensureFreshMetaToken(store, channel.id, "threads", fetchImpl);
  if (!tokenInfo?.accessToken) {
    return { comments: [], error: "Threads OAuth token missing." };
  }
  const userId = tokenInfo.userId ?? "me";
  const listRes = await fetchImpl(
    `${THREADS_GRAPH_BASE}/${encodeURIComponent(userId)}/threads`
      + `?fields=id,text,permalink&limit=15&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
  );
  if (!listRes.ok) {
    const err = await listRes.json().catch(() => ({}));
    return { comments: [], error: formatMetaError(listRes.status, err, "Threads post list failed") };
  }
  const listJson = (await listRes.json()) as {
    data?: Array<{ id: string; text?: string; permalink?: string }>;
  };

  const drafts: MetaCommentDraft[] = [];
  for (const post of listJson.data ?? []) {
    const rRes = await fetchImpl(
      `${THREADS_GRAPH_BASE}/${encodeURIComponent(post.id)}/replies`
        + `?fields=id,text,username,timestamp,permalink&limit=25&access_token=${encodeURIComponent(tokenInfo.accessToken)}`,
    );
    if (!rRes.ok) continue;
    const rJson = (await rRes.json()) as {
      data?: Array<{ id: string; text?: string; username?: string; timestamp?: string; permalink?: string }>;
    };
    const videoTitle = (post.text ?? "").split(/\r?\n/)[0]?.trim().slice(0, 120) || "Threads Post";
    for (const item of rJson.data ?? []) {
      const username = (item.username ?? "threads_user").trim();
      drafts.push({
        remoteCommentId: String(item.id),
        videoRemoteId: String(post.id),
        videoTitle,
        videoUrl: post.permalink ?? "https://www.threads.net/",
        commentUrl: item.permalink ?? post.permalink ?? "https://www.threads.net/",
        authorName: username,
        authorHandle: username.startsWith("@") ? username : `@${username}`,
        authorAvatarUrl: "",
        text: item.text ?? "",
        publishedLabel: item.timestamp ? item.timestamp.slice(0, 10) : "",
        publishedAt: item.timestamp,
        likeCount: 0,
        replyCount: 0,
        likedByOwner: false,
        heartedByOwner: false,
        repliedByOwner: false,
        replies: [],
      });
    }
  }
  return { comments: drafts };
}

export async function replyThreadsApiComment(
  store: VesperaStore,
  channelId: string,
  remoteReplyToId: string,
  replyText: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ replyId?: string }> {
  fetchImpl = timeLimited(fetchImpl);
  const tokenInfo = await ensureFreshMetaToken(store, channelId, "threads", fetchImpl);
  if (!tokenInfo?.accessToken || !tokenInfo.userId) {
    throw new Error("Threads OAuth token is required for direct replies.");
  }
  await assertReplyAccount(store, channelId, "threads", tokenInfo.accessToken, fetchImpl);

  const createRes = await fetchImpl(
    `${THREADS_GRAPH_BASE}/${encodeURIComponent(tokenInfo.userId)}/threads`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        media_type: "TEXT",
        text: truncateText(replyText, 500),
        reply_to_id: remoteReplyToId,
        access_token: tokenInfo.accessToken,
      }),
    },
  );
  const createJson = (await createRes.json().catch(() => ({}))) as { id?: string; error?: unknown };
  if (!createRes.ok || !createJson.id) {
    throw new Error(formatMetaError(createRes.status, createJson, "Threads reply container creation failed"));
  }

  const publishRes = await fetchImpl(
    `${THREADS_GRAPH_BASE}/${encodeURIComponent(tokenInfo.userId)}/threads_publish`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        creation_id: String(createJson.id),
        access_token: tokenInfo.accessToken,
      }),
    },
  );
  const publishJson = (await publishRes.json().catch(() => ({}))) as { id?: string; error?: unknown };
  if (!publishRes.ok) {
    throw new Error(formatMetaError(publishRes.status, publishJson, "Threads reply publish failed"));
  }
  return { replyId: publishJson.id ? String(publishJson.id) : undefined };
}

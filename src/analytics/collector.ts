import type { Page } from "playwright";
import {
  clearProfileSessionRestore,
  detectAuthOrChallengeSnapshot,
  extractYouTubeChannelIdFromUrl,
  formatFriendlyError,
  launchChannelEdge,
  normalizeHandle,
  resolveYouTubeChannelIdFromHandle,
  switchYouTubeBrandAccount,
  verifyNonYouTubeHandleIfObserved,
  verifyYouTubeChannelIdentity,
  withChannelProfileLock,
} from "../adapters/edge-studio.js";
import { SYNC_TIME_LIMIT_MS } from "../adapters/profile-lock.js";
import { collectInstagramApiAnalytics, collectThreadsApiAnalytics } from "../adapters/meta-api.js";
import { applyPostPublishAutomations, dispatchWebhookEvent } from "../automations/engine.js";
import type { VesperaStore } from "../db.js";
import type {
  ChannelAnalyticsSnapshot,
  ChannelConfig,
  ChannelConnection,
  VideoAnalyticsMetric,
  YouTubeMonetizationSnapshot,
} from "../types.js";
import { blockHeavyResources, isPageUnavailable, openPage, waitForStableCount } from "./page-load.js";
import {
  describeTikTokZeroViews,
  findListedPosts,
  findPostsMissingOnPlatform,
  isPublicTikTokVideo,
  TIKTOK_STUDIO_CONTENT_URL,
  watchTikTokPostList,
  type TikTokListedVideo,
} from "./tiktok-studio.js";

export { findPostsMissingOnPlatform };

export type ListedVideo = Pick<TikTokListedVideo, "id" | "caption" | "url" | "createTime" | "privacy">;

export interface ConnectionError {
  channelId: string;
  platform: string;
  message: string;
}

interface ScrapeResult {
  snapshot: ChannelAnalyticsSnapshot;
  videosUpserted: number;
  /** What the platform itself lists, when the whole list page could be read. */
  listed?: { videos: ListedVideo[]; complete: boolean };
}

/** The subscriber count on the Studio dashboard. A target such as "500 subscribers" is not the count. */
export function parseYouTubeSubscriberText(bodyText: string): number | undefined {
  const current = /current subscribers[\s\S]{0,60}?([0-9][0-9,.KMB]*)/i.exec(bodyText)
    ?? /(?<!(?:\bof|\breach|\bget|\bneed|\bleast|\bto|\/)\s*)(?<![0-9,.])([0-9][0-9,.KMB]*)\s+subscribers\b/i.exec(bodyText);
  return parseCompactMetric(current?.[1]);
}

const X_STATUS_URL = /^(?:https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com)?\/([A-Za-z0-9_]+)\/status\/\d+/i;

/** The account a post on X belongs to, from its address. */
export function xPostOwner(url: string | undefined): string | undefined {
  return X_STATUS_URL.exec(url ?? "")?.[1]?.toLowerCase();
}

/** Reposts and other people's posts on a profile are not the channel's own views. */
export function filterOwnXPosts<T extends { url: string }>(posts: T[], handle: string): T[] {
  const own = normalizeHandle(handle);
  return own ? posts.filter(post => xPostOwner(post.url) === own) : [];
}

/** upsertVideoMetric stores a missing count as 0, so a count that was not read is handed the old one. */
function previousMetrics(store: VesperaStore, channelId: string, platform: string): Map<string, VideoAnalyticsMetric> {
  return new Map(store.listVideoMetrics({ channelId, platform }).map(video => [video.remoteId, video]));
}

export function parseCompactMetric(raw?: string | null): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/,/g, "");
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([KMB])?$/i.exec(cleaned);
  if (!match) {
    const digitsOnly = cleaned.replace(/[^0-9]/g, "");
    if (!digitsOnly) return undefined;
    const n = Number(digitsOnly);
    return Number.isFinite(n) ? n : undefined;
  }
  const value = Number(match[1]);
  const suffix = (match[2] ?? "").toUpperCase();
  const multiplier = suffix === "K" ? 1_000 : suffix === "M" ? 1_000_000 : suffix === "B" ? 1_000_000_000 : 1;
  return Math.round(value * multiplier);
}

/** Extract integer like count from YouTube Studio likes cell text without misreading ratio percentages like "100.0%". */
export function parseYouTubeLikesCell(text: string): number {
  const cleaned = (text ?? "").trim();
  if (!cleaned) return 0;
  const parenMatch = /\(([0-9][0-9,.KMB]*)\)/i.exec(cleaned);
  if (parenMatch) return parseCompactMetric(parenMatch[1]) ?? 0;

  const explicitLikes = /([0-9][0-9,.KMB]*)\s*likes?/i.exec(cleaned);
  if (explicitLikes) return parseCompactMetric(explicitLikes[1]) ?? 0;

  const lines = cleaned
    .split(/\r?\n|\s+/)
    .map(t => t.trim())
    .filter(t => t && !t.includes("%"));
  for (const token of lines.reverse()) {
    if (/^[0-9][0-9,.]*[KMB]?$/i.test(token)) {
      return parseCompactMetric(token) ?? 0;
    }
  }
  return 0;
}

/** Parse numeric seconds from duration strings like "0:48", "1:04", or "00:01:02". */
export function parseDurationToSeconds(raw?: string | null): number | undefined {
  const cleaned = (raw ?? "").trim();
  if (!cleaned) return undefined;
  const parts = cleaned.split(":").map(p => Number(p.trim()));
  if (parts.some(n => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
  if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  return undefined;
}

/** Parse percentage strings like "74.2%" or "68%" into numeric percentage values. */
export function parsePercentageMetric(raw?: string | null): number | undefined {
  const cleaned = (raw ?? "").replace(/,/g, "").trim();
  const match = /([0-9]+(?:\.[0-9]+)?)\s*%/.exec(cleaned);
  if (!match) return undefined;
  const val = Number(match[1]);
  return Number.isFinite(val) ? Number(val.toFixed(2)) : undefined;
}

/** Extract views, integer likes, and duration seconds from public YouTube watch-page HTML. */
export function parseYouTubeWatchPageStats(html: string): {
  views?: number;
  likes?: number;
  durationSeconds?: number;
} {
  if (!html) return {};
  const viewMatch = /"viewCount":"(\d+)"/.exec(html);
  const likeJsonMatch = /"likeCount":(\d+)/.exec(html);
  const likeAccessibilityMatch = /like this video along with ([0-9,]+) other/i.exec(html);
  const likeLabelMatch = /"label":"([0-9,]+)\s+likes"/i.exec(html);
  const durMatch = /"lengthSeconds":"(\d+)"/.exec(html);

  const views = viewMatch ? Number(viewMatch[1]) : undefined;
  const likes = likeJsonMatch
    ? Number(likeJsonMatch[1])
    : likeAccessibilityMatch
      ? parseCompactMetric(likeAccessibilityMatch[1])
      : likeLabelMatch
        ? parseCompactMetric(likeLabelMatch[1])
        : undefined;
  const durationSeconds = durMatch ? Number(durMatch[1]) : undefined;

  return {
    views: Number.isFinite(views) ? views : undefined,
    likes: typeof likes === "number" && Number.isFinite(likes) ? likes : undefined,
    durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : undefined,
  };
}

/** Parse YouTube Studio Earn (/monetization) visible text into structured YPP eligibility progress. */
export function parseYouTubeEarnPageText(bodyText: string): Partial<YouTubeMonetizationSnapshot> {
  const cleaned = (bodyText ?? "").replace(/\u00a0/g, " ");
  if (!cleaned.trim()) return {};

  const parseDecimalCompact = (raw?: string | null): number | undefined => {
    if (!raw) return undefined;
    const norm = raw.trim().replace(/,/g, "");
    const m = /^([0-9]+(?:\.[0-9]+)?)\s*([KMB])?$/i.exec(norm);
    if (!m) return parseCompactMetric(norm);
    const val = Number(m[1]);
    if (!Number.isFinite(val)) return undefined;
    const suffix = (m[2] ?? "").toUpperCase();
    const mult = suffix === "K" ? 1_000 : suffix === "M" ? 1_000_000 : suffix === "B" ? 1_000_000_000 : 1;
    const scaled = val * mult;
    return suffix ? Math.round(scaled) : Number(scaled.toFixed(1));
  };

  const subRatioMatch =
    /([0-9][0-9,.KMB]*)\s*(?:of|\/)\s*(?:500|1,000|1000)\s*(?:subscribers?|subs\b)/i.exec(cleaned) ??
    /([0-9][0-9,.KMB]*)\s*[\r\n]+\s*(?:of|\/)\s*(?:500|1,000|1000)[\s\S]{0,40}?subscribers?/i.exec(cleaned) ??
    /subscribers?[\s\S]{0,40}?([0-9][0-9,.KMB]*)\s*(?:of|\/)\s*(?:500|1,000|1000)/i.exec(cleaned);

  const watchMatch =
    /([0-9][0-9,.KMB]*)\s*(?:of|\/)\s*(?:3,000|3000|4,000|4000)[\s\S]{0,40}?(?:public\s+)?watch\s*hours?/i.exec(cleaned) ??
    /([0-9][0-9,.KMB]*)\s*(?:public\s+)?watch\s*hours?\s*(?:\(|in\s+the\s+last|last\s+365)?/i.exec(cleaned) ??
    /(?:public\s+)?watch\s*hours?[\s\S]{0,50}?([0-9][0-9,.KMB]*)\s*(?:of|\/)\s*(?:3,000|3000|4,000|4000)/i.exec(cleaned);

  const shortsMatch =
    /([0-9][0-9,.KMB]*)\s*(?:of|\/)\s*(?:3\s*M|10\s*M|3,000,000|10,000,000)[\s\S]{0,40}?(?:public\s+)?Shorts\s*views?/i.exec(cleaned) ??
    /([0-9][0-9,.KMB]*)\s*(?:public\s+)?Shorts\s*views?\b/i.exec(cleaned) ??
    /(?:public\s+)?Shorts\s*views?[\s\S]{0,50}?([0-9][0-9,.KMB]*)\s*(?:of|\/)\s*(?:3\s*M|10\s*M)/i.exec(cleaned);

  const uploadsMatch =
    /([0-9][0-9,.]*)\s*(?:of|\/)\s*3\s*(?:valid\s+)?(?:public\s+)?uploads?/i.exec(cleaned) ??
    /([0-9][0-9,.]*)\s*(?:valid\s+)?(?:public\s+)?uploads?\s*(?:in\s+the\s+last\s+90|last\s+90)/i.exec(cleaned);

  const twoStepTurnedOn = /2-step verification[\s\S]{0,60}?(?:turned on|active|completed|verified)/i.test(cleaned);
  const twoStepOff = /2-step verification[\s\S]{0,60}?(?:\bturn\s+on\b|not\s+turned\s+on|\boff\b)/i.test(cleaned);
  const noStrikes =
    /community guidelines[\s\S]{0,60}?(?:0\s+active|no\s+active|follows|good standing)/i.test(cleaned);
  const hasStrikes =
    /community guidelines[\s\S]{0,60}?(?:[1-9]\d*\s+active\s+(?:community\s+guidelines\s+)?strikes?|(?<!\b(?:0|no)\s+)active\s+community\s+guidelines\s+strikes?)/i.test(cleaned);

  const subscribers = parseCompactMetric(subRatioMatch?.[1]);
  const watchHours365d = parseDecimalCompact(watchMatch?.[1]);
  const shortsViews90d = parseCompactMetric(shortsMatch?.[1]);
  const uploads90d = parseCompactMetric(uploadsMatch?.[1]);

  const countryNotSet =
    /update your country of residence|not set a country of residence/i.test(cleaned);

  const out: Partial<YouTubeMonetizationSnapshot> = {};
  if (subscribers !== undefined) out.subscribers = subscribers;
  if (watchHours365d !== undefined) out.watchHours365d = watchHours365d;
  if (shortsViews90d !== undefined) out.shortsViews90d = shortsViews90d;
  if (uploads90d !== undefined) out.uploads90d = uploads90d;
  if (twoStepTurnedOn || twoStepOff) out.twoStepEnabled = twoStepTurnedOn && !twoStepOff;
  if (noStrikes || hasStrikes) out.noActiveStrikes = noStrikes && !hasStrikes;
  if (countryNotSet) out.countryNotSet = true;
  return out;
}

/** Parse YouTube Studio Analytics -> Content -> Shorts (90d) overview metrics and Stayed-to-watch %. */
export function parseYouTubeShortsOverviewText(bodyText: string): {
  shortsViews90d?: number;
  engagedViews90d?: number;
  stayedToWatchPct?: number;
} {
  const cleaned = (bodyText ?? "").replace(/\u00a0/g, " ");
  if (!cleaned.trim()) return {};

  const stayedMatch =
    /([0-9]+(?:\.[0-9]+)?)\s*%\s*[\r\n]+\s*Stayed to watch/i.exec(cleaned) ??
    /([0-9]+(?:\.[0-9]+)?)\s*%\s+Stayed to watch/i.exec(cleaned) ??
    /Stayed to watch[\s\S]{0,30}?([0-9]+(?:\.[0-9]+)?)\s*%/i.exec(cleaned);

  const viewsMatch =
    /Key metrics[\s\S]{0,120}?\bViews\s*[\r\n]+\s*([0-9][0-9,.KMB]*)/i.exec(cleaned) ??
    /\bViews\s*[\r\n]+\s*([0-9][0-9,.KMB]*)/i.exec(cleaned);

  const engagedMatch =
    /\bEngaged views\s*[\r\n]+\s*([0-9][0-9,.KMB]*)/i.exec(cleaned);

  const stayedToWatchPct = parsePercentageMetric(stayedMatch?.[1] ? `${stayedMatch[1]}%` : undefined);
  const shortsViews90d = parseCompactMetric(viewsMatch?.[1]);
  const engagedViews90d = parseCompactMetric(engagedMatch?.[1]);

  return {
    shortsViews90d,
    engagedViews90d,
    stayedToWatchPct,
  };
}

/** Parse scraped YouTube Studio analytics table rows into retention and watch-time metrics. */
export function parseYouTubeRetentionRows(
  rows: Array<{ id?: string; title: string; cells?: string[]; text: string }>,
): Array<{
  id?: string;
  title: string;
  viewedVsSwipedPct?: number;
  retentionPct?: number;
  avgWatchSeconds?: number;
}> {
  const out: Array<{
    id?: string;
    title: string;
    viewedVsSwipedPct?: number;
    retentionPct?: number;
    avgWatchSeconds?: number;
  }> = [];

  for (const row of rows) {
    const metricBlob =
      row.cells && row.cells.length > 1
        ? row.cells.slice(1).join("  ")
        : row.text.replace(row.title, " ");
    const pctVals = (metricBlob.match(/\d+(?:\.\d+)?\s*%/g) ?? [])
      .map(p => parsePercentageMetric(p))
      .filter((n): n is number => typeof n === "number" && n >= 0 && n <= 200);
    const durSec = (metricBlob.match(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g) ?? [])
      .map(d => parseDurationToSeconds(d))
      .find((n): n is number => typeof n === "number" && n > 0);

    if (pctVals.length === 0 && durSec === undefined) continue;
    out.push({
      id: row.id,
      title: row.title,
      viewedVsSwipedPct: pctVals.length >= 2 ? pctVals[0] : undefined,
      retentionPct: pctVals.length >= 2 ? pctVals[1] : pctVals.length === 1 ? pctVals[0] : undefined,
      avgWatchSeconds: durSec,
    });
  }
  return out;
}

/** Parse public subscriber, video, and total view counts from YouTube channel HTML / ytInitialData JSON. */
export function parseYouTubePublicChannelHtml(html: string): {
  followers?: number;
  totalVideos?: number;
  totalViews?: number;
} {
  if (!html) return {};
  const extractSimpleOrRun = (key: string): string | undefined => {
    const simpleRe = new RegExp(`"${key}"\\s*:\\s*\\{\\s*"simpleText"\\s*:\\s*"([^"]+)"`);
    const simpleMatch = simpleRe.exec(html);
    if (simpleMatch) return simpleMatch[1];

    const runsRe = new RegExp(`"${key}"\\s*:\\s*\\{"runs"\\s*:\\s*\\[\\s*\\{"text"\\s*:\\s*"([^"]+)"`);
    const runsMatch = runsRe.exec(html);
    if (runsMatch) return runsMatch[1];

    const plainRe = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`);
    const plainMatch = plainRe.exec(html);
    return plainMatch?.[1];
  };

  const subRaw =
    extractSimpleOrRun("subscriberCountText") ??
    /([0-9][0-9.,KMB]*)\s+subscribers?/i.exec(html)?.[1];
  const vidRaw =
    extractSimpleOrRun("videosCountText") ??
    /([0-9][0-9.,KMB]*)\s+videos?/i.exec(html)?.[1];
  const viewRaw =
    extractSimpleOrRun("viewCountText") ??
    /([0-9][0-9.,KMB]*)\s+views?/i.exec(html)?.[1];

  const extractMetricToken = (val?: string) => {
    if (!val) return undefined;
    const m = /([0-9][0-9,.]*(?:\.[0-9]+)?\s*[KMB]?)/i.exec(val);
    return parseCompactMetric(m?.[1]);
  };

  return {
    followers: extractMetricToken(subRaw),
    totalVideos: extractMetricToken(vidRaw),
    totalViews: extractMetricToken(viewRaw),
  };
}

/** Parse TikTok __UNIVERSAL_DATA_FOR_REHYDRATION__ JSON script payload for followers, hearts, and video count. */
export function parseTikTokRehydrationJson(html: string): {
  followers?: number;
  totalLikes?: number;
  totalVideos?: number;
} {
  if (!html) return {};
  const scriptMatch = /<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (scriptMatch) {
    try {
      const parsed = JSON.parse(scriptMatch[1]) as Record<string, unknown>;
      const defaultScope = parsed.__DEFAULT_SCOPE__ as Record<string, unknown> | undefined;
      const userDetail = defaultScope?.["webapp.user-detail"] as Record<string, unknown> | undefined;
      const userInfo = userDetail?.userInfo as Record<string, unknown> | undefined;
      const stats = (userInfo?.stats ?? userInfo?.statsV2) as Record<string, unknown> | undefined;
      if (stats) {
        const toNum = (v: unknown) => {
          if (typeof v === "number" && Number.isFinite(v)) return v;
          if (typeof v === "string") return parseCompactMetric(v);
          return undefined;
        };
        return {
          followers: toNum(stats.followerCount),
          totalLikes: toNum(stats.heartCount ?? stats.heart),
          totalVideos: toNum(stats.videoCount),
        };
      }
    } catch {
      // Fall through to regex extraction.
    }
  }

  const folMatch = /"followerCount"\s*:\s*"?([0-9]+)"?/.exec(html);
  const heartMatch = /"(?:heartCount|heart)"\s*:\s*"?([0-9]+)"?/.exec(html);
  const vidMatch = /"videoCount"\s*:\s*"?([0-9]+)"?/.exec(html);
  return {
    followers: folMatch ? Number(folMatch[1]) : undefined,
    totalLikes: heartMatch ? Number(heartMatch[1]) : undefined,
    totalVideos: vidMatch ? Number(vidMatch[1]) : undefined,
  };
}

/** Parse Instagram follower and post counts from meta description tag or rendered profile text. */
export function parseInstagramProfileSummary(html: string, bodyText: string): {
  followers?: number;
  totalVideos?: number;
} {
  const metaMatch = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i.exec(html)
    ?? /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i.exec(html);
  const combined = `${metaMatch?.[1] ?? ""}\n${bodyText ?? ""}`;

  const folMatch = /([0-9][0-9,.KMB]*)\s+Followers\b/i.exec(combined);
  const postsMatch = /([0-9][0-9,.KMB]*)\s+Posts?\b/i.exec(combined);

  return {
    followers: parseCompactMetric(folMatch?.[1]),
    totalVideos: parseCompactMetric(postsMatch?.[1]),
  };
}

/** Parse X profile followers and post counts from visible DOM text and optional follower link label. */
export function parseXProfileMetrics(bodyText: string, followerText?: string): {
  followers?: number;
  totalVideos?: number;
} {
  const fSource = followerText ? `${followerText}\n${bodyText}` : bodyText;
  const folMatch = /([0-9][0-9,.KMB]*)\s+Followers?\b/i.exec(fSource);
  const postsMatch = /([0-9][0-9,.KMB]*)\s+posts?\b/i.exec(bodyText);
  return {
    followers: parseCompactMetric(folMatch?.[1]),
    totalVideos: parseCompactMetric(postsMatch?.[1]),
  };
}

/** Parse Reddit user about.json and submitted.json into followers, karma, post count, and post items. */
export function parseRedditAboutJson(
  aboutJson: unknown,
  submittedJson: unknown,
): {
  followers?: number;
  karma?: number;
  totalVideos?: number;
  posts: Array<{ id: string; title: string; url: string; likes: number; comments: number }>;
} {
  const aboutData = ((aboutJson as Record<string, unknown> | null)?.data ?? {}) as Record<string, unknown>;
  const totalKarma =
    typeof aboutData.total_karma === "number"
      ? aboutData.total_karma
      : (typeof aboutData.link_karma === "number" ? aboutData.link_karma : 0) +
        (typeof aboutData.comment_karma === "number" ? aboutData.comment_karma : 0);
  const subredditObj = (aboutData.subreddit ?? {}) as Record<string, unknown>;
  const subscribers = typeof subredditObj.subscribers === "number" ? subredditObj.subscribers : undefined;

  const submittedData = ((submittedJson as Record<string, unknown> | null)?.data ?? {}) as Record<string, unknown>;
  const children = Array.isArray(submittedData.children) ? submittedData.children : [];
  const posts: Array<{ id: string; title: string; url: string; likes: number; comments: number }> = [];
  for (const child of children) {
    const d = ((child as Record<string, unknown> | null)?.data ?? {}) as Record<string, unknown>;
    const id = String(d.id ?? "");
    const title = String(d.title ?? "").trim();
    if (!id || !title) continue;
    const permalink = d.permalink ? `https://www.reddit.com${String(d.permalink)}` : String(d.url ?? "");
    posts.push({
      id,
      title: title.slice(0, 140),
      url: permalink,
      likes: typeof d.ups === "number" ? d.ups : typeof d.score === "number" ? d.score : 0,
      comments: typeof d.num_comments === "number" ? d.num_comments : 0,
    });
  }

  return {
    followers: subscribers ?? (totalKarma > 0 ? 0 : undefined),
    karma: totalKarma,
    totalVideos: posts.length > 0 ? posts.length : undefined,
    posts,
  };
}

/** Preserve non-empty metrics from the previous snapshot whenever a partial sync misses a field. */
function recordSnapshotWithCarryForward(
  store: VesperaStore,
  input: {
    channelId: string;
    platform: string;
    capturedAt: string;
    followers?: number;
    totalViews?: number;
    totalLikes?: number;
    totalVideos?: number;
    note: string;
    syncOk: boolean;
    rawJson: Record<string, unknown>;
  },
  options: { previous?: ChannelAnalyticsSnapshot; noCarry?: string[] } = {},
): ChannelAnalyticsSnapshot {
  const prev = options.previous ?? store
    .listLatestChannelSnapshots(input.channelId)
    .find(s => s.platform === input.platform);

  const staleMetrics: string[] = [];
  const resolveField = (
    name: string,
    freshVal: number | undefined,
    prevVal: number | undefined,
  ): number | undefined => {
    if (freshVal !== undefined) return freshVal;
    if (prevVal !== undefined && !options.noCarry?.includes(name)) {
      staleMetrics.push(name);
      return prevVal;
    }
    return undefined;
  };

  const totalViews = resolveField("totalViews", input.totalViews, prev?.totalViews);
  // A carried view count keeps what it was measured as, so the charts do not see a change of kind.
  const viewsBasis = staleMetrics.includes("totalViews") ? prev?.rawJson?.viewsBasis : input.rawJson.viewsBasis;

  return store.recordChannelSnapshot({
    channelId: input.channelId,
    platform: input.platform,
    capturedAt: input.capturedAt,
    followers: resolveField("followers", input.followers, prev?.followers),
    totalViews,
    totalLikes: resolveField("totalLikes", input.totalLikes, prev?.totalLikes),
    totalVideos: resolveField("totalVideos", input.totalVideos, prev?.totalVideos),
    note: input.note,
    rawJson: {
      ...input.rawJson,
      ...(typeof viewsBasis === "string" ? { viewsBasis } : {}),
      syncOk: input.syncOk,
      staleMetrics,
    },
  });
}

/** A page that did not load says nothing about the account, so the session status and old numbers stay. */
function recordUnavailable(
  store: VesperaStore,
  input: { channelId: string; platform: string; capturedAt: string; site: string; reason?: string; url?: string },
  fresh: { followers?: number; totalViews?: number; totalLikes?: number; totalVideos?: number } = {},
): ScrapeResult {
  return {
    snapshot: recordSnapshotWithCarryForward(store, {
      channelId: input.channelId,
      platform: input.platform,
      capturedAt: input.capturedAt,
      ...fresh,
      note: `${input.site} did not load (${input.reason ?? "no page"}). Older numbers are shown.`,
      syncOk: false,
      rawJson: { status: "unavailable", url: input.url },
    }),
    videosUpserted: 0,
  };
}

async function fetchTextSafe(url: string, headers: Record<string, string> = {}): Promise<string | undefined> {
  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
        ...headers,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) return undefined;
    return await resp.text();
  } catch {
    return undefined;
  }
}

async function scrapeYouTubeAnalytics(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  const handleSlug = normalizeHandle(conn.handle);
  const expectedChannelId =
    typeof conn.metadata?.youtubeChannelId === "string" && /^UC[A-Za-z0-9_-]{18,}$/.test(conn.metadata.youtubeChannelId)
      ? conn.metadata.youtubeChannelId
      : await resolveYouTubeChannelIdFromHandle(conn.handle);
  const startUrl = expectedChannelId
    ? `https://studio.youtube.com/channel/${expectedChannelId}`
    : "https://studio.youtube.com/";

  // Also grab public YouTube channel metrics as an independent baseline/supplement
  const publicUrl = handleSlug
    ? `https://www.youtube.com/@${handleSlug}/about`
    : expectedChannelId
      ? `https://www.youtube.com/channel/${expectedChannelId}/about`
      : undefined;
  const publicHtml = publicUrl ? await fetchTextSafe(publicUrl) : undefined;
  const publicStats = publicHtml ? parseYouTubePublicChannelHtml(publicHtml) : {};

  const unavailable = (reason?: string) =>
    recordUnavailable(
      store,
      { channelId: channel.id, platform: "youtube", capturedAt, site: "YouTube Studio", reason, url: page.url() },
      { followers: publicStats.followers, totalViews: publicStats.totalViews, totalVideos: publicStats.totalVideos },
    );

  const load = await openPage(page, startUrl, {
    timeout: 45_000,
    ready: "ytcp-entity-page, #create-icon, ytcp-home-page",
    readyTimeout: 15_000,
  });
  if (!load.ok) return unavailable(load.reason);
  await page
    .waitForFunction(() => /subscribers/i.test(document.body?.innerText ?? ""), undefined, { timeout: 1_800 })
    .catch(() => {});

  let bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 10_000);
  let auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "youtube");
  if (auth.status !== "signed_in") {
    // One reload/brand-switcher recovery attempt if Studio redirected passively
    await switchYouTubeBrandAccount(page, {
      expectedHandle: conn.handle,
      expectedChannelName: channel.name,
      expectedChannelId,
      targetStudioUrl: startUrl,
    }).catch(() => {});
    bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 10_000);
    if (isPageUnavailable(page.url(), bodyText)) return unavailable("the page stayed empty");
    auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "youtube");
  }

  if (auth.status !== "signed_in") {
    if (auth.status === "logged_out" || auth.status === "challenge") {
      store.saveSessionCheck({
        channelId: channel.id,
        platform: "youtube",
        status: auth.status,
        expectedHandle: conn.handle,
        checkedAt: capturedAt,
        url: page.url(),
        note: formatFriendlyError(auth.reason),
      });
    }
    const existingYtVideos = store.listVideoMetrics({ channelId: channel.id, platform: "youtube" });
    const cachedViews = existingYtVideos.reduce((s, v) => s + v.views, 0);
    const cachedLikes = existingYtVideos.reduce((s, v) => s + v.likes, 0);
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: "youtube",
        capturedAt,
        followers: publicStats.followers,
        totalViews: publicStats.totalViews ?? (cachedViews > 0 ? cachedViews : undefined),
        totalLikes: cachedLikes > 0 ? cachedLikes : undefined,
        totalVideos: publicStats.totalVideos ?? (existingYtVideos.length > 0 ? existingYtVideos.length : undefined),
        note: publicStats.followers !== undefined
          ? `Public fallback synced (Studio auth: ${auth.status})`
          : (auth.reason ?? "YouTube Studio not signed in"),
        syncOk: false,
        rawJson: { url: page.url(), status: auth.status, usedPublicFallback: Boolean(publicHtml) },
      }),
      videosUpserted: 0,
    };
  }

  let observedChannelId = extractYouTubeChannelIdFromUrl(page.url());
  let observedHandle = await page
    .locator("#entity-name, .entity-name, ytcp-navigation-drawer #channel-title")
    .first()
    .innerText()
    .then(t => t.trim().split(/\r?\n/)[0]?.trim() || undefined)
    .catch(() => undefined);

  let idCheck = verifyYouTubeChannelIdentity({
    expectedHandle: conn.handle,
    expectedChannelName: channel.name,
    expectedChannelId,
    observedHandle,
    observedChannelId,
  });

  if (!idCheck.ok) {
    await switchYouTubeBrandAccount(page, {
      expectedHandle: conn.handle,
      expectedChannelName: channel.name,
      expectedChannelId,
      targetStudioUrl: startUrl,
    }).catch(() => {});
    bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 10_000);
    if (isPageUnavailable(page.url(), bodyText)) return unavailable("the page stayed empty");
    auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "youtube");
    if (auth.status !== "signed_in") {
      store.saveSessionCheck({
        channelId: channel.id,
        platform: "youtube",
        status: auth.status,
        expectedHandle: conn.handle,
        checkedAt: capturedAt,
        url: page.url(),
        note: formatFriendlyError(auth.reason),
      });
      return {
        snapshot: recordSnapshotWithCarryForward(store, {
          channelId: channel.id,
          platform: "youtube",
          capturedAt,
          followers: publicStats.followers,
          totalViews: publicStats.totalViews,
          totalVideos: publicStats.totalVideos,
          note: auth.reason ?? "YouTube Studio not signed in after switch",
          syncOk: false,
          rawJson: { url: page.url(), status: auth.status },
        }),
        videosUpserted: 0,
      };
    }
    observedChannelId = extractYouTubeChannelIdFromUrl(page.url());
    observedHandle = await page
      .locator("#entity-name, .entity-name, ytcp-navigation-drawer #channel-title")
      .first()
      .innerText()
      .then(t => t.trim().split(/\r?\n/)[0]?.trim() || undefined)
      .catch(() => undefined);
    idCheck = verifyYouTubeChannelIdentity({
      expectedHandle: conn.handle,
      expectedChannelName: channel.name,
      expectedChannelId,
      observedHandle,
      observedChannelId,
    });
  }

  if (!idCheck.ok) {
    store.saveSessionCheck({
      channelId: channel.id,
      platform: "youtube",
      status: "wrong_account",
      expectedHandle: conn.handle,
      observedHandle,
      observedChannelId,
      checkedAt: capturedAt,
      url: page.url(),
      note: idCheck.reason,
    });
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: "youtube",
        capturedAt,
        note: idCheck.reason ?? "Wrong YouTube channel active during analytics sync",
        syncOk: false,
        rawJson: { url: page.url(), status: "wrong_account", observedChannelId, observedHandle },
      }),
      videosUpserted: 0,
    };
  }

  if (observedChannelId) {
    store.setConnectionMetadata(channel.id, "youtube", { youtubeChannelId: observedChannelId });
  }
  store.touchConnectionVerified(channel.id, "youtube", capturedAt);

  const dashboardSubscribers = parseYouTubeSubscriberText(bodyText);
  const viewSummaryMatch = /summary[\s\S]{0,60}?views\s+([0-9][0-9,.KMB]*)/i.exec(bodyText);

  const activeChanId = observedChannelId ?? expectedChannelId;
  const dedupedRows = new Map<
    string,
    {
      id: string;
      title: string;
      url?: string;
      views: number;
      likes: number;
      comments: number;
      avgWatchSeconds?: number;
      retentionPct?: number;
      viewedVsSwipedPct?: number;
    }
  >();

  const knownVideos = previousMetrics(store, channel.id, "youtube");
  let contentTabFailed = false;

  const scrapeContentTab = async (tabSuffix: "short" | "upload") => {
    if (!activeChanId) return;
    const tab = await openPage(page, `https://studio.youtube.com/channel/${activeChanId}/videos/${tabSuffix}`, {
      timeout: 35_000,
      ready: "ytcp-video-row, #video-title",
    });
    if (!tab.ok) {
      contentTabFailed = true;
      return;
    }
    await waitForStableCount(page, "ytcp-video-row", 1_400);

    const rows = await page.evaluate((isShort) => {
      const items: Array<{ id: string; title: string; url?: string; views: string; comments: string; likesRaw: string }> = [];
      const tableRows = Array.from(document.querySelectorAll("ytcp-video-row"));
      for (const row of tableRows.slice(0, 35)) {
        const titleEl = row.querySelector("#video-title");
        const linkEl = row.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
        const href = linkEl?.getAttribute("href") ?? "";
        const idMatch = /\/video\/([^/]+)/.exec(href);
        const id = idMatch ? idMatch[1] : (titleEl?.textContent?.trim() ?? "");
        const title = titleEl?.textContent?.trim() ?? "";
        if (!title || !id) continue;
        const viewsCell = row.querySelector('[class*="tablecell-views"], #views-column');
        const commentsCell = row.querySelector('[class*="tablecell-comments"], #comments-column');
        const likesCell = row.querySelector('[class*="tablecell-likes"]');
        // Empty when there is no number, so that "not read" is not taken for zero.
        const numericCellText = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim().split(" ")[0] ?? "";
        const allBodies = Array.from(row.querySelectorAll(".cell-body, .tablecell-views, .tablecell-comments")).map(e => e.textContent?.trim() ?? "");
        const fallbackViews = allBodies.find(t => /^[0-9][0-9,.]*[KMB]?$/.test(t)) ?? "";
        items.push({
          id,
          title,
          url: idMatch ? (isShort ? `https://youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`) : undefined,
          views: viewsCell ? numericCellText(viewsCell) : fallbackViews,
          comments: commentsCell ? numericCellText(commentsCell) : "",
          likesRaw: (likesCell?.textContent ?? "").trim(),
        });
      }
      return items;
    }, tabSuffix === "short").catch(() => []);

    for (const row of rows) {
      if (dedupedRows.has(row.id)) continue;
      dedupedRows.set(row.id, {
        id: row.id,
        title: row.title,
        url: row.url,
        views: parseCompactMetric(row.views) ?? knownVideos.get(row.id)?.views ?? 0,
        likes: parseYouTubeLikesCell(row.likesRaw),
        comments: parseCompactMetric(row.comments) ?? 0,
      });
    }
  };

  let retentionRowsMatched = 0;
  let shortsOverview: ReturnType<typeof parseYouTubeShortsOverviewText> = {};
  const prevSnap = store
    .listLatestChannelSnapshots(channel.id)
    .find(s => s.platform === "youtube");
  const prevMonetization = (prevSnap?.rawJson?.monetization ?? undefined) as
    | Partial<YouTubeMonetizationSnapshot>
    | undefined;
  let monetizationData: YouTubeMonetizationSnapshot | undefined = prevMonetization
    ? { source: prevMonetization.source ?? "estimated_from_sync", ...prevMonetization }
    : undefined;
  /** The monetization numbers this run read itself. The others are copies from an earlier run. */
  const read: Partial<YouTubeMonetizationSnapshot> = {};

  // The account is checked by now. The number pages need no pictures, video or fonts.
  const unblock = await blockHeavyResources(page);
  try {
    await scrapeContentTab("short");
    await scrapeContentTab("upload");

    // Backfill real integer likes (and public views max) from public watch pages when Studio hides exact like counts.
    const backfillTargets = Array.from(dedupedRows.values())
      .filter(r => /^[A-Za-z0-9_-]{8,}$/.test(r.id) && r.likes === 0 && r.views > 0)
      .slice(0, 16);
    for (const row of backfillTargets) {
      const watchHtml = await fetchTextSafe(`https://www.youtube.com/watch?v=${row.id}`);
      if (!watchHtml) continue;
      const stats = parseYouTubeWatchPageStats(watchHtml);
      if (typeof stats.likes === "number" && stats.likes > row.likes) {
        row.likes = stats.likes;
      }
      if (typeof stats.views === "number" && stats.views > row.views) {
        row.views = stats.views;
      }
    }

    // Fail-soft YouTube Studio Shorts overview (90d views + Stayed to watch %) and Explore retention scrape.
    if (activeChanId) {
      try {
        await page
          .goto(`https://studio.youtube.com/channel/${activeChanId}/analytics/hub_content`, {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          })
          .catch(() => {});
        await page.waitForTimeout(2500);
        const shortsTab = page
          .locator('tp-yt-paper-tab:has-text("Shorts"), [role="tab"]:has-text("Shorts"), ytcp-chip:has-text("Shorts")')
          .first();
        if (await shortsTab.isVisible().catch(() => false)) {
          await shortsTab.click({ timeout: 3_000 }).catch(() => {});
          await page.waitForTimeout(1800);
        }
        const chip90d = page
          .locator('button:has-text("90 days"), ytcp-chip:has-text("90 days"), tp-yt-paper-tab:has-text("90 days")')
          .first();
        if (await chip90d.isVisible().catch(() => false)) {
          await chip90d.click({ timeout: 3_000 }).catch(() => {});
          await page.waitForTimeout(1800);
        }
        const shortsHubText = (await page.locator("body").innerText().catch(() => "")).slice(0, 12_000);
        shortsOverview = parseYouTubeShortsOverviewText(shortsHubText);
      } catch {
        // Fail-soft: Shorts overview DOM varies across rollouts.
      }

      try {
        const exploreUrl =
          `https://studio.youtube.com/channel/${activeChanId}/analytics/hub_content/explore` +
          `?entity_type=CHANNEL&entity_id=${activeChanId}&time_period=4_weeks&explore_type=TABLE_AND_CHART` +
          `&metrics_computation_type=DELTA&metric=EXTERNAL_VIEWS&granularity=DAY` +
          `&t_metrics=EXTERNAL_VIEWS&t_metrics=AVERAGE_WATCH_PERCENTAGE&t_metrics=AVERAGE_WATCH_TIME&t_metrics=EXTERNAL_WATCH_TIME` +
          `&dimension=VIDEO&o_column=EXTERNAL_VIEWS&o_direction=ANALYTICS_ORDER_DIRECTION_DESC`;
        await page.goto(exploreUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
        const exploreRows = "yta-explore-table-row, yta-table-row, ytcp-table-row, [role='row']";
        await page.locator(exploreRows).first().waitFor({ state: "attached", timeout: 7_000 }).catch(() => {});
        await waitForStableCount(page, exploreRows, 2_000);

        const scrapedExplore = await page
          .evaluate(() => {
            const headers = Array.from(
              document.querySelectorAll("yta-explore-table-header-cell, yta-table-header-cell, th, [role='columnheader']"),
            ).map(h => (h.textContent ?? "").replace(/\s+/g, " ").trim().toLowerCase());
            const rows = Array.from(
              document.querySelectorAll("yta-explore-table-row, yta-table-row, ytcp-table-row, tr, [role='row']"),
            );
            const out: Array<{ id?: string; title: string; cells: string[]; lines: string[]; text: string }> = [];
            for (const row of rows.slice(0, 60)) {
              const rawText = (row as HTMLElement).innerText ?? row.textContent ?? "";
              const text = rawText.replace(/\s+/g, " ").trim();
              if (!text) continue;
              const link = row.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
              const href = link?.getAttribute("href") ?? "";
              const idMatch = /\/video\/([^/?]+)/.exec(href);
              const cellEls = Array.from(
                row.querySelectorAll("td, [role='cell'], [role='gridcell'], yta-table-cell, yta-explore-table-cell, .cell-body"),
              );
              const cells = cellEls.map(c => ((c as HTMLElement).innerText ?? c.textContent ?? "").trim());
              const lines = rawText
                .split(/\r?\n/)
                .map(s => s.trim())
                .filter(Boolean);
              const titleEl = row.querySelector("#video-title, .entity-title, .yta-entity-name, a[href*='/video/']");
              const title = (titleEl?.textContent ?? "").replace(/\s+/g, " ").trim() || lines[0] || "";
              out.push({ id: idMatch?.[1], title, cells, lines, text });
            }
            return { headers, rows: out };
          })
          .catch(() => ({ headers: [] as string[], rows: [] }));

        const headers = scrapedExplore.headers;
        const avgPctIdx = headers.findIndex(h => h.includes("average percentage") || h.includes("avg") && h.includes("%"));
        const avgDurIdx = headers.findIndex(h => h.includes("average view duration") || h.includes("avg") && h.includes("duration"));
        const stayedIdx = headers.findIndex(h => h.includes("stayed to watch") || h.includes("viewed vs"));

        const rowsByNormTitle = new Map<string, (typeof dedupedRows extends Map<string, infer V> ? V : never)>();
        for (const v of dedupedRows.values()) {
          rowsByNormTitle.set(v.title.trim().toLowerCase(), v);
        }

        for (const rRow of scrapedExplore.rows) {
          let target = rRow.id ? dedupedRows.get(rRow.id) : undefined;
          if (!target) {
            for (const cand of [rRow.title, ...rRow.lines, ...rRow.cells]) {
              const norm = cand.trim().toLowerCase();
              if (norm && rowsByNormTitle.has(norm)) {
                target = rowsByNormTitle.get(norm);
                break;
              }
            }
          }
          if (!target) continue;

          let matchedMetric = false;
          if (avgPctIdx >= 0 && rRow.cells[avgPctIdx]) {
            const pctLine = rRow.cells[avgPctIdx].split(/\r?\n/)[0] ?? rRow.cells[avgPctIdx];
            const val = parsePercentageMetric(pctLine);
            if (val !== undefined) {
              target.retentionPct = val;
              matchedMetric = true;
            }
          }
          if (avgDurIdx >= 0 && rRow.cells[avgDurIdx]) {
            const durLine = rRow.cells[avgDurIdx].split(/\r?\n/)[0] ?? rRow.cells[avgDurIdx];
            const sec = parseDurationToSeconds(durLine);
            if (sec !== undefined && sec > 0) {
              target.avgWatchSeconds = sec;
              matchedMetric = true;
            }
          }
          if (stayedIdx >= 0 && rRow.cells[stayedIdx]) {
            const stLine = rRow.cells[stayedIdx].split(/\r?\n/)[0] ?? rRow.cells[stayedIdx];
            const st = parsePercentageMetric(stLine);
            if (st !== undefined) {
              target.viewedVsSwipedPct = st;
              matchedMetric = true;
            }
          }
          if (!matchedMetric) {
            // hub_content/explore prints channel view share % under Views (cell 1) and video length in cell 0.
            // Never write viewedVsSwipedPct unless an explicit stayedIdx header exists.
            if (rRow.cells.length >= 3) {
              for (const extraCell of rRow.cells.slice(2)) {
                const firstLine = (extraCell.split(/\r?\n/)[0] ?? extraCell).trim();
                if (target.retentionPct === undefined) {
                  const pct = parsePercentageMetric(firstLine);
                  if (pct !== undefined && pct >= 0 && pct <= 200) {
                    target.retentionPct = pct;
                    matchedMetric = true;
                    continue;
                  }
                }
                if (target.avgWatchSeconds === undefined) {
                  const sec = parseDurationToSeconds(firstLine);
                  if (sec !== undefined && sec > 0) {
                    target.avgWatchSeconds = sec;
                    matchedMetric = true;
                  }
                }
              }
            } else {
              const fallback = parseYouTubeRetentionRows([{ id: rRow.id, title: target.title, cells: rRow.cells, text: rRow.text }])[0];
              if (fallback) {
                if (fallback.retentionPct !== undefined) target.retentionPct = fallback.retentionPct;
                if (fallback.avgWatchSeconds !== undefined) target.avgWatchSeconds = fallback.avgWatchSeconds;
                matchedMetric = true;
              }
            }
          }
          if (matchedMetric) retentionRowsMatched += 1;
        }
      } catch {
        // Fail-soft: retention DOM varies across Studio rollouts and must never fail channel sync.
      }
    }

    // Fail-soft YouTube Studio Earn (/monetization/overview) scrape for YPP tracking.

    if (activeChanId) {
      try {
        await page
          .goto(`https://studio.youtube.com/channel/${activeChanId}/monetization/overview`, {
            waitUntil: "domcontentloaded",
            timeout: 30_000,
          })
          .catch(() => {});
        await page
          .locator('ytcp-monetization-page, ytcp-earn-page, main, [role="main"]')
          .first()
          .waitFor({ state: "attached", timeout: 6_000 })
          .catch(() => {});
        await page.waitForTimeout(2000);
        const earnText = (await page.locator("body").innerText().catch(() => "")).slice(0, 15_000);
        const parsedEarn = parseYouTubeEarnPageText(earnText);
        read.subscribers = parsedEarn.subscribers;
        read.watchHours365d = parsedEarn.watchHours365d;
        read.shortsViews90d = parsedEarn.shortsViews90d ?? shortsOverview.shortsViews90d;
        read.uploads90d = parsedEarn.uploads90d;
        const hasEarnMetrics =
          parsedEarn.subscribers !== undefined ||
          parsedEarn.watchHours365d !== undefined ||
          parsedEarn.shortsViews90d !== undefined ||
          parsedEarn.uploads90d !== undefined;
        if (hasEarnMetrics || parsedEarn.countryNotSet || shortsOverview.shortsViews90d !== undefined || shortsOverview.stayedToWatchPct !== undefined) {
          monetizationData = {
            source: hasEarnMetrics ? "youtube_studio_earn" : (prevMonetization?.source ?? "estimated_from_sync"),
            subscribers: parsedEarn.subscribers ?? prevMonetization?.subscribers,
            watchHours365d: parsedEarn.watchHours365d ?? prevMonetization?.watchHours365d,
            shortsViews90d: parsedEarn.shortsViews90d ?? shortsOverview.shortsViews90d ?? prevMonetization?.shortsViews90d,
            uploads90d: parsedEarn.uploads90d ?? prevMonetization?.uploads90d,
            twoStepEnabled: parsedEarn.twoStepEnabled ?? prevMonetization?.twoStepEnabled,
            noActiveStrikes: parsedEarn.noActiveStrikes ?? prevMonetization?.noActiveStrikes,
            countryNotSet: parsedEarn.countryNotSet ?? false,
            channelStayedToWatchPct: shortsOverview.stayedToWatchPct ?? prevMonetization?.channelStayedToWatchPct,
            scrapedAt: capturedAt,
          };
        }
      } catch {
        // Fail-soft: Earn DOM unavailable must never fail analytics sync.
      }
    }
  } finally {
    await unblock();
  }

  let videosUpserted = 0;
  let sumVideoViews = 0;
  let sumVideoLikes = 0;
  for (const row of dedupedRows.values()) {
    sumVideoViews += row.views;
    sumVideoLikes += row.likes;
    store.upsertVideoMetric({
      channelId: channel.id,
      platform: "youtube",
      remoteId: row.id,
      title: row.title,
      url: row.url,
      views: row.views,
      likes: row.likes,
      comments: row.comments,
      shares: 0,
      saves: 0,
      avgWatchSeconds: row.avgWatchSeconds,
      retentionPct: row.retentionPct,
      viewedVsSwipedPct: row.viewedVsSwipedPct,
      capturedAt,
    });
    videosUpserted += 1;
  }

  // A count read now wins over any earlier one. Without one, the old number is carried and marked.
  const followers = read.subscribers ?? dashboardSubscribers ?? publicStats.followers;
  read.subscribers = followers;
  const carriedForward = (["subscribers", "watchHours365d", "shortsViews90d", "uploads90d"] as const)
    .filter(key => monetizationData?.[key] !== undefined && read[key] === undefined);
  // Sums over a list that was only half read would look like a drop.
  const videoViews = contentTabFailed ? 0 : sumVideoViews;
  const lifetimeViews = Math.max(publicStats.totalViews ?? 0, videoViews);
  const viewCandidates = [
    publicStats.totalViews,
    videoViews > 0 ? videoViews : undefined,
    contentTabFailed ? undefined : parseCompactMetric(viewSummaryMatch?.[1]),
  ].filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
  const totalViews = viewCandidates.length > 0 ? Math.max(...viewCandidates) : undefined;

  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "youtube",
    capturedAt,
    followers,
    totalViews,
    totalLikes: !contentTabFailed && sumVideoLikes > 0 ? sumVideoLikes : undefined,
    totalVideos: !contentTabFailed && videosUpserted > 0 ? videosUpserted : publicStats.totalVideos,
    note: contentTabFailed
      ? "YouTube Studio did not load every video page. Some numbers are older."
      : `Synced via YouTube Studio (${conn.handle})`,
    syncOk: !contentTabFailed,
    rawJson: {
      url: page.url(),
      viewsBasis: lifetimeViews > 0 ? "lifetime" : "28d",
      rowsFound: videosUpserted,
      retentionRowsMatched,
      ...(monetizationData
        ? {
          monetization: {
            ...monetizationData,
            ...(followers !== undefined ? { subscribers: followers } : {}),
            carriedForward: carriedForward.length ? carriedForward : undefined,
          },
        }
        : {}),
    },
  });

  return { snapshot, videosUpserted };
}

async function scrapeTikTokAnalytics(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<ScrapeResult> {
  const capturedAt = new Date().toISOString();
  const handle = normalizeHandle(conn.handle);
  const profile: { followers?: number; totalLikes?: number; totalVideos?: number } = {};

  // 1. The public profile gives followers, likes and the video count. It lists no videos when signed out.
  if (handle) {
    const unblock = await blockHeavyResources(page);
    try {
      const load = await openPage(page, `https://www.tiktok.com/@${handle}`, { timeout: 35_000 });
      if (load.ok) {
        await page.locator('[data-e2e="followers-count"]').first().waitFor({ state: "attached", timeout: 2_400 }).catch(() => {});
        const rehydrated = parseTikTokRehydrationJson(await page.content().catch(() => ""));
        const shown = await page.evaluate(() => ({
          followers: document.querySelector('[data-e2e="followers-count"]')?.textContent?.trim() ?? "",
          likes: document.querySelector('[data-e2e="likes-count"]')?.textContent?.trim() ?? "",
        })).catch(() => ({ followers: "", likes: "" }));
        profile.followers = rehydrated.followers ?? parseCompactMetric(shown.followers);
        profile.totalLikes = rehydrated.totalLikes ?? parseCompactMetric(shown.likes);
        profile.totalVideos = rehydrated.totalVideos;
      }
    } finally {
      await unblock();
    }
  }

  const failed = (note: string, rawJson: Record<string, unknown>): ScrapeResult => ({
    snapshot: recordSnapshotWithCarryForward(store, {
      channelId: channel.id,
      platform: "tiktok",
      capturedAt,
      ...profile,
      note,
      syncOk: false,
      rawJson: { url: page.url(), ...rawJson },
    }),
    videosUpserted: 0,
  });
  const saveSession = (status: "logged_out" | "challenge" | "wrong_account", note: string, observedHandle?: string) =>
    store.saveSessionCheck({
      channelId: channel.id,
      platform: "tiktok",
      status,
      expectedHandle: conn.handle,
      observedHandle,
      checkedAt: capturedAt,
      url: page.url(),
      note,
    });

  // 2. TikTok Studio lists every post with its numbers.
  const list = watchTikTokPostList(page, handle);
  try {
    const load = await openPage(page, TIKTOK_STUDIO_CONTENT_URL, { timeout: 40_000 });
    if (!load.ok) {
      return recordUnavailable(
        store,
        { channelId: channel.id, platform: "tiktok", capturedAt, site: "TikTok Studio", reason: load.reason, url: page.url() },
        profile,
      );
    }
    // A signed-out browser is sent to the login page by script, a moment after the page arrives.
    const signedOut = async (): Promise<ScrapeResult | undefined> => {
      const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 10_000);
      const auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "tiktok");
      if (auth.status !== "logged_out" && auth.status !== "challenge") return undefined;
      saveSession(auth.status, formatFriendlyError(auth.reason));
      return failed(`TikTok Studio is not signed in (${auth.status}). Video numbers are older.`, { studioAuth: auth.status });
    };
    await page.waitForTimeout(2_000);
    const early = await signedOut();
    if (early) return early;

    const posts = await list.read();
    const readable = posts.source !== "none" || posts.total === 0;
    if (!readable) {
      return (await signedOut()) ?? failed(
        posts.total
          ? `TikTok Studio shows ${posts.total} posts but none could be read.`
          : "TikTok Studio did not show the list of posts.",
        { studioAuth: "signed_in", rowsFound: 0, postsOnTikTok: posts.total },
      );
    }

    const owner = posts.owners.includes(handle) ? handle : posts.owners[0];
    const identity = verifyNonYouTubeHandleIfObserved(conn.handle, owner, "TikTok");
    if (!identity.ok) {
      saveSession("wrong_account", identity.reason ?? "Wrong TikTok account active.", owner);
      return failed(identity.reason ?? "Wrong TikTok account active.", { status: "wrong_account" });
    }
    store.touchConnectionVerified(channel.id, "tiktok", capturedAt);

    const open = posts.videos.filter(isPublicTikTokVideo);
    const known = previousMetrics(store, channel.id, "tiktok");
    let videosUpserted = 0;
    for (const video of open) {
      if (!video.id) continue;
      store.upsertVideoMetric({
        channelId: channel.id,
        platform: "tiktok",
        remoteId: video.id,
        title: video.caption.slice(0, 120) || `TikTok ${video.id}`,
        url: video.url,
        publishedAt: video.createTime,
        views: video.views ?? known.get(video.id)?.views ?? 0,
        likes: video.likes ?? known.get(video.id)?.likes ?? 0,
        comments: video.comments ?? known.get(video.id)?.comments ?? 0,
        // The visible rows show neither of these.
        shares: video.shares ?? known.get(video.id)?.shares ?? 0,
        saves: video.saves ?? known.get(video.id)?.saves ?? 0,
        capturedAt,
      });
      videosUpserted += 1;
    }

    // Totals only from a whole list. Private posts are not public reach and are left out.
    const whole = posts.complete && open.every(video => video.views !== undefined);
    const sum = (key: "views" | "likes") => open.reduce((total, video) => total + (video[key] ?? 0), 0);

    confirmTikTokPosts(store, channel.id, posts.videos);
    const missing = findPostsMissingOnPlatform(
      store.listJobs({ channelId: channel.id, platform: "tiktok", status: "published" }),
      posts.videos,
      { complete: posts.complete },
    );
    const titles = missing.map(post => post.title);
    if (missing.length > 0) {
      console.warn(`[analytics] ${channel.id}/tiktok: ${missing.length} published post(s) are not on TikTok: ${titles.join(" | ")}`);
    }
    const zeroViews = describeTikTokZeroViews(posts.videos);
    const notes = [`Synced via TikTok (${conn.handle}).`];
    if (!whole) {
      notes.push(
        posts.total !== undefined && posts.videos.length < posts.total
          ? `Read ${posts.videos.length} of ${posts.total} posts, so view totals were not updated.`
          : "Not every post could be read, so view totals were not updated.",
      );
    }
    if (missing.length > 0) {
      notes.push(
        `${missing.length} published ${missing.length === 1 ? "post is" : "posts are"} not on TikTok: `
        + `${titles.slice(0, 3).join(", ")}${missing.length > 3 ? ` and ${missing.length - 3} more` : ""}.`,
      );
    }
    if (zeroViews) notes.push(zeroViews);

    const snapshot = recordSnapshotWithCarryForward(store, {
      channelId: channel.id,
      platform: "tiktok",
      capturedAt,
      followers: profile.followers,
      totalViews: whole ? sum("views") : undefined,
      totalLikes: profile.totalLikes ?? (whole ? sum("likes") : undefined),
      totalVideos: profile.totalVideos ?? (posts.complete ? open.length : undefined),
      note: notes.join(" "),
      syncOk: true,
      rawJson: {
        studioAuth: "signed_in",
        viewsBasis: "public_posts",
        rowsFound: posts.videos.length,
        postsOnTikTok: posts.total,
        privateVideos: posts.videos.length - open.length,
        listSource: posts.source,
        listComplete: posts.complete,
        missingOnPlatform: missing.slice(0, 200),
        zeroViewsNote: zeroViews,
      },
    });

    const videos = posts.videos.map(({ id, caption, url, createTime, privacy }) => ({ id, caption, url, createTime, privacy }));
    return { snapshot, videosUpserted, listed: { videos, complete: posts.complete } };
  } finally {
    list.stop();
  }
}

/** Notes the link of posts that TikTok lists, and settles the ones that nobody could confirm right after the upload. */
export function confirmTikTokPosts(store: VesperaStore, channelId: string, videos: TikTokListedVideo[]): void {
  const jobs = store.listJobs({ channelId, platform: "tiktok" });
  for (const { job, video } of findListedPosts(jobs, videos)) {
    const updated = store.updateJob(job.id, { status: "published", remoteId: video.id, remoteUrl: video.url, lastError: null });
    if (!updated || job.status === "published") continue;
    const now = new Date().toISOString();
    store.recordAttempt({
      jobId: job.id,
      adapter: job.adapter,
      startedAt: now,
      finishedAt: now,
      outcome: "published",
      remoteId: video.id,
      remoteUrl: video.url,
      message: "TikTok lists this post, so it is out.",
    });
    // The same steps as right after an upload.
    applyPostPublishAutomations(store, updated);
    void dispatchWebhookEvent(store, "job.published", {
      jobId: updated.id,
      channelId,
      platform: "tiktok",
      title: updated.title,
      remoteUrl: updated.remoteUrl,
      message: "TikTok lists this post, so it is out.",
    }).catch(() => {});
    console.log(`[analytics] ${channelId}/tiktok: found the post ${job.id} on TikTok, it is published`);
  }
}

async function scrapeInstagramAnalytics(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<ScrapeResult> {
  const capturedAt = new Date().toISOString();
  const handleSlug = normalizeHandle(conn.handle);
  const profileUrl = conn.customAnalyticsUrl ?? (handleSlug ? `https://www.instagram.com/${handleSlug}/` : "https://www.instagram.com/");

  const load = await openPage(page, profileUrl, { ready: "header, main", readyTimeout: 5_000 });
  if (!load.ok) {
    return recordUnavailable(store, {
      channelId: channel.id, platform: "instagram", capturedAt, site: "Instagram", reason: load.reason, url: page.url(),
    });
  }
  await waitForStableCount(page, "header span, header li", 2_200);

  const html = await page.content().catch(() => "");
  const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
  const auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "instagram");
  if (auth.status !== "signed_in") {
    if (auth.status === "logged_out" || auth.status === "challenge") {
      store.saveSessionCheck({
        channelId: channel.id,
        platform: "instagram",
        status: auth.status,
        expectedHandle: conn.handle,
        checkedAt: capturedAt,
        url: page.url(),
        note: formatFriendlyError(auth.reason),
      });
    }
    const metaFallback = parseInstagramProfileSummary(html, bodyText);
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: "instagram",
        capturedAt,
        followers: metaFallback.followers,
        totalVideos: metaFallback.totalVideos,
        note: auth.reason ?? "Instagram not signed in",
        syncOk: false,
        rawJson: { url: page.url(), status: auth.status },
      }),
      videosUpserted: 0,
    };
  }
  store.touchConnectionVerified(channel.id, "instagram", capturedAt);

  const summary = parseInstagramProfileSummary(html, bodyText);

  let videosUpserted = 0;
  let totalViews = 0;
  let reelsFailed = false;
  if (handleSlug) {
    const unblock = await blockHeavyResources(page);
    try {
      const reelsPage = await openPage(page, `https://www.instagram.com/${handleSlug}/reels/`, {
        timeout: 35_000,
        ready: 'a[href*="/reel/"]',
        readyTimeout: 5_000,
      });
      reelsFailed = !reelsPage.ok;
      if (!reelsFailed) await waitForStableCount(page, 'a[href*="/reel/"], a[href*="/p/"]', 2_000);
      const reels = reelsFailed ? [] : await page.evaluate(() => {
        const links = Array.from(document.querySelectorAll('a[href*="/reel/"], a[href*="/p/"]')) as HTMLAnchorElement[];
        const seen = new Set<string>();
        const out: Array<{ id: string; url: string; title: string; views: string }> = [];
        for (const a of links) {
          const m = /\/(?:reel|p)\/([A-Za-z0-9_-]+)/.exec(a.href);
          if (!m || seen.has(m[1])) continue;
          seen.add(m[1]);
          const text = (a.textContent ?? "").replace(/\s+/g, " ").trim();
          const alt = a.querySelector("img")?.getAttribute("alt")?.trim() ?? "";
          const viewTok = text.split(" ").find(tok => /^[0-9][0-9,.]*[KMB]?$/.test(tok)) ?? "";
          out.push({
            id: m[1],
            url: a.href,
            title: (alt || `Reel ${m[1]}`).slice(0, 120),
            views: viewTok,
          });
        }
        return out.slice(0, 24);
      }).catch(() => []);

      const known = previousMetrics(store, channel.id, "instagram");
      for (const r of reels) {
        const views = parseCompactMetric(r.views) ?? known.get(r.id)?.views ?? 0;
        totalViews += views;
        store.upsertVideoMetric({
          channelId: channel.id,
          platform: "instagram",
          remoteId: r.id,
          title: r.title,
          url: r.url,
          views,
          // The grid of reels shows views only.
          likes: known.get(r.id)?.likes ?? 0,
          comments: known.get(r.id)?.comments ?? 0,
          shares: known.get(r.id)?.shares ?? 0,
          saves: known.get(r.id)?.saves ?? 0,
          capturedAt,
        });
        videosUpserted += 1;
      }
    } finally {
      await unblock();
    }
  }

  const nothingRead = summary.followers === undefined && summary.totalVideos === undefined && videosUpserted === 0;
  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "instagram",
    capturedAt,
    followers: summary.followers,
    totalViews: totalViews > 0 ? totalViews : undefined,
    totalVideos: summary.totalVideos ?? (videosUpserted > 0 ? videosUpserted : undefined),
    note: nothingRead
      ? "No numbers could be read from Instagram. Older numbers are shown."
      : reelsFailed
        ? "The Instagram reels page did not load. View counts are older."
        : `Synced Instagram (${conn.handle})`,
    syncOk: !nothingRead && !reelsFailed,
    rawJson: { url: profileUrl, reelsFound: videosUpserted },
  });

  return { snapshot, videosUpserted };
}

async function scrapeXAnalytics(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  const handleSlug = normalizeHandle(conn.handle);
  const profileUrl = conn.customAnalyticsUrl ?? (handleSlug ? `https://x.com/${handleSlug}` : "https://x.com/home");

  const posts = 'article[data-testid="tweet"]';
  const load = await openPage(page, profileUrl, { ready: posts });
  if (!load.ok) {
    return recordUnavailable(store, {
      channelId: channel.id, platform: "x", capturedAt, site: "X", reason: load.reason, url: page.url(),
    });
  }
  await waitForStableCount(page, posts, 2_500);

  const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 10_000);
  const auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "x");
  if (auth.status !== "signed_in") {
    if (auth.status === "logged_out" || auth.status === "challenge") {
      store.saveSessionCheck({
        channelId: channel.id,
        platform: "x",
        status: auth.status,
        expectedHandle: conn.handle,
        checkedAt: capturedAt,
        url: page.url(),
        note: formatFriendlyError(auth.reason),
      });
    }
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: "x",
        capturedAt,
        note: auth.reason ?? "X not signed in",
        syncOk: false,
        rawJson: { url: page.url(), status: auth.status },
      }),
      videosUpserted: 0,
    };
  }
  store.touchConnectionVerified(channel.id, "x", capturedAt);

  const domData = await page.evaluate(() => {
    const folLink = document.querySelector('a[href$="/verified_followers"], a[href$="/followers"]');
    const followerText = folLink?.textContent?.trim() ?? "";

    const tweets: Array<{ id: string; title: string; url: string; views: string; likes: string; comments: string; shares: string }> = [];
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    const seen = new Set<string>();
    for (const art of articles.slice(0, 20)) {
      // The time of a post links to the post itself, under the name of whoever wrote it.
      const statusLink = (art.querySelector('a[href*="/status/"] time')?.closest("a")
        ?? art.querySelector('a[href*="/status/"]')) as HTMLAnchorElement | null;
      const href = statusLink?.href ?? "";
      const idMatch = /\/status\/(\d+)/.exec(href);
      if (!idMatch || seen.has(idMatch[1])) continue;
      seen.add(idMatch[1]);

      const tweetText = art.querySelector('[data-testid="tweetText"]')?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      const viewLabel = art.querySelector('a[href$="/analytics"], [aria-label*="view" i]')?.getAttribute("aria-label")
        ?? art.querySelector('a[href$="/analytics"]')?.textContent
        ?? "";
      const likeTxt = art.querySelector('[data-testid="like"]')?.textContent?.trim() ?? "0";
      const replyTxt = art.querySelector('[data-testid="reply"]')?.textContent?.trim() ?? "0";
      const rtTxt = art.querySelector('[data-testid="retweet"]')?.textContent?.trim() ?? "0";

      const viewNumMatch = /([0-9][0-9,.KMB]*)/i.exec(viewLabel);
      tweets.push({
        id: idMatch[1],
        title: (tweetText || `Post ${idMatch[1]}`).slice(0, 120),
        url: href,
        views: viewNumMatch?.[1] ?? "",
        likes: likeTxt || "0",
        comments: replyTxt || "0",
        shares: rtTxt || "0",
      });
    }
    return { followerText, tweets };
  }).catch(() => ({ followerText: "", tweets: [] }));

  const parsed = parseXProfileMetrics(bodyText, domData.followerText);
  let videosUpserted = 0;
  let totalViews = 0;
  let totalLikes = 0;
  const knownX = previousMetrics(store, channel.id, "x");
  for (const tw of filterOwnXPosts(domData.tweets, conn.handle)) {
    const views = parseCompactMetric(tw.views) ?? knownX.get(tw.id)?.views ?? 0;
    const likes = parseCompactMetric(tw.likes) ?? 0;
    const comments = parseCompactMetric(tw.comments) ?? 0;
    const shares = parseCompactMetric(tw.shares) ?? 0;
    totalViews += views;
    totalLikes += likes;
    store.upsertVideoMetric({
      channelId: channel.id,
      platform: "x",
      remoteId: tw.id,
      title: tw.title,
      url: tw.url,
      views,
      likes,
      comments,
      shares,
      saves: 0,
      capturedAt,
    });
    videosUpserted += 1;
  }

  const previous = store.listLatestChannelSnapshots(channel.id).find(s => s.platform === "x");
  const nothingRead = parsed.followers === undefined && parsed.totalVideos === undefined && domData.tweets.length === 0;
  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "x",
    capturedAt,
    followers: parsed.followers,
    totalViews: totalViews > 0 ? totalViews : undefined,
    totalLikes: totalLikes > 0 ? totalLikes : undefined,
    totalVideos: parsed.totalVideos ?? (videosUpserted > 0 ? videosUpserted : undefined),
    note: nothingRead ? "No numbers could be read from X. Older numbers are shown." : `Synced X profile (${conn.handle})`,
    syncOk: !nothingRead,
    rawJson: { url: page.url(), postsFound: videosUpserted, viewsBasis: "own_posts" },
  }, {
    // Sums taken before reposts were left out must not live on.
    noCarry: !nothingRead && previous?.rawJson?.viewsBasis !== "own_posts" ? ["totalViews", "totalLikes"] : [],
  });

  return { snapshot, videosUpserted };
}

async function scrapeRedditAnalytics(
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  const handleSlug = normalizeHandle(conn.handle).replace(/^u\//i, "");
  if (!handleSlug) {
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: "reddit",
        capturedAt,
        note: "Missing Reddit username handle",
        syncOk: false,
        rawJson: {},
      }),
      videosUpserted: 0,
    };
  }

  const headers = { "User-Agent": "Vespera/1.3.2 (self-hosted analytics collector)" };
  const aboutText = await fetchTextSafe(`https://www.reddit.com/user/${encodeURIComponent(handleSlug)}/about.json`, headers);
  const subText = await fetchTextSafe(`https://www.reddit.com/user/${encodeURIComponent(handleSlug)}/submitted.json?limit=20`, headers);

  if (!aboutText && !subText) {
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: "reddit",
        capturedAt,
        note: "Reddit JSON endpoint unavailable",
        syncOk: false,
        rawJson: {},
      }),
      videosUpserted: 0,
    };
  }

  let aboutJson: unknown = null;
  let subJson: unknown = null;
  try {
    if (aboutText) aboutJson = JSON.parse(aboutText);
  } catch { /* ignore */ }
  try {
    if (subText) subJson = JSON.parse(subText);
  } catch { /* ignore */ }

  const hasData = (json: unknown) => Boolean((json as { data?: unknown } | null)?.data);
  const about = hasData(aboutJson);
  const submitted = hasData(subJson);
  const parsed = parseRedditAboutJson(aboutJson, subJson);
  // What did not arrive must not be stored as zero.
  const karma = about ? parsed.karma : undefined;
  let videosUpserted = 0;
  for (const post of parsed.posts) {
    store.upsertVideoMetric({
      channelId: channel.id,
      platform: "reddit",
      remoteId: post.id,
      title: post.title,
      url: post.url,
      views: 0,
      likes: post.likes,
      comments: post.comments,
      shares: 0,
      saves: 0,
      capturedAt,
    });
    videosUpserted += 1;
  }

  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "reddit",
    capturedAt,
    followers: about ? parsed.followers : undefined,
    totalLikes: karma,
    totalVideos: submitted ? parsed.totalVideos : undefined,
    note: !about && !submitted
      ? "Reddit answered without account data. Older numbers are shown."
      : karma === undefined
        ? `Synced Reddit posts (${conn.handle}). Karma could not be read.`
        : `Synced Reddit (${conn.handle} · ${karma} karma)`,
    syncOk: about && submitted,
    rawJson: { karma, postsFound: videosUpserted },
  });

  return { snapshot, videosUpserted };
}

async function scrapeProfileSummary(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  const handleSlug = normalizeHandle(conn.handle);
  const urlMap: Record<string, string> = {
    threads: handleSlug ? `https://www.threads.net/@${handleSlug}` : "https://www.threads.net/",
    facebook: conn.customAnalyticsUrl ?? "https://business.facebook.com/",
  };

  const targetUrl = conn.customAnalyticsUrl ?? urlMap[conn.platform];
  if (!targetUrl) {
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: conn.platform,
        capturedAt,
        note: `No analytics URL configured for '${conn.platform}'.`,
        syncOk: false,
        rawJson: {},
      }),
      videosUpserted: 0,
    };
  }

  const load = await openPage(page, targetUrl);
  if (!load.ok) {
    return recordUnavailable(store, {
      channelId: channel.id, platform: conn.platform, capturedAt, site: conn.platform, reason: load.reason, url: page.url(),
    });
  }
  await page.waitForTimeout(2200);

  const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
  const auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, conn.platform);
  if (auth.status !== "signed_in") {
    if (auth.status === "logged_out" || auth.status === "challenge") {
      store.saveSessionCheck({
        channelId: channel.id,
        platform: conn.platform,
        status: auth.status,
        expectedHandle: conn.handle,
        checkedAt: capturedAt,
        url: page.url(),
        note: formatFriendlyError(auth.reason),
      });
    }
    return {
      snapshot: recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: conn.platform,
        capturedAt,
        note: auth.reason ?? `${conn.platform} not signed in`,
        syncOk: false,
        rawJson: { url: page.url(), status: auth.status },
      }),
      videosUpserted: 0,
    };
  }
  store.touchConnectionVerified(channel.id, conn.platform, capturedAt);

  const followersMatch = /([0-9][0-9,.KMB]*)\s+followers?/i.exec(bodyText);
  const postsMatch = /([0-9][0-9,.KMB]*)\s+posts?/i.exec(bodyText);
  const followers = parseCompactMetric(followersMatch?.[1]);
  const totalVideos = parseCompactMetric(postsMatch?.[1]);
  const nothingRead = followers === undefined && totalVideos === undefined;
  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: conn.platform,
    capturedAt,
    followers,
    totalVideos,
    note: nothingRead ? "No numbers could be read from the profile page." : `Synced profile summary (${conn.handle})`,
    syncOk: !nothingRead,
    rawJson: { url: page.url() },
  });

  return { snapshot, videosUpserted: 0 };
}

/**
 * The Meta collectors write their own snapshot. A number they could not read keeps its old value:
 * a newer snapshot with the old values is put in front of the one with gaps.
 */
export async function collectKeepingOldValues(
  store: VesperaStore,
  channelId: string,
  platform: "instagram" | "threads",
  collect: () => Promise<ScrapeResult>,
): Promise<ScrapeResult> {
  const before = store.listLatestChannelSnapshots(channelId).find(s => s.platform === platform);
  const known = previousMetrics(store, channelId, platform);
  const result = await collect();

  for (const video of store.listVideoMetrics({ channelId, platform })) {
    const views = known.get(video.remoteId)?.views;
    // Views do not fall to zero. A zero here is a count that was not read.
    if (video.views === 0 && views) store.upsertVideoMetric({ ...video, views });
  }

  const fresh = result.snapshot;
  const raw = fresh.rawJson ?? {};
  const failed = raw.error !== undefined || raw.status !== undefined;
  const gaps = (["followers", "totalViews", "totalLikes", "totalVideos"] as const)
    .some(key => fresh[key] === undefined && before?.[key] !== undefined);
  if (!failed && !gaps) return result;

  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId,
    platform,
    capturedAt: new Date(Date.parse(fresh.capturedAt) + 1).toISOString(),
    followers: fresh.followers,
    totalViews: fresh.totalViews,
    totalLikes: fresh.totalLikes,
    totalVideos: fresh.totalVideos,
    note: fresh.note ?? "",
    syncOk: !failed,
    rawJson: raw,
  }, { previous: before });
  return { ...result, snapshot };
}

export async function collectChannelAnalytics(
  store: VesperaStore,
  options: { channelId?: string; platform?: string; headless?: boolean } = {},
): Promise<{
  snapshots: ChannelAnalyticsSnapshot[];
  videosUpserted: number;
  errors: ConnectionError[];
  listedVideos: Array<{ channelId: string; platform: string; videos: ListedVideo[]; complete: boolean }>;
}> {
  const channels = options.channelId
    ? store.listChannels().filter(c => c.id === options.channelId)
    : store.listChannels();

  const snapshots: ChannelAnalyticsSnapshot[] = [];
  const errors: ConnectionError[] = [];
  const listedVideos: Array<{ channelId: string; platform: string; videos: ListedVideo[]; complete: boolean }> = [];
  let totalVideos = 0;

  const keep = (channel: ChannelConfig, conn: ChannelConnection, result: ScrapeResult) => {
    snapshots.push(result.snapshot);
    totalVideos += result.videosUpserted;
    if (result.listed) listedVideos.push({ channelId: channel.id, platform: conn.platform, ...result.listed });
  };
  /** One account that breaks must not end the round for all the others. */
  const failed = (channel: ChannelConfig, conn: ChannelConnection, err: unknown) => {
    const raw = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? "";
    const message = (formatFriendlyError(raw) || raw).slice(0, 240);
    console.warn(`[analytics] ${channel.id}/${conn.platform} failed: ${message}`);
    errors.push({ channelId: channel.id, platform: conn.platform, message });
    try {
      snapshots.push(recordSnapshotWithCarryForward(store, {
        channelId: channel.id,
        platform: conn.platform,
        capturedAt: new Date().toISOString(),
        note: `Analytics sync failed: ${message}`,
        syncOk: false,
        rawJson: { status: "error" },
      }));
    } catch {
      // The database itself is in trouble. The error above already says so.
    }
  };

  for (const channel of channels) {
    const enabledConns = channel.connections.filter(
      c => c.enabled && (!options.platform || c.platform === options.platform),
    );
    if (enabledConns.length === 0) continue;

    // Reddit, and OAuth-connected Instagram/Threads, can be collected over HTTPS without occupying the browser profile.
    const browserConns: ChannelConnection[] = [];
    for (const conn of enabledConns) {
      try {
        if (conn.platform === "reddit") {
          keep(channel, conn, await scrapeRedditAnalytics(channel, conn, store));
        } else if (conn.platform === "instagram" && store.getOAuthToken(channel.id, "instagram")) {
          keep(channel, conn, await collectKeepingOldValues(store, channel.id, "instagram", () =>
            collectInstagramApiAnalytics(store, channel, conn)));
        } else if (conn.platform === "threads" && store.getOAuthToken(channel.id, "threads")) {
          keep(channel, conn, await collectKeepingOldValues(store, channel.id, "threads", () =>
            collectThreadsApiAnalytics(store, channel, conn)));
        } else if (!options.platform && conn.sessionStatus === "challenge") {
          console.warn(`[analytics] skipping challenged browser session ${channel.id}/${conn.platform} during auto-sync`);
        } else {
          browserConns.push(conn);
        }
      } catch (err) {
        failed(channel, conn, err);
      }
    }
    if (browserConns.length === 0) continue;

    // Use visible Edge when YouTube Studio is included so SPA metrics hydrate reliably.
    const needsVisible = options.headless === false || browserConns.some(c => c.platform === "youtube");
    const waiting = new Set(browserConns);
    try {
      await withChannelProfileLock(channel.profileDir, async () => {
        const ctx = await launchChannelEdge(channel.profileDir, !needsVisible);

        try {
          let page = ctx.pages()[0] ?? await ctx.newPage();
          for (const conn of browserConns) {
            try {
              if (page.isClosed()) page = await ctx.newPage();
              const scrape = conn.platform === "youtube"
                ? scrapeYouTubeAnalytics
                : conn.platform === "tiktok"
                  ? scrapeTikTokAnalytics
                  : conn.platform === "instagram"
                    ? scrapeInstagramAnalytics
                    : conn.platform === "x"
                      ? scrapeXAnalytics
                      : scrapeProfileSummary;
              keep(channel, conn, await scrape(page, channel, conn, store));
            } catch (err) {
              failed(channel, conn, err);
            }
            waiting.delete(conn);
          }
        } finally {
          await ctx.close();
          clearProfileSessionRestore(channel.profileDir);
        }
      }, { timeoutMs: SYNC_TIME_LIMIT_MS });
    } catch (err) {
      // The browser for this channel did not start or close. Accounts that were already read keep their result.
      for (const conn of waiting) failed(channel, conn, err);
    }
  }

  return { snapshots, videosUpserted: totalVideos, errors, listedVideos };
}

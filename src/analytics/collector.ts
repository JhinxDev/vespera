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
  verifyYouTubeChannelIdentity,
  withChannelProfileLock,
} from "../adapters/edge-studio.js";
import { collectInstagramApiAnalytics, collectThreadsApiAnalytics } from "../adapters/meta-api.js";
import type { VesperaStore } from "../db.js";
import type {
  ChannelAnalyticsSnapshot,
  ChannelConfig,
  ChannelConnection,
  YouTubeMonetizationSnapshot,
} from "../types.js";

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
): ChannelAnalyticsSnapshot {
  const prev = store
    .listLatestChannelSnapshots(input.channelId)
    .find(s => s.platform === input.platform);

  const staleMetrics: string[] = [];
  const resolveField = (
    name: string,
    freshVal: number | undefined,
    prevVal: number | undefined,
  ): number | undefined => {
    if (freshVal !== undefined) return freshVal;
    if (prevVal !== undefined) {
      staleMetrics.push(name);
      return prevVal;
    }
    return undefined;
  };

  return store.recordChannelSnapshot({
    channelId: input.channelId,
    platform: input.platform,
    capturedAt: input.capturedAt,
    followers: resolveField("followers", input.followers, prev?.followers),
    totalViews: resolveField("totalViews", input.totalViews, prev?.totalViews),
    totalLikes: resolveField("totalLikes", input.totalLikes, prev?.totalLikes),
    totalVideos: resolveField("totalVideos", input.totalVideos, prev?.totalVideos),
    note: input.note,
    rawJson: {
      ...input.rawJson,
      syncOk: input.syncOk,
      staleMetrics,
    },
  });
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

  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
  await page.locator("ytcp-entity-page, #create-icon, ytcp-home-page").first().waitFor({ state: "attached", timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1800);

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
    });
    bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 10_000);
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

  const subMatch = /current subscribers[\s\S]{0,60}?([0-9][0-9,.KMB]*)/i.exec(bodyText)
    ?? /([0-9][0-9,.KMB]*)\s+subscribers/i.exec(bodyText);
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

  const scrapeContentTab = async (tabSuffix: "short" | "upload") => {
    if (!activeChanId) return;
    await page.goto(`https://studio.youtube.com/channel/${activeChanId}/videos/${tabSuffix}`, {
      waitUntil: "domcontentloaded",
      timeout: 35_000,
    }).catch(() => {});
    await page.locator("ytcp-video-row, #video-title").first().waitFor({ state: "attached", timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1400);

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
        const numericCellText = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim().split(" ")[0] || "0";
        const allBodies = Array.from(row.querySelectorAll(".cell-body, .tablecell-views, .tablecell-comments")).map(e => e.textContent?.trim() ?? "");
        const fallbackViews = allBodies.find(t => /^[0-9][0-9,.]*[KMB]?$/.test(t)) ?? "0";
        items.push({
          id,
          title,
          url: idMatch ? (isShort ? `https://youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`) : undefined,
          views: viewsCell ? numericCellText(viewsCell) : fallbackViews,
          comments: commentsCell ? numericCellText(commentsCell) : "0",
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
        views: parseCompactMetric(row.views) ?? 0,
        likes: parseYouTubeLikesCell(row.likesRaw),
        comments: parseCompactMetric(row.comments) ?? 0,
      });
    }
  };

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
  let retentionRowsMatched = 0;
  let shortsOverview: ReturnType<typeof parseYouTubeShortsOverviewText> = {};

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
      await page
        .locator("yta-explore-table-row, yta-table-row, ytcp-table-row, [role='row']")
        .first()
        .waitFor({ state: "attached", timeout: 7_000 })
        .catch(() => {});
      await page.waitForTimeout(2000);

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
  const prevSnap = store
    .listLatestChannelSnapshots(channel.id)
    .find(s => s.platform === "youtube");
  const prevMonetization = (prevSnap?.rawJson?.monetization ?? undefined) as
    | Partial<YouTubeMonetizationSnapshot>
    | undefined;
  let monetizationData: YouTubeMonetizationSnapshot | undefined = prevMonetization
    ? { source: prevMonetization.source ?? "estimated_from_sync", ...prevMonetization }
    : undefined;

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

  const followers = monetizationData?.subscribers ?? parseCompactMetric(subMatch?.[1]) ?? publicStats.followers;
  const lifetimeViews = Math.max(publicStats.totalViews ?? 0, sumVideoViews);
  const viewCandidates = [
    publicStats.totalViews,
    sumVideoViews > 0 ? sumVideoViews : undefined,
    parseCompactMetric(viewSummaryMatch?.[1]),
  ].filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
  const totalViews = viewCandidates.length > 0 ? Math.max(...viewCandidates) : undefined;

  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "youtube",
    capturedAt,
    followers,
    totalViews,
    totalLikes: sumVideoLikes > 0 ? sumVideoLikes : undefined,
    totalVideos: videosUpserted > 0 ? videosUpserted : publicStats.totalVideos,
    note: `Synced via YouTube Studio (${conn.handle})`,
    syncOk: true,
    rawJson: {
      url: page.url(),
      viewsBasis: lifetimeViews > 0 ? "lifetime" : "28d",
      rowsFound: videosUpserted,
      retentionRowsMatched,
      ...(monetizationData ? { monetization: monetizationData } : {}),
    },
  });

  return { snapshot, videosUpserted };
}

async function scrapeTikTokAnalytics(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  const handleSlug = normalizeHandle(conn.handle);

  // 1. Public profile first — works reliably for followers, hearts, videoCount, and visible post view counts
  let profileFol: number | undefined;
  let profileLikes: number | undefined;
  let profileVids: number | undefined;
  let profileViewsSum = 0;
  const videoRows = new Map<string, { id: string; title: string; url?: string; views: number; likes: number; comments: number }>();

  if (handleSlug) {
    await page.goto(`https://www.tiktok.com/@${handleSlug}`, { waitUntil: "domcontentloaded", timeout: 35_000 }).catch(() => {});
    await page.waitForTimeout(2400);
    const html = await page.content().catch(() => "");
    const rehyd = parseTikTokRehydrationJson(html);
    profileFol = rehyd.followers;
    profileLikes = rehyd.totalLikes;
    profileVids = rehyd.totalVideos;

    const domStats = await page.evaluate(() => {
      const f = document.querySelector('[data-e2e="followers-count"]')?.textContent?.trim() ?? "";
      const l = document.querySelector('[data-e2e="likes-count"]')?.textContent?.trim() ?? "";
      const cards = Array.from(document.querySelectorAll('[data-e2e="user-post-item"], [data-e2e="user-post-item-list"] > div'));
      const items: Array<{ id: string; url: string; title: string; views: string }> = [];
      for (const card of cards.slice(0, 24)) {
        const a = card.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
        if (!a) continue;
        const m = /\/video\/(\d+)/.exec(a.href);
        if (!m) continue;
        const viewsEl = card.querySelector('[data-e2e="video-views"], strong');
        const imgAlt = card.querySelector("img")?.getAttribute("alt")?.trim() ?? "";
        items.push({
          id: m[1],
          url: a.href,
          title: (imgAlt || a.textContent?.trim() || `TikTok ${m[1]}`).slice(0, 120),
          views: viewsEl?.textContent?.trim() ?? "0",
        });
      }
      return { f, l, items };
    }).catch(() => ({ f: "", l: "", items: [] }));

    profileFol = profileFol ?? parseCompactMetric(domStats.f);
    profileLikes = profileLikes ?? parseCompactMetric(domStats.l);
    for (const item of domStats.items) {
      const views = parseCompactMetric(item.views) ?? 0;
      profileViewsSum += views;
      videoRows.set(item.id, { id: item.id, title: item.title, url: item.url, views, likes: 0, comments: 0 });
    }
  }

  // 2. TikTok Studio content table for richer per-video views/likes/comments when authenticated
  await page.goto("https://www.tiktok.com/tiktokstudio/content", { waitUntil: "domcontentloaded", timeout: 40_000 }).catch(() => {});
  await page.waitForTimeout(2400);

  const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 10_000);
  const auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "tiktok");
  if (auth.status === "signed_in") {
    store.touchConnectionVerified(channel.id, "tiktok", capturedAt);
    const scrapedRows = await page.evaluate(() => {
      const out: Array<{ id: string; title: string; views: string; likes: string; comments: string; url?: string }> = [];
      const rows = Array.from(document.querySelectorAll("tr, [role='row']"));
      const seen = new Set<string>();
      for (const row of rows) {
        const link = row.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
        if (!link) continue;
        const m = /\/video\/(\d+)/.exec(link.href);
        if (!m || seen.has(m[1])) continue;
        seen.add(m[1]);
        const title = (link.textContent?.trim() || `TikTok ${m[1]}`).slice(0, 120);
        const cells = Array.from(row.querySelectorAll("td, [role='cell'], [role='gridcell']"))
          .map(c => (c.textContent ?? "").replace(/\s+/g, " ").trim());
        const pureCounts = cells.slice(1).filter(c => /^[0-9][0-9,.]*[KMB]?$/.test(c));
        out.push({
          id: m[1],
          title,
          url: link.href,
          views: pureCounts[0] ?? "0",
          likes: pureCounts[1] ?? "0",
          comments: pureCounts[2] ?? "0",
        });
      }
      return out.slice(0, 24);
    }).catch(() => []);

    if (scrapedRows.length > 0) {
      for (const row of scrapedRows) {
        const existing = videoRows.get(row.id);
        const views = Math.max(parseCompactMetric(row.views) ?? 0, existing?.views ?? 0);
        const likes = Math.max(parseCompactMetric(row.likes) ?? 0, existing?.likes ?? 0);
        const comments = Math.max(parseCompactMetric(row.comments) ?? 0, existing?.comments ?? 0);
        videoRows.set(row.id, {
          id: row.id,
          title: row.title || existing?.title || `TikTok ${row.id}`,
          url: row.url ?? existing?.url,
          views,
          likes,
          comments,
        });
      }
    }
  } else if (auth.status === "logged_out" || auth.status === "challenge") {
    store.saveSessionCheck({
      channelId: channel.id,
      platform: "tiktok",
      status: auth.status,
      expectedHandle: conn.handle,
      checkedAt: capturedAt,
      url: page.url(),
      note: formatFriendlyError(auth.reason),
    });
  }

  let videosUpserted = 0;
  let sumViews = 0;
  let sumLikes = 0;
  for (const v of videoRows.values()) {
    sumViews += v.views;
    sumLikes += v.likes;
    store.upsertVideoMetric({
      channelId: channel.id,
      platform: "tiktok",
      remoteId: v.id,
      title: v.title,
      url: v.url,
      views: v.views,
      likes: v.likes,
      comments: v.comments,
      shares: 0,
      saves: 0,
      capturedAt,
    });
    videosUpserted += 1;
  }

  const totalViews = sumViews > 0 ? sumViews : (profileViewsSum > 0 ? profileViewsSum : undefined);
  const totalLikes = profileLikes ?? (sumLikes > 0 ? sumLikes : undefined);
  const totalVideos = profileVids ?? (videosUpserted > 0 ? videosUpserted : undefined);

  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "tiktok",
    capturedAt,
    followers: profileFol,
    totalViews,
    totalLikes,
    totalVideos,
    note: auth.status === "signed_in"
      ? `Synced via TikTok (${conn.handle})`
      : `Public TikTok profile synced (${auth.status})`,
    syncOk: auth.status === "signed_in" || profileFol !== undefined,
    rawJson: { rowsFound: videosUpserted, studioAuth: auth.status },
  });

  return { snapshot, videosUpserted };
}

async function scrapeInstagramAnalytics(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ snapshot: ChannelAnalyticsSnapshot; videosUpserted: number }> {
  const capturedAt = new Date().toISOString();
  const handleSlug = normalizeHandle(conn.handle);
  const profileUrl = conn.customAnalyticsUrl ?? (handleSlug ? `https://www.instagram.com/${handleSlug}/` : "https://www.instagram.com/");

  await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 40_000 }).catch(() => {});
  await page.waitForTimeout(2200);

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
  if (handleSlug) {
    await page.goto(`https://www.instagram.com/${handleSlug}/reels/`, { waitUntil: "domcontentloaded", timeout: 35_000 }).catch(() => {});
    await page.waitForTimeout(2000);
    const reels = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a[href*="/reel/"], a[href*="/p/"]')) as HTMLAnchorElement[];
      const seen = new Set<string>();
      const out: Array<{ id: string; url: string; title: string; views: string }> = [];
      for (const a of links) {
        const m = /\/(?:reel|p)\/([A-Za-z0-9_-]+)/.exec(a.href);
        if (!m || seen.has(m[1])) continue;
        seen.add(m[1]);
        const text = (a.textContent ?? "").replace(/\s+/g, " ").trim();
        const alt = a.querySelector("img")?.getAttribute("alt")?.trim() ?? "";
        const viewTok = text.split(" ").find(tok => /^[0-9][0-9,.]*[KMB]?$/.test(tok)) ?? "0";
        out.push({
          id: m[1],
          url: a.href,
          title: (alt || `Reel ${m[1]}`).slice(0, 120),
          views: viewTok,
        });
      }
      return out.slice(0, 24);
    }).catch(() => []);

    for (const r of reels) {
      const views = parseCompactMetric(r.views) ?? 0;
      totalViews += views;
      store.upsertVideoMetric({
        channelId: channel.id,
        platform: "instagram",
        remoteId: r.id,
        title: r.title,
        url: r.url,
        views,
        likes: 0,
        comments: 0,
        shares: 0,
        saves: 0,
        capturedAt,
      });
      videosUpserted += 1;
    }
  }

  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "instagram",
    capturedAt,
    followers: summary.followers,
    totalViews: totalViews > 0 ? totalViews : undefined,
    totalVideos: summary.totalVideos ?? (videosUpserted > 0 ? videosUpserted : undefined),
    note: `Synced Instagram (${conn.handle})`,
    syncOk: true,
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

  await page.goto(profileUrl, { waitUntil: "domcontentloaded", timeout: 40_000 }).catch(() => {});
  await page.waitForTimeout(2500);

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
      const statusLink = art.querySelector('a[href*="/status/"]') as HTMLAnchorElement | null;
      const href = statusLink?.href ?? "";
      const idMatch = /\/status\/(\d+)/.exec(href);
      if (!idMatch || seen.has(idMatch[1])) continue;
      seen.add(idMatch[1]);

      const tweetText = art.querySelector('[data-testid="tweetText"]')?.textContent?.replace(/\s+/g, " ").trim() ?? "";
      const viewLabel = art.querySelector('a[href$="/analytics"], [aria-label*="view" i]')?.getAttribute("aria-label")
        ?? art.querySelector('a[href$="/analytics"]')?.textContent
        ?? "0";
      const likeTxt = art.querySelector('[data-testid="like"]')?.textContent?.trim() ?? "0";
      const replyTxt = art.querySelector('[data-testid="reply"]')?.textContent?.trim() ?? "0";
      const rtTxt = art.querySelector('[data-testid="retweet"]')?.textContent?.trim() ?? "0";

      const viewNumMatch = /([0-9][0-9,.KMB]*)/i.exec(viewLabel);
      tweets.push({
        id: idMatch[1],
        title: (tweetText || `Post ${idMatch[1]}`).slice(0, 120),
        url: href,
        views: viewNumMatch?.[1] ?? "0",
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
  for (const tw of domData.tweets) {
    const views = parseCompactMetric(tw.views) ?? 0;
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

  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: "x",
    capturedAt,
    followers: parsed.followers,
    totalViews: totalViews > 0 ? totalViews : undefined,
    totalLikes: totalLikes > 0 ? totalLikes : undefined,
    totalVideos: parsed.totalVideos ?? (videosUpserted > 0 ? videosUpserted : undefined),
    note: `Synced X profile (${conn.handle})`,
    syncOk: true,
    rawJson: { url: page.url(), postsFound: videosUpserted },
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

  const parsed = parseRedditAboutJson(aboutJson, subJson);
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
    followers: parsed.followers,
    totalLikes: parsed.karma,
    totalVideos: parsed.totalVideos,
    note: `Synced Reddit (${conn.handle} · ${parsed.karma ?? 0} karma)`,
    syncOk: true,
    rawJson: { karma: parsed.karma ?? 0, postsFound: videosUpserted },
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

  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 40_000 }).catch(() => {});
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
  const snapshot = recordSnapshotWithCarryForward(store, {
    channelId: channel.id,
    platform: conn.platform,
    capturedAt,
    followers: parseCompactMetric(followersMatch?.[1]),
    totalVideos: parseCompactMetric(postsMatch?.[1]),
    note: `Synced profile summary (${conn.handle})`,
    syncOk: true,
    rawJson: { url: page.url() },
  });

  return { snapshot, videosUpserted: 0 };
}

export async function collectChannelAnalytics(
  store: VesperaStore,
  options: { channelId?: string; platform?: string; headless?: boolean } = {},
): Promise<{ snapshots: ChannelAnalyticsSnapshot[]; videosUpserted: number }> {
  const channels = options.channelId
    ? store.listChannels().filter(c => c.id === options.channelId)
    : store.listChannels();

  const snapshots: ChannelAnalyticsSnapshot[] = [];
  let totalVideos = 0;

  for (const channel of channels) {
    const enabledConns = channel.connections.filter(
      c => c.enabled && (!options.platform || c.platform === options.platform),
    );
    if (enabledConns.length === 0) continue;

    // Reddit, and OAuth-connected Instagram/Threads, can be collected over HTTPS without occupying the browser profile.
    const browserConns: ChannelConnection[] = [];
    for (const conn of enabledConns) {
      if (conn.platform === "reddit") {
        const res = await scrapeRedditAnalytics(channel, conn, store);
        snapshots.push(res.snapshot);
        totalVideos += res.videosUpserted;
      } else if (conn.platform === "instagram" && store.getOAuthToken(channel.id, "instagram")) {
        const res = await collectInstagramApiAnalytics(store, channel, conn);
        snapshots.push(res.snapshot);
        totalVideos += res.videosUpserted;
      } else if (conn.platform === "threads" && store.getOAuthToken(channel.id, "threads")) {
        const res = await collectThreadsApiAnalytics(store, channel, conn);
        snapshots.push(res.snapshot);
        totalVideos += res.videosUpserted;
      } else if (!options.platform && conn.sessionStatus === "challenge") {
        console.warn(`[analytics] skipping challenged browser session ${channel.id}/${conn.platform} during auto-sync`);
      } else {
        browserConns.push(conn);
      }
    }
    if (browserConns.length === 0) continue;

    // Use visible Edge when YouTube Studio is included so SPA metrics hydrate reliably.
    const needsVisible = options.headless === false || browserConns.some(c => c.platform === "youtube");
    await withChannelProfileLock(channel.profileDir, async () => {
      const ctx = await launchChannelEdge(channel.profileDir, !needsVisible);

      try {
        const page = ctx.pages()[0] ?? await ctx.newPage();
        for (const conn of browserConns) {
          if (conn.platform === "youtube") {
            const res = await scrapeYouTubeAnalytics(page, channel, conn, store);
            snapshots.push(res.snapshot);
            totalVideos += res.videosUpserted;
          } else if (conn.platform === "tiktok") {
            const res = await scrapeTikTokAnalytics(page, channel, conn, store);
            snapshots.push(res.snapshot);
            totalVideos += res.videosUpserted;
          } else if (conn.platform === "instagram") {
            const res = await scrapeInstagramAnalytics(page, channel, conn, store);
            snapshots.push(res.snapshot);
            totalVideos += res.videosUpserted;
          } else if (conn.platform === "x") {
            const res = await scrapeXAnalytics(page, channel, conn, store);
            snapshots.push(res.snapshot);
            totalVideos += res.videosUpserted;
          } else {
            const res = await scrapeProfileSummary(page, channel, conn, store);
            snapshots.push(res.snapshot);
            totalVideos += res.videosUpserted;
          }
        }
      } finally {
        await ctx.close();
        clearProfileSessionRestore(channel.profileDir);
      }
    });
  }

  return { snapshots, videosUpserted: totalVideos };
}

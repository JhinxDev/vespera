/**
 * Reads the post list of TikTok Studio. The list is not a table. The page fills it from a JSON answer,
 * so that answer is the main source and the visible rows are the fallback.
 */
import type { Page, Response } from "playwright";
import { mayBePublic } from "../publish-once.js";
import type { PublishJob } from "../types.js";

export const TIKTOK_STUDIO_CONTENT_URL = "https://www.tiktok.com/tiktokstudio/content";

/** The account's own post list. Studio also loads other people's videos, from other paths. */
const POST_LIST_PATH = /\/creator\/manage\/item_list\/v\d+\/?$/i;

export interface TikTokListedVideo {
  id?: string;
  caption: string;
  url?: string;
  createTime?: string;
  privacy?: string;
  views?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  pinned?: boolean;
  /** Waiting for its time on TikTok or still being checked there, so nobody can watch it yet. */
  pending?: boolean;
}

export interface TikTokPostList {
  videos: TikTokListedVideo[];
  hasMore?: boolean;
  /** TikTok answered with a list that has nothing in it. */
  empty?: boolean;
}

/** Posts that only the owner or friends can see are not public reach. */
export function isPublicTikTokVideo(video: TikTokListedVideo): boolean {
  return !video.pending && (video.privacy === undefined || video.privacy === "Everyone");
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pick(source: Json, keys: string[]): unknown {
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

/** TikTok sends its numbers as text. */
function toCount(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** Seconds or milliseconds since 1970, as milliseconds. TikTok writes 0 for "no time". */
function toTime(value: unknown): number | undefined {
  const count = toCount(value);
  if (!count) return undefined;
  return count > 1e12 ? count : count * 1_000;
}

function isSet(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

const PRIVACY_LABELS: Array<[RegExp, string]> = [
  [/^(public_to_everyone|everyone|public)$/i, "Everyone"],
  [/^(self_only|only[ _]?me|only[ _]?you|private)$/i, "Only me"],
  [/^(mutual_follow_friends|friends)$/i, "Friends"],
  [/^(follower_of_creator|followers)$/i, "Followers"],
];

function privacyLabel(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return PRIVACY_LABELS.find(([pattern]) => pattern.test(value.trim()))?.[1];
}

function toVideo(item: Json, now: number): TikTokListedVideo | undefined {
  const id = String(pick(item, ["item_id", "aweme_id", "video_id", "id"]) ?? "");
  if (!/^\d{10,}$/.test(id)) return undefined;
  const nested = pick(item, ["stats", "statistics"]);
  const stats = isObject(nested) ? nested : item;
  const views = toCount(pick(stats, ["play_count", "playCount", "view_count", "viewCount"]));
  const likes = toCount(pick(stats, ["like_count", "likeCount", "digg_count", "diggCount"]));
  const comments = toCount(pick(stats, ["comment_count", "commentCount"]));
  const created = toTime(pick(item, ["post_time", "postTime"])) ?? toTime(pick(item, ["create_time", "createTime"]));
  const caption = pick(item, ["desc", "description", "caption", "title"]);
  if (views === undefined && likes === undefined && comments === undefined) return undefined;
  if (created === undefined && typeof caption !== "string") return undefined;
  // In Studio's answer 1 means everyone and 2 means only me.
  const visibility = toCount(item.visibility);
  const scheduled = toTime(pick(item, ["schedule_time", "scheduleTime"]));
  return {
    id,
    caption: typeof caption === "string" ? caption : "",
    createTime: created ? new Date(created).toISOString() : undefined,
    privacy: visibility === 1
      ? "Everyone"
      : visibility === 2 ? "Only me" : privacyLabel(pick(item, ["privacy_level", "privacy", "visibility"])),
    views,
    likes,
    comments,
    shares: toCount(pick(stats, ["share_count", "shareCount"])),
    saves: toCount(pick(stats, ["favorite_count", "favoriteCount", "collect_count", "collectCount"])),
    pinned: isSet(item.is_pinned) || undefined,
    pending: isSet(item.in_review) || (scheduled !== undefined && scheduled > now) || undefined,
  };
}

/** Finds the posts in a list answer, however deep TikTok puts them. */
export function parseTikTokPostListJson(body: unknown, now = Date.now()): TikTokPostList {
  let value = body;
  if (typeof body === "string") {
    try {
      // Video ids have 19 digits, more than a number in JavaScript can hold exactly.
      value = JSON.parse(body.replace(/("(?:item_id|aweme_id|video_id|id)"\s*:\s*)(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
    } catch {
      return { videos: [] };
    }
  }
  const videos = new Map<string, TikTokListedVideo>();
  let hasMore: boolean | undefined;

  const walk = (node: unknown, depth: number): void => {
    if (depth > 8) return;
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry, depth + 1);
      return;
    }
    if (!isObject(node)) return;
    const video = toVideo(node, now);
    if (video) {
      videos.set(video.id!, video);
      return;
    }
    const before = videos.size;
    for (const entry of Object.values(node)) walk(entry, depth + 1);
    if (videos.size === before) return;
    // The object that holds the list also says whether there is more.
    const more = pick(node, ["has_more", "hasMore"]);
    // A list TikTok calls limited may be cut short, whatever it says about more.
    if (more !== undefined && !isSet(node.is_limited)) hasMore ??= isSet(more);
  };
  walk(value, 0);

  const list = isObject(value) ? pick(value, ["item_list", "itemList"]) : undefined;
  const empty = Array.isArray(list) && list.length === 0 && toCount((value as Json).status_code) === 0;
  return { videos: Array.from(videos.values()), hasMore, empty: empty || undefined };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE_LINE =
  /^(?:scheduled:?\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,\s*(\d{4}))?(?:,?\s+(\d{1,2}):(\d{2})\s*(am|pm)?)?$/i;
const PRIVACY_LINE = /^(everyone|only me|only you|friends|followers|private|public)$/i;
const COUNT_LINE = /^(\d[\d,.]*\s*[kmb]?|--|—)$/i;
const NOT_A_CAPTION = /^(\d{1,2}(:\d{2}){1,2}|pinned|photo|processing|under review|views|likes|comments|privacy|actions|drafts.*|posts.*)$/i;

/** "Dec 25, 10:01 AM" has no year: it is the last such day that is not in the future. */
export function parseTikTokStudioDate(line: string, now = Date.now()): string | undefined {
  const match = DATE_LINE.exec(line.trim());
  if (!match) return undefined;
  const [, month, day, year, hour, minute, half] = match;
  const scheduled = /^scheduled/i.test(line.trim());
  let hours = Number(hour ?? 12);
  if (half) hours = (hours % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
  const at = (y: number) => new Date(y, MONTHS.indexOf(month!.toLowerCase()), Number(day), hours, Number(minute ?? 0));
  let date = at(year ? Number(year) : new Date(now).getFullYear());
  if (!year && !scheduled && date.getTime() > now + 86_400_000) date = at(date.getFullYear() - 1);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function countFromText(line: string): number | undefined {
  const match = /^([\d,.]+)\s*([kmb])?$/i.exec(line.trim());
  if (!match) return undefined;
  const factor = { k: 1_000, m: 1_000_000, b: 1_000_000_000 }[match[2]?.toLowerCase() as "k" | "m" | "b"] ?? 1;
  const value = Number(match[1]!.replace(/,/g, "")) * factor;
  return Number.isFinite(value) ? Math.round(value) : undefined;
}

/** The "Posts 29" above the list. */
export function parseTikTokPostCount(text: string): number | undefined {
  const match = /\bPosts\s*\(?\s*(\d[\d,]*)\)?[\s/|·]*Drafts\b/i.exec(text) ?? /\bPosts\s*\(?\s*(\d[\d,]*)\b/.exec(text);
  return match ? Number(match[1]!.replace(/,/g, "")) : undefined;
}

/** Reads rows from visible text: a caption, a date, the privacy, then views, likes and comments. */
export function parseTikTokStudioText(text: string, now = Date.now()): TikTokListedVideo[] {
  const lines = text.split(/\r?\n|\t/).map(line => line.trim()).filter(Boolean);
  const rows: TikTokListedVideo[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const createTime = parseTikTokStudioDate(lines[i]!, now);
    if (!createTime) continue;
    let at = i + 1;
    while (at <= i + 3 && at < lines.length && !PRIVACY_LINE.test(lines[at]!)) at += 1;
    // Without the privacy next to it, a date is not a row of this list.
    if (at > i + 3 || at >= lines.length) continue;
    const privacy = privacyLabel(lines[at]);
    let caption = "";
    for (let back = i - 1; back >= 0 && back >= i - 4; back -= 1) {
      if (NOT_A_CAPTION.test(lines[back]!)) continue;
      caption = lines[back]!;
      break;
    }
    const counts: Array<number | undefined> = [];
    for (let next = at + 1; next < lines.length && counts.length < 3 && COUNT_LINE.test(lines[next]!); next += 1) {
      counts.push(countFromText(lines[next]!));
    }
    rows.push({ caption, createTime, privacy, views: counts[0], likes: counts[1], comments: counts[2] });
  }
  return rows;
}

/** The beginning of a caption, without spaces, punctuation and emoji, so that small differences do not count. */
export function normalizeCaption(raw: string): string {
  return raw.normalize("NFKC").toLowerCase().replace(/(\.{3}|…)\s*(more)?\s*$/u, "").replace(/[^\p{L}\p{N}]+/gu, "");
}

const COMPARED_CHARS = 28;

/** How many beginning characters two captions share, or 0 when they are not the same post. */
function sharedBeginning(posted: string, listed: string): number {
  const length = Math.min(posted.length, listed.length, COMPARED_CHARS);
  if (length === 0 || posted.slice(0, length) !== listed.slice(0, length)) return 0;
  if (length >= 8 || posted === listed || (length >= 4 && length === posted.length)) return length;
  return 0;
}

/** Pairs posts with listed videos. One video accounts for one post only, and the closest pairs come first. */
function matchPosts(jobs: PublishJob[], videos: TikTokListedVideo[]) {
  const listed = videos.map(video => ({
    video,
    caption: normalizeCaption(video.caption),
    created: Date.parse(video.createTime ?? ""),
  }));
  const posts = jobs.map(job => {
    const { payload } = job;
    const tags = payload.hashtags?.join(" ") ?? "";
    const main = payload.caption ?? payload.postText ?? payload.description ?? job.title;
    // Captions start with the description on some posts and with the title on others.
    const texts = [`${main} ${tags}`, payload.caption, payload.postText, payload.description, job.title]
      .map(text => normalizeCaption(text ?? ""))
      .filter(Boolean);
    const posted = Math.max(Date.parse(job.publishAt), Date.parse(job.executedAt ?? job.publishAt));
    return { job, texts, posted };
  });
  const pairs = posts.flatMap((post, p) =>
    listed.flatMap((entry, v) => {
      const score = Math.max(0, ...post.texts.map(text => sharedBeginning(text, entry.caption)));
      return score ? [{ p, v, score, gap: Math.abs((entry.created || 0) - post.posted) }] : [];
    }),
  );
  pairs.sort((a, b) => b.score - a.score || a.gap - b.gap);
  const videoOf = new Map<string, TikTokListedVideo>();
  const taken = new Set<number>();
  for (const pair of pairs) {
    const { job } = posts[pair.p]!;
    if (videoOf.has(job.id) || taken.has(pair.v)) continue;
    videoOf.set(job.id, listed[pair.v]!.video);
    taken.add(pair.v);
  }
  return { posts, videoOf };
}

/**
 * Posts whose link is not known yet although TikTok lists them: published ones, and ones that may be
 * public because nobody could tell right after the upload. The video has to be from the time of the upload.
 */
export function findListedPosts(
  jobs: PublishJob[],
  videos: TikTokListedVideo[],
): Array<{ job: PublishJob; video: TikTokListedVideo & { id: string } }> {
  // Posts with a known video keep it, so it cannot be given to another post with the same caption.
  const known = new Set(jobs.map(job => job.remoteId).filter(Boolean));
  const open = jobs.filter(
    job => !job.remoteId && !job.uploadingSince && (job.status === "published" || (job.status === "needs_human_action" && mayBePublic(job))),
  );
  const { posts, videoOf } = matchPosts(open, videos.filter(video => video.id && !known.has(video.id)));
  return posts.flatMap(({ job, posted }) => {
    const video = videoOf.get(job.id);
    const created = Date.parse(video?.createTime ?? "");
    if (!video?.id || created < posted - 2 * 3_600_000 || !(created <= posted + 24 * 3_600_000)) return [];
    return [{ job, video: { ...video, id: video.id } }];
  });
}

export interface MissingPost {
  jobId: string;
  title: string;
  publishAt: string;
}

/**
 * Published posts of the last 60 days that the platform's own list does not show. Pass only the jobs of
 * the listed account. A post older than the oldest listed one is not judged, because the list may not
 * reach that far. `complete` says that an empty list really is empty. Jobs are not changed.
 */
export function findPostsMissingOnPlatform(
  jobs: PublishJob[],
  listedVideos: TikTokListedVideo[],
  options: { complete?: boolean; now?: number } = {},
): MissingPost[] {
  const now = options.now ?? Date.now();
  if (listedVideos.length === 0 && !options.complete) return [];
  // In a partly read list a pinned post is shown first however old it is, so it says nothing about reach.
  const oldest = listedVideos.length === 0
    ? Number.NEGATIVE_INFINITY
    : Math.min(
        ...listedVideos
          .filter(video => options.complete || !video.pinned)
          .map(video => Date.parse(video.createTime ?? ""))
          .filter(Number.isFinite),
      );

  const { posts, videoOf } = matchPosts(jobs.filter(job => job.status === "published"), listedVideos);
  return posts
    .filter(({ job, texts, posted }) =>
      !videoOf.has(job.id)
      && texts.length > 0
      && posted >= now - 60 * 86_400_000
      // The platform needs a while to list a new post.
      && posted <= now - 30 * 60_000
      && posted >= oldest,
    )
    .sort((a, b) => b.posted - a.posted)
    .map(({ job }) => ({ jobId: job.id, title: job.title, publishAt: job.publishAt }));
}

/** A plain note for an account whose new videos all get nothing while older ones were watched. */
export function describeTikTokZeroViews(videos: TikTokListedVideo[], now = Date.now()): string | undefined {
  const day = 86_400_000;
  const open = videos
    .filter(isPublicTikTokVideo)
    .map(video => ({ views: video.views, created: Date.parse(video.createTime ?? "") }))
    .filter(video => video.views !== undefined && Number.isFinite(video.created));
  // A video from today has often not been shown to anyone yet.
  const recent = open.filter(video => video.created >= now - 30 * day && video.created <= now - day);
  if (recent.length < 2 || recent.some(video => video.views! > 0)) return undefined;
  if (!open.some(video => video.created < now - 30 * day && video.views! > 0)) return undefined;
  const since = new Date(Math.min(...recent.map(video => video.created))).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return `TikTok shows 0 views on all ${recent.length} videos since ${since}. The account may be restricted.`;
}

/** The visible rows, each as text with the link it holds. */
async function readVisibleRows(page: Page, now: number): Promise<TikTokListedVideo[]> {
  const rows = await page
    .evaluate(pattern => {
      const dateLine = new RegExp(pattern, "i");
      const datesIn = (el: Element) =>
        ((el as HTMLElement).innerText ?? "").split(/\n|\t/).filter(line => dateLine.test(line.trim())).length;
      const out = new Map<Element, { text: string; href: string }>();
      for (const leaf of Array.from(document.querySelectorAll("body *"))) {
        if (leaf.children.length > 0 || !dateLine.test((leaf.textContent ?? "").trim())) continue;
        // The row is the largest box around this date that holds no other date.
        let row: Element = leaf;
        while (row.parentElement && row.parentElement !== document.body && datesIn(row.parentElement) === 1) {
          row = row.parentElement;
        }
        const link = row.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
        out.set(row, { text: (row as HTMLElement).innerText ?? "", href: link?.href ?? "" });
      }
      return Array.from(out.values());
    }, DATE_LINE.source)
    .catch(() => [] as Array<{ text: string; href: string }>);

  return rows.flatMap(row => {
    const video = parseTikTokStudioText(row.text, now).at(-1);
    if (!video) return [];
    const id = /\/video\/(\d+)/.exec(row.href)?.[1];
    return [{ ...video, id, url: id ? row.href : undefined }];
  });
}

export interface TikTokStudioRead {
  videos: TikTokListedVideo[];
  /** The number of posts the page says it has. */
  total?: number;
  source: "json" | "page" | "none";
  /** True when every post of the account is in `videos`. */
  complete: boolean;
  /** The handles that the links of the visible rows belong to, to notice another account. */
  owners: string[];
}

/** Listens for the post list. Call it before the page opens, then `read` once it is up. */
export function watchTikTokPostList(page: Page, handle: string) {
  const fromJson = new Map<string, TikTokListedVideo>();
  const pending: Array<Promise<void>> = [];
  let reached = Number.POSITIVE_INFINITY;
  let hasMore: boolean | undefined;
  let answeredEmpty = false;

  const onResponse = (response: Response) => {
    let url: URL;
    try {
      url = new URL(response.url());
    } catch {
      return;
    }
    if (!/(^|\.)tiktok\.com$/i.test(url.hostname) || !POST_LIST_PATH.test(url.pathname)) return;
    pending.push(
      response
        .text()
        .then(body => {
          const list = parseTikTokPostListJson(body);
          if (list.empty) answeredEmpty = true;
          if (list.videos.length === 0) return;
          for (const video of list.videos) fromJson.set(video.id!, video);
          // Several answers arrive. Whether there is more is what the one reaching furthest back says.
          const reach = Math.min(
            ...list.videos.filter(v => !v.pinned).map(v => Date.parse(v.createTime ?? "")).filter(Number.isFinite),
          );
          if (reach <= reached) {
            reached = reach;
            hasMore = list.hasMore;
          }
        })
        .catch(() => {}),
    );
  };
  page.on("response", onResponse);

  const read = async (options: { waitMs?: number; now?: number } = {}): Promise<TikTokStudioRead> => {
    const now = options.now ?? Date.now();
    const waitMs = options.waitMs ?? 15_000;
    const fromPage = new Map<string, TikTokListedVideo>();
    let shown: number | undefined;

    const collect = async () => {
      await Promise.all(pending);
      const text = await page.locator("body").innerText().catch(() => "");
      shown = parseTikTokPostCount(text) ?? shown;
      for (const video of await readVisibleRows(page, now)) {
        fromPage.set(video.id ?? `${video.createTime}|${normalizeCaption(video.caption)}`, video);
      }
    };
    const found = () => (fromJson.size > 0 ? fromJson.size : fromPage.size);

    let previous = 0;
    let settled = 0;
    for (let waited = 0; waited <= waitMs; waited += 500) {
      await collect();
      if (shown === 0) break;
      // A short answer and the full one arrive, so wait until nothing new has come for a while.
      settled = fromJson.size > 0 && fromJson.size === previous ? settled + 500 : 0;
      previous = fromJson.size;
      if (settled >= 2_500) break;
      // Rows without the JSON answer get some time, in case the answer is still on its way.
      if (fromJson.size === 0 && fromPage.size > 0 && waited >= waitMs * 0.6) break;
      await page.waitForTimeout(500);
    }

    for (let round = 0, stale = 0; round < 60 && found() > 0 && stale < 4; round += 1) {
      if ((shown !== undefined && found() >= shown) || (fromJson.size > 0 && hasMore === false)) break;
      const before = found();
      await page
        .evaluate(() => {
          for (const el of Array.from(document.querySelectorAll("*"))) {
            if (el.scrollHeight > el.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
              el.scrollTop = el.scrollHeight;
            }
          }
          window.scrollTo(0, document.body.scrollHeight);
        })
        .catch(() => {});
      await page.mouse.wheel(0, 4_000).catch(() => {});
      await page.waitForTimeout(800);
      await collect();
      stale = found() === before ? stale + 1 : 0;
    }

    const source = fromJson.size > 0 ? "json" : fromPage.size > 0 ? "page" : "none";
    const videos = Array.from((source === "json" ? fromJson : fromPage).values()).map(video => ({
      ...video,
      url: video.url ?? (video.id && handle ? `https://www.tiktok.com/@${handle}/video/${video.id}` : undefined),
    }));
    const total = shown ?? (answeredEmpty && videos.length === 0 ? 0 : undefined);
    return {
      videos,
      total,
      source,
      complete: (total !== undefined && videos.length >= total) || (source === "json" && hasMore === false),
      owners: Array.from(
        new Set(Array.from(fromPage.values()).flatMap(v => /\/@([^/?#]+)\//.exec(v.url ?? "")?.[1]?.toLowerCase() ?? [])),
      ),
    };
  };

  return { read, stop: () => page.off("response", onResponse) };
}

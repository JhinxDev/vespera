import { createHash } from "node:crypto";
import type { Locator, Page, Response } from "playwright";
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
import { parseCompactMetric, parseRedditAboutJson } from "../analytics/collector.js";
import { dispatchWebhookEvent } from "../automations/engine.js";
import type { VesperaStore } from "../db.js";
import type { ChannelComment, ChannelConfig, ChannelConnection } from "../types.js";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface ExtractedCommentDraft {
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
}

export function buildStableCommentId(videoId: string, author: string, text: string): string {
  const hash = createHash("sha256")
    .update(`${videoId.trim()}|${author.trim().toLowerCase()}|${text.trim().slice(0, 200)}`)
    .digest("hex")
    .slice(0, 16);
  return `cmt_${hash}`;
}

export function parseYouTubeCommentIdFromHref(href?: string): string | undefined {
  if (!href) return undefined;
  const lcMatch = /[?&]lc=([A-Za-z0-9_-]+)/.exec(href);
  return lcMatch?.[1] || undefined;
}

export function supportsDirectCommentActions(platform: string): {
  canReply: boolean;
  canLike: boolean;
  canHeart: boolean;
} {
  switch (platform.trim().toLowerCase()) {
    case "youtube":
      return { canReply: true, canLike: true, canHeart: true };
    case "tiktok":
      return { canReply: true, canLike: true, canHeart: false };
    case "reddit":
      return { canReply: true, canLike: false, canHeart: false };
    default:
      return { canReply: false, canLike: false, canHeart: false };
  }
}

export function parseRedditPostCommentsJson(
  post: { id: string; title: string; url: string },
  listingJson: unknown,
  ownerHandle: string,
): ExtractedCommentDraft[] {
  const listings = Array.isArray(listingJson) ? listingJson : [];
  const commentsListing = listings[1] as Record<string, unknown> | undefined;
  const data = (commentsListing?.data ?? {}) as Record<string, unknown>;
  const children = Array.isArray(data.children) ? data.children : [];
  const ownerClean = ownerHandle.replace(/^u\//i, "").trim().toLowerCase();
  const out: ExtractedCommentDraft[] = [];

  const visit = (nodes: unknown[]) => {
    for (const raw of nodes) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      if (item.kind !== "t1") continue;
      const d = (item.data ?? {}) as Record<string, unknown>;
      const id = String(d.id ?? "").trim();
      const author = String(d.author ?? "").trim();
      const body = String(d.body ?? "").trim();
      if (!id || !body || body === "[deleted]" || body === "[removed]") continue;

      const isOwner = ownerClean && author.toLowerCase() === ownerClean;
      let ownerReplied = false;
      const repliesObj = d.replies as Record<string, unknown> | undefined;
      const replyChildren = ((repliesObj?.data as Record<string, unknown> | undefined)?.children ?? []) as unknown[];
      for (const rc of replyChildren) {
        const rd = ((rc as Record<string, unknown>)?.data ?? {}) as Record<string, unknown>;
        if (ownerClean && String(rd.author ?? "").trim().toLowerCase() === ownerClean) {
          ownerReplied = true;
        }
      }

      if (!isOwner) {
        const permalink = d.permalink ? `https://www.reddit.com${String(d.permalink)}` : post.url;
        const createdUtc = typeof d.created_utc === "number" ? new Date(d.created_utc * 1000).toISOString() : undefined;
        out.push({
          remoteCommentId: id,
          videoRemoteId: post.id,
          videoTitle: post.title,
          videoUrl: post.url,
          commentUrl: permalink,
          authorName: `u/${author}`,
          authorHandle: `u/${author}`,
          authorAvatarUrl: "",
          text: body.slice(0, 1200),
          publishedLabel: createdUtc ? createdUtc.slice(0, 10) : "",
          publishedAt: createdUtc,
          likeCount: typeof d.ups === "number" ? d.ups : 0,
          replyCount: replyChildren.length,
          likedByOwner: false,
          heartedByOwner: false,
          repliedByOwner: ownerReplied,
        });
      }

      if (replyChildren.length > 0 && out.length < 30) {
        visit(replyChildren);
      }
    }
  };

  visit(children);
  return out;
}

async function fetchJsonSafe(url: string): Promise<unknown | undefined> {
  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": "Vespera/1.6 (https://github.com/JhinxDev/vespera)",
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) return undefined;
    return await resp.json();
  } catch {
    return undefined;
  }
}

async function openVerifiedYouTubeStudio(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ ok: true; channelId: string } | { ok: false; reason: string }> {
  const handleSlug = normalizeHandle(conn.handle);
  const expectedChannelId =
    typeof conn.metadata?.youtubeChannelId === "string" && /^UC[A-Za-z0-9_-]{18,}$/.test(conn.metadata.youtubeChannelId)
      ? conn.metadata.youtubeChannelId
      : await resolveYouTubeChannelIdFromHandle(conn.handle);
  const startUrl = expectedChannelId
    ? `https://studio.youtube.com/channel/${expectedChannelId}`
    : "https://studio.youtube.com/";

  await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
  await page.locator("ytcp-entity-page, #create-icon, ytcp-home-page").first().waitFor({ state: "attached", timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(1400);

  let bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
  let auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "youtube");
  if (auth.status !== "signed_in") {
    await switchYouTubeBrandAccount(page, {
      expectedHandle: conn.handle,
      expectedChannelName: channel.name,
      expectedChannelId,
      targetStudioUrl: startUrl,
    }).catch(() => {});
    bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
    auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "youtube");
  }

  if (auth.status !== "signed_in") {
    const reason = formatFriendlyError(auth.reason ?? `YouTube Studio session state: ${auth.status}`);
    if (auth.status === "logged_out" || auth.status === "challenge") {
      store.saveSessionCheck({
        channelId: channel.id,
        platform: "youtube",
        status: auth.status,
        expectedHandle: conn.handle,
        checkedAt: new Date().toISOString(),
        url: page.url(),
        note: reason,
      });
    }
    return { ok: false, reason };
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
    const reason = idCheck.reason ?? `Wrong YouTube channel active (${handleSlug}).`;
    store.saveSessionCheck({
      channelId: channel.id,
      platform: "youtube",
      status: "wrong_account",
      expectedHandle: conn.handle,
      observedHandle,
      observedChannelId,
      checkedAt: new Date().toISOString(),
      url: page.url(),
      note: reason,
    });
    return { ok: false, reason };
  }

  const activeId = observedChannelId ?? expectedChannelId;
  if (!activeId) {
    return { ok: false, reason: `Could not resolve YouTube channel ID for ${channel.name}.` };
  }
  store.setConnectionMetadata(channel.id, "youtube", { youtubeChannelId: activeId });
  store.touchConnectionVerified(channel.id, "youtube", new Date().toISOString());
  return { ok: true, channelId: activeId };
}

async function scrapeYouTubeCommentsFromPage(
  page: Page,
  channelId: string,
  fallbackVideo?: { id: string; title: string; url?: string },
): Promise<ExtractedCommentDraft[]> {
  const rawRows = await page
    .evaluate((fb) => {
      const threads = Array.from(document.querySelectorAll("ytcp-comment-thread"));
      const out: Array<{
        lcId?: string;
        videoId: string;
        videoTitle: string;
        videoUrl: string;
        commentUrl: string;
        authorName: string;
        authorHandle: string;
        authorAvatarUrl: string;
        text: string;
        publishedLabel: string;
        likeText: string;
        replyTextCount: string;
        likedByOwner: boolean;
        heartedByOwner: boolean;
        repliedByOwner: boolean;
      }> = [];

      const q = (root: Element, sel: string): Element | null => {
        const direct = root.querySelector(sel);
        if (direct) return direct;
        const queue: Element[] = [root];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          const sr = (cur as unknown as { shadowRoot?: ShadowRoot | null }).shadowRoot;
          if (sr) {
            const hit = sr.querySelector(sel);
            if (hit) return hit;
            for (const ch of Array.from(sr.querySelectorAll("*"))) queue.push(ch);
          }
          for (const ch of Array.from(cur.children)) queue.push(ch);
        }
        return null;
      };

      for (const thread of threads.slice(0, 35)) {
        const rootComment = q(thread, "ytcp-comment") ?? thread;
        const authorEl = q(rootComment, "#author-text, a#author-text, .author-text");
        const contentEl = q(rootComment, "#content-text, yt-formatted-string#content-text, .comment-text");
        const timeEl = q(rootComment, ".published-time-text a, .published-time-text, #published-time-text");
        const timeHref = (timeEl?.closest("a") ?? q(rootComment, 'a[href*="lc="]'))?.getAttribute("href") ?? "";
        const lcMatch = /[?&]lc=([A-Za-z0-9_-]+)/.exec(timeHref);

        const vidLink = (q(thread, 'a[href*="/video/"], a[href*="watch?v="], a[href*="/shorts/"]') as HTMLAnchorElement | null);
        const vidHref = vidLink?.getAttribute("href") ?? "";
        const vidMatch = /\/(?:video|shorts)\/([A-Za-z0-9_-]{6,})|[?&]v=([A-Za-z0-9_-]{6,})/.exec(vidHref);
        const videoId = vidMatch?.[1] || vidMatch?.[2] || fb?.id || "";
        const videoTitleEl = q(thread, "#video-title, .video-title, a[href*='/video/'] #video-name, .entity-title");
        const videoTitle = (videoTitleEl?.textContent || vidLink?.textContent || fb?.title || "").replace(/\s+/g, " ").trim();

        const authorName = (authorEl?.textContent ?? "").replace(/\s+/g, " ").trim();
        const text = (contentEl?.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!text || !authorName) continue;

        const avatarEl = q(rootComment, "img#img, img.yt-img-shadow, img") as HTMLImageElement | null;
        const likeBtn = q(rootComment, "#like-button button, #like-button");
        const heartBtn = q(rootComment, "#creator-heart-button button, #creator-heart-button, ytcp-creator-heart button");
        const voteEl = q(rootComment, "#vote-count-middle, #vote-count-left");
        const replyToggleEl = q(thread, "#more-replies, #less-replies, .more-replies-text");

        const likePressed = likeBtn?.getAttribute("aria-pressed") === "true" ||
          /remove like|unlike/i.test(likeBtn?.getAttribute("aria-label") ?? "");
        const heartPressed = heartBtn?.getAttribute("aria-pressed") === "true" ||
          /remove heart|unheart|hearted/i.test(heartBtn?.getAttribute("aria-label") ?? "");
        const hasCreatorReply = Boolean(q(thread, "#replies ytcp-comment, .replies ytcp-comment"));

        out.push({
          lcId: lcMatch?.[1],
          videoId,
          videoTitle,
          videoUrl: fb?.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""),
          commentUrl: timeHref.startsWith("http")
            ? timeHref
            : timeHref
              ? `https://www.youtube.com${timeHref}`
              : fb?.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""),
          authorName: authorName.replace(/^@/, "") || authorName,
          authorHandle: authorName.startsWith("@") ? authorName : `@${authorName.replace(/^@/, "")}`,
          authorAvatarUrl: avatarEl?.src ?? "",
          text: text.slice(0, 1200),
          publishedLabel: (timeEl?.textContent ?? "").replace(/\s+/g, " ").trim(),
          likeText: (voteEl?.textContent ?? "").trim(),
          replyTextCount: (replyToggleEl?.textContent ?? "").trim(),
          likedByOwner: likePressed,
          heartedByOwner: heartPressed,
          repliedByOwner: hasCreatorReply,
        });
      }
      return out;
    }, fallbackVideo ?? null)
    .catch(() => []);

  return rawRows.map(r => ({
    remoteCommentId: r.lcId || buildStableCommentId(channelId, r.authorName, r.text),
    videoRemoteId: r.videoId,
    videoTitle: r.videoTitle || fallbackVideo?.title || "YouTube Video",
    videoUrl: r.videoUrl,
    commentUrl: r.commentUrl,
    authorName: r.authorName,
    authorHandle: r.authorHandle,
    authorAvatarUrl: r.authorAvatarUrl,
    text: r.text,
    publishedLabel: r.publishedLabel,
    likeCount: parseCompactMetric(r.likeText) ?? 0,
    replyCount: parseCompactMetric(r.replyTextCount) ?? (r.repliedByOwner ? 1 : 0),
    likedByOwner: r.likedByOwner,
    heartedByOwner: r.heartedByOwner,
    repliedByOwner: r.repliedByOwner,
  }));
}

async function syncYouTubeComments(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ comments: ExtractedCommentDraft[]; error?: string }> {
  const verified = await openVerifiedYouTubeStudio(page, channel, conn, store);
  if (!verified.ok) {
    return { comments: [], error: verified.reason };
  }

  const collected = new Map<string, ExtractedCommentDraft>();
  await page.goto(`https://studio.youtube.com/channel/${verified.channelId}/comments/inbox`, {
    waitUntil: "domcontentloaded",
    timeout: 35_000,
  }).catch(() => {});
  await page.locator("ytcp-comment-thread, #empty-state-message, ytcp-comments-section").first().waitFor({ state: "attached", timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1600);

  for (const c of await scrapeYouTubeCommentsFromPage(page, channel.id)) {
    collected.set(c.remoteCommentId, c);
  }

  // Also check top 4 videos with recorded comment counts in case "I haven't responded" filter hid replied threads.
  const videosWithComments = store
    .listVideoMetrics({ channelId: channel.id, platform: "youtube" })
    .filter(v => v.comments > 0 && /^[A-Za-z0-9_-]{8,}$/.test(v.remoteId))
    .slice(0, 4);

  for (const vid of videosWithComments) {
    await page.goto(`https://studio.youtube.com/video/${vid.remoteId}/comments/inbox`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    }).catch(() => {});
    await page.locator("ytcp-comment-thread, #empty-state-message").first().waitFor({ state: "attached", timeout: 8_000 }).catch(() => {});
    await page.waitForTimeout(1100);
    for (const c of await scrapeYouTubeCommentsFromPage(page, channel.id, { id: vid.remoteId, title: vid.title, url: vid.url })) {
      const prev = collected.get(c.remoteCommentId);
      if (!prev || (!prev.videoRemoteId && c.videoRemoteId)) {
        collected.set(c.remoteCommentId, c);
      }
    }
  }

  return { comments: Array.from(collected.values()) };
}

async function syncTikTokComments(
  page: Page,
  channel: ChannelConfig,
  conn: ChannelConnection,
  store: VesperaStore,
): Promise<{ comments: ExtractedCommentDraft[]; error?: string }> {
  await page.goto("https://www.tiktok.com/tiktokstudio/comment", {
    waitUntil: "domcontentloaded",
    timeout: 35_000,
  }).catch(() => {});
  await page.waitForTimeout(2400);

  const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 6000);
  const auth = detectAuthOrChallengeSnapshot(page.url(), bodyText, "tiktok");
  if (auth.status !== "signed_in") {
    const reason = formatFriendlyError(auth.reason ?? `TikTok Studio session state: ${auth.status}`);
    if (auth.status === "logged_out" || auth.status === "challenge") {
      store.saveSessionCheck({
        channelId: channel.id,
        platform: "tiktok",
        status: auth.status,
        expectedHandle: conn.handle,
        checkedAt: new Date().toISOString(),
        url: page.url(),
        note: reason,
      });
    }
    return { comments: [], error: reason };
  }
  store.touchConnectionVerified(channel.id, "tiktok", new Date().toISOString());

  const rows = await page
    .evaluate(() => {
      const items = Array.from(document.querySelectorAll('[data-e2e*="comment"], [class*="CommentItem"], [class*="comment-item"]'));
      const out: Array<{ author: string; text: string; timeLabel: string; videoTitle: string; videoHref: string; liked: boolean }> = [];
      for (const el of items.slice(0, 30)) {
        const rawText = (el as HTMLElement).innerText?.trim() ?? "";
        const lines = rawText.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (lines.length < 2) continue;
        const author = lines[0];
        const text = lines.find((l, i) => i > 0 && !/^(like|reply|\d+[smhdw]|ago)$/i.test(l)) ?? lines[1];
        const link = el.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
        const likeBtn = el.querySelector('button[aria-label*="Like" i], [data-e2e*="like"]');
        const liked = likeBtn?.getAttribute("aria-pressed") === "true";
        if (author && text && text.length >= 2) {
          out.push({
            author,
            text: text.slice(0, 1200),
            timeLabel: lines.find(l => /(\d+[smhdw]|ago|yesterday)/i.test(l)) ?? "",
            videoTitle: (link?.textContent ?? "").trim() || "TikTok Video",
            videoHref: link?.href ?? "",
            liked,
          });
        }
      }
      return out;
    })
    .catch(() => []);

  const comments: ExtractedCommentDraft[] = rows.map(r => {
    const vidId = /\/video\/(\d+)/.exec(r.videoHref)?.[1] ?? "";
    return {
      remoteCommentId: buildStableCommentId(vidId || "tiktok", r.author, r.text),
      videoRemoteId: vidId,
      videoTitle: r.videoTitle,
      videoUrl: r.videoHref || "https://www.tiktok.com/tiktokstudio/comment",
      commentUrl: r.videoHref || "https://www.tiktok.com/tiktokstudio/comment",
      authorName: r.author,
      authorHandle: r.author.startsWith("@") ? r.author : `@${r.author}`,
      authorAvatarUrl: "",
      text: r.text,
      publishedLabel: r.timeLabel,
      likeCount: 0,
      replyCount: 0,
      likedByOwner: r.liked,
      heartedByOwner: false,
      repliedByOwner: false,
    };
  });
  return { comments };
}

async function syncRedditComments(
  channel: ChannelConfig,
  conn: ChannelConnection,
): Promise<{ comments: ExtractedCommentDraft[]; error?: string }> {
  const slug = normalizeHandle(conn.handle).replace(/^u\//i, "");
  if (!slug) return { comments: [] };
  const [aboutJson, submittedJson] = await Promise.all([
    fetchJsonSafe(`https://www.reddit.com/user/${encodeURIComponent(slug)}/about.json?raw_json=1`),
    fetchJsonSafe(`https://www.reddit.com/user/${encodeURIComponent(slug)}/submitted.json?limit=15&raw_json=1`),
  ]);
  const parsed = parseRedditAboutJson(aboutJson, submittedJson);
  const commentedPosts = parsed.posts.filter(p => p.comments > 0).slice(0, 6);
  const allComments: ExtractedCommentDraft[] = [];

  for (const post of commentedPosts) {
    if (!post.url.includes("reddit.com/r/")) continue;
    const jsonUrl = post.url.replace(/\/$/, "") + ".json?limit=25&raw_json=1";
    const listing = await fetchJsonSafe(jsonUrl);
    if (listing) {
      allComments.push(...parseRedditPostCommentsJson(post, listing, slug));
    }
  }
  return { comments: allComments };
}

export async function syncChannelComments(
  store: VesperaStore,
  options: { channelId?: string; platform?: string; headless?: boolean } = {},
): Promise<{
  synced: number;
  newComments: number;
  channelsChecked: number;
  errors: string[];
}> {
  const channels = options.channelId && options.channelId !== "all"
    ? store.listChannels().filter(c => c.id === options.channelId)
    : store.listChannels();

  let synced = 0;
  let newComments = 0;
  let channelsChecked = 0;
  const errors: string[] = [];
  const nowIso = new Date().toISOString();

  const recordDrafts = async (channel: ChannelConfig, platform: string, drafts: ExtractedCommentDraft[]) => {
    for (const draft of drafts) {
      const { comment, created } = store.upsertChannelComment({
        channelId: channel.id,
        platform,
        ...draft,
        syncedAt: nowIso,
      });
      synced += 1;
      if (created) {
        newComments += 1;
        await dispatchWebhookEvent(store, "comment.received", {
          channelId: channel.id,
          platform,
          commentId: comment.id,
          author: comment.authorName,
          title: comment.videoTitle,
          message: `${comment.authorName}: "${comment.text.slice(0, 200)}"`,
          remoteUrl: comment.commentUrl || comment.videoUrl,
        }).catch(() => {});
      }
    }
  };

  for (const channel of channels) {
    const enabled = channel.connections.filter(
      c =>
        c.enabled &&
        (c.platform === "youtube" || c.platform === "tiktok" || c.platform === "reddit") &&
        (!options.platform || options.platform === "all" || c.platform === options.platform),
    );
    if (enabled.length === 0) continue;
    channelsChecked += 1;

    const browserConns: ChannelConnection[] = [];
    for (const conn of enabled) {
      if (conn.platform === "reddit") {
        const res = await syncRedditComments(channel, conn);
        if (res.error) errors.push(`${channel.id}/reddit: ${res.error}`);
        await recordDrafts(channel, "reddit", res.comments);
      } else {
        browserConns.push(conn);
      }
    }

    if (browserConns.length === 0) continue;
    const needsVisible = options.headless === false || browserConns.some(c => c.platform === "youtube");
    await withChannelProfileLock(channel.profileDir, async () => {
      const ctx = await launchChannelEdge(channel.profileDir, !needsVisible);
      try {
        const page = ctx.pages()[0] ?? (await ctx.newPage());
        for (const conn of browserConns) {
          if (conn.platform === "youtube") {
            const res = await syncYouTubeComments(page, channel, conn, store);
            if (res.error) errors.push(`${channel.id}/youtube: ${res.error}`);
            await recordDrafts(channel, "youtube", res.comments);
          } else if (conn.platform === "tiktok") {
            const res = await syncTikTokComments(page, channel, conn, store);
            if (res.error) errors.push(`${channel.id}/tiktok: ${res.error}`);
            await recordDrafts(channel, "tiktok", res.comments);
          }
        }
      } finally {
        await ctx.close();
        clearProfileSessionRestore(channel.profileDir);
      }
    });
  }

  if (!options.channelId || options.channelId === "all") {
    store.updateAutomationSettings({ commentsAutoSyncLastAt: nowIso });
  }

  return { synced, newComments, channelsChecked, errors };
}

async function locateYouTubeThreadIndex(page: Page, comment: ChannelComment): Promise<number> {
  const snippet = comment.text.slice(0, 60).toLowerCase();
  const authorLower = comment.authorName.replace(/^@/, "").toLowerCase();
  return page.evaluate(
    ({ remoteId, snippetLow, authorLow }) => {
      const threads = Array.from(document.querySelectorAll("ytcp-comment-thread"));
      for (let i = 0; i < threads.length; i += 1) {
        const html = threads[i].innerHTML;
        if (remoteId && !remoteId.startsWith("cmt_") && html.includes(`lc=${remoteId}`)) {
          return i;
        }
      }
      for (let i = 0; i < threads.length; i += 1) {
        const txt = (threads[i].textContent ?? "").replace(/\s+/g, " ").toLowerCase();
        if (txt.includes(snippetLow) && (!authorLow || txt.includes(authorLow))) {
          return i;
        }
      }
      return -1;
    },
    { remoteId: comment.remoteCommentId, snippetLow: snippet, authorLow: authorLower },
  );
}

async function resolveInnerActionLocator(scope: Locator, selectors: string[]): Promise<Locator> {
  for (const selector of selectors) {
    const loc = scope.locator(selector);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = loc.nth(i);
      const visible = await candidate.isVisible().catch(() => false);
      if (visible) return candidate;
    }
  }
  return scope.locator(selectors[selectors.length - 1]).first();
}

async function hasVisibleErrorToast(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const toasts = Array.from(document.querySelectorAll("tp-yt-paper-toast, ytcp-toast"));
    for (const t of toasts) {
      const rect = t.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const txt = (t.textContent || "").replace(/\s+/g, " ").trim();
      if (/couldn't|error|failed|try again|unable/i.test(txt)) {
        return txt;
      }
    }
    return null;
  }).catch(() => null);
}

export async function replyToChannelComment(
  store: VesperaStore,
  commentId: string,
  replyText: string,
): Promise<ChannelComment> {
  const cleanReply = replyText.trim();
  if (!cleanReply) {
    throw new Error("Reply text cannot be empty.");
  }
  const comment = store.getChannelComment(commentId);
  if (!comment) throw new Error(`Unknown comment '${commentId}'.`);
  const channel = store.getChannel(comment.channelId);
  if (!channel) throw new Error(`Unknown channel '${comment.channelId}'.`);
  const conn = channel.connections.find(c => c.platform === comment.platform && c.enabled);
  if (!conn) throw new Error(`Platform '${comment.platform}' is not enabled on '${channel.id}'.`);

  if (comment.platform === "reddit") {
    const token = store.getOAuthToken(channel.id, "reddit");
    if (!token) {
      throw new Error("Reddit OAuth token is required for direct comment replies. Use Open on Platform or connect Reddit OAuth.");
    }
    const resp = await fetch("https://oauth.reddit.com/api/comment", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.accessToken}`,
        "User-Agent": "Vespera/1.6",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        api_type: "json",
        thing_id: `t1_${comment.remoteCommentId}`,
        text: cleanReply,
      }),
    });
    if (!resp.ok) {
      throw new Error(`Reddit API reply failed (HTTP ${resp.status}).`);
    }
    return store.recordCommentReply(comment.id, cleanReply)!;
  }

  if (comment.platform !== "youtube" && comment.platform !== "tiktok") {
    throw new Error(`Direct reply is currently supported for YouTube, TikTok, and Reddit OAuth (got '${comment.platform}').`);
  }

  await withChannelProfileLock(channel.profileDir, async () => {
    const ctx = await launchChannelEdge(channel.profileDir, false);
    try {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      if (comment.platform === "youtube") {
        const verified = await openVerifiedYouTubeStudio(page, channel, conn, store);
        if (!verified.ok) throw new Error(verified.reason);
        const targetUrl = comment.videoRemoteId
          ? `https://studio.youtube.com/video/${comment.videoRemoteId}/comments/inbox`
          : `https://studio.youtube.com/channel/${verified.channelId}/comments/inbox`;
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 35_000 });
        await page.locator("ytcp-comment-thread").first().waitFor({ state: "attached", timeout: 12_000 }).catch(() => {});
        await page.waitForTimeout(1200);

        const idx = await locateYouTubeThreadIndex(page, comment);
        if (idx < 0) {
          throw new Error("Could not find this comment in YouTube Studio inbox (it may have been deleted or filtered).");
        }
        const thread = page.locator("ytcp-comment-thread").nth(idx);
        const replyBtn = await resolveInnerActionLocator(thread, [
          "#reply-button button",
          'button[aria-label="Reply"]',
          "#reply-button",
        ]);
        await replyBtn.click({ timeout: 8000 });

        const dialog = thread.locator("#reply-dialog-id, ytcp-commentbox").first();
        await dialog.waitFor({ state: "visible", timeout: 8000 });

        const input = await resolveInnerActionLocator(thread, [
          "#reply-dialog-id textarea",
          '#reply-dialog-id #contenteditable-root[contenteditable="true"]',
          "textarea",
          '#contenteditable-root[contenteditable="true"]',
        ]);
        await input.waitFor({ state: "visible", timeout: 8000 });
        await input.click();
        await input.fill(cleanReply);
        await page.waitForTimeout(200);

        const expectedPrefix = cleanReply.slice(0, 20);
        const boundOk = await input.evaluate((el, prefix) => {
          const val =
            el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
              ? el.value
              : (el.textContent ?? "");
          return val.includes(prefix);
        }, expectedPrefix).catch(() => false);
        if (!boundOk) {
          await input.fill("");
          await input.click();
          await page.keyboard.type(cleanReply, { delay: 10 });
          await page.waitForTimeout(200);
        }

        const submitBtn = await resolveInnerActionLocator(thread, [
          "#reply-dialog-id #submit-button button",
          "#reply-dialog-id button[aria-label='Reply']",
          "#submit-button button",
          "#reply-dialog-id #submit-button",
          "#submit-button",
        ]);
        await submitBtn.waitFor({ state: "visible", timeout: 5000 });
        const submitState = await submitBtn.evaluate(el => ({
          disabled: el.hasAttribute("disabled") || (el as HTMLButtonElement).disabled === true,
          ariaDisabled: el.getAttribute("aria-disabled"),
        })).catch(() => ({ disabled: false, ariaDisabled: null }));
        if (submitState.disabled || submitState.ariaDisabled === "true") {
          throw new Error("YouTube Studio reply submit button remained disabled after entering reply text.");
        }

        let networkStatus: number | null = null;
        let networkErrorText: string | null = null;
        let networkConfirmed = false;
        const onResponse = async (resp: Response) => {
          try {
            const url = resp.url();
            if (
              resp.request().method() === "POST" &&
              (url.includes("create_comment_reply") || url.includes("comment/create_comment"))
            ) {
              networkStatus = resp.status();
              if (networkStatus >= 200 && networkStatus < 300) {
                const bodyText = await resp.text().catch(() => "");
                try {
                  const parsed = JSON.parse(bodyText) as { error?: unknown };
                  if (parsed && parsed.error) {
                    networkErrorText =
                      typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error);
                    return;
                  }
                } catch {
                  // non-JSON or empty 2xx is fine
                }
                networkConfirmed = true;
              } else {
                networkErrorText = `HTTP ${networkStatus}`;
              }
            }
          } catch {
            // ignore listener inspection errors
          }
        };
        page.on("response", onResponse);
        try {
          await submitBtn.click({ timeout: 8000 });
          const deadline = Date.now() + 12_000;
          let confirmed = false;
          while (Date.now() < deadline) {
            if (networkErrorText || (networkStatus !== null && networkStatus >= 400)) {
              throw new Error(
                `YouTube Studio rejected the comment reply (${networkErrorText ?? `HTTP ${networkStatus}`}).`,
              );
            }
            const toastErr = await hasVisibleErrorToast(page);
            if (toastErr) {
              throw new Error(`YouTube Studio error toast: ${toastErr}`);
            }
            const dialogVisible = await dialog.isVisible().catch(() => false);
            if (networkConfirmed || !dialogVisible) {
              confirmed = true;
              break;
            }
            await page.waitForTimeout(250);
          }
          if (!confirmed) {
            throw new Error(
              "YouTube Studio did not confirm the reply submission (composer remained open). Please retry or open the comment directly on YouTube.",
            );
          }
          // Allow YouTube Studio post-reply attestation calls (att/get, att/esr, ars/grst) to finish before closing.
          await page.waitForTimeout(4000);
        } finally {
          page.off("response", onResponse);
        }
      } else {
        await page.goto("https://www.tiktok.com/tiktokstudio/comment", { waitUntil: "domcontentloaded", timeout: 35_000 });
        await page.waitForTimeout(2200);
        const snippet = comment.text.slice(0, 40);
        const row = page.locator('[data-e2e*="comment"], [class*="CommentItem"]', { hasText: snippet }).first();
        await row.waitFor({ state: "visible", timeout: 8000 });
        await row.locator('button:has-text("Reply")').first().click({ timeout: 6000 });
        const input = row.locator('textarea, [contenteditable="true"]').first();
        await input.fill(cleanReply);
        await row.locator('button:has-text("Post"), button:has-text("Send"), button:has-text("Reply")').last().click({ timeout: 6000 });
        await page.waitForTimeout(1800);
      }
    } finally {
      await ctx.close();
      clearProfileSessionRestore(channel.profileDir);
    }
  });

  return store.recordCommentReply(comment.id, cleanReply)!;
}

export async function reactToChannelComment(
  store: VesperaStore,
  commentId: string,
  action: "like" | "heart",
): Promise<ChannelComment> {
  const comment = store.getChannelComment(commentId);
  if (!comment) throw new Error(`Unknown comment '${commentId}'.`);
  const channel = store.getChannel(comment.channelId);
  if (!channel) throw new Error(`Unknown channel '${comment.channelId}'.`);
  const conn = channel.connections.find(c => c.platform === comment.platform && c.enabled);
  if (!conn) throw new Error(`Platform '${comment.platform}' is not enabled on '${channel.id}'.`);

  const caps = supportsDirectCommentActions(comment.platform);
  if (action === "like" && !caps.canLike) {
    throw new Error(`Like is not supported on ${comment.platform} via Vespera.`);
  }
  if (action === "heart" && !caps.canHeart) {
    throw new Error(`Creator Heart is only supported on YouTube comments (got '${comment.platform}').`);
  }

  let likedByOwner = comment.likedByOwner;
  let heartedByOwner = comment.heartedByOwner;

  await withChannelProfileLock(channel.profileDir, async () => {
    const ctx = await launchChannelEdge(channel.profileDir, false);
    try {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      if (comment.platform === "youtube") {
        const verified = await openVerifiedYouTubeStudio(page, channel, conn, store);
        if (!verified.ok) throw new Error(verified.reason);
        const targetUrl = comment.videoRemoteId
          ? `https://studio.youtube.com/video/${comment.videoRemoteId}/comments/inbox`
          : `https://studio.youtube.com/channel/${verified.channelId}/comments/inbox`;
        await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 35_000 });
        await page.locator("ytcp-comment-thread").first().waitFor({ state: "attached", timeout: 12_000 }).catch(() => {});
        await page.waitForTimeout(1200);

        const idx = await locateYouTubeThreadIndex(page, comment);
        if (idx < 0) {
          throw new Error("Could not find this comment in YouTube Studio inbox.");
        }
        const thread = page.locator("ytcp-comment-thread").nth(idx);
        const btn =
          action === "like"
            ? await resolveInnerActionLocator(thread, [
                "#like-button button",
                "#like-button ytcp-icon-button",
                "#like-button",
              ])
            : await resolveInnerActionLocator(thread, [
                "#creator-heart-button button",
                "ytcp-creator-heart button",
                "#creator-heart-button",
              ]);

        const prevState = await btn
          .evaluate(el => ({
            ariaPressed: el.getAttribute("aria-pressed"),
            ariaLabel: el.getAttribute("aria-label"),
          }))
          .catch(() => ({ ariaPressed: null, ariaLabel: null }));

        let actionStatus: number | null = null;
        let actionConfirmed = false;
        const onActionResp = (resp: Response) => {
          const url = resp.url();
          if (
            resp.request().method() === "POST" &&
            (url.includes("perform_comment_action") || url.includes("comment_action"))
          ) {
            actionStatus = resp.status();
            if (actionStatus >= 200 && actionStatus < 300) {
              actionConfirmed = true;
            }
          }
        };
        page.on("response", onActionResp);
        try {
          await btn.click({ timeout: 6000 });
          const deadline = Date.now() + 6000;
          while (Date.now() < deadline) {
            if (actionStatus !== null && actionStatus >= 400) {
              throw new Error(`YouTube Studio rejected comment ${action} (HTTP ${actionStatus}).`);
            }
            const toastErr = await hasVisibleErrorToast(page);
            if (toastErr) {
              throw new Error(`YouTube Studio error toast: ${toastErr}`);
            }
            const nextState = await btn
              .evaluate(el => ({
                ariaPressed: el.getAttribute("aria-pressed"),
                ariaLabel: el.getAttribute("aria-label"),
              }))
              .catch(() => ({ ariaPressed: null, ariaLabel: null }));
            if (
              actionConfirmed ||
              nextState.ariaPressed !== prevState.ariaPressed ||
              nextState.ariaLabel !== prevState.ariaLabel
            ) {
              break;
            }
            await page.waitForTimeout(200);
          }
          await page.waitForTimeout(1500);
        } finally {
          page.off("response", onActionResp);
        }

        if (action === "like") {
          likedByOwner = !comment.likedByOwner;
        } else {
          heartedByOwner = !comment.heartedByOwner;
        }
      } else {
        await page.goto("https://www.tiktok.com/tiktokstudio/comment", { waitUntil: "domcontentloaded", timeout: 35_000 });
        await page.waitForTimeout(2200);
        const snippet = comment.text.slice(0, 40);
        const row = page.locator('[data-e2e*="comment"], [class*="CommentItem"]', { hasText: snippet }).first();
        await row.waitFor({ state: "visible", timeout: 8000 });
        await row.locator('button[aria-label*="Like" i], [data-e2e*="like"]').first().click({ timeout: 6000 });
        await page.waitForTimeout(900);
        likedByOwner = !comment.likedByOwner;
      }
    } finally {
      await ctx.close();
      clearProfileSessionRestore(channel.profileDir);
    }
  });

  const likeDelta = action === "like" ? (likedByOwner ? 1 : -1) : 0;
  return store.recordCommentReaction(comment.id, {
    likedByOwner,
    heartedByOwner,
    likeCount: Math.max(0, comment.likeCount + likeDelta),
  })!;
}

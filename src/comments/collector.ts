import { createHash } from "node:crypto";
import type { Locator, Page, Request, Response } from "playwright";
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
import {
  replyInstagramApiComment,
  replyThreadsApiComment,
  syncInstagramApiComments,
  syncThreadsApiComments,
} from "../adapters/meta-api.js";
import { parseCompactMetric, parseRedditAboutJson } from "../analytics/collector.js";
import { dispatchWebhookEvent } from "../automations/engine.js";
import type { VesperaStore } from "../db.js";
import type { ChannelComment, ChannelConfig, ChannelConnection, CommentReplyItem } from "../types.js";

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
  replies: CommentReplyItem[];
  authoritativeReplyState?: boolean;
}

function normalizeOwnerToken(raw?: string): string {
  return (raw ?? "").trim().replace(/^@+|^u\//i, "").toLowerCase().replace(/\s+/g, " ");
}

function slugOwnerToken(raw?: string): string {
  return normalizeOwnerToken(raw).replace(/[^a-z0-9]/g, "");
}

export function isAuthorMatchingChannelOwner(input: {
  authorName: string;
  authorHandle?: string;
  expectedHandle?: string;
  expectedChannelName?: string;
  hasCreatorBadge?: boolean;
}): boolean {
  if (input.hasCreatorBadge) return true;
  const authorCandidates = [normalizeOwnerToken(input.authorHandle), normalizeOwnerToken(input.authorName)].filter(Boolean);
  const expectedCandidates = [normalizeOwnerToken(input.expectedHandle), normalizeOwnerToken(input.expectedChannelName)].filter(Boolean);
  for (const a of authorCandidates) {
    for (const e of expectedCandidates) {
      if (a === e) return true;
      const aSlug = slugOwnerToken(a);
      const eSlug = slugOwnerToken(e);
      if (aSlug.length >= 4 && aSlug === eSlug) return true;
    }
  }
  return false;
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

export function interpretYouTubeHeartState(input: {
  ariaLabel?: string | null;
  ariaPressed?: string | null;
  hasHeartedAttr?: boolean;
  heartedThumbVisible?: boolean;
}): boolean {
  if (input.hasHeartedAttr || input.heartedThumbVisible) return true;
  if (input.ariaPressed === "true") return true;
  const label = (input.ariaLabel ?? "").trim();
  if (!label) return false;
  return /remove\s*heart|unheart|^hearted\b/i.test(label);
}

export function interpretYouTubeLikeState(input: {
  ariaLabel?: string | null;
  ariaPressed?: string | null;
  hasLikedAttr?: boolean;
}): boolean {
  if (input.hasLikedAttr) return true;
  if (input.ariaPressed === "true") return true;
  const label = (input.ariaLabel ?? "").trim();
  if (!label) return false;
  return /remove\s*like|unlike|^liked\b/i.test(label);
}

export function isYouTubeAttestationUrl(url: string): boolean {
  return /\/youtubei\/v1\/(?:att\/|ars\/|security\/get_web_reauth_url)/i.test(url);
}

export function isYouTubeCommentMutationUrl(url: string, kind: "react" | "reply"): boolean {
  if (kind === "react") {
    return /\/youtubei\/v1\/comment\/perform_comment_action|comment_action/i.test(url);
  }
  return /\/youtubei\/v1\/comment\/create_comment_reply|comment\/create_comment/i.test(url);
}

export interface YouTubeSettleState {
  nowMs: number;
  startedAtMs: number;
  lastActivityAtMs: number;
  inFlightCount: number;
  mutationSuccessCount: number;
  attestationSeen: boolean;
  lastMutationAtMs: number | null;
  minInitialWaitMs?: number;
  quietWindowMs?: number;
  postAttestationQuietMs?: number;
  maxWaitMs?: number;
}

export function shouldContinueWaitingForYouTubeSettle(state: YouTubeSettleState): boolean {
  const minInitialWaitMs = state.minInitialWaitMs ?? 4500;
  const quietWindowMs = state.quietWindowMs ?? 2000;
  const postAttestationQuietMs = state.postAttestationQuietMs ?? 1500;
  const maxWaitMs = state.maxWaitMs ?? 16_000;

  const elapsed = state.nowMs - state.startedAtMs;
  const quietFor = state.nowMs - state.lastActivityAtMs;
  if (elapsed >= maxWaitMs) return false;
  if (state.inFlightCount > 0) return true;

  if (state.attestationSeen) {
    if (
      state.mutationSuccessCount >= 2 &&
      state.lastMutationAtMs !== null &&
      state.nowMs - state.lastMutationAtMs >= postAttestationQuietMs &&
      quietFor >= postAttestationQuietMs
    ) {
      return false;
    }
    if (state.mutationSuccessCount < 2 && quietFor >= 4500) {
      return false;
    }
    return true;
  }

  return elapsed < minInitialWaitMs || quietFor < quietWindowMs;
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
    case "instagram":
    case "threads":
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
      const repliesObj = d.replies as Record<string, unknown> | undefined;
      const replyChildren = ((repliesObj?.data as Record<string, unknown> | undefined)?.children ?? []) as unknown[];
      const replies: CommentReplyItem[] = [];
      for (const rc of replyChildren) {
        if (!rc || typeof rc !== "object" || (rc as Record<string, unknown>).kind !== "t1") continue;
        const rd = ((rc as Record<string, unknown>)?.data ?? {}) as Record<string, unknown>;
        const rId = String(rd.id ?? "").trim();
        const rAuthor = String(rd.author ?? "").trim();
        const rBody = String(rd.body ?? "").trim();
        if (!rId || !rBody || rBody === "[deleted]" || rBody === "[removed]") continue;
        const rIsOwner = Boolean(ownerClean && rAuthor.toLowerCase() === ownerClean);
        const rCreatedUtc = typeof rd.created_utc === "number" ? new Date(rd.created_utc * 1000).toISOString() : undefined;
        const rPermalink = rd.permalink ? `https://www.reddit.com${String(rd.permalink)}` : post.url;
        replies.push({
          id: rId,
          authorName: `u/${rAuthor}`,
          authorHandle: `u/${rAuthor}`,
          authorAvatarUrl: "",
          text: rBody.slice(0, 1200),
          publishedLabel: rCreatedUtc ? rCreatedUtc.slice(0, 10) : "",
          publishedAt: rCreatedUtc,
          likeCount: typeof rd.ups === "number" ? rd.ups : 0,
          likedByOwner: false,
          heartedByOwner: false,
          isOwnerReply: rIsOwner,
          commentUrl: rPermalink,
        });
      }
      const ownerReplied = replies.some(r => r.isOwnerReply);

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
          replyCount: Math.max(replyChildren.length, replies.length),
          likedByOwner: false,
          heartedByOwner: false,
          repliedByOwner: ownerReplied,
          replies,
          authoritativeReplyState: true,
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

async function expandYouTubeReplyThreads(page: Page, maxThreads = 25, maxClicks = 15): Promise<void> {
  const clicked = await page
    .evaluate(({ limitThreads, limitClicks }) => {
      const qAll = (root: Element, sel: string): Element[] => {
        const found: Element[] = [];
        const seen = new Set<Element>();
        const walk = (node: Element | ShadowRoot) => {
          for (const el of Array.from(node.querySelectorAll(sel))) {
            if (!seen.has(el)) {
              seen.add(el);
              found.push(el);
            }
          }
          for (const ch of Array.from(node.querySelectorAll("*"))) {
            const sr = (ch as unknown as { shadowRoot?: ShadowRoot | null }).shadowRoot;
            if (sr) walk(sr);
          }
        };
        walk(root);
        return found;
      };

      const threads = Array.from(document.querySelectorAll("ytcp-comment-thread")).slice(0, limitThreads);
      let clicks = 0;
      for (const thread of threads) {
        if (clicks >= limitClicks) break;
        const hasExpandedReplies = qAll(thread, "#replies ytcp-comment, ytcp-comment-replies-section ytcp-comment").length > 0;
        if (hasExpandedReplies) continue;
        const candidates = qAll(
          thread,
          "#show-replies-button button, #show-replies-button, #more-replies button, #more-replies, ytcp-comment-replies-section #more-replies button, ytcp-button#more-replies",
        );
        for (const btn of candidates) {
          const rect = btn.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          const hostBtn = btn.closest("ytcp-button") ?? btn;
          if ((hostBtn.getAttribute("icon") ?? "").toUpperCase() === "COLLAPSE") continue;
          const label = `${btn.textContent ?? ""} ${btn.getAttribute("aria-label") ?? ""}`.replace(/\s+/g, " ").trim();
          if (/hide|less/i.test(label)) continue;
          if (/repl|view|show|\d+/i.test(label)) {
            (btn as HTMLElement).click();
            clicks += 1;
            break;
          }
        }
      }
      return clicks;
    }, { limitThreads: maxThreads, limitClicks: maxClicks })
    .catch(() => 0);

  if (clicked > 0) {
    await page.waitForTimeout(1000);
  }
}

async function scrapeYouTubeCommentsFromPage(
  page: Page,
  channelId: string,
  fallbackVideo?: { id: string; title: string; url?: string },
  ownerIdentity?: { handle?: string; channelName?: string },
): Promise<ExtractedCommentDraft[]> {
  await expandYouTubeReplyThreads(page);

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
        replies: Array<{
          lcId?: string;
          authorName: string;
          authorHandle: string;
          authorAvatarUrl: string;
          text: string;
          publishedLabel: string;
          likeText: string;
          likedByOwner: boolean;
          heartedByOwner: boolean;
          hasCreatorBadge: boolean;
          commentUrl: string;
        }>;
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

      const qAll = (root: Element, sel: string): Element[] => {
        const found: Element[] = [];
        const seen = new Set<Element>();
        const walk = (node: Element | ShadowRoot) => {
          for (const el of Array.from(node.querySelectorAll(sel))) {
            if (!seen.has(el)) {
              seen.add(el);
              found.push(el);
            }
          }
          for (const ch of Array.from(node.querySelectorAll("*"))) {
            const sr = (ch as unknown as { shadowRoot?: ShadowRoot | null }).shadowRoot;
            if (sr) walk(sr);
          }
        };
        walk(root);
        return found;
      };

      const extractCommentNode = (node: Element) => {
        const authorEl = q(node, "#author-text, a#author-text, .author-text");
        const contentEl = q(node, "#content-text, yt-formatted-string#content-text, .comment-text");
        const timeEl = q(node, ".published-time-text a, .published-time-text, #published-time-text");
        const timeHref = (timeEl?.closest("a") ?? q(node, 'a[href*="lc="]'))?.getAttribute("href") ?? "";
        const lcMatch = /[?&]lc=([A-Za-z0-9_.-]+)/.exec(timeHref);
        const authorName = (authorEl?.textContent ?? "").replace(/\s+/g, " ").trim();
        const text = (contentEl?.textContent ?? "").replace(/\s+/g, " ").trim();
        const avatarEl = q(node, "img#img, img.yt-img-shadow, img") as HTMLImageElement | null;
        const likeHost = q(node, "#like-button");
        const likeBtn = q(node, '#like-button ytcp-icon-button, #like-button button, #like-button [role="button"], #like-button');
        const heartHost = q(node, "ytcp-comment-creator-heart, #creator-heart");
        const heartBtn = q(
          node,
          '#creator-heart-button ytcp-icon-button, ytcp-comment-creator-heart ytcp-icon-button, #creator-heart-button button, #creator-heart-button [role="button"], #creator-heart-button',
        );
        const heartedThumb = q(node, "#hearted-thumbnail, #hearted");
        const heartedThumbRect = heartedThumb?.getBoundingClientRect();
        const heartedThumbVisible = Boolean(heartedThumbRect && heartedThumbRect.width > 0 && heartedThumbRect.height > 0);
        const voteEl = q(node, "#vote-count, #vote-count-middle, #vote-count-left");
        const likeLabel = likeBtn?.getAttribute("aria-label") ?? "";
        const likePressed =
          likeHost?.hasAttribute("liked") ||
          likeHost?.hasAttribute("active") ||
          likeBtn?.getAttribute("aria-pressed") === "true" ||
          /remove\s*like|unlike|^liked\b/i.test(likeLabel);
        const heartLabel = heartBtn?.getAttribute("aria-label") ?? "";
        const heartPressed =
          Boolean(heartHost?.hasAttribute("hearted") || heartHost?.getAttribute("is-hearted") === "true") ||
          heartedThumbVisible ||
          heartBtn?.getAttribute("aria-pressed") === "true" ||
          /remove\s*heart|unheart|^hearted\b/i.test(heartLabel);
        const hasCreatorBadge = Boolean(
          q(node, "#author-comment-badge, ytcp-comment-creator-badge, [is-creator], [is-owner], .creator-badge") ||
          authorEl?.closest("[is-creator], [is-owner]") ||
          authorEl?.classList.contains("creator"),
        );
        return {
          lcId: lcMatch?.[1],
          timeHref,
          authorName,
          text,
          avatarSrc: avatarEl?.src ?? "",
          publishedLabel: (timeEl?.textContent ?? "").replace(/\s+/g, " ").trim(),
          likeText: (voteEl?.textContent ?? "").trim(),
          likedByOwner: likePressed,
          heartedByOwner: heartPressed,
          hasCreatorBadge,
        };
      };

      for (const thread of threads.slice(0, 35)) {
        const repliesContainer = q(thread, "ytcp-comment-replies-section, #replies");
        const allCommentEls = qAll(thread, "ytcp-comment");
        const rootComment =
          allCommentEls.find(el => !repliesContainer || !repliesContainer.contains(el)) ??
          q(thread, "ytcp-comment") ??
          thread;

        const rootData = extractCommentNode(rootComment);
        if (!rootData.text || !rootData.authorName) continue;

        const vidLink = (q(thread, 'a[href*="/video/"], a[href*="watch?v="], a[href*="/shorts/"]') as HTMLAnchorElement | null);
        const vidHref = vidLink?.getAttribute("href") ?? "";
        const vidMatch = /\/(?:video|shorts)\/([A-Za-z0-9_-]{6,})|[?&]v=([A-Za-z0-9_-]{6,})/.exec(vidHref);
        const videoId = vidMatch?.[1] || vidMatch?.[2] || fb?.id || "";
        const videoTitleEl = q(thread, "#video-title, .video-title, a[href*='/video/'] #video-name, .entity-title");
        const videoTitle = (videoTitleEl?.textContent || vidLink?.textContent || fb?.title || "").replace(/\s+/g, " ").trim();
        const replyToggleEl = q(thread, "#show-replies-button, #more-replies, #less-replies, .more-replies-text");

        const childEls = (repliesContainer
          ? qAll(repliesContainer, "ytcp-comment")
          : qAll(thread, "#replies ytcp-comment, ytcp-comment-replies-section ytcp-comment")
        ).filter(el => el !== rootComment);

        const replies: Array<{
          lcId?: string;
          authorName: string;
          authorHandle: string;
          authorAvatarUrl: string;
          text: string;
          publishedLabel: string;
          likeText: string;
          likedByOwner: boolean;
          heartedByOwner: boolean;
          hasCreatorBadge: boolean;
          commentUrl: string;
        }> = [];

        for (const childEl of childEls.slice(0, 25)) {
          const rData = extractCommentNode(childEl);
          if (!rData.text || !rData.authorName) continue;
          const rCommentUrl = rData.timeHref.startsWith("http")
            ? rData.timeHref
            : rData.timeHref
              ? `https://www.youtube.com${rData.timeHref}`
              : fb?.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : "");
          replies.push({
            lcId: rData.lcId,
            authorName: rData.authorName.replace(/^@/, "") || rData.authorName,
            authorHandle: rData.authorName.startsWith("@") ? rData.authorName : `@${rData.authorName.replace(/^@/, "")}`,
            authorAvatarUrl: rData.avatarSrc,
            text: rData.text.slice(0, 1200),
            publishedLabel: rData.publishedLabel,
            likeText: rData.likeText,
            likedByOwner: rData.likedByOwner,
            heartedByOwner: rData.heartedByOwner,
            hasCreatorBadge: rData.hasCreatorBadge,
            commentUrl: rCommentUrl,
          });
        }

        out.push({
          lcId: rootData.lcId,
          videoId,
          videoTitle,
          videoUrl: fb?.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""),
          commentUrl: rootData.timeHref.startsWith("http")
            ? rootData.timeHref
            : rootData.timeHref
              ? `https://www.youtube.com${rootData.timeHref}`
              : fb?.url || (videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""),
          authorName: rootData.authorName.replace(/^@/, "") || rootData.authorName,
          authorHandle: rootData.authorName.startsWith("@") ? rootData.authorName : `@${rootData.authorName.replace(/^@/, "")}`,
          authorAvatarUrl: rootData.avatarSrc,
          text: rootData.text.slice(0, 1200),
          publishedLabel: rootData.publishedLabel,
          likeText: rootData.likeText,
          replyTextCount: (replyToggleEl?.textContent ?? "").trim(),
          likedByOwner: rootData.likedByOwner,
          heartedByOwner: rootData.heartedByOwner,
          replies,
        });
      }
      return out;
    }, fallbackVideo ?? null)
    .catch(() => []);

  return rawRows.map(r => {
    const remoteCommentId = r.lcId || buildStableCommentId(channelId, r.authorName, r.text);
    const replies: CommentReplyItem[] = r.replies.map(rep => ({
      id: rep.lcId || buildStableCommentId(`${channelId}:${remoteCommentId}`, rep.authorName, rep.text),
      authorName: rep.authorName,
      authorHandle: rep.authorHandle,
      authorAvatarUrl: rep.authorAvatarUrl,
      text: rep.text,
      publishedLabel: rep.publishedLabel,
      likeCount: parseCompactMetric(rep.likeText) ?? 0,
      likedByOwner: rep.likedByOwner,
      heartedByOwner: rep.heartedByOwner,
      isOwnerReply: isAuthorMatchingChannelOwner({
        authorName: rep.authorName,
        authorHandle: rep.authorHandle,
        expectedHandle: ownerIdentity?.handle,
        expectedChannelName: ownerIdentity?.channelName,
        hasCreatorBadge: rep.hasCreatorBadge,
      }),
      commentUrl: rep.commentUrl,
    }));
    const repliedByOwner = replies.some(rep => rep.isOwnerReply);
    return {
      remoteCommentId,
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
      replyCount: Math.max(parseCompactMetric(r.replyTextCount) ?? 0, replies.length),
      likedByOwner: r.likedByOwner,
      heartedByOwner: r.heartedByOwner,
      repliedByOwner,
      replies,
      authoritativeReplyState: true,
    };
  });
}

async function clearYouTubeUnengagedFilterIfNeeded(page: Page): Promise<boolean> {
  const removeBtn = page
    .locator(
      'ytcp-chip[aria-label*="Unresponded" i] #delete-icon, ytcp-chip:has-text("Unresponded") #delete-icon, ytcp-chip:has-text("responded") #delete-icon',
    )
    .first();
  if (await removeBtn.isVisible().catch(() => false)) {
    await removeBtn.click({ timeout: 5000 }).catch(() => {});
    await page
      .locator("ytcp-comment-thread, #empty-state-message")
      .first()
      .waitFor({ state: "attached", timeout: 8_000 })
      .catch(() => {});
    await page.waitForTimeout(1400);
    return true;
  }
  return false;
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

  const ownerIdentity = { handle: conn.handle, channelName: channel.name };
  const collected = new Map<string, ExtractedCommentDraft>();
  await page.goto(`https://studio.youtube.com/channel/${verified.channelId}/comments/inbox`, {
    waitUntil: "domcontentloaded",
    timeout: 35_000,
  }).catch(() => {});
  await page.locator("ytcp-comment-thread, #empty-state-message, ytcp-comments-section").first().waitFor({ state: "attached", timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(1400);
  await clearYouTubeUnengagedFilterIfNeeded(page);

  for (const c of await scrapeYouTubeCommentsFromPage(page, channel.id, undefined, ownerIdentity)) {
    collected.set(c.remoteCommentId, c);
  }

  // Also check top 6 videos with recorded comment counts and clear Studio's Unresponded filter so engaged/hearted threads stay synced.
  const videosWithComments = store
    .listVideoMetrics({ channelId: channel.id, platform: "youtube" })
    .filter(v => v.comments > 0 && /^[A-Za-z0-9_-]{8,}$/.test(v.remoteId))
    .slice(0, 6);

  for (const vid of videosWithComments) {
    await page.goto(`https://studio.youtube.com/video/${vid.remoteId}/comments/inbox`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    }).catch(() => {});
    await page.locator("ytcp-comment-thread, #empty-state-message").first().waitFor({ state: "attached", timeout: 8_000 }).catch(() => {});
    await page.waitForTimeout(1000);
    await clearYouTubeUnengagedFilterIfNeeded(page);
    for (const c of await scrapeYouTubeCommentsFromPage(
      page,
      channel.id,
      { id: vid.remoteId, title: vid.title, url: vid.url },
      ownerIdentity,
    )) {
      const prev = collected.get(c.remoteCommentId);
      if (!prev) {
        collected.set(c.remoteCommentId, c);
      } else {
        const mergedReplies = c.replies.length >= prev.replies.length ? c.replies : prev.replies;
        collected.set(c.remoteCommentId, {
          ...prev,
          videoRemoteId: prev.videoRemoteId || c.videoRemoteId,
          videoTitle: prev.videoTitle || c.videoTitle,
          videoUrl: prev.videoUrl || c.videoUrl,
          likedByOwner: c.likedByOwner,
          heartedByOwner: c.heartedByOwner,
          replies: mergedReplies,
          replyCount: Math.max(prev.replyCount, c.replyCount, mergedReplies.length),
          repliedByOwner: mergedReplies.some(r => r.isOwnerReply) || prev.repliedByOwner || c.repliedByOwner,
          authoritativeReplyState: true,
        });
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
      replies: [],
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
    const conn = channel.connections.find(c => c.platform === platform);
    for (const draft of drafts) {
      const isSelfAuthored = isAuthorMatchingChannelOwner({
        authorName: draft.authorName,
        authorHandle: draft.authorHandle,
        expectedHandle: conn?.handle,
        expectedChannelName: channel.name,
      });
      const { comment, created } = store.upsertChannelComment({
        channelId: channel.id,
        platform,
        ...draft,
        isHandled: isSelfAuthored ? true : undefined,
        isRead: isSelfAuthored ? true : undefined,
        syncedAt: nowIso,
      });
      synced += 1;
      if (created && !comment.isHandled) {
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
        (c.platform === "youtube"
          || c.platform === "tiktok"
          || c.platform === "reddit"
          || (c.platform === "instagram" && Boolean(store.getOAuthToken(channel.id, "instagram")))
          || (c.platform === "threads" && Boolean(store.getOAuthToken(channel.id, "threads")))) &&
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
      } else if (conn.platform === "instagram" && store.getOAuthToken(channel.id, "instagram")) {
        const res = await syncInstagramApiComments(store, channel);
        if (res.error) errors.push(`${channel.id}/instagram: ${res.error}`);
        await recordDrafts(channel, "instagram", res.comments);
      } else if (conn.platform === "threads" && store.getOAuthToken(channel.id, "threads")) {
        const res = await syncThreadsApiComments(store, channel);
        if (res.error) errors.push(`${channel.id}/threads: ${res.error}`);
        await recordDrafts(channel, "threads", res.comments);
      } else if ((!options.platform || options.platform === "all") && conn.sessionStatus === "challenge") {
        console.warn(`[comments] skipping challenged browser session ${channel.id}/${conn.platform} during auto-sync`);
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

interface YouTubeMutationTrackerState {
  inFlightCount: number;
  mutationSuccessCount: number;
  attestationSeen: boolean;
  lastMutationAtMs: number | null;
  lastActivityAtMs: number;
  lastStatus: number | null;
  errorText: string | null;
}

/**
 * Tracks both YouTube Studio's initial optimistic comment RPC and the asynchronous
 * post-action risk/reauth attestation chain (att/get -> att/esr -> ars/grst -> retry RPC).
 */
function attachYouTubeMutationTracker(page: Page, kind: "react" | "reply") {
  const inFlight = new Set<Request>();
  const pendingBodyChecks = new Set<Promise<void>>();
  const state: YouTubeMutationTrackerState = {
    inFlightCount: 0,
    mutationSuccessCount: 0,
    attestationSeen: false,
    lastMutationAtMs: null,
    lastActivityAtMs: Date.now(),
    lastStatus: null,
    errorText: null,
  };

  const isTrackedUrl = (url: string) =>
    isYouTubeCommentMutationUrl(url, kind) || isYouTubeAttestationUrl(url);

  const onRequest = (req: Request) => {
    try {
      const url = req.url();
      if (req.method() !== "POST" || !isTrackedUrl(url)) return;
      inFlight.add(req);
      state.inFlightCount = inFlight.size;
      state.lastActivityAtMs = Date.now();
      if (isYouTubeAttestationUrl(url)) {
        state.attestationSeen = true;
      }
    } catch {
      // ignore listener inspection errors
    }
  };

  const onRequestDone = (req: Request) => {
    if (inFlight.delete(req)) {
      state.inFlightCount = inFlight.size;
      state.lastActivityAtMs = Date.now();
    }
  };

  const onResponse = (resp: Response) => {
    try {
      const req = resp.request();
      const url = resp.url();
      if (req.method() !== "POST") return;
      if (isYouTubeAttestationUrl(url)) {
        state.attestationSeen = true;
        state.lastActivityAtMs = Date.now();
        return;
      }
      if (!isYouTubeCommentMutationUrl(url, kind)) return;
      state.lastActivityAtMs = Date.now();
      const status = resp.status();
      state.lastStatus = status;
      if (status < 200 || status >= 300) {
        state.errorText = `HTTP ${status}`;
        return;
      }
      const task = (async () => {
        const bodyText = await resp.text().catch(() => "");
        if (kind === "reply") {
          try {
            const parsed = JSON.parse(bodyText) as { error?: unknown };
            if (parsed && parsed.error) {
              state.errorText =
                typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error);
              return;
            }
          } catch {
            // non-JSON or empty 2xx is fine
          }
        } else if (/STATUS_FAILED|"error"/i.test(bodyText)) {
          state.errorText = bodyText.slice(0, 180);
          return;
        }
        state.mutationSuccessCount += 1;
        state.lastMutationAtMs = Date.now();
        state.lastActivityAtMs = Date.now();
      })();
      pendingBodyChecks.add(task);
      void task.finally(() => {
        pendingBodyChecks.delete(task);
      });
    } catch {
      // ignore listener inspection errors
    }
  };

  page.on("request", onRequest);
  page.on("requestfinished", onRequestDone);
  page.on("requestfailed", onRequestDone);
  page.on("response", onResponse);

  const assertHealthy = async () => {
    if (state.errorText || (state.lastStatus !== null && state.lastStatus >= 400)) {
      const label = kind === "reply" ? "comment reply" : "comment reaction";
      throw new Error(
        `YouTube Studio rejected ${label} (${state.errorText ?? `HTTP ${state.lastStatus}`}).`,
      );
    }
    const toastErr = await hasVisibleErrorToast(page);
    if (toastErr) {
      throw new Error(`YouTube Studio error toast: ${toastErr}`);
    }
  };

  const waitUntilSettled = async (startedAtMs: number) => {
    while (true) {
      await assertHealthy();
      if (pendingBodyChecks.size > 0) {
        await Promise.allSettled(Array.from(pendingBodyChecks));
        await assertHealthy();
      }
      const keepWaiting = shouldContinueWaitingForYouTubeSettle({
        nowMs: Date.now(),
        startedAtMs,
        lastActivityAtMs: state.lastActivityAtMs,
        inFlightCount: state.inFlightCount + pendingBodyChecks.size,
        mutationSuccessCount: state.mutationSuccessCount,
        attestationSeen: state.attestationSeen,
        lastMutationAtMs: state.lastMutationAtMs,
      });
      if (!keepWaiting) break;
      await page.waitForTimeout(250);
    }
  };

  const detach = () => {
    page.off("request", onRequest);
    page.off("requestfinished", onRequestDone);
    page.off("requestfailed", onRequestDone);
    page.off("response", onResponse);
  };

  return { state, assertHealthy, waitUntilSettled, detach };
}

async function ensureYouTubeRepliesExpanded(page: Page, thread: Locator): Promise<Locator> {
  const childLocator = thread.locator("#replies ytcp-comment, ytcp-comment-replies-section ytcp-comment");
  if ((await childLocator.count().catch(() => 0)) === 0) {
    const expandBtn = await resolveInnerActionLocator(thread, [
      "#show-replies-button button",
      "#show-replies-button",
      "#more-replies button",
      "ytcp-comment-replies-section #more-replies button",
      "#more-replies",
    ]);
    const alreadyExpanded = await expandBtn
      .evaluate(el => ((el.closest("ytcp-button") ?? el).getAttribute("icon") ?? "").toUpperCase() === "COLLAPSE")
      .catch(() => false);
    if (!alreadyExpanded) {
      await expandBtn.click({ timeout: 6000 }).catch(() => {});
      await childLocator.first().waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(700);
    }
  }
  return childLocator;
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
    return store.recordCommentReply(comment.id, cleanReply, { name: channel.name, handle: conn.handle })!;
  }

  if (comment.platform === "instagram") {
    await replyInstagramApiComment(store, channel.id, comment.remoteCommentId, cleanReply);
    return store.recordCommentReply(comment.id, cleanReply, { name: channel.name, handle: conn.handle })!;
  }

  if (comment.platform === "threads") {
    await replyThreadsApiComment(store, channel.id, comment.remoteCommentId, cleanReply);
    return store.recordCommentReply(comment.id, cleanReply, { name: channel.name, handle: conn.handle })!;
  }

  if (comment.platform !== "youtube" && comment.platform !== "tiktok") {
    throw new Error(`Direct reply is currently supported for YouTube, TikTok, Reddit OAuth, Instagram OAuth, and Threads OAuth (got '${comment.platform}').`);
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

        let idx = await locateYouTubeThreadIndex(page, comment);
        if (idx < 0) {
          if (await clearYouTubeUnengagedFilterIfNeeded(page)) {
            idx = await locateYouTubeThreadIndex(page, comment);
          }
        }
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

        const tracker = attachYouTubeMutationTracker(page, "reply");
        const clickStartedAt = Date.now();
        try {
          await submitBtn.click({ timeout: 8000 });
          const deadline = Date.now() + 12_000;
          let confirmed = false;
          while (Date.now() < deadline) {
            await tracker.assertHealthy();
            const dialogVisible = await dialog.isVisible().catch(() => false);
            if (tracker.state.mutationSuccessCount > 0 || !dialogVisible) {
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
          // Wait until YouTube Studio's post-reply attestation chain and attested retry RPC complete.
          await tracker.waitUntilSettled(clickStartedAt);
        } finally {
          tracker.detach();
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

  return store.recordCommentReply(comment.id, cleanReply, { name: channel.name, handle: conn.handle })!;
}

async function locateYouTubeReplyIndex(
  page: Page,
  threadIndex: number,
  reply: CommentReplyItem,
): Promise<number> {
  const snippet = reply.text.slice(0, 50).toLowerCase();
  const authorLower = reply.authorName.replace(/^@/, "").toLowerCase();
  return page.evaluate(
    ({ tIdx, replyId, snippetLow, authorLow }) => {
      const thread = document.querySelectorAll("ytcp-comment-thread")[tIdx];
      if (!thread) return -1;
      const qAll = (root: Element, sel: string): Element[] => {
        const found: Element[] = [];
        const seen = new Set<Element>();
        const walk = (node: Element | ShadowRoot) => {
          for (const el of Array.from(node.querySelectorAll(sel))) {
            if (!seen.has(el)) {
              seen.add(el);
              found.push(el);
            }
          }
          for (const ch of Array.from(node.querySelectorAll("*"))) {
            const sr = (ch as unknown as { shadowRoot?: ShadowRoot | null }).shadowRoot;
            if (sr) walk(sr);
          }
        };
        walk(root);
        return found;
      };
      const repliesContainer = qAll(thread, "ytcp-comment-replies-section, #replies")[0];
      const childEls = repliesContainer
        ? qAll(repliesContainer, "ytcp-comment")
        : qAll(thread, "#replies ytcp-comment, ytcp-comment-replies-section ytcp-comment");
      for (let i = 0; i < childEls.length; i += 1) {
        const html = childEls[i].innerHTML;
        if (replyId && !replyId.startsWith("cmt_") && !replyId.startsWith("r_") && html.includes(`lc=${replyId}`)) {
          return i;
        }
      }
      for (let i = 0; i < childEls.length; i += 1) {
        const txt = (childEls[i].textContent ?? "").replace(/\s+/g, " ").toLowerCase();
        if (txt.includes(snippetLow) && (!authorLow || txt.includes(authorLow))) {
          return i;
        }
      }
      return -1;
    },
    { tIdx: threadIndex, replyId: reply.id, snippetLow: snippet, authorLow: authorLower },
  );
}

async function readYouTubeReactionState(
  scope: Locator,
  action: "like" | "heart",
): Promise<{ active: boolean; ariaLabel: string | null; ariaPressed: string | null }> {
  const raw = await scope
    .evaluate((el, act) => {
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
      if (act === "heart") {
        const host = q(el, "ytcp-comment-creator-heart, #creator-heart");
        const btn = q(
          el,
          '#creator-heart-button ytcp-icon-button, ytcp-comment-creator-heart ytcp-icon-button, #creator-heart-button button, #creator-heart-button [role="button"], #creator-heart-button',
        );
        const thumb = q(el, "#hearted-thumbnail, #hearted");
        const rect = thumb?.getBoundingClientRect();
        return {
          ariaLabel: btn?.getAttribute("aria-label") ?? null,
          ariaPressed: btn?.getAttribute("aria-pressed") ?? null,
          hasHeartedAttr: Boolean(host?.hasAttribute("hearted") || host?.getAttribute("is-hearted") === "true"),
          heartedThumbVisible: Boolean(rect && rect.width > 0 && rect.height > 0),
          hasLikedAttr: false,
        };
      }
      const host = q(el, "#like-button");
      const btn = q(el, '#like-button ytcp-icon-button, #like-button button, #like-button [role="button"], #like-button');
      return {
        ariaLabel: btn?.getAttribute("aria-label") ?? null,
        ariaPressed: btn?.getAttribute("aria-pressed") ?? null,
        hasHeartedAttr: false,
        heartedThumbVisible: false,
        hasLikedAttr: Boolean(host?.hasAttribute("liked") || host?.hasAttribute("active") || btn?.hasAttribute("active")),
      };
    }, action)
    .catch(() => ({
      ariaLabel: null,
      ariaPressed: null,
      hasHeartedAttr: false,
      heartedThumbVisible: false,
      hasLikedAttr: false,
    }));

  return {
    active:
      action === "heart"
        ? interpretYouTubeHeartState(raw)
        : interpretYouTubeLikeState(raw),
    ariaLabel: raw.ariaLabel,
    ariaPressed: raw.ariaPressed,
  };
}

export async function reactToChannelComment(
  store: VesperaStore,
  commentId: string,
  action: "like" | "heart",
  replyId?: string,
): Promise<ChannelComment> {
  const comment = store.getChannelComment(commentId);
  if (!comment) throw new Error(`Unknown comment '${commentId}'.`);
  const channel = store.getChannel(comment.channelId);
  if (!channel) throw new Error(`Unknown channel '${comment.channelId}'.`);
  const conn = channel.connections.find(c => c.platform === comment.platform && c.enabled);
  if (!conn) throw new Error(`Platform '${comment.platform}' is not enabled on '${channel.id}'.`);

  const targetReply = replyId ? comment.replies.find(r => r.id === replyId) : undefined;
  if (replyId && !targetReply) {
    throw new Error(`Unknown reply '${replyId}' on comment '${commentId}'.`);
  }

  const caps = supportsDirectCommentActions(comment.platform);
  if (action === "like" && !caps.canLike) {
    throw new Error(`Like is not supported on ${comment.platform} via Vespera.`);
  }
  if (action === "heart" && !caps.canHeart) {
    throw new Error(`Creator Heart is only supported on YouTube comments (got '${comment.platform}').`);
  }
  if (targetReply && comment.platform !== "youtube") {
    throw new Error(`Per-reply reactions are currently supported on YouTube comments (got '${comment.platform}').`);
  }

  let likedByOwner = targetReply ? targetReply.likedByOwner : comment.likedByOwner;
  let heartedByOwner = targetReply ? targetReply.heartedByOwner : comment.heartedByOwner;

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

        let idx = await locateYouTubeThreadIndex(page, comment);
        if (idx < 0) {
          if (await clearYouTubeUnengagedFilterIfNeeded(page)) {
            idx = await locateYouTubeThreadIndex(page, comment);
          }
        }
        if (idx < 0) {
          throw new Error("Could not find this comment in YouTube Studio inbox.");
        }
        const thread = page.locator("ytcp-comment-thread").nth(idx);
        let actionScope: Locator = thread.locator("ytcp-comment").first();

        if (targetReply) {
          const childLocator = await ensureYouTubeRepliesExpanded(page, thread);
          const replyIdx = await locateYouTubeReplyIndex(page, idx, targetReply);
          if (replyIdx < 0) {
            throw new Error("Could not find the target reply inside this YouTube comment thread.");
          }
          actionScope = childLocator.nth(replyIdx);
        }

        const btn =
          action === "like"
            ? await resolveInnerActionLocator(actionScope, [
                "#like-button ytcp-icon-button",
                "#like-button button",
                '#like-button [role="button"]',
                "#like-button",
              ])
            : await resolveInnerActionLocator(actionScope, [
                "#creator-heart-button",
                "#creator-heart-button ytcp-icon-button",
                "ytcp-comment-creator-heart ytcp-icon-button",
                "#creator-heart-button button",
                '#creator-heart-button [role="button"]',
              ]);

        await btn.waitFor({ state: "visible", timeout: 6000 });
        const prevState = await readYouTubeReactionState(actionScope, action);
        const expectedActive = !prevState.active;

        const tracker = attachYouTubeMutationTracker(page, "react");
        const clickStartedAt = Date.now();
        let domChanged = false;
        let finalState = prevState;
        try {
          await btn.click({ timeout: 6000 });
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            await tracker.assertHealthy();
            finalState = await readYouTubeReactionState(actionScope, action);
            if (
              finalState.active !== prevState.active ||
              finalState.ariaLabel !== prevState.ariaLabel ||
              finalState.ariaPressed !== prevState.ariaPressed
            ) {
              domChanged = true;
            }
            if (tracker.state.mutationSuccessCount > 0 && domChanged) {
              break;
            }
            if ((tracker.state.mutationSuccessCount > 0 || domChanged) && Date.now() + 3000 > deadline) {
              break;
            }
            await page.waitForTimeout(250);
          }

          if (tracker.state.mutationSuccessCount === 0 && !domChanged) {
            throw new Error(
              `YouTube Studio did not confirm comment ${action} (button state did not change).`,
            );
          }

          // Wait through YouTube Studio's async risk/reauth attestation chain and second perform_comment_action RPC.
          await tracker.waitUntilSettled(clickStartedAt);
          finalState = await readYouTubeReactionState(actionScope, action);
        } finally {
          tracker.detach();
        }

        let resolvedActive =
          finalState.active !== prevState.active ? finalState.active : expectedActive;

        // Authoritative post-reload readback inside the same Studio session before updating local SQLite.
        await page.reload({ waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => {});
        await page
          .locator("ytcp-comment-thread, #empty-state-message")
          .first()
          .waitFor({ state: "attached", timeout: 10_000 })
          .catch(() => {});
        await page.waitForTimeout(1500);

        let reloadedIdx = await locateYouTubeThreadIndex(page, comment);
        if (reloadedIdx < 0) {
          if (await clearYouTubeUnengagedFilterIfNeeded(page)) {
            reloadedIdx = await locateYouTubeThreadIndex(page, comment);
          }
        }

        let verifiedAfterReload = false;
        if (reloadedIdx >= 0) {
          const reloadedThread = page.locator("ytcp-comment-thread").nth(reloadedIdx);
          let reloadedScope: Locator | null = reloadedThread.locator("ytcp-comment").first();
          if (targetReply) {
            const reloadedChildren = await ensureYouTubeRepliesExpanded(page, reloadedThread);
            const reloadedReplyIdx = await locateYouTubeReplyIndex(page, reloadedIdx, targetReply);
            reloadedScope = reloadedReplyIdx >= 0 ? reloadedChildren.nth(reloadedReplyIdx) : null;
          }
          if (reloadedScope) {
            const reloadedState = await readYouTubeReactionState(reloadedScope, action);
            verifiedAfterReload = true;
            if (reloadedState.active !== expectedActive) {
              throw new Error(
                `YouTube Studio did not persist the comment ${action} after reload. Please retry or open the comment directly on YouTube.`,
              );
            }
            resolvedActive = reloadedState.active;
          }
        }

        if (!verifiedAfterReload) {
          const strongNetworkProof =
            tracker.state.mutationSuccessCount >= 2 ||
            (!tracker.state.attestationSeen && tracker.state.mutationSuccessCount >= 1);
          if (!strongNetworkProof) {
            throw new Error(
              `YouTube Studio did not confirm persisted comment ${action} after attestation and reload.`,
            );
          }
        }

        if (action === "like") {
          likedByOwner = resolvedActive;
        } else {
          heartedByOwner = resolvedActive;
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

  if (targetReply) {
    const likeDelta = action === "like" ? (likedByOwner ? 1 : -1) : 0;
    return store.recordCommentReplyReaction(comment.id, targetReply.id, {
      likedByOwner,
      heartedByOwner,
      likeCount: Math.max(0, targetReply.likeCount + likeDelta),
    })!;
  }

  const likeDelta = action === "like" ? (likedByOwner ? 1 : -1) : 0;
  return store.recordCommentReaction(comment.id, {
    likedByOwner,
    heartedByOwner,
    likeCount: Math.max(0, comment.likeCount + likeDelta),
  })!;
}

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium, type BrowserContext, type Locator, type Page } from "playwright";

const execFileAsync = promisify(execFile);
import { isOut, maybePublic, MAYBE_PUBLIC_MESSAGE, saysMaybePublic } from "../publish-once.js";
import {
  answerTikTokQuestion,
  discardUnsavedTikTokDraft,
  findInTikTokList,
  findNewXPost,
  findRecentTikTokTwin,
  isNewText,
  isYouTubeStillUploading,
  judgeFacebookPost,
  judgeInstagramPost,
  judgeRedditPost,
  judgeThreadsPost,
  judgeTikTokPost,
  judgeYouTubePublish,
  ownXStatusIds,
  readPostPageState,
  readTikTokPostState,
  readXStatusLinks,
  readYouTubePublishState,
  tikTokPostUrl,
  waitForPost,
  watchTikTok,
  type PostPageState,
  type PostVerdict,
  type XStatusLink,
} from "./post-proof.js";
import { trimProfileCaches } from "./profile-cache.js";
import {
  currentProfileRun,
  isChannelProfileLocked,
  holdChannelProfileLock,
  isProfileInUseByEdge,
  killProfileBrowser,
  ProfileLockedError,
  ProfileTimeoutError,
  PUBLISH_TIME_LIMIT_MS,
  withChannelProfileLock,
} from "./profile-lock.js";
import { startVirtualDisplay, type VirtualDisplay } from "./virtual-display.js";

export { isChannelProfileLocked, isProfileInUseByEdge, ProfileLockedError, trimProfileCaches, withChannelProfileLock };
import type { AdapterExecutionOptions, PublishAdapter } from "./types.js";
import type {
  ChannelConfig,
  ChannelConnection,
  ExecutionResult,
  PlatformDefinition,
  PublishJob,
  PublishJobPayload,
  RemoteDeleteResult,
  SessionCheckResult,
  SessionState,
  YouTubeVisibility,
} from "../types.js";

/** What a headless browser says it is: the same version as the installed one, without "Headless". */
export function linuxUserAgent(versionText: string | undefined): string {
  const major = /\b(\d{2,4})\.\d+\.\d+/.exec(versionText ?? "")?.[1] ?? "136";
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

const userAgents = new Map<string, Promise<string>>();

function headlessUserAgent(executable: string | undefined): Promise<string> {
  if (!executable) return Promise.resolve(linuxUserAgent(undefined));
  let found = userAgents.get(executable);
  if (!found) {
    found = execFileAsync(executable, ["--version"], { timeout: 10_000 })
      .then(({ stdout }) => linuxUserAgent(String(stdout)))
      .catch(() => linuxUserAgent(undefined));
    userAgents.set(executable, found);
  }
  return found;
}

/** Keeps the saved profile from growing with cached pages and videos. */
const CACHE_SIZE_ARGS = ["--disk-cache-size=104857600", "--media-cache-size=52428800"];

export function normalizeHandle(value?: string): string {
  return (value ?? "").trim().replace(/^@+/, "").toLowerCase();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseYouTubeTimestampSeconds(ts: string): number | null {
  const parts = ts.split(":").map(Number);
  if (parts.some(n => !Number.isInteger(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, s] = parts;
    return s < 60 ? m * 60 + s : null;
  }
  if (parts.length === 3) {
    const [h, m, s] = parts;
    return m < 60 && s < 60 ? h * 3600 + m * 60 + s : null;
  }
  return null;
}

export function normalizeYouTubeDescriptionForChapters(description: string): {
  text: string;
  chapterCount: number;
  reordered: boolean;
  warnings: string[];
} {
  const cleanText = description.replace(/\r\n?/g, "\n").replace(/[\u00a0\u200b\ufeff]/g, " ");
  const paragraphs = cleanText.trim().split(/\n{2,}/);
  const tsLineRx = /^((?:\d{1,2}:)?\d{1,2}:\d{2})\s+(.+)$/;
  const headingRx = /^(?:chapters|timestamps):?$/i;

  let blockStart = -1;
  let blockEnd = -1;
  let timestamps: Array<{ seconds: number; cleanLine: string }> = [];

  for (let i = 0; i < paragraphs.length; i++) {
    const rawLines = paragraphs[i].split("\n").map(l => l.trim()).filter(Boolean);
    if (rawLines.length === 0) continue;
    const hasHeading = rawLines.length > 1 && headingRx.test(rawLines[0]);
    const bodyLines = hasHeading ? rawLines.slice(1) : rawLines;
    const parsed: Array<{ seconds: number; cleanLine: string }> = [];
    let allMatch = bodyLines.length > 0;
    for (const line of bodyLines) {
      const m = tsLineRx.exec(line);
      const sec = m ? parseYouTubeTimestampSeconds(m[1]) : null;
      if (!m || sec === null) {
        allMatch = false;
        break;
      }
      parsed.push({ seconds: sec, cleanLine: `${m[1]} ${m[2].trim()}` });
    }
    if (allMatch) {
      blockStart = !hasHeading && i > 0 && headingRx.test(paragraphs[i - 1].trim()) ? i - 1 : i;
      blockEnd = i;
      timestamps = parsed;
      paragraphs[i] = hasHeading
        ? [rawLines[0], ...parsed.map(p => p.cleanLine)].join("\n")
        : parsed.map(p => p.cleanLine).join("\n");
      break;
    }
  }

  if (timestamps.length === 0) {
    return { text: cleanText.trim(), chapterCount: 0, reordered: false, warnings: [] };
  }

  const warnings: string[] = [];
  if (timestamps.length < 3) {
    warnings.push(`YouTube chapters require at least 3 timestamps (found ${timestamps.length}).`);
  }
  if (timestamps[0].seconds !== 0) {
    warnings.push("YouTube chapters must start at 0:00.");
  }
  for (let k = 1; k < timestamps.length; k++) {
    if (timestamps[k].seconds <= timestamps[k - 1].seconds) {
      warnings.push("YouTube chapter timestamps must be strictly ascending.");
      break;
    }
    if (timestamps[k].seconds - timestamps[k - 1].seconds < 10) {
      warnings.push("Each YouTube chapter must be at least 10 seconds long.");
      break;
    }
  }

  let reordered = false;
  if (warnings.length === 0) {
    const firstUrlIdx = paragraphs.findIndex((p, idx) => idx < blockStart && /https?:\/\//i.test(p));
    if (firstUrlIdx !== -1) {
      const chapterSlice = paragraphs.slice(blockStart, blockEnd + 1);
      const remaining = [...paragraphs.slice(0, blockStart), ...paragraphs.slice(blockEnd + 1)];
      remaining.splice(firstUrlIdx, 0, ...chapterSlice);
      paragraphs.splice(0, paragraphs.length, ...remaining);
      reordered = true;
    }
  }

  return {
    text: paragraphs.join("\n\n"),
    chapterCount: timestamps.length,
    reordered,
    warnings,
  };
}

export function verifyExpectedHandle(
  observed: string | undefined,
  expected: string,
): { ok: boolean; reason?: string } {
  if (!observed || !observed.trim()) {
    return {
      ok: false,
      reason: `Could not verify active handle against expected '${expected}'.`,
    };
  }
  if (normalizeHandle(observed) !== normalizeHandle(expected)) {
    return {
      ok: false,
      reason: `Active account '${observed}' does not match expected '${expected}'.`,
    };
  }
  return { ok: true };
}

const resolvedYouTubeChannelCache = new Map<string, string>();

export function extractYouTubeChannelIdFromUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const m = /(?:studio\.)?youtube\.com\/channel\/(UC[A-Za-z0-9_-]{18,})/i.exec(url);
  return m?.[1];
}

export const YOUTUBE_VIDEO_OPTIONS_BUTTON_SELECTOR =
  '#overflow-menu-button, ytcp-icon-button[aria-label*="Options" i], button[aria-label*="Options" i]';

export const YOUTUBE_DELETE_FOREVER_MENU_ITEM_SELECTOR =
  'tp-yt-paper-item:has-text("Delete forever"), [role="menuitem"]:has-text("Delete forever"), tp-yt-paper-item:text-is("Delete"), [role="menuitem"]:text-is("Delete"), ytcp-text-menu :text-matches("^\\\\s*Delete(?:\\\\s+forever)?\\\\s*$", "i")';

export const YOUTUBE_DELETE_FOREVER_CONFIRM_CHECKBOX_SELECTOR =
  '#confirm-checkbox, ytcp-checkbox-lit#confirm-checkbox, ytcp-video-delete-dialog ytcp-checkbox-lit, [role="dialog"] ytcp-checkbox-lit, [role="dialog"] [role="checkbox"], [role="dialog"] input[type="checkbox"]';

export const YOUTUBE_DELETE_FOREVER_CONFIRM_BUTTON_SELECTOR =
  '#confirm-button, ytcp-button#confirm-button, ytcp-video-delete-dialog button:has-text("Delete forever"), ytcp-video-delete-dialog button:text-is("Delete"), [role="dialog"] button:has-text("Delete forever"), [role="dialog"] button:text-is("Delete")';

export function extractYouTubeVideoId(input?: string): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (host === "youtu.be" || host.endsWith(".youtu.be")) {
      const seg = parsed.pathname.split("/").filter(Boolean)[0];
      return seg && /^[a-zA-Z0-9_-]{11}$/.test(seg) ? seg : null;
    }
    if (host.includes("youtube.com")) {
      const v = parsed.searchParams.get("v");
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
      const m = /\/(?:shorts|video|embed|live)\/([a-zA-Z0-9_-]{11})(?:[/?#]|$)/.exec(parsed.pathname);
      if (m?.[1]) return m[1];
    }
  } catch {
    // Not a valid URL — fall through to null
  }
  return null;
}

export function buildYouTubeVideoEditUrl(videoId: string): string {
  return `https://studio.youtube.com/video/${encodeURIComponent(videoId)}/edit`;
}

export function isYouTubeVideoAlreadyMissingSnapshot(url: string, bodyText: string, videoId?: string): boolean {
  const lowerUrl = (url ?? "").toLowerCase();
  const lowerBody = (bodyText ?? "").toLowerCase();
  // "Oops, something went wrong" is a hiccup of Studio, not a missing video, so it is not on this list.
  if (/this video isn'?t available|video not found|video has been deleted|cannot find this video|we couldn'?t find that video/i.test(lowerBody)) {
    return true;
  }
  if (
    videoId
    && lowerUrl.includes("studio.youtube.com/channel/")
    && lowerUrl.includes("/videos")
    && !lowerUrl.includes(`/video/${videoId.toLowerCase()}`)
  ) {
    return true;
  }
  return false;
}

/**
 * Whether YouTube itself says that there is no such video. A private video answers 401 or 403 and a
 * public one 200, so only "not found" counts. No answer at all proves nothing.
 */
export async function youTubeOEmbedSaysMissing(videoId: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://youtu.be/${videoId}`)}&format=json`,
      { signal: AbortSignal.timeout(8_000) },
    );
    if (res.status === 404) return true;
    return res.status === 400 && /not found/i.test(await res.text());
  } catch {
    return false;
  }
}

/** Whether Studio shows that a delete went through: it says so, or it went back to the list of videos. */
export function isYouTubeDeleteConfirmed(url: string, bodyText: string, textBefore: string): boolean {
  if (isNewText(/video (?:has been )?deleted|has been permanently deleted|permanently deleted/i, bodyText, textBefore)) {
    return true;
  }
  try {
    const parsed = new URL(url);
    return parsed.hostname === "studio.youtube.com" && /^\/channel\/[^/]+\/(videos|content)\b/.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Chrome's own error page, or nothing at all. That is an outage: it says nothing about whether the
 * account is signed in, about the videos, or about the numbers on it.
 */
export function isPageUnavailable(url: string, bodyText: string): boolean {
  if (/^(chrome-error:|about:blank)/i.test((url ?? "").trim())) return true;
  if (isBlankDomSnapshot(bodyText ?? "")) return true;
  const text = bodyText.trim();
  // Chrome's error pages are short. A long page may only quote these words, for example in a comment.
  return text.length < 1_000 && /this (site|page) can.?t be reached|this page isn.?t working|no internet|\bERR_[A-Z_]{4,}/i.test(text);
}

/** The address goes to the browser on its command line, so only web addresses are let through. */
export function assertWebAddress(url: string): string {
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
    throw Object.assign(new Error("Only http and https addresses can be opened."), { statusCode: 400 });
  }
  return new URL(url).toString();
}

export async function resolveYouTubeChannelIdFromHandle(
  handle: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const trimmed = handle.trim();
  if (/^UC[A-Za-z0-9_-]{18,}$/.test(trimmed)) return trimmed;
  const clean = normalizeHandle(trimmed);
  if (!clean) return undefined;
  const cached = resolvedYouTubeChannelCache.get(clean);
  if (cached) return cached;

  try {
    const res = await fetchImpl(`https://www.youtube.com/@${encodeURIComponent(clean)}`, {
      redirect: "follow",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return undefined;
    const html = await res.text();
    const match =
      /"(?:externalId|channelId|browseId)"\s*:\s*"(UC[A-Za-z0-9_-]{18,})"/.exec(html)
      ?? /https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{18,})/.exec(html);
    if (match?.[1]) {
      resolvedYouTubeChannelCache.set(clean, match[1]);
      return match[1];
    }
  } catch {
    // Offline or timeout — caller still fails closed on handle/name mismatch
  }
  return undefined;
}

export function verifyYouTubeChannelIdentity(params: {
  expectedHandle: string;
  expectedChannelName?: string;
  expectedChannelId?: string;
  observedHandle?: string;
  observedChannelId?: string;
}): { ok: boolean; reason?: string } {
  const {
    expectedHandle,
    expectedChannelName,
    expectedChannelId,
    observedHandle,
    observedChannelId,
  } = params;

  if (expectedChannelId) {
    if (!observedChannelId) {
      return {
        ok: false,
        reason: `Could not verify active YouTube Studio channel ID against locked '${expectedChannelId}' (${expectedHandle}).`,
      };
    }
    if (observedChannelId !== expectedChannelId) {
      const seen = observedHandle ? `'${observedHandle}' (${observedChannelId})` : observedChannelId;
      return {
        ok: false,
        reason: `Wrong YouTube channel active: saw ${seen}, expected '${expectedChannelName ?? expectedHandle}' (${expectedChannelId}).`,
      };
    }
    return { ok: true };
  }

  const expectedCandidates = [expectedHandle, expectedChannelName]
    .map(v => normalizeHandle(v))
    .filter(Boolean);
  const observedNorm = normalizeHandle(observedHandle);
  if (!observedNorm) {
    return {
      ok: false,
      reason: `Could not verify active YouTube channel in Studio (expected '${expectedHandle}').`,
    };
  }
  if (!expectedCandidates.includes(observedNorm)) {
    return {
      ok: false,
      reason: `Wrong YouTube channel active: saw '${observedHandle}', expected '${expectedChannelName ?? expectedHandle}' (${expectedHandle}).`,
    };
  }
  return { ok: true };
}

export function verifyNonYouTubeHandleIfObserved(
  expectedHandle: string,
  profileObservedHandle?: string,
  platform = "platform",
): { ok: boolean; reason?: string } {
  if (!profileObservedHandle || !profileObservedHandle.trim()) {
    return { ok: true };
  }
  const cleanObs = normalizeHandle(profileObservedHandle).replace(/^u\//, "");
  const cleanExp = normalizeHandle(expectedHandle).replace(/^u\//, "");
  if (cleanObs && cleanExp && cleanObs !== cleanExp) {
    return {
      ok: false,
      reason: `Wrong ${platform} account active: saw '${profileObservedHandle}', expected '${expectedHandle}'.`,
    };
  }
  return { ok: true };
}

export const X_COMPOSER_DIALOG_SELECTOR = 'div[role="dialog"]';
export const X_FILE_INPUT_SELECTOR = 'input[type="file"][data-testid="fileInput"], input[type="file"]';
export const X_EDITOR_SELECTOR =
  '[data-testid="tweetTextarea_0"], [role="textbox"][contenteditable="true"], [aria-label="Post text"], textarea[placeholder*="happening" i], textarea[aria-label*="happening" i], textarea, [contenteditable="true"]';
export const X_POST_BUTTON_DIALOG_SELECTOR = 'div[role="dialog"] [data-testid="tweetButton"]';
export const X_POST_BUTTON_INLINE_SELECTOR = '[data-testid="tweetButtonInline"], [data-testid="tweetButton"]';

export const YOUTUBE_SUBTITLES_BUTTON_SELECTOR =
  '#subtitles-button, ytcp-video-metadata-subtitles #subtitles-button, #subtitles-row #subtitles-button, ytcp-video-metadata-subtitles button:has-text("Add"), #subtitles-row button:has-text("Add")';

export const YOUTUBE_CAPTIONS_DONE_SELECTOR =
  'ytve-captions-editor-modal #publish-button:visible, ytve-captions-editor-modal #done-button:visible, ytve-captions-editor-modal ytcp-button:visible:has-text("Done"), ytve-captions-editor-modal button:visible:has-text("Done"), ytcp-captions-editor #done-button:visible, ytcp-captions-editor #publish-button:visible, ytcp-captions-upload-dialog #save-button:visible';

export const YOUTUBE_STRAY_MODAL_CLOSE_SELECTOR =
  'ytve-captions-editor-modal #close-button:visible, ytve-captions-editor-modal button[aria-label="Close" i]:visible, ytve-captions-editor-modal ytcp-icon-button[aria-label="Close" i]:visible, ytcp-video-pick-dialog #close-button:visible, ytcp-video-pick-dialog button[aria-label="Close" i]:visible, ytcp-captions-editor #close-button:visible, ytcp-captions-upload-dialog #close-button:visible';

export function resolveYouTubeVisibility(payload?: PublishJobPayload): YouTubeVisibility {
  const raw = String(payload?.visibility ?? "public").trim().toLowerCase();
  if (raw === "unlisted") return "unlisted";
  if (raw === "private") return "private";
  return "public";
}

export function youtubeVisibilityRadioSelector(visibility: YouTubeVisibility): string {
  if (visibility === "unlisted") return 'tp-yt-paper-radio-button[name="UNLISTED"]';
  if (visibility === "private") return 'tp-yt-paper-radio-button[name="PRIVATE"]';
  return 'tp-yt-paper-radio-button[name="PUBLIC"]';
}

export function detectYouTubeUploadBlockage(bodyText: string): {
  kind: "copyright_block" | "daily_limit" | "verification_required" | "processing_error" | "policy_violation";
  reason: string;
  retryable: boolean;
} | null {
  const lower = (bodyText ?? "").toLowerCase();
  if (!lower.trim()) return null;

  if (
    lower.includes("daily upload limit reached") ||
    lower.includes("reached the daily upload limit") ||
    lower.includes("upload limit reached")
  ) {
    return {
      kind: "daily_limit",
      reason: "YouTube daily upload limit reached for this channel. Verify channel features or wait 24 hours before retrying.",
      retryable: false,
    };
  }
  if (
    lower.includes("verify your phone number") ||
    lower.includes("longer than 15 minutes") ||
    lower.includes("gain access to use this feature") ||
    lower.includes("verify to upload")
  ) {
    return {
      kind: "verification_required",
      reason: "YouTube requires phone/feature verification before publishing this video. Open Live Browser to complete verification once.",
      retryable: false,
    };
  }
  if (
    lower.includes("blocked in all territories") ||
    lower.includes("visibility: blocked") ||
    (lower.includes("copyright") && (lower.includes("cannot be seen") || lower.includes("video is blocked")))
  ) {
    return {
      kind: "copyright_block",
      reason: "YouTube Checks flagged a copyright block on this video (blocked from public viewing). Review or replace the audio/visual asset.",
      retryable: false,
    };
  }
  if (
    lower.includes("this video violates") ||
    lower.includes("video removed") ||
    lower.includes("cannot be published") ||
    lower.includes("account has been suspended")
  ) {
    return {
      kind: "policy_violation",
      reason: "YouTube Studio blocked this upload due to a policy/Community Guidelines restriction.",
      retryable: false,
    };
  }
  if (
    lower.includes("duplicate upload") ||
    lower.includes("this video is a duplicate") ||
    lower.includes("processing abandoned")
  ) {
    return {
      kind: "processing_error",
      reason: "YouTube Studio rejected the upload as a duplicate or abandoned processing.",
      retryable: false,
    };
  }
  return null;
}

export function detectYouTubeStudioBrokenState(bodyText: string): boolean {
  const lower = bodyText.toLowerCase();
  return lower.includes("oops, something went wrong") || lower.includes("we have encountered unexpected problems");
}

export function formatFriendlyError(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  // First, because the reason on the next lines often looks like one of the harmless errors below.
  if (saysMaybePublic(trimmed)) return MAYBE_PUBLIC_MESSAGE;
  const lower = trimmed.toLowerCase();
  if (lower.includes("accounts.google.com") || lower.includes("accountchooser") || lower.includes("redirected to youtube sign-in")) {
    return "YouTube session expired (Google requested sign-in). Click Connect to sign in once via Live Browser.";
  }
  if (lower.includes("redirected to ") && lower.includes("sign-in")) {
    return trimmed.replace(/\s*\(https?:\/\/[^)]+\)/g, "");
  }
  if (lower.includes("oops, something went wrong") || lower.includes("unexpected problems")) {
    return "YouTube Studio failed to load ('Oops, something went wrong'). Usually caused by stale cookies — sign in once via Live Browser or retry.";
  }
  if (lower.includes("locator('#textbox')") || (lower.includes("locator.waitfor") && lower.includes("textbox"))) {
    return "YouTube Studio upload dialog stayed blank or hidden before title entry (likely a Studio error or stale session).";
  }
  if (lower.includes("verify it's you") || lower.includes("confirm it's really you")) {
    return "Google requested 'Verify it's you' 2FA confirmation. Open Live Browser once to verify.";
  }
  if (lower.includes("wrong youtube channel") || lower.includes("wrong_account") || lower.includes("does not match expected")) {
    return trimmed.split(/\r?\n/)[0]?.slice(0, 220) ?? trimmed;
  }
  if (lower.includes("intercepts pointer events")) {
    return "An unexpected YouTube Studio popup blocked the upload button (auto-dismissed in v1.3.1+ — click Retry).";
  }
  if (
    lower.includes("daily upload limit") ||
    lower.includes("verify your phone") ||
    lower.includes("copyright block") ||
    lower.includes("duplicate") ||
    lower.includes("policy/community guidelines")
  ) {
    return trimmed.split(/\r?\n/)[0]?.slice(0, 220) ?? trimmed;
  }
  if (lower.includes("rendered a blank page") || lower.includes("home ui did not render")) {
    return trimmed.split(/\r?\n/)[0]?.slice(0, 220) ?? trimmed;
  }
  if (lower.includes("data-testid=\"fileinput\"") || lower.includes("tweettextarea_0")) {
    return "X composer did not render its upload input (page stayed blank or session needs refresh). Open X in Live Browser to check.";
  }
  if (lower.includes("timeout") && lower.includes("exceeded")) {
    const firstLine = trimmed.split(/\r?\n/)[0] ?? trimmed;
    return `Browser timed out waiting for page element (${firstLine.slice(0, 120)}).`;
  }
  return trimmed.split(/\r?\n/)[0]?.slice(0, 220) ?? trimmed;
}

export function isBlankDomSnapshot(bodyText: string): boolean {
  return bodyText.replace(/\s+/g, "").length < 20;
}

export function detectAuthOrChallengeSnapshot(
  url: string,
  bodyText: string,
  platform: string,
): { status: SessionState; reason?: string } {
  const lowerUrl = url.toLowerCase();
  const lowerText = bodyText.toLowerCase();

  const challengeSignals = [
    "verify you are human",
    "complete the captcha",
    "security check",
    "drag the slider",
    "two-factor authentication",
    "enter verification code",
    "unusual login activity",
    "account has been suspended",
    "we suspended your account",
    "confirm it's you",
    "verify it's you",
    "confirm it's really you",
    "we need to confirm it's really you",
    "verify your identity",
    "upload a verification selfie",
    "confirm you're human",
    "you are using an unsupported browser",
    "blocked by network security",
    "you've been blocked by network security",
    "prove your humanity",
  ];
  for (const sig of challengeSignals) {
    if (lowerText.includes(sig)) {
      return { status: "challenge", reason: `Platform challenge or suspension detected on ${platform}: '${sig}'` };
    }
  }

  const challengeUrls = [
    "instagram.com/accounts/suspended",
    "instagram.com/challenge",
    "facebook.com/checkpoint",
    "tiktok.com/login/phone-or-email/forget-password",
  ];
  for (const u of challengeUrls) {
    if (lowerUrl.includes(u)) {
      return { status: "challenge", reason: `Platform challenge or suspension URL detected on ${platform} (${url})` };
    }
  }

  const signedInSignals = [
    "you are already logged in",
    "already logged in and will be redirected",
  ];
  if (signedInSignals.some(s => lowerText.includes(s))) {
    return { status: "signed_in" };
  }

  const loginUrls = [
    "accounts.google.com",
    "tiktok.com/login",
    "x.com/i/flow/login",
    "twitter.com/i/flow/login",
    "instagram.com/accounts/login",
    "facebook.com/login",
    "reddit.com/login",
    "reddit.com/register",
    "js_challenge=",
    "jsc_token=",
    "threads.net/login",
    "linkedin.com/login",
    "bsky.app/login",
  ];
  if (loginUrls.some(u => lowerUrl.includes(u))) {
    return { status: "logged_out", reason: `Redirected to ${platform} sign-in URL (${url})` };
  }

  const loginTexts = [
    "log in to tiktok",
    "log into instagram",
    "sign in to x",
    "happening now",
    "log into facebook",
    "log in to reddit",
    "continue with instagram",
    "create new account",
  ];
  if (
    loginTexts.some(t => lowerText.includes(t))
    && !lowerUrl.includes("studio.youtube.com/channel/")
  ) {
    return { status: "logged_out", reason: `Sign-in wall visible on ${platform}` };
  }

  return { status: "signed_in" };
}

export function formatMonthDayYear(isoDate: string): { monthName: string; day: number; year: number } {
  const [y, m, d] = isoDate.split("-").map(Number);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return { monthName: months[(m ?? 1) - 1] ?? "Nov", day: d ?? 24, year: y ?? 2026 };
}

export function formatTime12h(hhmm: string): string {
  const [rawH, rawM] = hhmm.split(":").map(Number);
  const h = Number.isFinite(rawH) ? rawH : 10;
  const m = Number.isFinite(rawM) ? rawM : 0;
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

export function extractTimeHHMM(publishAt: string, fallback = "10:00"): string {
  const m = /T(\d{2}:\d{2})/.exec(publishAt);
  return m ? m[1] : fallback;
}

export function decidePublishTiming(
  job: Pick<PublishJob, "platform" | "publishAt" | "publishNowIfPastSlot"> & { payload?: PublishJobPayload },
  nowMs = Date.now(),
): { mode: "publish_now" | "schedule_future" | "too_early" | "past_slot_blocked"; reason?: string } {
  const targetMs = Date.parse(job.publishAt);
  if (!Number.isFinite(targetMs)) {
    return { mode: "publish_now" };
  }
  const fifteenMin = 15 * 60_000;
  const twentyMin = 20 * 60_000;
  if (nowMs >= targetMs) {
    if (job.publishNowIfPastSlot || nowMs - targetMs <= fifteenMin) {
      return { mode: "publish_now" };
    }
    return {
      mode: "past_slot_blocked",
      reason: `Scheduled slot (${job.publishAt}) has passed and 'publishNowIfPastSlot' is disabled. Enable it or reschedule.`,
    };
  }
  if (job.platform === "youtube") {
    const visibility = resolveYouTubeVisibility(job.payload);
    if (visibility !== "public") {
      if (targetMs >= nowMs + twentyMin) {
        return {
          mode: "too_early",
          reason: `Unlisted/Private YouTube upload waits until its scheduled slot (${job.publishAt}) or click Run Now to save immediately.`,
        };
      }
      return { mode: "publish_now" };
    }
    if (targetMs >= nowMs + twentyMin) {
      return { mode: "schedule_future" };
    }
  }
  return {
    mode: "too_early",
    reason: `Skipped ${job.platform} post because scheduled slot (${job.publishAt}) is still in the future.`,
  };
}

/**
 * Keeps the newest screenshots. Proof of what was published is kept longest, and the many shots of
 * session checks cannot push it out.
 */
export function pruneOldEvidence(evidenceDir: string, maxFiles = 250, maxProof = 400, maxChecks = 60): void {
  try {
    if (!existsSync(evidenceDir)) return;
    const entries = readdirSync(evidenceDir)
      .filter(name => /\.(png|jpg|jpeg|webp)$/i.test(name))
      .map(name => {
        const full = join(evidenceDir, name);
        return { name, full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const groups = [
      { limit: maxProof, has: (name: string) => /-(done|may-be|blocked|gate)(-|\.)/.test(name) },
      { limit: maxChecks, has: (name: string) => name.includes("-check-") },
      { limit: maxFiles, has: () => true },
    ].map(group => ({ ...group, kept: 0 }));
    for (const entry of entries) {
      const group = groups.find(candidate => candidate.has(entry.name))!;
      if (group.kept++ < group.limit) continue;
      try {
        rmSync(entry.full, { force: true });
      } catch {
        // Ignore single-file unlink failures.
      }
    }
  } catch {
    // Best-effort evidence retention cleanup.
  }
}

export function truncateAtWordBoundary(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastSpace = sliced.search(/\s+\S*$/);
  if (lastSpace > Math.floor(maxLen * 0.45)) {
    return sliced.slice(0, lastSpace).trimEnd();
  }
  return sliced.trimEnd();
}

export function isVerticalCropPreserved(metrics: {
  videoWidth: number;
  videoHeight: number;
  frameWidth: number;
  frameHeight: number;
}): boolean {
  if (metrics.videoHeight <= metrics.videoWidth) return true;
  if (metrics.frameWidth <= 0 || metrics.frameHeight <= 0) return false;
  return metrics.frameHeight / metrics.frameWidth >= 1.25;
}

export function findSystemEdgeExecutable(): string {
  const candidates = process.platform === "linux"
    ? [
        process.env.VESPERA_BROWSER_PATH,
        process.env.VESPERA_EDGE_PATH,
        "/usr/bin/google-chrome-stable",
        "/usr/bin/google-chrome",
        "/usr/bin/microsoft-edge",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        (() => {
          try {
            return chromium.executablePath();
          } catch {
            return undefined;
          }
        })(),
      ].filter((p): p is string => Boolean(p))
    : [
        process.env.VESPERA_BROWSER_PATH,
        process.env.VESPERA_EDGE_PATH,
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        process.env.LOCALAPPDATA
          ? join(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe")
          : undefined,
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      ].filter((p): p is string => Boolean(p));

  const hit = candidates.find(candidate => existsSync(candidate));
  if (!hit) {
    throw new Error(
      process.platform === "linux"
        ? "Browser executable not found. Install Playwright Chromium or set VESPERA_BROWSER_PATH."
        : "Microsoft Edge executable not found. Set VESPERA_EDGE_PATH to msedge.exe.",
    );
  }
  return hit;
}

/**
 * Strip Edge's previous-window tab-restore snapshots so interactive Connect launches
 * open only the requested URL instead of restoring stale Playwright or prior Connect tabs.
 * Auth cookies, Local Storage, IndexedDB, and saved credentials are never touched.
 */
export function clearProfileSessionRestore(profileDir: string): void {
  // Out of time: the next browser may be using this profile already.
  if (currentProfileRun()?.expired) return;
  const defaultDir = join(profileDir, "Default");
  if (!existsSync(defaultDir)) return;

  const sessionsDir = join(defaultDir, "Sessions");
  if (existsSync(sessionsDir)) {
    try {
      for (const entry of readdirSync(sessionsDir)) {
        if (entry.startsWith("Session_") || entry.startsWith("Tabs_")) {
          try {
            rmSync(join(sessionsDir, entry), { force: true });
          } catch {
            // Best-effort cleanup for unlocked tab-restore snapshot files.
          }
        }
      }
    } catch {
      // Ignore transient directory-read failures.
    }
  }

  for (const legacyFile of ["Current Session", "Current Tabs", "Last Session", "Last Tabs"]) {
    try {
      rmSync(join(defaultDir, legacyFile), { force: true });
    } catch {
      // Best-effort legacy file cleanup.
    }
  }

  const prefsPath = join(defaultDir, "Preferences");
  if (existsSync(prefsPath)) {
    try {
      const prefs = JSON.parse(readFileSync(prefsPath, "utf8")) as Record<string, unknown>;
      const prevSession = typeof prefs.session === "object" && prefs.session ? (prefs.session as Record<string, unknown>) : {};
      const prevProfile = typeof prefs.profile === "object" && prefs.profile ? (prefs.profile as Record<string, unknown>) : {};
      const prevSignin = typeof prefs.signin === "object" && prefs.signin ? (prefs.signin as Record<string, unknown>) : {};
      const prevSync = typeof prefs.sync === "object" && prefs.sync ? (prefs.sync as Record<string, unknown>) : {};
      prefs.session = { ...prevSession, restore_on_startup: 5 };
      prefs.profile = { ...prevProfile, exit_type: "Normal", exited_cleanly: true };
      prefs.signin = { ...prevSignin, allowed: false, allowed_on_next_startup: false };
      prefs.sync = { ...prevSync, requested: false };
      writeFileSync(prefsPath, JSON.stringify(prefs), "utf8");
    } catch {
      // Preserve Preferences untouched if unreadable or invalid JSON.
    }
  }
}

export function buildNativeEdgeLoginArgs(profileDir: string, urls: string[]): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-features=msImplicitSignIn,msAutoSignIn",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    "--no-restore-last-session",
    ...CACHE_SIZE_ARGS,
    "--new-window",
    // Everything after this is an address, never a switch.
    "--",
    ...urls,
  ];
}

export function buildLinuxBrowserConnectArgs(profileDir: string, urls: string[]): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-blink-features=AutomationControlled",
    "--lang=en-US",
    "--window-size=1360,900",
    "--window-position=0,0",
    "--start-maximized",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-session-crashed-bubble",
    "--hide-crash-restore-bubble",
    "--no-restore-last-session",
    ...CACHE_SIZE_ARGS,
    // A server never needs these downloads, and they take gigabytes of the profile.
    "--disable-component-update",
    "--disable-features=OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModel,OptimizationHints",
    "--new-window",
    "--",
    ...urls,
  ];
}

/** How long closing the browser may take before its processes are ended. */
const CLOSE_LIMIT_MS = 20_000;

/**
 * Makes `close` of a launched browser end in any case, and lets the profile's time limit reach it.
 */
function limitBrowserClose(ctx: BrowserContext, profileDir: string, afterClose: () => void): void {
  const close = ctx.close.bind(ctx);
  const run = currentProfileRun();
  const closer = async () => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const closed = await Promise.race([
        close().then(() => true),
        new Promise<boolean>(resolveClose => {
          timer = setTimeout(() => resolveClose(false), CLOSE_LIMIT_MS);
        }),
      ]);
      if (!closed) await killProfileBrowser(profileDir);
    } finally {
      clearTimeout(timer);
      run?.closers.delete(closer);
      afterClose();
    }
  };
  ctx.close = closer;
  run?.closers.add(closer);
}

export async function launchChannelEdge(
  profileDir: string,
  headless: boolean,
): Promise<BrowserContext> {
  if (currentProfileRun()?.expired) throw new ProfileTimeoutError();
  mkdirSync(profileDir, { recursive: true });
  const ready = async (ctx: BrowserContext, afterClose: () => void = () => {}) => {
    limitBrowserClose(ctx, profileDir, afterClose);
    // The time can run out while the browser is starting.
    if (currentProfileRun()?.expired) {
      await ctx.close();
      throw new ProfileTimeoutError();
    }
    return ctx;
  };

  if (process.platform === "win32") {
    return ready(await chromium.launchPersistentContext(profileDir, {
      channel: "msedge",
      headless,
      viewport: { width: 1360, height: 900 },
      args: [
        "--disable-extensions",
        "--disable-sync",
        "--disable-features=msImplicitSignIn,msAutoSignIn",
        "--mute-audio",
        ...CACHE_SIZE_ARGS,
      ],
    }));
  }

  for (const lockFile of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try {
      rmSync(join(profileDir, lockFile), { force: true });
    } catch {
      // Clear stale POSIX Chromium locks left by recreated containers or crashed processes.
    }
  }

  let virtualDisplay: VirtualDisplay | undefined;
  if (process.platform === "linux" && !headless && !process.env.DISPLAY && existsSync("/usr/bin/Xvfb")) {
    virtualDisplay = await startVirtualDisplay();
  }

  const effectiveHeadless = process.platform === "linux" && !process.env.DISPLAY && !virtualDisplay ? true : headless;
  let linuxExecutablePath: string | undefined;
  if (process.platform === "linux") {
    try {
      linuxExecutablePath = findSystemEdgeExecutable();
    } catch {
      linuxExecutablePath = process.env.VESPERA_BROWSER_PATH?.trim() || undefined;
    }
  }
  try {
    const ctx = await chromium.launchPersistentContext(profileDir, {
      ...(linuxExecutablePath ? { executablePath: linuxExecutablePath } : {}),
      ...(virtualDisplay ? { env: { ...process.env, DISPLAY: virtualDisplay.display } } : {}),
      headless: effectiveHeadless,
      viewport: { width: 1360, height: 900 },
      ...(effectiveHeadless ? { userAgent: await headlessUserAgent(linuxExecutablePath) } : {}),
      locale: "en-US",
      timezoneId: process.env.TZ?.trim() || "UTC",
      ignoreDefaultArgs: ["--enable-automation"],
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--disable-extensions",
        "--disable-sync",
        "--mute-audio",
        ...CACHE_SIZE_ARGS,
      ],
    });
    // A browser that ends by itself must not leave its screen behind.
    if (virtualDisplay) ctx.once("close", () => virtualDisplay?.stop());
    await ready(ctx, () => virtualDisplay?.stop());
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    return ctx;
  } catch (err) {
    virtualDisplay?.stop();
    throw err;
  }
}

async function waitForPlatformHydration(page: Page, platform: string): Promise<void> {
  const selectorMap: Record<string, string> = {
    youtube: "ytcp-entity-page, #create-icon, ytcp-home-page, input[type='email'], form",
    tiktok: "input[type='file'], [data-e2e], main, form",
    instagram: "svg[aria-label='New post'], main, form, input[name='username']",
    x: "[data-testid='primaryColumn'], [data-testid='SideNav_NewTweet_Button'], textarea[aria-label*='happening' i], input[autocomplete='username'], main",
    facebook: "[role='main'], [aria-label='Facebook'], input[name='email']",
    reddit: "shreddit-app, main, input[name='username'], [name='title']",
    threads: "main, [role='main'], input, form",
  };
  const sel = selectorMap[platform] ?? "main, form, body";
  await page.locator(sel).first().waitFor({ state: "attached", timeout: 12_000 }).catch(() => {});
  await page.waitForFunction(() => (document.body?.innerText ?? "").trim().length > 25, undefined, { timeout: 8_000 }).catch(() => {});
  await page.waitForTimeout(1200);
}

/** Studio sometimes shows a welcome page first. */
async function skipYouTubeInterstitial(page: Page): Promise<void> {
  const skipBtn = page.getByText(/skip to youtube studio/i).first();
  if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await skipBtn.click().catch(() => {});
    await waitForPlatformHydration(page, "youtube");
  }
}

export interface InspectPlatformOptions {
  expectedChannelName?: string;
  expectedChannelId?: string;
  allowYouTubeAutoSwitch?: boolean;
  fetchImpl?: typeof fetch;
}

export async function switchYouTubeBrandAccount(
  page: Page,
  options: {
    expectedHandle: string;
    expectedChannelName?: string;
    expectedChannelId?: string;
    targetStudioUrl?: string;
  },
): Promise<{ switched: boolean; reason?: string }> {
  await page.goto("https://www.youtube.com/channel_switcher", {
    waitUntil: "domcontentloaded",
    timeout: 45_000,
  });
  await page
    .locator("ytd-account-item-renderer, ytd-channel-switcher-page-renderer, tp-yt-paper-item, a[href*='/channel/']")
    .first()
    .waitFor({ state: "attached", timeout: 12_000 })
    .catch(() => {});
  await page.waitForTimeout(2000);

  const switcherUrl = page.url().toLowerCase();
  if (switcherUrl.includes("accounts.google.com") || switcherUrl.includes("accountchooser")) {
    return { switched: false, reason: "Redirected to Google sign-in while opening YouTube channel switcher." };
  }

  const normalizedExpectedHandle = normalizeHandle(options.expectedHandle);
  const normalizedExpectedName = normalizeHandle(options.expectedChannelName);

  const matchedText = await page.evaluate(
    ({ expectedId, expectedHandleNorm, expectedNameNorm }) => {
      for (const old of Array.from(document.querySelectorAll("[data-vespera-channel-target]"))) {
        old.removeAttribute("data-vespera-channel-target");
      }
      const norm = (s: string) => s.trim().replace(/^@+/, "").toLowerCase();
      const candidates = Array.from(
        document.querySelectorAll(
          "ytd-account-item-renderer, tp-yt-paper-item, a.yt-simple-endpoint, ytd-compact-link-renderer, [role='button'], [role='menuitem'], a[href*='/channel/']",
        ),
      );
      let bestEl: Element | null = null;
      let bestScore = 0;
      let bestLabel = "";

      for (const el of candidates) {
        const html = (el as HTMLElement).outerHTML ?? "";
        const text = ((el as HTMLElement).innerText || el.textContent || "").trim();
        if (!text || text.length > 350) continue;
        const lowerText = text.toLowerCase();
        const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        let score = 0;

        if (expectedId && (html.includes(expectedId) || text.includes(expectedId))) {
          score = Math.max(score, 100);
        }
        if (expectedHandleNorm) {
          const handleToken = `@${expectedHandleNorm}`;
          if (lowerText.includes(handleToken)) {
            score = Math.max(score, 95);
          } else if (lines.some(l => norm(l) === expectedHandleNorm)) {
            score = Math.max(score, 90);
          }
        }
        if (expectedNameNorm && lines.some(l => norm(l) === expectedNameNorm)) {
          score = Math.max(score, 85);
        }

        if (score > 0 && el.tagName.toLowerCase() === "ytd-account-item-renderer") {
          score += 5;
        }
        if (score > bestScore) {
          bestScore = score;
          bestEl = el;
          bestLabel = lines.slice(0, 2).join(" / ");
        }
      }

      if (!bestEl) return null;
      bestEl.setAttribute("data-vespera-channel-target", "1");
      bestEl.scrollIntoView({ block: "center" });
      return bestLabel;
    },
    {
      expectedId: options.expectedChannelId ?? "",
      expectedHandleNorm: normalizedExpectedHandle,
      expectedNameNorm: normalizedExpectedName,
    },
  ).catch(() => null);

  if (!matchedText) {
    return {
      switched: false,
      reason: `Could not find '${options.expectedChannelName ?? options.expectedHandle}' (${options.expectedHandle}) in YouTube channel switcher.`,
    };
  }

  const target = page.locator('[data-vespera-channel-target="1"]').first();
  await target.click({ timeout: 10_000 });
  await page.waitForLoadState("domcontentloaded", { timeout: 20_000 }).catch(() => {});
  await page.waitForTimeout(3000);

  const destination =
    options.targetStudioUrl
    ?? (options.expectedChannelId
      ? `https://studio.youtube.com/channel/${options.expectedChannelId}`
      : "https://studio.youtube.com/");
  await page.goto(destination, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await waitForPlatformHydration(page, "youtube");
  await skipYouTubeInterstitial(page);

  return { switched: true, reason: `Switched Brand Account via channel_switcher (${matchedText}).` };
}

async function inspectPlatformPage(
  page: Page,
  platform: string,
  expectedHandle: string,
  targetUrl: string,
  evidenceDir: string,
  channelId: string,
  options: InspectPlatformOptions = {},
): Promise<SessionCheckResult> {
  const checkedAt = new Date().toISOString();
  let loadError: string | undefined;
  const open = async () => {
    loadError = undefined;
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((error: unknown) => {
      const message = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
      // A redirect by the page's own script cancels the first navigation. The page that follows counts.
      if (!/interrupted by another navigation|ERR_ABORTED/i.test(message)) loadError = message.slice(0, 160);
    });
    await waitForPlatformHydration(page, platform);
    if (platform === "youtube") await skipYouTubeInterstitial(page);
  };
  await open();

  let url = page.url();
  let bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
  // A few characters are not an outage: a stale session can draw that. Nothing at all is one.
  const isOutage = () =>
    Boolean(loadError)
    || /^(chrome-error:|about:blank)/i.test(url)
    || !bodyText.trim()
    || (isPageUnavailable(url, bodyText) && !isBlankDomSnapshot(bodyText));
  const unavailable = (): { status: SessionState; reason?: string } => ({
    status: "unknown",
    reason: `${platform} did not load${loadError ? ` (${loadError})` : ""}, so the sign-in could not be checked.`,
  });
  if (isOutage()) {
    await open();
    url = page.url();
    bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
  }

  if (platform === "youtube" && detectYouTubeStudioBrokenState(bodyText)) {
    const retryBtn = page.getByRole("button", { name: /^retry$/i }).first();
    if (await retryBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await retryBtn.click().catch(() => {});
    } else {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 35_000 }).catch(() => {});
    }
    await waitForPlatformHydration(page, "youtube");
    url = page.url();
    bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
  }

  let detection = detectAuthOrChallengeSnapshot(url, bodyText, platform);
  if (detection.status === "signed_in" && isBlankDomSnapshot(bodyText)) {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 35_000 }).catch(() => {});
    await waitForPlatformHydration(page, platform);
    url = page.url();
    bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
    detection = detectAuthOrChallengeSnapshot(url, bodyText, platform);
  }

  // Neither signed in nor signed out: nothing is known.
  if (isOutage()) detection = unavailable();

  if (detection.status === "signed_in" && isBlankDomSnapshot(bodyText)) {
    detection = {
      status: "challenge",
      reason: `${platform} rendered a blank page for ${expectedHandle} (stale session or browser cache). Open Live Browser to refresh or sign in again.`,
    };
  }

  if (platform === "youtube" && detection.status === "signed_in" && detectYouTubeStudioBrokenState(bodyText)) {
    detection = {
      status: "logged_out",
      reason: "YouTube Studio returned 'Oops, something went wrong' after reload (stale session cookies). Click Connect to sign in once in Live Browser.",
    };
  }

  let observedHandle: string | undefined;
  let observedChannelId: string | undefined;

  if (detection.status === "signed_in" && platform === "youtube") {
    const expectedChannelId =
      options.expectedChannelId
      ?? (await resolveYouTubeChannelIdFromHandle(expectedHandle, options.fetchImpl));

    const readYouTubeIdentity = async () => {
      const curUrl = page.url();
      const curBody = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
      const chanId = extractYouTubeChannelIdFromUrl(curUrl);
      const ytTitle = await page
        .locator("#entity-name, .entity-name, ytcp-navigation-drawer #channel-title")
        .first()
        .innerText()
        .catch(() => "");
      const sidebarMatch = /\bYour channel\s*\n\s*([^\n]{2,60})/i.exec(curBody);
      const handleRegex = new RegExp(`(?:@)?${escapeRegExp(normalizeHandle(expectedHandle))}\\b`, "i");
      const titleLine = ytTitle.trim().split(/\r?\n/)[0]?.trim() || sidebarMatch?.[1]?.trim();
      const obsHandle = titleLine || (handleRegex.test(curBody) || handleRegex.test(curUrl) ? expectedHandle : undefined);
      return { curUrl, curBody, chanId, obsHandle };
    };

    let ytState = await readYouTubeIdentity();
    url = ytState.curUrl;
    bodyText = ytState.curBody;
    observedChannelId = ytState.chanId;
    observedHandle = ytState.obsHandle;

    let idCheck = verifyYouTubeChannelIdentity({
      expectedHandle,
      expectedChannelName: options.expectedChannelName,
      expectedChannelId,
      observedHandle,
      observedChannelId,
    });

    if (!idCheck.ok && (options.allowYouTubeAutoSwitch ?? true)) {
      console.warn(
        `[auth] YouTube channel mismatch for ${channelId}: ${idCheck.reason ?? "unknown"}; trying Brand Account switcher...`,
      );
      const sw = await switchYouTubeBrandAccount(page, {
        expectedHandle,
        expectedChannelName: options.expectedChannelName,
        expectedChannelId,
        targetStudioUrl: expectedChannelId ? `https://studio.youtube.com/channel/${expectedChannelId}` : targetUrl,
      }).catch((error: unknown) => ({
        switched: false,
        reason: (error instanceof Error ? error.message : String(error)).split("\n")[0],
      }));
      ytState = await readYouTubeIdentity();
      url = ytState.curUrl;
      bodyText = ytState.curBody;
      observedChannelId = ytState.chanId;
      observedHandle = ytState.obsHandle;

      loadError = undefined;
      detection = isOutage() ? unavailable() : detectAuthOrChallengeSnapshot(url, bodyText, "youtube");
      if (detection.status === "signed_in" && detectYouTubeStudioBrokenState(bodyText)) {
        detection = {
          status: "logged_out",
          reason: "YouTube Studio returned 'Oops, something went wrong' after switching channel.",
        };
      }
      if (detection.status === "signed_in") {
        idCheck = verifyYouTubeChannelIdentity({
          expectedHandle,
          expectedChannelName: options.expectedChannelName,
          expectedChannelId,
          observedHandle,
          observedChannelId,
        });
        if (!idCheck.ok) {
          detection = {
            status: "wrong_account",
            reason: sw.switched ? idCheck.reason : `${idCheck.reason} ${sw.reason ?? ""}`.trim(),
          };
        }
      }
    } else if (!idCheck.ok) {
      detection = { status: "wrong_account", reason: idCheck.reason };
    }
  } else if (detection.status === "signed_in") {
    const regex = new RegExp(`(?:@|u/)?${escapeRegExp(normalizeHandle(expectedHandle).replace(/^u\//, ""))}\\b`, "i");
    const match = regex.exec(bodyText) ?? regex.exec(url);
    if (match) {
      observedHandle = expectedHandle;
    }

    let profileObserved: string | undefined;
    if (platform === "reddit") {
      const redditBadge = await page
        .locator('[data-testid="user-drawer-button"], #USER_DROPDOWN_ID, header a[href^="/user/"]')
        .first()
        .innerText()
        .catch(() => "");
      const m = /\bu\/([A-Za-z0-9_-]{2,30})\b/.exec(redditBadge);
      if (m) profileObserved = `u/${m[1]}`;
    } else if (platform === "x") {
      const xSwitcher = await page
        .locator('[data-testid="SideNav_AccountSwitcher_Button"]')
        .first()
        .innerText()
        .catch(() => "");
      const m = /@[A-Za-z0-9_]{1,30}/.exec(xSwitcher);
      if (m) profileObserved = m[0];
      if (!profileObserved) {
        const hasXLandmark = await page
          .locator(
            '[data-testid="SideNav_AccountSwitcher_Button"], [data-testid="tweetTextarea_0"], [data-testid="AppTabBar_Home_Link"], [data-testid="SideNav_NewTweet_Button"], textarea[aria-label*="happening" i], a[href="/compose/post"]',
          )
          .first()
          .isVisible()
          .catch(() => false);
        if (!hasXLandmark && !observedHandle) {
          detection = {
            status: "challenge",
            reason: `X home UI did not render for ${expectedHandle} (blank or blocked shell). Open Live Browser to verify.`,
          };
        }
      }
    } else if (platform === "tiktok") {
      const ttHref = await page
        .locator('a[data-e2e="profile-icon"], [data-e2e="nav-profile"] a[href*="/@"], header a[href^="/@"]')
        .first()
        .getAttribute("href")
        .catch(() => "");
      const m = /@([A-Za-z0-9._-]{2,40})/.exec(ttHref ?? "");
      if (m) profileObserved = `@${m[1]}`;
    }

    if (profileObserved) {
      observedHandle = profileObserved;
      const nonYtCheck = verifyNonYouTubeHandleIfObserved(expectedHandle, profileObserved, platform);
      if (!nonYtCheck.ok) {
        detection = { status: "wrong_account", reason: nonYtCheck.reason };
      }
    } else if (!observedHandle) {
      const redditHandle = /\bu\/([A-Za-z0-9_-]{2,30})\b/.exec(bodyText);
      const anyHandle = /@[A-Za-z0-9._-]{2,40}/.exec(bodyText);
      if (platform === "reddit" && redditHandle) observedHandle = `u/${redditHandle[1]}`;
      else if (anyHandle) observedHandle = anyHandle[0];
    }
  }

  mkdirSync(evidenceDir, { recursive: true });
  const shotName = `${channelId}-${platform}-check-${Date.now()}.png`;
  const shotPath = join(evidenceDir, shotName);
  await page.screenshot({ path: shotPath }).catch(() => {});
  pruneOldEvidence(evidenceDir);

  return {
    channelId,
    platform,
    status: detection.status,
    expectedHandle,
    observedHandle,
    observedChannelId,
    checkedAt,
    url,
    screenshotFile: shotName,
    note: detection.reason,
  };
}

export async function applyStorageStateToProfile(
  profileDir: string,
  state: { cookies?: Array<Record<string, unknown>> },
): Promise<{ appliedCookies: number; domains: string[] }> {
  const rawCookies = Array.isArray(state.cookies) ? state.cookies : [];
  type PlaywrightCookie = Parameters<BrowserContext["addCookies"]>[0][number];
  const normalized: PlaywrightCookie[] = [];

  for (const item of rawCookies) {
    if (!item || typeof item !== "object") continue;
    const name = typeof item.name === "string" ? item.name : "";
    const value = typeof item.value === "string" ? item.value : "";
    const domain = typeof item.domain === "string" ? item.domain : "";
    if (!name || !domain) continue;
    const path = typeof item.path === "string" && item.path ? item.path : "/";
    const rawExpires = typeof item.expires === "number" && Number.isFinite(item.expires) ? item.expires : undefined;
    const sameSiteRaw = item.sameSite;
    const sameSite =
      sameSiteRaw === "Strict" || sameSiteRaw === "Lax" || sameSiteRaw === "None" ? sameSiteRaw : undefined;

    normalized.push({
      name,
      value,
      domain,
      path,
      ...(rawExpires !== undefined && rawExpires > 0 ? { expires: rawExpires } : {}),
      ...(typeof item.httpOnly === "boolean" ? { httpOnly: item.httpOnly } : {}),
      ...(typeof item.secure === "boolean" ? { secure: item.secure } : {}),
      ...(sameSite ? { sameSite } : {}),
    });
  }

  mkdirSync(profileDir, { recursive: true });
  await withChannelProfileLock(profileDir, async () => {
    const ctx = await launchChannelEdge(profileDir, true);
    try {
      if (normalized.length > 0) {
        await ctx.addCookies(normalized);
      }
    } finally {
      await ctx.close();
      clearProfileSessionRestore(profileDir);
    }
  });

  const domains = Array.from(new Set(normalized.map(c => (c.domain ?? "").replace(/^\./, "")).filter(Boolean))).sort();
  return { appliedCookies: normalized.length, domains };
}

/** What one upload has done so far. */
interface PublishRun {
  /**
   * Set right before the click that publishes. From then on nobody can rule out that the post is public.
   * Only a platform that shows for certain that the click sent nothing may take it back.
   */
  sent: boolean;
}

/** The last click of every platform. Use it for the button that makes the post public, and only there. */
async function clickToPublish(button: Locator, run: PublishRun): Promise<void> {
  // A button that is covered, gone or disabled fails here, while nothing has gone out, so a retry stays
  // possible. The mouse only moves there. A trial click would not do: it presses the button for real and
  // only hides that from the page.
  const deadline = Date.now() + 30_000;
  while (await button.isDisabled()) {
    if (Date.now() >= deadline) throw new Error("Timed out: the button that publishes the post is still disabled.");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  await button.hover();
  // After the time limit the result of this run is reported already. It must not publish then.
  if (currentProfileRun()?.expired) throw new ProfileTimeoutError();
  run.sent = true;
  await button.click();
}

const lastTrim = new Map<string, number>();

/** Run it while holding the profile and after its browser has closed. */
async function trimOncePerDay(profileDir: string): Promise<void> {
  if (Date.now() - (lastTrim.get(profileDir) ?? 0) < 86_400_000) return;
  lastTrim.set(profileDir, Date.now());
  // Tidying up must never break a session check.
  await trimProfileCaches(profileDir).catch(() => {});
}

/** A sign of success wins. Without one, a challenge or suspension on the page is named as the problem. */
function withChallengeCheck(
  platform: string,
  judge: (state: PostPageState) => PostVerdict,
): (state: PostPageState) => PostVerdict {
  return state => {
    const verdict = judge(state);
    if (verdict.kind === "posted") return verdict;
    const gate = detectAuthOrChallengeSnapshot(state.url, state.bodyText.slice(0, 8000), platform);
    return gate.status === "challenge" ? { kind: "problem", reason: gate.reason ?? `${platform} verification challenge` } : verdict;
  };
}

/** Whether what Studio shows is this date. It writes "Dec 29, 2026" or "29 Dec 2026". */
function showsDate(shown: string, { monthName, day, year }: { monthName: string; day: number; year: number }): boolean {
  const month = `\\b${monthName}[a-z]*\\.?`;
  return new RegExp(`(?:${month} 0?${day}\\b|\\b0?${day} ${month}),? ?${year}\\b`, "i").test(shown.replace(/\s+/g, " "));
}

/**
 * Fills Studio's date and time for a scheduled video and reads both back. A field that is hidden or keeps
 * its old value would publish at the wrong time, so then this says what went wrong.
 */
export async function setYouTubeSchedule(
  page: Page,
  date: { monthName: string; day: number; year: number },
  time12h: string,
  waitMs = 5_000,
): Promise<string | undefined> {
  const dateInput = page.locator('ytcp-date-picker input, input[aria-label*="date" i], #datepicker-trigger input').first();
  const appears = (field: Locator) =>
    field.waitFor({ state: "visible", timeout: waitMs }).then(() => true).catch(() => false);
  if (!(await dateInput.isVisible().catch(() => false))) {
    // The date field only shows after a click on its dropdown.
    await page.locator("#datepicker-trigger").first().click({ timeout: waitMs }).catch(() => {});
  }
  if (!(await appears(dateInput))) return "The date field for scheduling did not appear.";
  await dateInput.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText(`${date.monthName} ${date.day}, ${date.year}`);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  const trigger = await page.locator("#datepicker-trigger").first().innerText({ timeout: waitMs }).catch(() => "");
  const shownDate = /\d{4}/.test(trigger) ? trigger : await dateInput.inputValue({ timeout: 2_000 }).catch(() => "");
  if (!showsDate(shownDate, date)) return "Studio did not take the date for scheduling.";

  const timeInput = page.locator('input[aria-label*="time" i], #time-of-day-container input').first();
  if (!(await appears(timeInput))) return "The time field for scheduling did not appear.";
  await timeInput.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText(time12h);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  const shownTime = (await timeInput.inputValue({ timeout: 2_000 }).catch(() => "")).replace(/\s+/g, "").toUpperCase();
  const [, hour, minute, half] = /^(\d{1,2}):(\d{2}) (AM|PM)$/.exec(time12h) ?? [];
  const wanted = [
    time12h.replace(" ", ""),
    `${String((Number(hour) % 12) + (half === "PM" ? 12 : 0)).padStart(2, "0")}:${minute}`,
  ];
  return wanted.includes(shownTime.replace(/^0(?=\d:\d{2}[AP])/, "")) ? undefined : "Studio did not take the time for scheduling.";
}

export class EdgeStudioAdapter implements PublishAdapter {
  readonly kind = "edge_studio" as const;

  constructor(
    private readonly evidenceDir: string,
    private readonly resolvePlatformDef: (id: string) => PlatformDefinition | undefined,
    /** How often the page is looked at after the last click. Only tests make it shorter. */
    private readonly pollMs = 1_000,
  ) {
    mkdirSync(evidenceDir, { recursive: true });
  }

  resolveConnectionUrls(connection: ChannelConnection): { loginUrl: string; composeUrl: string; analyticsUrl?: string } {
    const def = this.resolvePlatformDef(connection.platform);
    const ytChannelId =
      connection.platform === "youtube"
      && typeof connection.metadata?.youtubeChannelId === "string"
      && /^UC[A-Za-z0-9_-]{18,}$/.test(connection.metadata.youtubeChannelId)
        ? connection.metadata.youtubeChannelId
        : undefined;
    const ytStudioUrl = ytChannelId ? `https://studio.youtube.com/channel/${ytChannelId}` : undefined;
    const loginUrl = connection.customLoginUrl ?? ytStudioUrl ?? def?.loginUrl ?? "https://www.google.com/";
    const composeUrl = connection.customComposeUrl ?? ytStudioUrl ?? def?.composeUrl ?? loginUrl;
    const analyticsUrl = connection.customAnalyticsUrl ?? ytStudioUrl ?? def?.analyticsUrl ?? loginUrl;
    return { loginUrl, composeUrl, analyticsUrl };
  }

  async openPlatformConnect(
    channel: ChannelConfig,
    url: string,
    options: { waitForClose?: boolean } = {},
  ): Promise<{ launchedAt: string; url: string; pid?: number }> {
    const address = assertWebAddress(url);
    mkdirSync(channel.profileDir, { recursive: true });
    // Two browsers on one profile can damage the saved sign-in.
    if (isChannelProfileLocked(channel.profileDir)) {
      throw new ProfileLockedError(`'${channel.name}' is busy with a post or a check right now. Try again in a moment.`);
    }
    if (!(await isProfileInUseByEdge(channel.profileDir))) {
      clearProfileSessionRestore(channel.profileDir);
    }
    const exe = findSystemEdgeExecutable();
    const args = process.platform === "win32"
      ? buildNativeEdgeLoginArgs(channel.profileDir, [address])
      : buildLinuxBrowserConnectArgs(channel.profileDir, [address]);
    const launchedAt = new Date().toISOString();

    if (options.waitForClose) {
      const release = holdChannelProfileLock(channel.profileDir);
      if (!release) {
        throw new ProfileLockedError(`'${channel.name}' is busy with a post or a check right now. Try again in a moment.`);
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(exe, args, { stdio: "ignore" });
          child.once("error", reject);
          child.once("exit", () => resolve());
        });
      } finally {
        release();
      }
      return { launchedAt, url };
    }

    if (process.platform === "win32") {
      // Delegate interactive launches through Explorer's Windows Shell COM object so Edge always opens
      // on the user's real WinSta0\Default desktop even when Vespera runs inside a background daemon.
      const argLine = args.map(a => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        "$shell = New-Object -ComObject Shell.Application",
        "$windows = $shell.Windows()",
        "$loc = 0; $root = 0; $hwnd = 0",
        "$desktop = $windows.FindWindowSW([ref]$loc, [ref]$root, 8, [ref]$hwnd, 1)",
        "if ($null -eq $desktop -or $hwnd -eq 0) { throw 'Interactive Explorer desktop unavailable.' }",
        "$desktop.Document.Application.ShellExecute($env:VESPERA_LAUNCH_EXE, $env:VESPERA_LAUNCH_ARG_LINE, $env:VESPERA_LAUNCH_CWD, 'open', 1)",
        "Write-Output 'DelegatedToWindowsShell'",
      ].join("; ");
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          windowsHide: true,
          timeout: 15_000,
          env: {
            ...process.env,
            VESPERA_LAUNCH_EXE: exe,
            VESPERA_LAUNCH_ARG_LINE: argLine,
            VESPERA_LAUNCH_CWD: channel.profileDir,
          },
        },
      );
      return { launchedAt, url };
    }

    const child = spawn(exe, args, { detached: true, stdio: "ignore" });
    child.unref();
    return { launchedAt, url, pid: child.pid };
  }

  async checkSessions(
    channel: ChannelConfig,
    options: { platform?: string; headless?: boolean } = {},
  ): Promise<SessionCheckResult[]> {
    const targets = channel.connections.filter(c =>
      options.platform ? c.platform === options.platform : c.enabled,
    );
    if (targets.length === 0) return [];

    if (await isProfileInUseByEdge(channel.profileDir)) {
      throw new ProfileLockedError(
        `Close the open Edge window for '${channel.name}' first so Vespera can inspect the saved session.`,
      );
    }

    return await withChannelProfileLock(channel.profileDir, async () => {
      const results: SessionCheckResult[] = [];
      const requestedHeadless = options.headless ?? true;
      const canRunOnLinuxDisplay =
        process.platform !== "linux" || Boolean(process.env.DISPLAY) || existsSync("/usr/bin/Xvfb");
      const needsWindow = (conn: ChannelConnection) => conn.platform === "youtube" || conn.platform === "x";
      const ordered = [...targets.filter(c => !needsWindow(c)), ...targets.filter(needsWindow)];
      // One browser for all of them. YouTube and X are checked with full Chromium and a window (Xvfb) when
      // available, so that binary, user agent and hydration match the Live Browser. The others then are too.
      const headless = !ordered.some(needsWindow)
        ? requestedHeadless
        : options.headless === false || canRunOnLinuxDisplay ? false : requestedHeadless;

      const ctx = await launchChannelEdge(channel.profileDir, headless);
      try {
        const page = ctx.pages()[0] ?? await ctx.newPage();
        for (const conn of ordered) {
          const { loginUrl } = this.resolveConnectionUrls(conn);
          const expectedChannelId =
            conn.platform === "youtube" && typeof conn.metadata?.youtubeChannelId === "string"
              ? conn.metadata.youtubeChannelId
              : undefined;
          results.push(
            await inspectPlatformPage(page, conn.platform, conn.handle, loginUrl, this.evidenceDir, channel.id, {
              expectedChannelName: channel.name,
              expectedChannelId,
              allowYouTubeAutoSwitch: conn.platform === "youtube",
            }),
          );
        }
      } finally {
        await ctx.close();
        clearProfileSessionRestore(channel.profileDir);
      }
      await trimOncePerDay(channel.profileDir);
      return results;
    });
  }

  async execute(
    job: PublishJob,
    channel: ChannelConfig,
    connection: ChannelConnection,
    options: AdapterExecutionOptions = {},
  ): Promise<ExecutionResult> {
    if (!connection.enabled) {
      return { status: "failed", message: `Connection '${job.platform}' is disabled on '${channel.id}'.` };
    }

    if (!options.dryRun) {
      const preTiming = decidePublishTiming(job);
      if (preTiming.mode === "too_early") {
        return { status: "queued", message: preTiming.reason ?? "Scheduled slot is in the future." };
      }
      if (preTiming.mode === "past_slot_blocked") {
        return { status: "needs_human_action", message: preTiming.reason ?? "Past slot requires approval or reschedule." };
      }
    }

    const { loginUrl, composeUrl } = this.resolveConnectionUrls(connection);
    const canRunOnLinuxDisplay =
      process.platform !== "linux" || Boolean(process.env.DISPLAY) || existsSync("/usr/bin/Xvfb");
    const needsDisplay = job.platform === "youtube" || job.platform === "x";
    const headless = options.headless ?? (needsDisplay && canRunOnLinuxDisplay ? false : true);
    const run: PublishRun = { sent: false };
    return await withChannelProfileLock(channel.profileDir, async (): Promise<ExecutionResult> => {
      const stopped = options.dryRun ? undefined : options.stopBeforeStart?.();
      if (stopped) return stopped;
      let ctx: BrowserContext;
      try {
        ctx = await launchChannelEdge(channel.profileDir, headless);
      } catch (error) {
        if (options.dryRun) throw error;
        // Nothing has gone out yet, so this is an ordinary failure.
        return { status: "failed", message: `The browser did not start: ${error instanceof Error ? error.message : String(error)}` };
      }

      try {
        const page = ctx.pages()[0] ?? await ctx.newPage();
        const expectedYouTubeId =
          job.platform === "youtube" && typeof connection.metadata?.youtubeChannelId === "string"
            ? connection.metadata.youtubeChannelId
            : undefined;
        const check = await inspectPlatformPage(
          page,
          job.platform,
          connection.handle,
          options.dryRun ? loginUrl : composeUrl,
          this.evidenceDir,
          channel.id,
          {
            expectedChannelName: channel.name,
            expectedChannelId: expectedYouTubeId,
            allowYouTubeAutoSwitch: true,
          },
        );

        if (check.status === "wrong_account") {
          return {
            status: "needs_human_action",
            wrongAccount: true,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: check.screenshotFile,
            message:
              check.note
              ?? `Wrong ${job.platform} channel active ('${check.observedHandle ?? check.observedChannelId ?? "unknown"}') instead of '${connection.handle}'.`,
          };
        }
        if (check.status === "logged_out") {
          return {
            status: "needs_login",
            screenshotFile: check.screenshotFile,
            message: check.note ?? `${job.platform} is logged out in profile '${channel.id}'. Use Connect to sign in.`,
          };
        }
        if (check.status === "challenge") {
          return {
            status: "needs_human_action",
            screenshotFile: check.screenshotFile,
            message: check.note ?? `${job.platform} presented a verification challenge.`,
          };
        }
        if (check.status === "unknown") {
          // "Timed out" lets the automatic retry take it up again.
          return {
            status: "failed",
            screenshotFile: check.screenshotFile,
            message: `Timed out: the ${job.platform} page did not load. Nothing was published.`,
          };
        }

        if (options.dryRun) {
          return {
            status: "queued",
            dryRun: true,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: check.screenshotFile,
            message: `Dry-run passed: ${job.platform} ready for ${channel.id} (${connection.handle}).`,
          };
        }

        if (job.platform === "youtube") await skipYouTubeInterstitial(page);

        const result = await this.runOnPlatform(page, job, channel, run, {
          youTubeChannelId: check.observedChannelId ?? expectedYouTubeId,
          savedRemoteIds: options.savedRemoteIds,
        });
        if (result) {
          // After the last click, a challenge or an alert on the page does not prove that nothing went out.
          return run.sent && !isOut(result) ? maybePublic(result.message, result) : result;
        }

        const shot = await this.saveShot(page, `${channel.id}-${job.platform}-manual`);
        return {
          status: "needs_human_action",
          screenshotFile: shot,
          message: `Opened custom web studio (${composeUrl}); complete automated selector mapping or configure a webhook adapter for '${job.platform}'.`,
        };
      } catch (error) {
        const shotName = `${channel.id}-${job.platform}-err-${Date.now()}.png`;
        await (ctx.pages()[0]?.screenshot({ path: join(this.evidenceDir, shotName) }).catch(() => {}));
        const message = currentProfileRun()?.expired
          ? new ProfileTimeoutError().message
          : error instanceof Error ? error.message : String(error);
        return run.sent
          ? maybePublic(message, { screenshotFile: shotName })
          : { status: "failed", screenshotFile: shotName, message };
      } finally {
        await ctx.close();
        clearProfileSessionRestore(channel.profileDir);
      }
    }, { timeoutMs: PUBLISH_TIME_LIMIT_MS }).catch((error: unknown): ExecutionResult => {
      if (!(error instanceof ProfileTimeoutError)) throw error;
      // After the click it is never tried again by itself.
      return run.sent ? maybePublic(error.message) : { status: "failed", message: `${error.message} Nothing was published.` };
    });
  }

  /** Every method here has to use `clickToPublish` for the button that makes the post public. */
  private async runOnPlatform(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
    { youTubeChannelId, savedRemoteIds }: { youTubeChannelId?: string; savedRemoteIds?: () => string[] },
  ): Promise<ExecutionResult | undefined> {
    if (job.platform === "tiktok") return await this.runTikTokUpload(page, job, channel, run, savedRemoteIds);
    if (job.platform === "youtube") return await this.runYouTubeUpload(page, job, channel, run, youTubeChannelId);
    if (job.platform === "x") return await this.runXPost(page, job, channel, run);
    if (job.platform === "instagram") return await this.runInstagramReel(page, job, channel, run);
    if (job.platform === "facebook") return await this.runFacebookPost(page, job, channel, run);
    if (job.platform === "reddit") return await this.runRedditPost(page, job, channel, run);
    if (job.platform === "threads") return await this.runThreadsPost(page, job, channel, run);
    return undefined;
  }

  async deleteYouTubeVideo(params: {
    channel: ChannelConfig;
    connection: ChannelConnection;
    remoteId: string;
    dryRun?: boolean;
    headless?: boolean;
  }): Promise<RemoteDeleteResult> {
    const { channel, connection } = params;
    const videoId = extractYouTubeVideoId(params.remoteId);
    if (!connection.enabled) {
      return {
        ok: false,
        status: "failed",
        channelId: channel.id,
        platform: "youtube",
        remoteId: params.remoteId,
        message: `Connection 'youtube' is disabled on '${channel.id}'.`,
      };
    }
    if (!videoId) {
      return {
        ok: false,
        status: "failed",
        channelId: channel.id,
        platform: "youtube",
        remoteId: params.remoteId,
        message: `Invalid YouTube video ID or URL: '${params.remoteId}'.`,
      };
    }

    const { loginUrl } = this.resolveConnectionUrls(connection);
    const canRunOnLinuxDisplay =
      process.platform !== "linux" || Boolean(process.env.DISPLAY) || existsSync("/usr/bin/Xvfb");
    const headless = params.headless ?? (canRunOnLinuxDisplay ? false : true);

    return await withChannelProfileLock(channel.profileDir, async (): Promise<RemoteDeleteResult> => {
      const ctx = await launchChannelEdge(channel.profileDir, headless);
      try {
        const page = ctx.pages()[0] ?? await ctx.newPage();
        const expectedYouTubeId =
          typeof connection.metadata?.youtubeChannelId === "string"
            ? connection.metadata.youtubeChannelId
            : undefined;
        const check = await inspectPlatformPage(
          page,
          "youtube",
          connection.handle,
          loginUrl,
          this.evidenceDir,
          channel.id,
          {
            expectedChannelName: channel.name,
            expectedChannelId: expectedYouTubeId,
            allowYouTubeAutoSwitch: true,
          },
        );

        if (check.status === "wrong_account") {
          return {
            ok: false,
            status: "needs_human_action",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            wrongAccount: true,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: check.screenshotFile,
            message:
              check.note
              ?? `Wrong YouTube channel active ('${check.observedHandle ?? check.observedChannelId ?? "unknown"}') instead of '${connection.handle}'.`,
          };
        }
        if (check.status === "logged_out") {
          return {
            ok: false,
            status: "needs_login",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            screenshotFile: check.screenshotFile,
            message: check.note ?? `YouTube is logged out in profile '${channel.id}'. Use Connect to sign in.`,
          };
        }
        if (check.status === "challenge") {
          return {
            ok: false,
            status: "needs_human_action",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            screenshotFile: check.screenshotFile,
            message: check.note ?? "YouTube presented a verification challenge.",
          };
        }
        if (check.status === "unknown") {
          return {
            ok: false,
            status: "failed",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            screenshotFile: check.screenshotFile,
            message: "YouTube Studio did not load. Nothing was deleted.",
          };
        }

        const editUrl = buildYouTubeVideoEditUrl(videoId);
        await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await waitForPlatformHydration(page, "youtube");
        await page.waitForTimeout(1500);

        const ch = await this.checkYouTubeChallenge(page, channel);
        if (ch) {
          return {
            ok: false,
            status: "needs_human_action",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: ch.screenshotFile,
            message: ch.message,
          };
        }

        const bodyText = await page.locator("body").innerText().catch(() => "");
        if (isYouTubeVideoAlreadyMissingSnapshot(page.url(), bodyText, videoId)) {
          const shot = await this.saveShot(page, `${channel.id}-youtube-delete-missing`);
          // Studio can show this by mistake. Only YouTube's own "no such video" settles it.
          if (!(await youTubeOEmbedSaysMissing(videoId))) {
            return {
              ok: false,
              status: "needs_human_action",
              channelId: channel.id,
              platform: "youtube",
              remoteId: videoId,
              observedHandle: check.observedHandle,
              observedChannelId: check.observedChannelId,
              screenshotFile: shot,
              message: `YouTube Studio did not show '${videoId}', but YouTube does not say that it is gone. Check it in Studio.`,
            };
          }
          return {
            ok: true,
            status: "already_missing",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            dryRun: params.dryRun,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: shot,
            message: `YouTube video '${videoId}' is already gone from YouTube.`,
          };
        }

        const optionsBtn = page.locator(YOUTUBE_VIDEO_OPTIONS_BUTTON_SELECTOR).first();
        await optionsBtn.waitFor({ state: "visible", timeout: 15_000 });
        await optionsBtn.click();
        await page.waitForTimeout(600);

        const deleteMenuItem = page.locator(YOUTUBE_DELETE_FOREVER_MENU_ITEM_SELECTOR).first();
        await deleteMenuItem.waitFor({ state: "visible", timeout: 8_000 });

        if (params.dryRun) {
          const shot = await this.saveShot(page, `${channel.id}-youtube-delete-dryrun`);
          await page.keyboard.press("Escape").catch(() => {});
          return {
            ok: true,
            status: "dry_run_ok",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            dryRun: true,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: shot,
            message: `Dry-run passed: verified YouTube channel (${check.observedHandle ?? connection.handle}) and 'Delete forever' menu for ${videoId}.`,
          };
        }

        await deleteMenuItem.click();
        await page.waitForTimeout(700);

        const confirmCheckbox = page.locator(YOUTUBE_DELETE_FOREVER_CONFIRM_CHECKBOX_SELECTOR).first();
        await confirmCheckbox.waitFor({ state: "visible", timeout: 10_000 });
        const alreadyChecked = await confirmCheckbox.evaluate(el =>
          el.hasAttribute("checked") || el.getAttribute("aria-checked") === "true",
        ).catch(() => false);
        if (!alreadyChecked) {
          await confirmCheckbox.click();
          await page.waitForTimeout(400);
        }

        const confirmBtn = page.locator(YOUTUBE_DELETE_FOREVER_CONFIRM_BUTTON_SELECTOR).first();
        await confirmBtn.waitFor({ state: "visible", timeout: 10_000 });
        let enabled = false;
        for (let i = 0; i < 12; i++) {
          const isDis = await confirmBtn.isDisabled().catch(() => false);
          const ariaDis = await confirmBtn.getAttribute("aria-disabled").catch(() => null);
          if (!isDis && ariaDis !== "true") {
            enabled = true;
            break;
          }
          await page.waitForTimeout(250);
        }
        if (!enabled) {
          const shot = await this.saveShot(page, `${channel.id}-youtube-delete-err`);
          return {
            ok: false,
            status: "failed",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: shot,
            message: `YouTube 'Delete forever' confirmation button remained disabled for '${videoId}'.`,
          };
        }

        // The dialog itself talks about deleting for good, so only words that are new count.
        const textBefore = await page.locator("body").innerText().catch(() => undefined);
        await confirmBtn.click();

        let confirmedInStudio = false;
        for (let i = 0; i < 20; i++) {
          await page.waitForTimeout(1000);
          const challengeAfter = await this.checkYouTubeChallenge(page, channel);
          if (challengeAfter) {
            return {
              ok: false,
              status: "needs_human_action",
              channelId: channel.id,
              platform: "youtube",
              remoteId: videoId,
              observedHandle: check.observedHandle,
              observedChannelId: check.observedChannelId,
              screenshotFile: challengeAfter.screenshotFile,
              message: challengeAfter.message,
            };
          }
          const curText = await page.locator("body").innerText().catch(() => "");
          if (isYouTubeDeleteConfirmed(page.url(), curText, textBefore ?? curText)) {
            confirmedInStudio = true;
            break;
          }
        }

        const oembedGone = await youTubeOEmbedSaysMissing(videoId);

        const shot = await this.saveShot(page, `${channel.id}-youtube-delete-done`);
        if (!confirmedInStudio && !oembedGone) {
          return {
            ok: false,
            status: "failed",
            channelId: channel.id,
            platform: "youtube",
            remoteId: videoId,
            observedHandle: check.observedHandle,
            observedChannelId: check.observedChannelId,
            screenshotFile: shot,
            message: `Clicked 'Delete forever' for '${videoId}', but the deletion was not confirmed. Check YouTube.`,
          };
        }

        return {
          ok: true,
          status: "deleted",
          channelId: channel.id,
          platform: "youtube",
          remoteId: videoId,
          observedHandle: check.observedHandle,
          observedChannelId: check.observedChannelId,
          screenshotFile: shot,
          message: `Permanently deleted YouTube video '${videoId}' from ${check.observedHandle ?? connection.handle}.${oembedGone ? " (Verified removed via oEmbed)" : ""}`,
        };
      } catch (error) {
        const shotName = `${channel.id}-youtube-delete-err-${Date.now()}.png`;
        await (ctx.pages()[0]?.screenshot({ path: join(this.evidenceDir, shotName) }).catch(() => {}));
        return {
          ok: false,
          status: "failed",
          channelId: channel.id,
          platform: "youtube",
          remoteId: videoId,
          screenshotFile: shotName,
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        await ctx.close();
        clearProfileSessionRestore(channel.profileDir);
      }
    }).catch((error: unknown): RemoteDeleteResult => {
      if (!(error instanceof ProfileTimeoutError)) throw error;
      return {
        ok: false,
        status: "failed",
        channelId: channel.id,
        platform: "youtube",
        remoteId: videoId,
        message: `${error.message} Check YouTube before trying again.`,
      };
    });
  }

  /** Without a picture the result still counts: a post that is out must not end as an error here. */
  private async saveShot(page: Page, prefix: string): Promise<string | undefined> {
    const name = `${prefix}-${Date.now()}.png`;
    return await page.screenshot({ path: join(this.evidenceDir, name) }).then(
      () => name,
      () => undefined,
    );
  }

  /** For a click that the page never answered with a sign of success. `execute` adds that it may be public. */
  private async unconfirmed(page: Page, prefix: string, verdict: PostVerdict, reason: string): Promise<ExecutionResult> {
    return {
      status: "needs_human_action",
      screenshotFile: await this.saveShot(page, `${prefix}-may-be`),
      message: verdict.kind === "problem" ? `${reason} ${verdict.reason}` : reason,
    };
  }

  private buildPostCopy(job: PublishJob): string {
    const base = job.payload.caption ?? job.payload.postText ?? job.payload.description ?? job.title;
    const tags = job.payload.hashtags?.length ? `\n\n${job.payload.hashtags.join(" ")}` : "";
    return `${base}${tags}`.trim();
  }

  private async runTikTokUpload(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
    savedRemoteIds?: () => string[],
  ): Promise<ExecutionResult> {
    // Listening from the start: the list of posts is the only proof, and TikTok may load it at any time.
    const watch = watchTikTok(page, savedRemoteIds);
    const bodyText = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
    const check = detectAuthOrChallengeSnapshot(page.url(), bodyText, "tiktok");
    if (check.status !== "signed_in") {
      return {
        status: check.status === "challenge" ? "needs_human_action" : "needs_login",
        screenshotFile: await this.saveShot(page, `${channel.id}-tiktok-gate`),
        message: check.reason ?? "TikTok session gate",
      };
    }

    // "A video you were editing wasn't saved" from an earlier try must not take the place of this one.
    await discardUnsavedTikTokDraft(page);
    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.waitFor({ state: "attached", timeout: 25_000 });
    await fileInput.setInputFiles(job.videoPath);

    // Dismiss TikTok Studio first-run Joyride onboarding tooltips if present
    await page.waitForTimeout(1500);
    for (const label of [/got it/i, /skip/i, /close/i]) {
      const dismissBtn = page.getByRole("button", { name: label }).first();
      if (await dismissBtn.isVisible().catch(() => false)) {
        await dismissBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(300);
      }
    }
    await page.evaluate(() => {
      document.getElementById("react-joyride-portal")?.remove();
    }).catch(() => {});

    const captionBox = page.locator('[contenteditable="true"]').first();
    await captionBox.waitFor({ state: "visible", timeout: 35_000 });
    await captionBox.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.insertText(this.buildPostCopy(job));
    await page.keyboard.press("Escape");

    if (job.payload.aiDisclosure) {
      const showMore = page.getByText(/show more/i).first();
      if (await showMore.isVisible().catch(() => false)) {
        await showMore.click().catch(() => {});
      }
      const aiSection = page.locator("div").filter({ hasText: /ai-generated content/i }).last();
      const switchBtn = aiSection.locator('input[type="checkbox"], [role="switch"]').first();
      if (await switchBtn.isVisible().catch(() => false)) {
        const checked = await switchBtn.getAttribute("aria-checked").catch(() => null);
        if (checked !== "true") {
          await switchBtn.click().catch(() => {});
        }
      }
    }

    const timing = decidePublishTiming(job);
    if (timing.mode === "too_early") {
      return { status: "queued", message: timing.reason ?? "Scheduled slot is still in the future." };
    }
    if (timing.mode === "past_slot_blocked") {
      return { status: "needs_human_action", message: timing.reason ?? "Past slot requires approval or reschedule." };
    }

    const submitBtn = page.getByRole("button", { name: /^post$/i }).last();
    await submitBtn.waitFor({ state: "visible", timeout: 45_000 });

    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const midText = (await page.locator("body").innerText().catch(() => "")).slice(0, 6000);
      const midGate = detectAuthOrChallengeSnapshot(page.url(), midText, "tiktok");
      if (midGate.status === "challenge") {
        return {
          status: "needs_human_action",
          screenshotFile: await this.saveShot(page, `${channel.id}-tiktok-gate`),
          message: midGate.reason ?? "TikTok verification challenge",
        };
      }
      const disabled = await submitBtn.isDisabled().catch(() => true);
      const ariaDisabled = await submitBtn.getAttribute("aria-disabled").catch(() => null);
      if (!disabled && ariaDisabled !== "true") break;
      await page.waitForTimeout(1000);
    }

    if (await submitBtn.isDisabled().catch(() => false)) {
      return {
        status: "needs_human_action",
        screenshotFile: await this.saveShot(page, `${channel.id}-tiktok-blocked`),
        message: "TikTok Post button remained disabled while video finished processing.",
      };
    }

    const caption = this.buildPostCopy(job);
    if (findRecentTikTokTwin(watch.items(), caption)) {
      return maybePublic("TikTok already lists a post with exactly this caption from the last day.", {
        screenshotFile: await this.saveShot(page, `${channel.id}-tiktok-may-be`),
      });
    }
    const before = await readTikTokPostState(page);
    watch.noteClick();
    await clickToPublish(submitBtn, run);

    const verdict = await waitForPost(page, {
      read: () => readTikTokPostState(page),
      judge: withChallengeCheck("tiktok", state =>
        watch.findNew(caption)
          ? { kind: "posted" }
          : judgeTikTokPost(state, before, job.handle),
      ),
      // "Continue to post?" while TikTok still checks the video. The post was scheduled, so it goes on.
      answer: () => answerTikTokQuestion(page),
      polls: 90,
      pollMs: this.pollMs,
    });

    if (verdict.kind === "posted") {
      const item = await findInTikTokList(page, watch, caption, { polls: 15, pollMs: this.pollMs });
      if (!item) {
        return {
          status: "needs_human_action",
          screenshotFile: await this.saveShot(page, `${channel.id}-tiktok-may-be`),
          message: "TikTok accepted the post, but it is not in the list yet.",
        };
      }
      return {
        status: "published",
        remoteId: item.id,
        remoteUrl: tikTokPostUrl(job.handle, item.id),
        screenshotFile: await this.saveShot(page, `${channel.id}-tiktok-done`),
        message: `Published on TikTok.${item.onlyMe ? " Only you can see it." : ""}${item.inReview ? " TikTok is still reviewing it." : ""}`,
      };
    }
    // The one case that is certainly not public: the question is still open and nothing was sent.
    if (verdict.kind === "question" && !watch.postRequested() && !currentProfileRun()?.expired) {
      const screenshotFile = await this.saveShot(page, `${channel.id}-tiktok-blocked`);
      run.sent = false;
      return {
        status: "needs_human_action",
        screenshotFile,
        message: 'TikTok asked "Continue to post?" and did not take the answer, so nothing was published. You can publish it again.',
      };
    }
    return await this.unconfirmed(
      page,
      `${channel.id}-tiktok`,
      verdict,
      verdict.kind === "question"
        ? "TikTok asked a question before posting, and it is still open."
        : "TikTok did not show that the post went out.",
    );
  }

  private async dismissStrayYouTubeSubDialogs(page: Page): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const closeBtn = page.locator(YOUTUBE_STRAY_MODAL_CLOSE_SELECTOR).first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click().catch(() => {});
        await page.waitForTimeout(400);
        const discardBtn = page.locator('button:visible:has-text("Discard"), ytcp-button:visible:has-text("Discard")').first();
        if (await discardBtn.isVisible().catch(() => false)) {
          await discardBtn.click().catch(() => {});
          await page.waitForTimeout(400);
        }
        continue;
      }
      const strayPaperDialog = page
        .locator("ytve-captions-editor-modal tp-yt-paper-dialog:visible, ytcp-video-pick-dialog tp-yt-paper-dialog:visible")
        .first();
      if (await strayPaperDialog.isVisible().catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(400);
        continue;
      }
      const promoConfirm = page
        .locator('ytcp-feature-discovery-dialog button:visible, ytcp-confirmation-dialog button:visible:has-text("Got it"), ytcp-confirmation-dialog ytcp-button:visible:has-text("Got it")')
        .first();
      if (await promoConfirm.isVisible().catch(() => false)) {
        await promoConfirm.click().catch(() => {});
        await page.waitForTimeout(300);
        continue;
      }
      break;
    }
  }

  private async checkYouTubeChallenge(page: Page, channel: ChannelConfig): Promise<ExecutionResult | null> {
    const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);
    const detection = detectAuthOrChallengeSnapshot(page.url(), bodyText, "youtube");
    if (detection.status === "challenge") {
      const shot = await this.saveShot(page, `${channel.id}-youtube-challenge`);
      return {
        status: "needs_human_action",
        screenshotFile: shot,
        message:
          "Google requested 'Verify it's you' in YouTube Studio. Open Live Browser for this channel to verify once, then retry the job.",
      };
    }
    const blockage = detectYouTubeUploadBlockage(bodyText);
    if (blockage) {
      const shot = await this.saveShot(page, `${channel.id}-youtube-${blockage.kind}`);
      return {
        status: blockage.retryable ? "failed" : "needs_human_action",
        screenshotFile: shot,
        message: blockage.reason,
      };
    }
    return null;
  }

  private async runYouTubeUpload(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
    expectedYouTubeChannelId?: string,
  ): Promise<ExecutionResult> {
    const activeChannelId = extractYouTubeChannelIdFromUrl(page.url());
    if (expectedYouTubeChannelId && activeChannelId && activeChannelId !== expectedYouTubeChannelId) {
      return {
        status: "needs_human_action",
        wrongAccount: true,
        observedChannelId: activeChannelId,
        screenshotFile: await this.saveShot(page, `${channel.id}-youtube-wrong-channel`),
        message: `Wrong YouTube channel active before upload: saw '${activeChannelId}', expected '${expectedYouTubeChannelId}'.`,
      };
    }
    const createBtn = page.getByRole("button", { name: /create/i }).first();
    await createBtn.waitFor({ state: "visible", timeout: 25_000 });
    await createBtn.click();
    await page.getByText(/upload videos/i).first().click();

    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.waitFor({ state: "attached", timeout: 25_000 });
    await fileInput.setInputFiles(job.videoPath);

    const titleBox = page
      .locator("ytcp-uploads-dialog ytcp-video-title #textbox, #title-textarea #textbox, #textbox")
      .first();
    const challengePrompt = page.getByText(/verify it's you|confirm it's really you/i).first();
    const studioErrPrompt = page
      .getByText(/oops,\s*something went wrong|we have encountered unexpected problems/i)
      .first();
    const raceOutcome = await Promise.race([
      titleBox.waitFor({ state: "visible", timeout: 35_000 }).then(() => "ready" as const),
      challengePrompt.waitFor({ state: "visible", timeout: 35_000 }).then(() => "challenge" as const),
      studioErrPrompt.waitFor({ state: "visible", timeout: 35_000 }).then(() => "studio_error" as const),
    ]).catch(() => "timeout" as const);

    const earlyChallenge = await this.checkYouTubeChallenge(page, channel);
    if (earlyChallenge || raceOutcome === "challenge") {
      return (
        earlyChallenge ?? {
          status: "needs_human_action",
          screenshotFile: await this.saveShot(page, `${channel.id}-youtube-challenge`),
          message:
            "Google requested 'Verify it's you' in YouTube Studio. Open Live Browser for this channel to verify once, then retry the job.",
        }
      );
    }
    if (raceOutcome === "studio_error" || (await studioErrPrompt.isVisible().catch(() => false))) {
      return {
        status: "failed",
        screenshotFile: await this.saveShot(page, `${channel.id}-youtube-err`),
        message: "YouTube Studio reported 'Oops, something went wrong' while opening upload details (transient error).",
      };
    }

    await titleBox.waitFor({ state: "visible", timeout: 10_000 });
    const midChallenge = await this.checkYouTubeChallenge(page, channel);
    if (midChallenge) return midChallenge;
    await titleBox.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.insertText((job.payload.title ?? job.title).slice(0, 100));

    const appliedExtras: string[] = [];
    const descBox = page.locator("#textbox").nth(1);
    const rawDescCopy = job.payload.description ?? this.buildPostCopy(job);
    const chapterMeta = rawDescCopy
      ? normalizeYouTubeDescriptionForChapters(rawDescCopy)
      : { text: "", chapterCount: 0, reordered: false, warnings: [] };
    if (chapterMeta.chapterCount >= 3 && chapterMeta.warnings.length === 0) {
      appliedExtras.push(`chapters(${chapterMeta.chapterCount})`);
    }
    if (chapterMeta.text && await descBox.isVisible().catch(() => false)) {
      await descBox.click();
      await page.keyboard.press("Control+A");
      await page.keyboard.insertText(chapterMeta.text.slice(0, 5000));
    }

    const thumbPath = job.payload.thumbnailPath ?? job.coverPath;
    if (thumbPath && existsSync(thumbPath)) {
      const thumbInput = page.locator('ytcp-thumbnail-uploader input[type="file"]').first();
      if ((await thumbInput.count()) > 0) {
        await thumbInput.setInputFiles(thumbPath).catch(() => {});
      }
    }

    const kidsSelector =
      job.payload.madeForKids === true
        ? 'tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_MFK"]'
        : 'tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]';
    const kidsRadio = page.locator(kidsSelector);
    if (await kidsRadio.isVisible().catch(() => false)) {
      await kidsRadio.click();
    }

    const needsShowMore = Boolean(
      job.payload.aiDisclosure ||
      job.payload.tags?.length ||
      job.payload.videoLanguage ||
      job.payload.category,
    );
    if (needsShowMore) {
      const showMore = page.locator("#toggle-button").or(page.getByRole("button", { name: /show more/i })).first();
      if (await showMore.isVisible().catch(() => false)) {
        await showMore.scrollIntoViewIfNeeded().catch(() => {});
        await showMore.click();
        await page.waitForTimeout(500);
      }

      if (job.payload.aiDisclosure) {
        const alteredYes = page
          .locator('tp-yt-paper-radio-button[name="VIDEO_HAS_ALTERED_CONTENT_YES"], tp-yt-paper-radio-button[name="HAS_ALTERED_CONTENT_YES"]')
          .first();
        if (await alteredYes.isVisible().catch(() => false)) {
          await alteredYes.scrollIntoViewIfNeeded().catch(() => {});
          await alteredYes.click();
          appliedExtras.push("altered-content");
        }
      }

      if (job.payload.tags?.length) {
        try {
          const tagsInput = page
            .locator('#tags-container input#text-input, ytcp-form-input-container#tags-container input, input[aria-label="Tags"]')
            .first();
          await tagsInput.scrollIntoViewIfNeeded().catch(() => {});
          await tagsInput.waitFor({ state: "visible", timeout: 4000 });
          await tagsInput.click();
          await tagsInput.fill(job.payload.tags.join(", ").slice(0, 490));
          await page.keyboard.press("Enter");
          await page.waitForTimeout(300);
          appliedExtras.push(`tags(${job.payload.tags.length})`);
        } catch {
          // Optional field; continue publish without aborting.
        }
      }

      if (job.payload.videoLanguage) {
        try {
          const langTrigger = page
            .locator("#language-input ytcp-dropdown-trigger, ytcp-form-language-input ytcp-dropdown-trigger")
            .first();
          await langTrigger.scrollIntoViewIfNeeded().catch(() => {});
          await langTrigger.waitFor({ state: "visible", timeout: 4000 });
          await langTrigger.click();
          await page.waitForTimeout(350);
          const langPattern = new RegExp(`^\\s*${escapeRegExp(job.payload.videoLanguage.trim())}\\s*$`, "i");
          const langOption = page.locator("tp-yt-paper-item:visible").filter({ hasText: langPattern }).first();
          if (await langOption.isVisible({ timeout: 3000 }).catch(() => false)) {
            await langOption.click();
            await page.waitForTimeout(300);
            appliedExtras.push(`language=${job.payload.videoLanguage}`);
          } else {
            await page.keyboard.press("Escape").catch(() => {});
          }
        } catch {
          await page.keyboard.press("Escape").catch(() => {});
        }
      }

      if (job.payload.category) {
        try {
          const catTrigger = page
            .locator("#category ytcp-dropdown-trigger, ytcp-form-select#category ytcp-dropdown-trigger")
            .first();
          await catTrigger.scrollIntoViewIfNeeded().catch(() => {});
          await catTrigger.waitFor({ state: "visible", timeout: 4000 });
          await catTrigger.click();
          await page.waitForTimeout(350);
          const catPattern = new RegExp(`^\\s*${escapeRegExp(job.payload.category.trim())}\\s*$`, "i");
          const catOption = page.locator("tp-yt-paper-item:visible").filter({ hasText: catPattern }).first();
          if (await catOption.isVisible({ timeout: 3000 }).catch(() => false)) {
            await catOption.click();
            await page.waitForTimeout(300);
            appliedExtras.push(`category=${job.payload.category}`);
          } else {
            await page.keyboard.press("Escape").catch(() => {});
          }
        } catch {
          await page.keyboard.press("Escape").catch(() => {});
        }
      }
    }

    let captionsNote = "";
    for (let step = 0; step < 3; step++) {
      await this.dismissStrayYouTubeSubDialogs(page);
      const nextBtn = page.locator("#next-button");
      await nextBtn.waitFor({ state: "visible", timeout: 20_000 });
      await nextBtn.click();
      await page.waitForTimeout(900);

      if (step === 0 && job.payload.captionsPath && existsSync(job.payload.captionsPath)) {
        try {
          const addSubBtn = page.locator(YOUTUBE_SUBTITLES_BUTTON_SELECTOR).first();
          await addSubBtn.waitFor({ state: "visible", timeout: 4000 });
          const isDisabled = await addSubBtn.isDisabled().catch(() => false);
          const ariaDisabled = await addSubBtn.getAttribute("aria-disabled").catch(() => null);
          if (!isDisabled && ariaDisabled !== "true") {
            await addSubBtn.click();
            const uploadFileBtn = page.getByText(/upload file/i).first();
            await uploadFileBtn.waitFor({ state: "visible", timeout: 5000 });
            await uploadFileBtn.click();
            const withTiming = page.getByText(/with timing/i).first();
            if (await withTiming.isVisible({ timeout: 2000 }).catch(() => false)) {
              await withTiming.click();
            }
            const continueBtn = page.getByRole("button", { name: /continue/i }).first();
            if (await continueBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
              await continueBtn.click();
            }
            const capInput = page
              .locator('ytcp-captions-upload-dialog input[type="file"], ytcp-captions-editor input[type="file"], ytcp-dialog input[type="file"], input[type="file"]')
              .last();
            await capInput.waitFor({ state: "attached", timeout: 6000 });
            await capInput.setInputFiles(job.payload.captionsPath);
            await page.waitForTimeout(1500);
            const doneSubBtn = page.locator(YOUTUBE_CAPTIONS_DONE_SELECTOR).first();
            await doneSubBtn.waitFor({ state: "visible", timeout: 10_000 }).catch(() => {});
            for (let w = 0; w < 6; w++) {
              const ariaDis = await doneSubBtn.getAttribute("aria-disabled").catch(() => null);
              const dis = await doneSubBtn.isDisabled().catch(() => false);
              if (!dis && ariaDis !== "true") break;
              await page.waitForTimeout(500);
            }
            if (await doneSubBtn.isVisible().catch(() => false)) {
              await doneSubBtn.click();
              await doneSubBtn.waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {});
              await page.waitForTimeout(800);
            }
            captionsNote = "captions attached";
          } else {
            captionsNote = "captions skipped";
          }
        } catch {
          captionsNote = "captions skipped";
        } finally {
          await this.dismissStrayYouTubeSubDialogs(page);
        }
      }
    }

    const visibility = resolveYouTubeVisibility(job.payload);
    const timing = decidePublishTiming(job);
    if (timing.mode === "too_early") {
      return { status: "queued", message: timing.reason ?? "Scheduled slot is still in the future." };
    }
    if (timing.mode === "past_slot_blocked") {
      return { status: "needs_human_action", message: timing.reason ?? "Past slot requires approval or reschedule." };
    }

    const checksChallenge = await this.checkYouTubeChallenge(page, channel);
    if (checksChallenge) return checksChallenge;

    const shouldPublishNow = timing.mode === "publish_now" || visibility !== "public";
    const scheduledTime12h = formatTime12h(extractTimeHHMM(job.publishAt, channel.defaultPostTime));

    if (shouldPublishNow) {
      const saveOrPublishRadio = page
        .locator('#privacy-radios tp-yt-paper-radio-button[name="PUBLIC"], #save-or-publish-radio-button')
        .first();
      if (visibility !== "public" && (await saveOrPublishRadio.isVisible().catch(() => false))) {
        const targetRadio = page.locator(youtubeVisibilityRadioSelector(visibility)).first();
        if (!(await targetRadio.isVisible().catch(() => false))) {
          await saveOrPublishRadio.click().catch(() => {});
          await page.waitForTimeout(300);
        }
      }
      const visRadio = page.locator(youtubeVisibilityRadioSelector(visibility)).first();
      await visRadio.waitFor({ state: "visible", timeout: 20_000 });
      await visRadio.click();
      if (visibility !== "public") {
        appliedExtras.push(`visibility=${visibility}`);
      }
    } else {
      const { monthName, day, year } = formatMonthDayYear(job.targetDate);
      const scheduleRadio = page.locator('#schedule-radio-button, tp-yt-paper-radio-button[name="SCHEDULE"]').first();
      await scheduleRadio.click();
      const problem = await setYouTubeSchedule(page, { monthName, day, year }, scheduledTime12h);
      if (problem) {
        return {
          status: "failed",
          screenshotFile: await this.saveShot(page, `${channel.id}-youtube-err`),
          message: `${problem} Nothing was published.`,
        };
      }
    }

    const preDoneChallenge = await this.checkYouTubeChallenge(page, channel);
    if (preDoneChallenge) return preDoneChallenge;

    const doneBtn = page.locator("#done-button");
    await doneBtn.waitFor({ state: "visible", timeout: 25_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector("#done-button");
        return Boolean(el && !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true");
      },
      undefined,
      { timeout: 90_000 },
    ).catch(() => {});
    await page.waitForTimeout(1000);
    const readShareLink = () =>
      page
        .locator("ytcp-uploads-dialog, ytcp-video-share-dialog")
        .first()
        .locator('a[href*="youtu.be/"], a[href*="youtube.com/shorts/"], a[href*="youtube.com/watch"]')
        .first()
        .getAttribute("href", { timeout: 2_000 })
        .catch(() => undefined);
    // The upload dialog shows the video's link already, and it may be gone after the last click.
    const linkBefore = await readShareLink();
    const before = await readYouTubePublishState(page);
    await clickToPublish(doneBtn, run);
    await page.waitForTimeout(2500);

    const postChallenge = await this.checkYouTubeChallenge(page, channel);
    if (postChallenge) {
      return postChallenge;
    }

    const confirmAnywayBtn = page
      .getByRole("button", { name: /publish anyway|save anyway/i })
      .or(page.locator('ytcp-button:visible:has-text("Save anyway"), ytcp-button:visible:has-text("Publish anyway")'))
      .first();
    const verdict = await waitForPost(page, {
      read: async () => ({
        ...(await readYouTubePublishState(page)),
        asksAnyway: await confirmAnywayBtn.isVisible().catch(() => false),
      }),
      judge: state => {
        if (state.asksAnyway) return { kind: "question", question: "Publish anyway?" };
        const shown = judgeYouTubePublish(state, before, visibility);
        if (shown.kind === "posted") return shown;
        const blockage = detectYouTubeUploadBlockage(state.bodyText.slice(0, 8000));
        return blockage ? { kind: "problem", reason: blockage.reason } : shown;
      },
      answer: () => confirmAnywayBtn.click({ timeout: 10_000 }).catch(() => {}),
      polls: 90,
      pollMs: this.pollMs,
      // Closing the browser now would cut the upload off.
      stillBusy: state => isYouTubeStillUploading(state.bodyText),
      maxPolls: 20 * 60,
    });

    const shareLink = (await readShareLink()) ?? linkBefore;
    let remoteId: string | undefined;
    if (shareLink) {
      try {
        const parsed = new URL(shareLink, "https://www.youtube.com");
        remoteId = parsed.searchParams.get("v") ?? parsed.pathname.split("/").filter(Boolean).pop();
      } catch {
        remoteId = shareLink.split("/").pop()?.split("?")[0];
      }
    }
    if (remoteId && shouldPublishNow && visibility !== "private" && chapterMeta.chapterCount >= 3 && chapterMeta.warnings.length === 0) {
      try {
        const res = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(remoteId)}`, {
          headers: { "Accept-Language": "en-US,en;q=0.9" },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const watchHtml = await res.text();
          if (watchHtml.includes("macroMarkersListItemRenderer") || watchHtml.includes("chapterRenderer")) {
            appliedExtras.push("chapters-verified");
          }
        }
      } catch {
        // Non-fatal; chapter indexing can lag a few seconds right after publish.
      }
    }

    if (verdict.kind !== "posted") {
      return {
        ...(await this.unconfirmed(page, `${channel.id}-youtube`, verdict, "YouTube Studio did not confirm that the video was saved.")),
        remoteUrl: shareLink ?? undefined,
        remoteId,
      };
    }
    const summaryParts = [...appliedExtras, ...(captionsNote ? [captionsNote] : [])];
    const summarySuffix = summaryParts.length > 0 ? ` [${summaryParts.join(", ")}]` : "";
    const shot = await this.saveShot(page, `${channel.id}-youtube-done`);
    const visibilityLabel = visibility === "unlisted" ? "Unlisted" : visibility === "private" ? "Private" : undefined;
    return {
      status: shouldPublishNow ? "published" : "scheduled",
      remoteUrl: shareLink ?? undefined,
      remoteId,
      screenshotFile: shot,
      message: `${
        shouldPublishNow
          ? visibilityLabel
            ? `Saved ${visibilityLabel} YouTube video (${shareLink ?? job.handle}).`
            : `Published YouTube video (${shareLink ?? job.handle}).`
          : `Scheduled YouTube video for ${job.targetDate} ${scheduledTime12h}.`
      }${summarySuffix}`,
    };
  }

  private async runXPost(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
  ): Promise<ExecutionResult> {
    if (Date.now() < Date.parse(job.publishAt)) {
      return {
        status: "queued",
        message: `Skipped X post because scheduled slot (${job.publishAt}) is still in the future.`,
      };
    }

    const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 2000);
    if (isBlankDomSnapshot(bodyText)) {
      return {
        status: "needs_human_action",
        screenshotFile: await this.saveShot(page, `${channel.id}-x-err`),
        message: `X rendered a blank page for ${job.handle} (stale session or browser cache). Open X in Live Browser to refresh and retry.`,
      };
    }

    const composerDialog = page
      .locator(X_COMPOSER_DIALOG_SELECTOR)
      .filter({ has: page.locator(`${X_EDITOR_SELECTOR}, ${X_FILE_INPUT_SELECTOR}`) })
      .first();
    let hasDialog = await composerDialog.isVisible({ timeout: 5_000 }).catch(() => false);
    if (!hasDialog) {
      const hasInline = await page.locator(X_EDITOR_SELECTOR).first().isVisible({ timeout: 2_000 }).catch(() => false);
      if (!hasInline) {
        const composeBtn = page.locator('[data-testid="SideNav_NewTweet_Button"]').first();
        if (await composeBtn.isVisible().catch(() => false)) {
          await composeBtn.click().catch(() => {});
          hasDialog = await composerDialog.isVisible({ timeout: 3_000 }).catch(() => false);
        }
      }
    }
    let scope: Page | Locator = hasDialog ? composerDialog : page;

    // Enter post text before attaching tall 9:16 video so the preview never pushes the textbox off-screen.
    let editor = scope.locator(X_EDITOR_SELECTOR).locator("visible=true").first();
    const editorReady = await editor.waitFor({ state: "visible", timeout: 15_000 }).then(() => true).catch(() => false);
    if (!editorReady) {
      const fallbackEditor = scope.locator(X_EDITOR_SELECTOR).first();
      const fbReady = await fallbackEditor.waitFor({ state: "visible", timeout: 5_000 }).then(() => true).catch(() => false);
      if (!fbReady) {
        const domDiag = await scope
          .locator('[contenteditable="true"], [role="textbox"], textarea')
          .evaluateAll(els =>
            els.slice(0, 6).map(el => ({
              tag: el.tagName,
              testId: el.getAttribute("data-testid"),
              role: el.getAttribute("role"),
              ariaLabel: el.getAttribute("aria-label"),
              rect: el.getBoundingClientRect().toJSON(),
            })),
          )
          .catch(() => []);
        return {
          status: "failed",
          screenshotFile: await this.saveShot(page, `${channel.id}-x-err`),
          message: `X composer text box was not visible on ${page.url()} (hasDialog=${hasDialog}, candidates=${JSON.stringify(domDiag).slice(0, 260)}).`,
        };
      }
      editor = fallbackEditor;
    }
    const postText = truncateAtWordBoundary(this.buildPostCopy(job), 280);
    await editor.scrollIntoViewIfNeeded().catch(() => {});
    const editorTag = await editor.evaluate(el => el.tagName).catch(() => "");
    if (editorTag === "TEXTAREA") {
      await editor.fill(postText);
      const filled = await editor.inputValue().catch(() => "");
      if (!filled.trim()) {
        await editor.click();
        await page.keyboard.insertText(postText);
      }
    } else {
      await editor.click();
      await page.keyboard.insertText(postText);
    }
    // Dismiss hashtag/mention autocomplete listbox only if open; never press Escape twice or a Discard modal opens.
    const acListbox = page.locator('[role="listbox"]').first();
    if (await acListbox.isVisible().catch(() => false)) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    }

    if (job.videoPath) {
      let fileInput = scope.locator(X_FILE_INPUT_SELECTOR).first();
      const attachedDirect = await fileInput.waitFor({ state: "attached", timeout: 12_000 }).then(() => true).catch(() => false);
      if (!attachedDirect) {
        const curTitle = await page.title().catch(() => "");
        return {
          status: "failed",
          screenshotFile: await this.saveShot(page, `${channel.id}-x-err`),
          message: `X composer did not render its file upload input on ${page.url()} (${curTitle || "no title"}). Open X in Live Browser to verify.`,
        };
      }
      await fileInput.setInputFiles(job.videoPath);
      await page.waitForTimeout(4500);
    }

    const postBtn = scope
      .locator(hasDialog ? '[data-testid="tweetButton"]' : X_POST_BUTTON_INLINE_SELECTOR)
      .or(scope.getByRole("button", { name: /^post$/i }))
      .first();
    await postBtn.scrollIntoViewIfNeeded().catch(() => {});
    await postBtn.waitFor({ state: "visible", timeout: 30_000 });
    const enableDeadline = Date.now() + 90_000;
    while (Date.now() < enableDeadline) {
      const disabled = await postBtn.isDisabled().catch(() => true);
      const ariaDisabled = await postBtn.getAttribute("aria-disabled").catch(() => null);
      if (!disabled && ariaDisabled !== "true") break;
      await page.waitForTimeout(500);
    }
    const stillDisabled =
      (await postBtn.isDisabled().catch(() => true)) ||
      (await postBtn.getAttribute("aria-disabled").catch(() => null)) === "true";
    if (stillDisabled) {
      return {
        status: "failed",
        screenshotFile: await this.saveShot(page, `${channel.id}-x-err`),
        message: `X Post button stayed disabled for 90s after attaching media on ${page.url()}.`,
      };
    }
    await postBtn.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(800);
    const alert = page.locator('[role="alert"]').first();
    const readAlert = async () =>
      (await alert.count().catch(() => 0)) ? (await alert.innerText({ timeout: 1_000 }).catch(() => "")).trim() : "";
    const alertBefore = await readAlert();
    const before = await readPostPageState(page);
    // Links that are on the page already belong to older posts.
    const known = ownXStatusIds(await readXStatusLinks(page), job.handle);
    await clickToPublish(postBtn, run);

    let sent: { id: string; url: string } | undefined;
    let rejected: string | undefined;
    const verdict = await waitForPost(page, {
      read: async (): Promise<{ state: PostPageState; links: XStatusLink[]; alert: string }> => ({
        state: await readPostPageState(page),
        links: await readXStatusLinks(page),
        alert: await readAlert(),
      }),
      judge: shown => {
        if (shown.alert !== alertBefore && /already said|something went wrong|limit|failed|couldn'?t/i.test(shown.alert)) {
          rejected = shown.alert.slice(0, 200);
          return { kind: "problem", reason: rejected };
        }
        sent = findNewXPost(shown.links, job.handle, known, postText);
        return sent || isNewText(/your (?:post|tweet) was sent/i, shown.state.bodyText, before.bodyText)
          ? { kind: "posted" }
          : { kind: "waiting" };
      },
      polls: 45,
      pollMs: this.pollMs,
    });

    if (verdict.kind !== "posted") {
      if (rejected) {
        return {
          status: "failed",
          screenshotFile: await this.saveShot(page, `${channel.id}-x-may-be`),
          message: `X rejected post: ${rejected}`,
        };
      }
      return await this.unconfirmed(page, `${channel.id}-x`, verdict, "X did not show that the post was sent.");
    }
    return {
      status: "published",
      remoteUrl: sent?.url,
      remoteId: sent?.id,
      screenshotFile: await this.saveShot(page, `${channel.id}-x-done`),
      message: `Posted update on X (${job.handle}).`,
    };
  }

  private async runInstagramReel(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
  ): Promise<ExecutionResult> {
    if (Date.now() < Date.parse(job.publishAt)) {
      return {
        status: "queued",
        message: `Skipped Instagram Reel because slot (${job.publishAt}) is still in the future.`,
      };
    }

    const createLink = page.getByRole("link", { name: /create|new post/i }).or(page.getByText(/^create$/i)).first();
    await createLink.waitFor({ state: "visible", timeout: 20_000 });
    await createLink.click();
    await page.waitForTimeout(800);

    const postMenuOption = page.getByRole("link", { name: /^post$/i }).or(page.getByText(/^post$/i)).first();
    if (await postMenuOption.isVisible({ timeout: 2000 }).catch(() => false)) {
      await postMenuOption.click();
      await page.waitForTimeout(600);
    }

    const fileInput = page.locator('[role="dialog"] input[type="file"], input[type="file"]').last();
    await fileInput.waitFor({ state: "attached", timeout: 20_000 });
    await fileInput.setInputFiles(job.videoPath);
    await page.waitForTimeout(2200);

    // Dismiss Instagram's one-time "Video posts are now shared as reels" announcement modal
    const okBtn = page.getByRole("button", { name: /^ok$/i }).first();
    if (await okBtn.isVisible({ timeout: 3500 }).catch(() => false)) {
      await okBtn.click();
      await page.waitForTimeout(600);
    }

    // Instagram Web defaults uploaded videos to 1:1 square crop. Switch to 9:16 portrait or Original before Next, and fail closed if still square.
    const dialogRoot = page.locator('[role="dialog"]').last();
    const cropBtn = dialogRoot
      .locator('button:has(svg[aria-label*="Select crop" i]), [role="button"]:has(svg[aria-label*="Select crop" i])')
      .first();
    if (await cropBtn.isVisible({ timeout: 8000 }).catch(() => false)) {
      await cropBtn.click();
      await page.waitForTimeout(700);
      const portraitOpt = dialogRoot
        .locator(
          '[role="button"]:has(svg[aria-label*="Crop portrait" i]), button:has(svg[aria-label*="Crop portrait" i]), [role="button"]:has-text("9:16"), [role="button"]:has-text("Original")',
        )
        .first();
      await portraitOpt.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
      if (await portraitOpt.isVisible().catch(() => false)) {
        await portraitOpt.click();
        await page.waitForTimeout(900);
      }
      // Close the crop submenu cleanly before inspecting framing & proceeding
      await cropBtn.click().catch(() => {});
      await page.waitForTimeout(400);
    }

    const cropMetrics = await page.evaluate(() => {
      const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).pop();
      const video = dialog?.querySelector("video") as HTMLVideoElement | null;
      if (!dialog || !video) return null;
      let minArea = Infinity;
      let frameW = 0;
      let frameH = 0;
      let el: HTMLElement | null = video.parentElement;
      while (el && dialog.contains(el)) {
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (
          rect.width > 100
          && rect.height > 100
          && (style.overflow === "hidden" || style.overflowX === "hidden" || style.overflowY === "hidden")
        ) {
          const area = rect.width * rect.height;
          if (area < minArea) {
            minArea = area;
            frameW = rect.width;
            frameH = rect.height;
          }
        }
        el = el.parentElement;
      }
      if (frameW === 0) {
        const vr = video.getBoundingClientRect();
        frameW = vr.width;
        frameH = vr.height;
      }
      return {
        videoWidth: video.videoWidth || 1080,
        videoHeight: video.videoHeight || 1920,
        frameWidth: Math.round(frameW),
        frameHeight: Math.round(frameH),
      };
    });

    const cropShot = await this.saveShot(page, `${channel.id}-instagram-crop`);
    if (cropMetrics && !isVerticalCropPreserved(cropMetrics)) {
      return {
        status: "needs_human_action",
        screenshotFile: cropShot,
        message: `Refused to publish Instagram Reel: crop viewport stayed square (${cropMetrics.frameWidth}x${cropMetrics.frameHeight}) instead of 9:16.`,
      };
    }

    const nextSelector = dialogRoot.locator('div[role="button"]:text-is("Next"), button:text-is("Next")');
    await nextSelector.first().waitFor({ state: "visible", timeout: 30_000 });
    await nextSelector.first().click();
    await page.waitForTimeout(1200);
    if (await nextSelector.first().isVisible().catch(() => false)) {
      await nextSelector.first().click();
    }

    const captionBox = page
      .locator('div[aria-label*="Add a caption" i], div[aria-label*="Write a caption" i], div[role="textbox"][contenteditable="true"]')
      .first();
    await captionBox.waitFor({ state: "visible", timeout: 20_000 });
    await captionBox.click();
    await page.keyboard.insertText(this.buildPostCopy(job));

    if (job.payload.aiDisclosure) {
      const aiSwitch = page.locator('input[role="switch"], [role="switch"]').first();
      if (await aiSwitch.isVisible().catch(() => false)) {
        const checked = await aiSwitch.getAttribute("aria-checked").catch(() => null);
        if (checked !== "true") {
          await aiSwitch.click().catch(() => {});
        }
      }
    }

    const dialogScope = page.locator('[role="dialog"]').last();
    const shareBtn = dialogScope
      .locator('div[role="button"]:text-is("Share"), button:text-is("Share")')
      .last();
    await shareBtn.waitFor({ state: "visible", timeout: 20_000 });
    const before = await readPostPageState(page);
    await clickToPublish(shareBtn, run);
    // Instagram processes the video before it says so.
    const verdict = await waitForPost(page, {
      read: () => readPostPageState(page),
      judge: withChallengeCheck("instagram", state => judgeInstagramPost(state, before)),
      polls: 180,
      pollMs: this.pollMs,
    });
    if (verdict.kind !== "posted") {
      return await this.unconfirmed(page, `${channel.id}-instagram`, verdict, "Instagram did not confirm that the reel was shared.");
    }

    const shot = await this.saveShot(page, `${channel.id}-instagram-done`);
    return {
      status: "published",
      screenshotFile: shot,
      message: `Shared Instagram Reel for ${job.handle}.`,
    };
  }

  private async runFacebookPost(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
  ): Promise<ExecutionResult> {
    if (Date.now() < Date.parse(job.publishAt)) {
      return {
        status: "queued",
        message: `Skipped Facebook post because slot (${job.publishAt}) is still in the future.`,
      };
    }
    const fileInput = page.locator('input[type="file"]').first();
    if (job.videoPath && (await fileInput.count()) > 0) {
      await fileInput.setInputFiles(job.videoPath);
      await page.waitForTimeout(3000);
    }
    const editor = page.locator('[contenteditable="true"], textarea').first();
    if (await editor.isVisible().catch(() => false)) {
      await editor.click();
      const copy = this.buildPostCopy(job);
      await page.keyboard.insertText(copy);
      const publishBtn = page.getByRole("button", { name: /publish|share|post/i }).last();
      if (await publishBtn.isVisible().catch(() => false) && !(await publishBtn.isDisabled().catch(() => true))) {
        const before = await readPostPageState(page, copy);
        await clickToPublish(publishBtn, run);
        const verdict = await waitForPost(page, {
          read: () => readPostPageState(page, copy),
          judge: withChallengeCheck("facebook", state => judgeFacebookPost(state, before)),
          polls: 90,
          pollMs: this.pollMs,
        });
        if (verdict.kind !== "posted") {
          return await this.unconfirmed(page, `${channel.id}-facebook`, verdict, "Facebook did not confirm that the post was published.");
        }
        return {
          status: "published",
          screenshotFile: await this.saveShot(page, `${channel.id}-facebook-done`),
          message: `Submitted Facebook post for ${job.handle}.`,
        };
      }
    }
    return {
      status: "needs_human_action",
      screenshotFile: await this.saveShot(page, `${channel.id}-facebook-review`),
      message: "Facebook composer opened; confirm page selection and Publish button in Meta Business Suite.",
    };
  }

  private async runRedditPost(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
  ): Promise<ExecutionResult> {
    const titleInput = page.locator('textarea[name="title"], input[name="title"]').first();
    await titleInput.waitFor({ state: "visible", timeout: 20_000 });
    await titleInput.click();
    await page.keyboard.insertText((job.payload.title ?? job.title).slice(0, 300));
    if (job.videoPath) {
      const fileInput = page.locator('input[type="file"]').first();
      if ((await fileInput.count()) > 0) {
        await fileInput.setInputFiles(job.videoPath).catch(() => {});
      }
    }
    const postBtn = page.getByRole("button", { name: /^post$/i }).first();
    if (await postBtn.isVisible().catch(() => false) && !(await postBtn.isDisabled().catch(() => true))) {
      const before = await readPostPageState(page);
      await clickToPublish(postBtn, run);
      const verdict = await waitForPost(page, {
        read: () => readPostPageState(page),
        judge: withChallengeCheck("reddit", state => judgeRedditPost(state, before)),
        polls: 60,
        pollMs: this.pollMs,
      });
      if (verdict.kind !== "posted") {
        return await this.unconfirmed(page, `${channel.id}-reddit`, verdict, "Reddit did not open the new post.");
      }
      const id = /\/comments\/([a-z0-9]+)|[?&]created=t3_([a-z0-9]+)/i.exec(verdict.url ?? "");
      return {
        status: "published",
        remoteId: id?.[1] ?? id?.[2],
        remoteUrl: id?.[1] ? verdict.url : undefined,
        screenshotFile: await this.saveShot(page, `${channel.id}-reddit-done`),
        message: `Submitted Reddit post (${job.payload.subreddit ?? job.handle}).`,
      };
    }
    return {
      status: "needs_human_action",
      screenshotFile: await this.saveShot(page, `${channel.id}-reddit-review`),
      message: "Reddit composer populated; verify target community/flair before submitting.",
    };
  }

  private async runThreadsPost(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
  ): Promise<ExecutionResult> {
    const composeBtn = page.getByRole("button", { name: /create|new thread/i }).or(page.getByText(/^create$/i)).first();
    if (await composeBtn.isVisible().catch(() => false)) {
      await composeBtn.click().catch(() => {});
    }
    if (job.videoPath) {
      const fileInput = page.locator('input[type="file"]').first();
      if ((await fileInput.count()) > 0) {
        await fileInput.setInputFiles(job.videoPath).catch(() => {});
        await page.waitForTimeout(2500);
      }
    }
    const editor = page.locator('[contenteditable="true"]').first();
    await editor.waitFor({ state: "visible", timeout: 20_000 });
    await editor.click();
    const copy = this.buildPostCopy(job).slice(0, 500);
    await page.keyboard.insertText(copy);
    const postBtn = page.getByRole("button", { name: /^post$/i }).last();
    if (await postBtn.isVisible().catch(() => false) && !(await postBtn.isDisabled().catch(() => true))) {
      const before = await readPostPageState(page, copy);
      await clickToPublish(postBtn, run);
      const verdict = await waitForPost(page, {
        read: () => readPostPageState(page, copy),
        judge: withChallengeCheck("threads", state => judgeThreadsPost(state, before, job.handle)),
        polls: 90,
        pollMs: this.pollMs,
      });
      if (verdict.kind !== "posted") {
        return await this.unconfirmed(page, `${channel.id}-threads`, verdict, "Threads did not confirm the post.");
      }
      return {
        status: "published",
        remoteUrl: verdict.url,
        screenshotFile: await this.saveShot(page, `${channel.id}-threads-done`),
        message: `Posted Thread for ${job.handle}.`,
      };
    }
    return {
      status: "needs_human_action",
      screenshotFile: await this.saveShot(page, `${channel.id}-threads-review`),
      message: "Threads composer populated; confirm upload completion before posting.",
    };
  }
}

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { chromium, type BrowserContext, type Locator, type Page } from "playwright";

const execFileAsync = promisify(execFile);
import { isOut, maybePublic, MAYBE_PUBLIC_MESSAGE, saysMaybePublic } from "../publish-once.js";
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

export const LINUX_CHROME_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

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
  if (
    /this video isn'?t available|video not found|video has been deleted|cannot find this video|we couldn'?t find that video|oops,\s*something went wrong/i.test(
      lowerBody,
    )
  ) {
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

const profileMutexChains = new Map<string, Promise<unknown>>();

export async function withChannelProfileLock<T>(profileDir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(profileDir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const prev = profileMutexChains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => fn());
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  profileMutexChains.set(key, tail);
  try {
    return await run;
  } finally {
    if (profileMutexChains.get(key) === tail) {
      profileMutexChains.delete(key);
    }
  }
}

export function pruneOldEvidence(evidenceDir: string, maxFiles = 250): void {
  try {
    if (!existsSync(evidenceDir)) return;
    const entries = readdirSync(evidenceDir)
      .filter(name => /\.(png|jpg|jpeg|webp)$/i.test(name))
      .map(name => {
        const full = join(evidenceDir, name);
        return { full, mtimeMs: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of entries.slice(maxFiles)) {
      try {
        rmSync(old.full, { force: true });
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

export class ProfileLockedError extends Error {
  readonly statusCode = 409;
}

export async function isProfileInUseByEdge(profileDir: string): Promise<boolean> {
  if (!profileDir) return false;
  if (process.platform === "win32") {
    const normalized = profileDir.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    if (!normalized) return false;
    try {
      const psScript = [
        "$needle = $env:VESPERA_CHECK_PROFILE",
        "$hits = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and ($_.CommandLine -replace '/', '\\').ToLowerInvariant().Contains($needle) }",
        "if ($hits) { 'LOCKED' } else { 'FREE' }",
      ].join("; ");
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          windowsHide: true,
          timeout: 8_000,
          env: { ...process.env, VESPERA_CHECK_PROFILE: normalized },
        },
      );
      return stdout.includes("LOCKED");
    } catch {
      return false;
    }
  }

  try {
    await execFileAsync("pgrep", ["-f", profileDir], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function closeProfileBrowser(profileDir: string): Promise<boolean> {
  if (!profileDir || process.platform === "win32") return false;
  try {
    await execFileAsync("pkill", ["-TERM", "-f", profileDir], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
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
    "--new-window",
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
    "--new-window",
    ...urls,
  ];
}

function cleanupEphemeralXvfb(xvfb: ChildProcess | undefined): void {
  if (xvfb && xvfb.exitCode === null && xvfb.signalCode === null) {
    try {
      xvfb.kill("SIGTERM");
    } catch {
      // Ignore already-exited Xvfb child.
    }
    setTimeout(() => {
      try {
        if (xvfb.exitCode === null && xvfb.signalCode === null) {
          xvfb.kill("SIGKILL");
        }
      } catch {
        // Ignore already-exited Xvfb child.
      }
    }, 1000).unref?.();
  }
  for (const p of ["/tmp/.X98-lock", "/tmp/.X11-unix/X98"]) {
    try {
      rmSync(p, { force: true });
    } catch {
      // Best-effort X98 socket/lock cleanup.
    }
  }
}

export async function launchChannelEdge(
  profileDir: string,
  headless: boolean,
): Promise<BrowserContext> {
  mkdirSync(profileDir, { recursive: true });
  if (process.platform === "win32") {
    return chromium.launchPersistentContext(profileDir, {
      channel: "msedge",
      headless,
      viewport: { width: 1360, height: 900 },
      args: [
        "--disable-extensions",
        "--disable-sync",
        "--disable-features=msImplicitSignIn,msAutoSignIn",
        "--mute-audio",
      ],
    });
  }

  for (const lockFile of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try {
      rmSync(join(profileDir, lockFile), { force: true });
    } catch {
      // Clear stale POSIX Chromium locks left by recreated containers or crashed processes.
    }
  }

  let ephemeralXvfb: ChildProcess | undefined;
  let ephemeralDisplay: string | undefined;
  if (process.platform === "linux" && !headless && !process.env.DISPLAY && existsSync("/usr/bin/Xvfb")) {
    cleanupEphemeralXvfb(undefined);
    const proc = spawn("/usr/bin/Xvfb", [":98", "-screen", "0", "1360x900x24", "-ac", "-nolisten", "tcp"], {
      stdio: "ignore",
    });
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (existsSync("/tmp/.X11-unix/X98")) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (existsSync("/tmp/.X11-unix/X98")) {
      ephemeralXvfb = proc;
      ephemeralDisplay = ":98";
    } else {
      cleanupEphemeralXvfb(proc);
    }
  }

  const effectiveHeadless = process.platform === "linux" && !process.env.DISPLAY && !ephemeralDisplay ? true : headless;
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
      ...(ephemeralDisplay ? { env: { ...process.env, DISPLAY: ephemeralDisplay } } : {}),
      headless: effectiveHeadless,
      viewport: { width: 1360, height: 900 },
      ...(effectiveHeadless ? { userAgent: LINUX_CHROME_USER_AGENT } : {}),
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
      ],
    });
    if (ephemeralXvfb) {
      ctx.once("close", () => cleanupEphemeralXvfb(ephemeralXvfb));
    }
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    return ctx;
  } catch (err) {
    cleanupEphemeralXvfb(ephemeralXvfb);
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
  const skipBtn = page.getByText(/skip to youtube studio/i).first();
  if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await skipBtn.click().catch(() => {});
    await waitForPlatformHydration(page, "youtube");
  }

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
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await waitForPlatformHydration(page, platform);

  if (platform === "youtube") {
    const skipBtn = page.getByText(/skip to youtube studio/i).first();
    if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
      await skipBtn.click().catch(() => {});
      await waitForPlatformHydration(page, platform);
    }
  }

  let url = page.url();
  let bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, 8000);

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
      });
      ytState = await readYouTubeIdentity();
      url = ytState.curUrl;
      bodyText = ytState.curBody;
      observedChannelId = ytState.chanId;
      observedHandle = ytState.obsHandle;

      detection = detectAuthOrChallengeSnapshot(url, bodyText, "youtube");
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
  /** Set right before the click that publishes. From then on nobody can rule out that the post is public. */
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
  run.sent = true;
  await button.click();
}

export class EdgeStudioAdapter implements PublishAdapter {
  readonly kind = "edge_studio" as const;

  constructor(
    private readonly evidenceDir: string,
    private readonly resolvePlatformDef: (id: string) => PlatformDefinition | undefined,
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
    mkdirSync(channel.profileDir, { recursive: true });
    if (!(await isProfileInUseByEdge(channel.profileDir))) {
      clearProfileSessionRestore(channel.profileDir);
    }
    const exe = findSystemEdgeExecutable();
    const args = process.platform === "win32"
      ? buildNativeEdgeLoginArgs(channel.profileDir, [url])
      : buildLinuxBrowserConnectArgs(channel.profileDir, [url]);
    const launchedAt = new Date().toISOString();

    if (options.waitForClose) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(exe, args, { stdio: "ignore" });
        child.once("error", reject);
        child.once("exit", () => resolve());
      });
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
      const displayTargets = targets.filter(c => c.platform === "youtube" || c.platform === "x");
      const otherTargets = targets.filter(c => c.platform !== "youtube" && c.platform !== "x");

      if (otherTargets.length > 0) {
        const ctx = await launchChannelEdge(channel.profileDir, requestedHeadless);
        try {
          const page = ctx.pages()[0] ?? await ctx.newPage();
          for (const conn of otherTargets) {
            const { loginUrl } = this.resolveConnectionUrls(conn);
            const res = await inspectPlatformPage(page, conn.platform, conn.handle, loginUrl, this.evidenceDir, channel.id, {
              expectedChannelName: channel.name,
            });
            results.push(res);
          }
        } finally {
          await ctx.close();
          clearProfileSessionRestore(channel.profileDir);
        }
      }

      if (displayTargets.length > 0) {
        // Run YouTube and X with full Chromium + Xvfb when available so browser binary,
        // user-agent, and anti-bot hydration match Live Browser identically.
        const displayHeadless = options.headless === false ? false : canRunOnLinuxDisplay ? false : requestedHeadless;
        const ctx = await launchChannelEdge(channel.profileDir, displayHeadless);
        try {
          const page = ctx.pages()[0] ?? await ctx.newPage();
          for (const conn of displayTargets) {
            const { loginUrl } = this.resolveConnectionUrls(conn);
            const expectedChannelId =
              conn.platform === "youtube" && typeof conn.metadata?.youtubeChannelId === "string"
                ? conn.metadata.youtubeChannelId
                : undefined;
            const res = await inspectPlatformPage(page, conn.platform, conn.handle, loginUrl, this.evidenceDir, channel.id, {
              expectedChannelName: channel.name,
              expectedChannelId,
              allowYouTubeAutoSwitch: conn.platform === "youtube",
            });
            results.push(res);
          }
        } finally {
          await ctx.close();
          clearProfileSessionRestore(channel.profileDir);
        }
      }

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
    return await withChannelProfileLock(channel.profileDir, async () => {
      let ctx: BrowserContext;
      try {
        ctx = await launchChannelEdge(channel.profileDir, headless);
      } catch (error) {
        if (options.dryRun) throw error;
        // Nothing has gone out yet, so this is an ordinary failure.
        return { status: "failed", message: `The browser did not start: ${error instanceof Error ? error.message : String(error)}` };
      }
      const run: PublishRun = { sent: false };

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

        if (job.platform === "youtube") {
          const skipBtn = page.getByText(/skip to youtube studio/i).first();
          if (await skipBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
            await skipBtn.click().catch(() => {});
            await waitForPlatformHydration(page, "youtube");
          }
        }

        const result = await this.runOnPlatform(page, job, channel, run, check.observedChannelId ?? expectedYouTubeId);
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
        const message = error instanceof Error ? error.message : String(error);
        return run.sent
          ? maybePublic(message, { screenshotFile: shotName })
          : { status: "failed", screenshotFile: shotName, message };
      } finally {
        await ctx.close();
        clearProfileSessionRestore(channel.profileDir);
      }
    });
  }

  /** Every method here has to use `clickToPublish` for the button that makes the post public. */
  private async runOnPlatform(
    page: Page,
    job: PublishJob,
    channel: ChannelConfig,
    run: PublishRun,
    youTubeChannelId?: string,
  ): Promise<ExecutionResult | undefined> {
    if (job.platform === "tiktok") return await this.runTikTokUpload(page, job, channel, run);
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

    return await withChannelProfileLock(channel.profileDir, async () => {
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
            message: `YouTube video '${videoId}' appears already deleted or unavailable in Studio.`,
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
          const curUrl = page.url().toLowerCase();
          const curText = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
          if (
            curText.includes("video deleted")
            || curText.includes("permanently deleted")
            || !curUrl.includes(`/video/${videoId.toLowerCase()}/edit`)
          ) {
            confirmedInStudio = true;
            break;
          }
        }

        let oembedGone = false;
        try {
          const oeRes = await fetch(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://youtu.be/${videoId}`)}&format=json`,
            { signal: AbortSignal.timeout(8_000) },
          );
          oembedGone = !oeRes.ok;
        } catch {
          // Non-fatal network check
        }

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
            message: `Clicked 'Delete forever' for '${videoId}', but deletion was not confirmed within 20s.`,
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
    });
  }

  private async saveShot(page: Page, prefix: string): Promise<string> {
    const name = `${prefix}-${Date.now()}.png`;
    await page.screenshot({ path: join(this.evidenceDir, name) });
    return name;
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
  ): Promise<ExecutionResult> {
    const bodyText = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
    const check = detectAuthOrChallengeSnapshot(page.url(), bodyText, "tiktok");
    if (check.status !== "signed_in") {
      return {
        status: check.status === "challenge" ? "needs_human_action" : "needs_login",
        screenshotFile: await this.saveShot(page, `${channel.id}-tiktok-gate`),
        message: check.reason ?? "TikTok session gate",
      };
    }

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

    await clickToPublish(submitBtn, run);
    await page.waitForTimeout(4000);
    const postText = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
    const gateAfter = detectAuthOrChallengeSnapshot(page.url(), postText, "tiktok");
    const shot = await this.saveShot(page, `${channel.id}-tiktok-done`);
    if (gateAfter.status === "challenge") {
      return { status: "needs_human_action", screenshotFile: shot, message: gateAfter.reason ?? "TikTok challenge" };
    }

    return {
      status: "published",
      screenshotFile: shot,
      message: "TikTok Studio submitted (posted now).",
    };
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
      const dateInput = page.locator('input[aria-label*="date" i], #datepicker-trigger input').first();
      if (await dateInput.isVisible().catch(() => false)) {
        await dateInput.click();
        await page.keyboard.press("Control+A");
        await page.keyboard.insertText(`${monthName} ${day}, ${year}`);
        await page.keyboard.press("Enter");
      }
      const timeInput = page.locator('input[aria-label*="time" i], #time-of-day-container input').first();
      if (await timeInput.isVisible().catch(() => false)) {
        await timeInput.click();
        await page.keyboard.press("Control+A");
        await page.keyboard.insertText(scheduledTime12h);
        await page.keyboard.press("Enter");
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
    if (await confirmAnywayBtn.isVisible({ timeout: 3500 }).catch(() => false)) {
      await confirmAnywayBtn.click();
      await page.waitForTimeout(2500);
    }

    await page.waitForTimeout(2000);
    const uploadDialog = page.locator("ytcp-uploads-dialog, ytcp-video-share-dialog").first();
    const shareLink = await uploadDialog
      .locator('a[href*="youtu.be/"], a[href*="youtube.com/shorts/"], a[href*="youtube.com/watch"]')
      .first()
      .getAttribute("href")
      .catch(() => undefined);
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
          : `Scheduled YouTube video for ${job.targetDate} ${channel.defaultPostTime}.`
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
    await clickToPublish(postBtn, run);

    await Promise.race([
      page.getByText(/your post was sent/i).first().waitFor({ state: "visible", timeout: 10_000 }),
      postBtn.waitFor({ state: "detached", timeout: 10_000 }),
    ]).catch(() => {});
    await page.waitForTimeout(2500);

    const alertText = (await page.locator('[role="alert"]').first().innerText().catch(() => "")).trim();
    if (alertText && /already said|something went wrong|limit|failed|couldn'?t/i.test(alertText)) {
      return {
        status: "failed",
        screenshotFile: await this.saveShot(page, `${channel.id}-x-err`),
        message: `X rejected post: ${alertText.slice(0, 200)}`,
      };
    }

    const expectedHandleSlug = normalizeHandle(job.handle);
    const statusHref = await page
      .evaluate((handleSlug: string) => {
        const toastLink = document
          .querySelector('[role="alert"] a[href*="/status/"], [data-testid="toast"] a[href*="/status/"]')
          ?.getAttribute("href");
        if (toastLink) return toastLink;
        const links = Array.from(document.querySelectorAll('a[href*="/status/"]'))
          .map(a => a.getAttribute("href") || "")
          .filter(Boolean);
        if (handleSlug) {
          const own = links.find(href => href.toLowerCase().includes(`/${handleSlug}/status/`));
          if (own) return own;
        }
        return links[0] || undefined;
      }, expectedHandleSlug)
      .catch(() => undefined);
    const remoteUrl = statusHref ? new URL(statusHref, "https://x.com").toString() : undefined;
    const remoteId = remoteUrl ? /\/status\/(\d+)/.exec(remoteUrl)?.[1] : undefined;

    const shot = await this.saveShot(page, `${channel.id}-x-done`);
    return {
      status: "published",
      remoteUrl,
      remoteId,
      screenshotFile: shot,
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
    await clickToPublish(shareBtn, run);
    await page.getByText(/your reel has been shared|reel shared|post shared/i).first().waitFor({ state: "visible", timeout: 60_000 }).catch(() => {});
    await page.waitForTimeout(3000);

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
      await page.keyboard.insertText(this.buildPostCopy(job));
      const publishBtn = page.getByRole("button", { name: /publish|share|post/i }).last();
      if (await publishBtn.isVisible().catch(() => false) && !(await publishBtn.isDisabled().catch(() => true))) {
        await clickToPublish(publishBtn, run);
        await page.waitForTimeout(3500);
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
      await clickToPublish(postBtn, run);
      await page.waitForTimeout(3500);
      return {
        status: "published",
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
    await page.keyboard.insertText(this.buildPostCopy(job).slice(0, 500));
    const postBtn = page.getByRole("button", { name: /^post$/i }).last();
    if (await postBtn.isVisible().catch(() => false) && !(await postBtn.isDisabled().catch(() => true))) {
      await clickToPublish(postBtn, run);
      await page.waitForTimeout(3000);
      return {
        status: "published",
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

import type { BootstrapPayload, PublishJob } from "./types";

export {
  formatBytes as formatBytesCompact,
  formatRelativeDateLabel,
  formatRelativeTime,
  formatTime12h,
  formatTimeDisplay,
} from "./format";

let writes = 0;

/**
 * Counts requests that may have changed something on the server. An answer from before a write is never
 * trusted as "still current" afterwards.
 */
export const writeCount = () => writes;

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const isWrite = Boolean(init?.method && init.method !== "GET");
  if (isWrite) writes += 1;
  try {
    const res = await fetch(url, {
      cache: "no-store",
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; ok?: boolean };
    if (!res.ok) {
      throw new Error(data.error ?? `Request failed (${res.status})`);
    }
    return data;
  } finally {
    if (isWrite) writes += 1;
  }
}

/** Buttons stay off while the page waits for the server, so the wait has to end at some point. */
const ANSWER_LIMIT_MS = 30_000;
const NO_ANSWER = "Vespera did not answer in time. Please try again.";

const withTimestamp = (url: string) => `${url}${url.includes("?") ? "&" : "?"}_ts=${Date.now()}`;

export type BootstrapAnswer =
  | { changed: false }
  | { changed: true; data: BootstrapPayload; etag: string | null };

/** Everything the app shows. With the ETag of what is on screen, an unchanged answer costs almost nothing. */
export async function fetchBootstrap(etag: string | null): Promise<BootstrapAnswer> {
  const signal = AbortSignal.timeout(ANSWER_LIMIT_MS);
  try {
    const res = await fetch(withTimestamp("/api/bootstrap"), {
      cache: "no-store",
      signal,
      headers: etag ? { "If-None-Match": etag } : {},
    });
    if (res.status === 304) return { changed: false };
    const data = (await res.json().catch(() => ({}))) as BootstrapPayload & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
    // An answer that breaks off halfway arrives here as an empty one.
    if (signal.aborted || !Array.isArray(data.jobs)) throw new Error(NO_ANSWER);
    return { changed: true, data, etag: res.headers.get("ETag") };
  } catch (err) {
    if (signal.aborted) throw new Error(NO_ANSWER);
    throw err;
  }
}

export const api = {
  get: <T>(url: string) => requestJson<T>(url, { method: "GET" }),
  getFresh: async <T>(url: string): Promise<T> => {
    const signal = AbortSignal.timeout(ANSWER_LIMIT_MS);
    try {
      const data = await requestJson<T>(withTimestamp(url), { method: "GET", signal });
      // An answer that breaks off halfway arrives here as an empty one.
      if (!signal.aborted) return data;
    } catch (err) {
      if (!signal.aborted) throw err;
    }
    throw new Error(NO_ANSWER);
  },
  post: <T>(url: string, body?: unknown) =>
    requestJson<T>(url, { method: "POST", body: body !== undefined ? JSON.stringify(body) : "{}" }),
  put: <T>(url: string, body?: unknown) =>
    requestJson<T>(url, { method: "PUT", body: body !== undefined ? JSON.stringify(body) : "{}" }),
  patch: <T>(url: string, body?: unknown) =>
    requestJson<T>(url, { method: "PATCH", body: body !== undefined ? JSON.stringify(body) : "{}" }),
  del: <T>(url: string) => requestJson<T>(url, { method: "DELETE" }),
};

export interface UploadedMedia {
  path: string;
  sha256?: string;
  bytes?: number;
}

/** Sends a file to the server's media folder. XHR, because `fetch` cannot report upload progress. */
export function uploadMedia(
  kind: "video" | "cover" | "captions",
  file: File,
  { onProgress, signal }: { onProgress?: (percent: number) => void; signal?: AbortSignal } = {},
): Promise<UploadedMedia> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/media/upload?kind=${kind}&filename=${encodeURIComponent(file.name)}`, true);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = evt => {
      if (evt.lengthComputable && evt.total > 0) onProgress?.(Math.round((evt.loaded / evt.total) * 100));
    };
    xhr.onload = () => {
      let json: { ok?: boolean; path?: string; sha256?: string; bytes?: number; error?: string } = {};
      try {
        json = JSON.parse(xhr.responseText || "{}");
      } catch {
        // A proxy can answer with a page instead of JSON; the status below says enough.
      }
      if (xhr.status < 200 || xhr.status >= 300 || !json.ok || !json.path) {
        reject(new Error(json.error || `Upload failed (${xhr.status}).`));
        return;
      }
      resolve({ path: json.path, sha256: json.sha256, bytes: json.bytes });
    };
    xhr.onerror = () => reject(new Error("Network error during file upload."));
    xhr.onabort = () => reject(new DOMException("Upload stopped.", "AbortError"));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    if (signal?.aborted) reject(new DOMException("Upload stopped.", "AbortError"));
    else xhr.send(file);
  });
}

export async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback on insecure HTTP origins or headless contexts.
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.top = "-9999px";
    el.style.left = "-9999px";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function normalizeUrlInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function statusColorClasses(status: string): string {
  switch (status) {
    case "published":
    case "signed_in":
      return "bg-emerald-500/12 text-[var(--text-success)] border-emerald-500/30";
    case "scheduled":
      return "bg-sky-500/12 text-[var(--text-info)] border-sky-500/30";
    case "held":
      return "bg-[var(--status-violet)]/12 text-[var(--status-violet)] border-[var(--status-violet)]/30";
    case "queued":
    case "draft":
    case "unconnected":
      return "bg-amber-500/12 text-[var(--text-warning)] border-amber-500/30";
    case "running":
      return "bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-primary)]/35";
    case "needs_login":
    case "needs_human_action":
    case "wrong_account":
    case "logged_out":
    case "challenge":
    case "failed":
      return "bg-rose-500/12 text-[var(--text-danger)] border-rose-500/30";
    default:
      return "bg-zinc-500/12 text-[var(--text-secondary)] border-zinc-500/30";
  }
}

export interface JobErrorDiagnosis {
  headline: string;
  detail: string;
  nextSteps: string[];
  suggestLiveBrowser: boolean;
  suggestRetry: boolean;
}

function platformDisplayName(platform: string): string {
  switch (platform.toLowerCase()) {
    case "x":
      return "X";
    case "youtube":
      return "YouTube";
    case "tiktok":
      return "TikTok";
    case "instagram":
      return "Instagram";
    case "facebook":
      return "Facebook";
    case "reddit":
      return "Reddit";
    case "threads":
      return "Threads";
    default:
      return platform.toUpperCase();
  }
}

/** The server starts the message with this when an upload broke off after the post was sent. */
export function saysMaybePublic(message?: string): boolean {
  return Boolean(message?.startsWith("This post may be public already."));
}

/** The same rule as on the server: stopped here, but the platform can still have it. */
export function mayBePublic(job: PublishJob): boolean {
  if (!["failed", "needs_login", "needs_human_action", "cancelled", "draft"].includes(job.status)) return false;
  return saysMaybePublic(job.lastError) || Boolean(job.remoteId && !job.payload.remoteDeletedAt);
}

export function diagnoseJobError(job: {
  platform: string;
  handle?: string;
  lastError?: string;
  status?: string;
}): JobErrorDiagnosis | null {
  const raw = job.lastError?.trim() ?? "";
  if (!raw && job.status !== "failed" && job.status !== "needs_login" && job.status !== "needs_human_action") {
    return null;
  }

  const pName = platformDisplayName(job.platform);
  const handleLabel = job.handle ? ` (${job.handle})` : "";
  const lower = raw.toLowerCase();

  // First, because the rest of the message can name a timeout or a sign-in, and a retry would be wrong here.
  if (saysMaybePublic(raw)) {
    return {
      headline: "This post may be public already",
      detail: `The upload to ${pName}${handleLabel} broke off after the post was sent, so Vespera cannot tell whether it went out. It does not try again by itself.`,
      nextSteps: [
        `Check on ${pName} whether the post is there.`,
        "If it is, set the status below to published and save.",
        "If it is not, click Publish / Schedule at the bottom.",
      ],
      suggestLiveBrowser: true,
      suggestRetry: false,
    };
  }

  if (
    lower.includes("rendered a blank page") ||
    lower.includes("home ui did not render") ||
    (job.platform === "x" && (lower.includes("fileinput") || lower.includes("tweettextarea_0") || lower.includes("did not render its file upload input")))
  ) {
    return {
      headline: `${pName} composer stayed blank and never loaded the uploader`,
      detail: `${pName}${handleLabel} returned an empty page or blocked shell instead of the post composer, so Vespera could not attach the video.`,
      nextSteps: [
        "Check the failure screenshot below to confirm whether the page rendered blank or showed a sign-in gate.",
        `Click Open ${pName} in Live Browser to reload the saved session (or sign in again if prompted).`,
        `Once ${pName} loads normally, click Retry ${pName} Now, or Skip ${pName} Slot if other platforms are already live.`,
      ],
      suggestLiveBrowser: true,
      suggestRetry: true,
    };
  }

  if (
    lower.includes("accounts.google.com") ||
    lower.includes("accountchooser") ||
    lower.includes("redirected to youtube sign-in") ||
    (lower.includes("redirected to ") && lower.includes("sign-in")) ||
    lower.includes("logged out") ||
    job.status === "needs_login"
  ) {
    return {
      headline: `${pName} session expired and needs sign-in`,
      detail: `${pName}${handleLabel} redirected to a sign-in page instead of the creator studio.`,
      nextSteps: [
        `Click Open ${pName} in Live Browser to sign in once.`,
        `Close Live Browser once signed in, then click Retry ${pName} Now.`,
      ],
      suggestLiveBrowser: true,
      suggestRetry: true,
    };
  }

  if (lower.includes("verify it's you") || lower.includes("confirm it's really you") || lower.includes("challenge")) {
    return {
      headline: `${pName} requested security verification`,
      detail: `${pName}${handleLabel} paused for a 2FA or human verification prompt.`,
      nextSteps: [
        `Click Open ${pName} in Live Browser and complete the verification prompt.`,
        `Click Retry ${pName} Now once verification clears.`,
      ],
      suggestLiveBrowser: true,
      suggestRetry: true,
    };
  }

  if (lower.includes("oops, something went wrong") || lower.includes("unexpected problems")) {
    return {
      headline: "YouTube Studio failed to load ('Oops, something went wrong')",
      detail: "Usually caused by stale Google cookies or a temporary Studio glitch.",
      nextSteps: [
        "Click Retry YouTube Now first to see if Studio recovers on a fresh tab.",
        "If it fails again, click Open YouTube in Live Browser and refresh the Google session.",
      ],
      suggestLiveBrowser: true,
      suggestRetry: true,
    };
  }

  if (lower.includes("locator('#textbox')") || (lower.includes("locator.waitfor") && lower.includes("textbox"))) {
    return {
      headline: "YouTube Studio upload dialog stayed blank before title entry",
      detail: "The upload modal opened without rendering the title field, typically due to a stale Studio session.",
      nextSteps: [
        "Inspect the failure screenshot below to check Studio's state.",
        "Click Open YouTube in Live Browser to verify the channel session, then retry.",
      ],
      suggestLiveBrowser: true,
      suggestRetry: true,
    };
  }

  if (lower.includes("wrong youtube channel") || lower.includes("wrong_account") || lower.includes("does not match expected")) {
    return {
      headline: `Wrong ${pName} account is active in the browser profile`,
      detail: raw.split(/\r?\n/)[0]?.slice(0, 220) || `Expected ${job.handle ?? pName}.`,
      nextSteps: [
        `Click Open ${pName} in Live Browser and switch to ${job.handle || pName}.`,
        `Click Retry ${pName} Now once the matching account is active.`,
      ],
      suggestLiveBrowser: true,
      suggestRetry: true,
    };
  }

  if (
    lower.includes("daily upload limit") ||
    lower.includes("verify your phone") ||
    lower.includes("copyright block") ||
    lower.includes("duplicate") ||
    lower.includes("policy/community guidelines")
  ) {
    return {
      headline: raw.split(/\r?\n/)[0]?.slice(0, 180) || `${pName} rejected the upload`,
      detail: `${pName} returned a platform upload restriction that cannot be bypassed by auto-retrying.`,
      nextSteps: [
        "Review the screenshot below and platform restriction details.",
        `Open ${pName} in Live Browser if phone verification or studio confirmation is required.`,
      ],
      suggestLiveBrowser: true,
      suggestRetry: false,
    };
  }

  if (lower.includes("timeout") && lower.includes("exceeded")) {
    return {
      headline: `${pName} page element timed out before finishing`,
      detail: `Vespera waited for the ${pName} upload/post control, but the page did not finish loading in time.`,
      nextSteps: [
        "Check the failure screenshot below to see what the page rendered.",
        `Click Open ${pName} in Live Browser to inspect the session, or Retry ${pName} Now.`,
      ],
      suggestLiveBrowser: true,
      suggestRetry: true,
    };
  }

  return {
    headline: raw.split(/\r?\n/)[0]?.slice(0, 180) || `${pName} slot requires attention`,
    detail: raw.split(/\r?\n/)[0]?.slice(0, 240) || `Review the ${pName} session and execution history below.`,
    nextSteps: [
      "Check the screenshot and execution history below.",
      `Click Open ${pName} in Live Browser or Retry ${pName} Now.`,
    ],
    suggestLiveBrowser: true,
    suggestRetry: true,
  };
}

export function formatFriendlyError(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (saysMaybePublic(trimmed)) return trimmed.split(/\r?\n/)[0];
  if (lower.includes("accounts.google.com") || lower.includes("accountchooser") || lower.includes("redirected to youtube sign-in")) {
    return "YouTube session expired. Click Open Live Browser to sign in once.";
  }
  if (lower.includes("redirected to ") && lower.includes("sign-in")) {
    return trimmed.replace(/\s*\(https?:\/\/[^)]+\)/g, "");
  }
  if (lower.includes("oops, something went wrong") || lower.includes("unexpected problems")) {
    return "YouTube Studio failed to load ('Oops, something went wrong'). Sign in once via Live Browser or retry.";
  }
  if (lower.includes("locator('#textbox')") || (lower.includes("locator.waitfor") && lower.includes("textbox"))) {
    return "YouTube Studio upload dialog stayed blank before title entry (likely stale session or Studio hiccup).";
  }
  if (lower.includes("rendered a blank page") || lower.includes("home ui did not render")) {
    return trimmed.split(/\r?\n/)[0]?.slice(0, 180) ?? trimmed;
  }
  if (lower.includes("fileinput") || lower.includes("tweettextarea_0")) {
    return "X composer stayed blank (uploader never loaded). Open X in Live Browser to inspect or refresh session.";
  }
  if (lower.includes("verify it's you") || lower.includes("confirm it's really you")) {
    return "Google requested 'Verify it's you' 2FA confirmation. Open Live Browser once to verify.";
  }
  if (lower.includes("wrong youtube channel") || lower.includes("wrong_account") || lower.includes("does not match expected")) {
    return trimmed.split(/\r?\n/)[0]?.slice(0, 180) ?? trimmed;
  }
  if (lower.includes("intercepts pointer events")) {
    return "A YouTube Studio popup blocked the Next button. Click Retry after updating.";
  }
  if (lower.includes("timeout") && lower.includes("exceeded")) {
    return "Page control did not load in time. Inspect the screenshot or open Live Browser.";
  }
  return trimmed.split(/\r?\n/)[0]?.slice(0, 180) ?? trimmed;
}

/** The offset of `timeZone` at this instant, such as "-04:00". */
function offsetAt(instant: number, timeZone: string): string | null {
  const part = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
    .formatToParts(instant)
    .find(p => p.type === "timeZoneName")?.value;
  if (part === "GMT") return "+00:00";
  const match = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(part ?? "");
  return match ? `${match[1]}${match[2].padStart(2, "0")}:${match[3] ?? "00"}` : null;
}

export function buildChannelZonedIso(targetDate: string, timeHHMM: string, timeZone?: string): string {
  const safeTime = /^\d{2}:\d{2}$/.test(timeHHMM) ? timeHHMM : "10:00";
  const base = `${targetDate}T${safeTime}:00`;
  if (!timeZone) return base;
  try {
    const wallAsUtc = Date.parse(`${base}Z`);
    const guess = offsetAt(wallAsUtc, timeZone);
    if (!guess) return base;
    // On the days the clocks change, the offset at the real instant can differ from the first guess.
    return `${base}${offsetAt(Date.parse(`${base}${guess}`), timeZone) ?? guess}`;
  } catch {
    return base;
  }
}

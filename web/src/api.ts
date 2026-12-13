async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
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
}

export const api = {
  get: <T>(url: string) => requestJson<T>(url, { method: "GET" }),
  getFresh: <T>(url: string) => {
    const sep = url.includes("?") ? "&" : "?";
    return requestJson<T>(`${url}${sep}_ts=${Date.now()}`, { method: "GET" });
  },
  post: <T>(url: string, body?: unknown) =>
    requestJson<T>(url, { method: "POST", body: body !== undefined ? JSON.stringify(body) : "{}" }),
  put: <T>(url: string, body?: unknown) =>
    requestJson<T>(url, { method: "PUT", body: body !== undefined ? JSON.stringify(body) : "{}" }),
  patch: <T>(url: string, body?: unknown) =>
    requestJson<T>(url, { method: "PATCH", body: body !== undefined ? JSON.stringify(body) : "{}" }),
  del: <T>(url: string) => requestJson<T>(url, { method: "DELETE" }),
};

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
      return "bg-emerald-500/12 text-emerald-400 border-emerald-500/30";
    case "scheduled":
      return "bg-sky-500/12 text-sky-400 border-sky-500/30";
    case "queued":
    case "draft":
    case "unconnected":
      return "bg-amber-500/12 text-amber-400 border-amber-500/30";
    case "running":
      return "bg-indigo-500/15 text-indigo-400 border-indigo-500/35";
    case "needs_login":
    case "needs_human_action":
    case "wrong_account":
    case "logged_out":
    case "challenge":
    case "failed":
      return "bg-rose-500/12 text-rose-400 border-rose-500/30";
    default:
      return "bg-zinc-500/12 text-zinc-400 border-zinc-500/30";
  }
}

export function formatTimeDisplay(isoOrDatetime: string): string {
  const m = /T(\d{2}:\d{2})/.exec(isoOrDatetime);
  return m ? m[1] : isoOrDatetime.slice(0, 10);
}

export function formatTime12h(isoOrTime: string): string {
  const m = /(?:T|^)(\d{2}):(\d{2})/.exec(isoOrTime.trim());
  if (!m) return formatTimeDisplay(isoOrTime);
  const hh = Number(m[1]);
  const mm = m[2];
  if (!Number.isFinite(hh)) return formatTimeDisplay(isoOrTime);
  const period = hh >= 12 ? "PM" : "AM";
  const hr12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${hr12}:${mm} ${period}`;
}

export function formatRelativeDateLabel(isoDate: string, todayIso = new Date().toLocaleDateString("en-CA")): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
  const [ty, tm, td] = todayIso.split("-").map(Number);
  const [y, m, d] = isoDate.split("-").map(Number);
  const todayMs = Date.UTC(ty, (tm || 1) - 1, td || 1);
  const targetMs = Date.UTC(y, (m || 1) - 1, d || 1);
  const diffDays = Math.round((targetMs - todayMs) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Tomorrow";
  if (diffDays === -1) return "Yesterday";
  return new Date(targetMs).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function formatBytesCompact(bytes?: number): string {
  if (!bytes || bytes <= 0) return "No file";
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export function formatFriendlyError(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes("accounts.google.com") || lower.includes("accountchooser") || lower.includes("redirected to youtube sign-in")) {
    return "YouTube session expired — click Fix Login to sign in once via Live Browser.";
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
  if (lower.includes("verify it's you") || lower.includes("confirm it's really you")) {
    return "Google requested 'Verify it's you' 2FA confirmation — open Live Browser once to verify.";
  }
  if (lower.includes("wrong youtube channel") || lower.includes("wrong_account") || lower.includes("does not match expected")) {
    return trimmed.split(/\r?\n/)[0]?.slice(0, 180) ?? trimmed;
  }
  if (lower.includes("intercepts pointer events")) {
    return "A YouTube Studio popup blocked the Next button — click Retry after updating.";
  }
  if (lower.includes("timeout") && lower.includes("exceeded")) {
    const firstLine = trimmed.split(/\r?\n/)[0] ?? trimmed;
    return `Browser timed out waiting for page element (${firstLine.slice(0, 100)}).`;
  }
  return trimmed.split(/\r?\n/)[0]?.slice(0, 180) ?? trimmed;
}

export function formatRelativeTime(iso?: string): string {
  if (!iso) return "Never";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Unknown";
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (Math.abs(diffSec) < 60) return diffSec >= 0 ? "Just now" : "In <1m";
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return diffMin > 0 ? `${diffMin}m ago` : `In ${Math.abs(diffMin)}m`;
  const diffHr = Math.round(diffMin / 60);
  if (Math.abs(diffHr) < 48) return diffHr > 0 ? `${diffHr}h ago` : `In ${Math.abs(diffHr)}h`;
  const diffDay = Math.round(diffHr / 24);
  return diffDay > 0 ? `${diffDay}d ago` : `In ${Math.abs(diffDay)}d`;
}

export function buildChannelZonedIso(targetDate: string, timeHHMM: string, timeZone?: string): string {
  const safeTime = /^\d{2}:\d{2}$/.test(timeHHMM) ? timeHHMM : "10:00";
  const base = `${targetDate}T${safeTime}:00`;
  if (!timeZone) return base;
  try {
    const [y, m, d] = targetDate.split("-").map(Number);
    const [hh, mm] = safeTime.split(":").map(Number);
    const approxUtc = new Date(Date.UTC(y, (m || 1) - 1, d || 1, hh || 10, mm || 0));
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "shortOffset",
    }).formatToParts(approxUtc);
    const tzPart = parts.find(p => p.type === "timeZoneName")?.value ?? "";
    const match = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(tzPart);
    if (!match) return base;
    const sign = match[1];
    const hrs = match[2].padStart(2, "0");
    const mins = (match[3] ?? "00").padStart(2, "0");
    return `${base}${sign}${hrs}:${mins}`;
  } catch {
    return base;
  }
}

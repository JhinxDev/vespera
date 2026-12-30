/**
 * One set of number, date and time formats for the whole web app. A missing or broken value is shown as
 * `MISSING`, never as "NaN", "undefined" or a lonely "%".
 */

export const MISSING = "—";

const isNumber = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** 12,345 */
export function formatNumber(n?: number | null): string {
  return isNumber(n) ? n.toLocaleString("en-US") : MISSING;
}

/** 950, 1.2K, 3.45M */
export function formatCompact(n?: number | null): string {
  if (!isNumber(n)) return MISSING;
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return n.toLocaleString("en-US");
}

/** 42% (or 42.5% with one digit) */
export function formatPercent(n?: number | null, digits = 0): string {
  return isNumber(n) ? `${n.toFixed(digits)}%` : MISSING;
}

/** 42s, 1m 05s, 1h 02m */
export function formatDuration(seconds?: number | null): string {
  if (!isNumber(seconds) || seconds < 0) return MISSING;
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (total < 3600) return `${Math.floor(total / 60)}m ${pad(total % 60)}s`;
  return `${Math.floor(total / 3600)}h ${pad(Math.floor((total % 3600) / 60))}m`;
}

export function formatBytes(bytes?: number | null): string {
  if (!isNumber(bytes) || bytes <= 0) return "No file";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "Just now", "5m ago", "In 2h", "Never" */
export function formatRelativeTime(iso?: string, now = Date.now()): string {
  if (!iso) return "Never";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Unknown";
  const diffSec = Math.round((now - ms) / 1000);
  if (Math.abs(diffSec) < 60) return diffSec >= 0 ? "Just now" : "In <1m";
  const diffMin = Math.round(diffSec / 60);
  if (Math.abs(diffMin) < 60) return diffMin > 0 ? `${diffMin}m ago` : `In ${Math.abs(diffMin)}m`;
  const diffHr = Math.round(diffMin / 60);
  if (Math.abs(diffHr) < 48) return diffHr > 0 ? `${diffHr}h ago` : `In ${Math.abs(diffHr)}h`;
  const diffDay = Math.round(diffHr / 24);
  return diffDay > 0 ? `${diffDay}d ago` : `In ${Math.abs(diffDay)}d`;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A plain date (YYYY-MM-DD) keeps its day in every time zone; an instant is shown in `timeZone` or local. */
function toDate(value: string): { date: Date; utcOnly: boolean } | null {
  const utcOnly = DATE_ONLY.test(value);
  const date = new Date(utcOnly ? `${value}T00:00:00Z` : value);
  return Number.isNaN(date.getTime()) ? null : { date, utcOnly };
}

function format(value: string | undefined, options: Intl.DateTimeFormatOptions, timeZone?: string): string {
  const parsed = value ? toDate(value) : null;
  if (!parsed) return value || MISSING;
  const zone = parsed.utcOnly ? "UTC" : timeZone;
  try {
    return new Intl.DateTimeFormat("en-US", { ...options, timeZone: zone }).format(parsed.date);
  } catch {
    // An unknown time zone falls back to the browser's own.
    return new Intl.DateTimeFormat("en-US", options).format(parsed.date);
  }
}

/** "Tue, Dec 29", with the year when it is not the current one. */
export function formatDate(value?: string, timeZone?: string): string {
  const year = value ? new Date(value).getUTCFullYear() : NaN;
  const withYear = Number.isFinite(year) && year !== new Date().getUTCFullYear();
  return format(value, { weekday: "short", month: "short", day: "numeric", ...(withYear && { year: "numeric" }) }, timeZone);
}

/** "Tue, Dec 29, 3:12 PM" */
export function formatDateTime(iso?: string, timeZone?: string): string {
  return format(iso, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }, timeZone);
}

/** "Dec 29, 3:12 PM EST", for records where the zone matters. */
export function formatDateTimeZoned(iso?: string, timeZone?: string): string {
  return format(
    iso,
    { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" },
    timeZone,
  );
}

export function formatTimeDisplay(isoOrDatetime: string): string {
  const m = /T(\d{2}:\d{2})/.exec(isoOrDatetime);
  return m ? m[1] : isoOrDatetime.slice(0, 10);
}

/** The wall time written in the string, as "3:12 PM". */
export function formatTime12h(isoOrTime: string): string {
  const m = /(?:T|^)(\d{2}):(\d{2})/.exec(isoOrTime.trim());
  if (!m) return formatTimeDisplay(isoOrTime);
  const hh = Number(m[1]);
  const period = hh >= 12 ? "PM" : "AM";
  const hr12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${hr12}:${m[2]} ${period}`;
}

/** "Today", "Tomorrow", "Yesterday", otherwise "Tue, Dec 29". */
export function formatRelativeDateLabel(isoDate: string, todayIso = new Date().toLocaleDateString("en-CA")): string {
  if (!DATE_ONLY.test(isoDate)) return isoDate || MISSING;
  const day = (value: string) => Date.parse(`${value}T00:00:00Z`);
  const diffDays = Math.round((day(isoDate) - day(todayIso)) / 86_400_000);
  if (diffDays === 0) return "Today";
  if (diffDays === 1) return "Tomorrow";
  if (diffDays === -1) return "Yesterday";
  return formatDate(isoDate);
}

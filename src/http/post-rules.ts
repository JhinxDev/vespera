import { extname } from "node:path";

/** What Vespera accepts from a request, the same over REST and MCP. Each check throws before anything changes. */

export function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// ---------------- Files ----------------

export const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

export const contentTypeOf = (file: string, fallback = "application/octet-stream") =>
  MIME_MAP[extname(file).toLowerCase()] ?? fallback;

const MEDIA = {
  video: [".mp4", ".mov", ".webm", ".m4v"],
  image: [".jpg", ".jpeg", ".png", ".webp", ".gif"],
  captions: [".srt", ".vtt", ".sbv"],
} as const;

export type MediaKind = keyof typeof MEDIA;

export function isMediaFile(path: string, kind: MediaKind): boolean {
  return !path.includes("\0") && (MEDIA[kind] as readonly string[]).includes(extname(path).toLowerCase());
}

/** A post must only point at media. Anything else on the disk could be read back through it. */
export function checkMediaPath(field: string, value: unknown, kind: MediaKind): void {
  if (value === undefined || value === null || value === "") return;
  if (isMediaFile(String(value), kind)) return;
  const names = MEDIA[kind].join(", ");
  throw badRequest(`${field} must be ${kind === "image" ? "an image" : `a ${kind}`} file (${names}). Nothing was changed.`);
}

/** These platforms take no text on its own. */
const VIDEO_PLATFORMS = new Set(["youtube", "tiktok", "instagram"]);

export function checkHasVideo(platforms: string[], status: string, videoPath: unknown): void {
  if (videoPath || (status !== "queued" && status !== "scheduled")) return;
  const missing = platforms.filter(platform => VIDEO_PLATFORMS.has(platform));
  if (missing.length === 0) return;
  throw badRequest(`A post for ${missing.join(" and ")} needs a videoPath. Save it as a draft until the video is there. Nothing was changed.`);
}

// ---------------- Addresses ----------------

/**
 * The address for a browser or a webhook. Anything else can end up as a command line switch of the
 * browser, or make it open a local file.
 */
export function checkWebUrl(field: string, value: unknown): string {
  const text = String(value).trim();
  if (/^https?:\/\//i.test(text) && URL.canParse(text)) return text;
  throw badRequest(`${field} must be a web address that starts with http:// or https://. Nothing was changed.`);
}

/** Like checkWebUrl, but leaves an empty or missing field as it is. */
export function optionalWebUrl(field: string, value: unknown): string | undefined {
  return value === undefined || value === null || String(value).trim() === "" ? undefined : checkWebUrl(field, value);
}

// ---------------- Days and times ----------------

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_AND_TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?$/i;
const HAS_ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

/** Date.parse turns 30 February into 2 March, so the calendar is checked here. */
function isDay(text: string): boolean {
  const match = DAY.exec(text);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function checkPublishAt(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  const match = DAY_AND_TIME.exec(text);
  if (match && isDay(match[1]) && Number.isFinite(Date.parse(text))) return text;
  throw badRequest("publishAt must be a date and time like 2026-03-07T10:00:00-05:00. Nothing was changed.");
}

function checkTargetDate(value: unknown): string {
  if (typeof value === "string" && isDay(value)) return value;
  throw badRequest("targetDate must be a day like 2026-03-07. Nothing was changed.");
}

/** A time zone that is no time zone would break every page that shows a time of this channel. */
export function checkTimeZone(value: unknown): string {
  const timeZone = String(value).trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    throw badRequest(`'${timeZone}' is not a time zone. Use a name like America/Toronto. Nothing was changed.`);
  }
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export function checkClock(value: unknown): string {
  if (CLOCK.test(String(value))) return String(value);
  throw badRequest(`'${String(value)}' is not a time. Use 24 hours, like 09:30. Nothing was changed.`);
}

/** The channel's time zone, or UTC when the saved name is not one. */
function zoneOf(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

/** What a clock in this time zone shows at that moment, and how far it is from UTC. */
function clockIn(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? "00";
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  const time = `${get("hour")}:${get("minute")}:${get("second")}`;
  const offset = Math.round((Date.parse(`${day}T${time}Z`) - Math.floor(instant / 1000) * 1000) / 60_000);
  return { day, time, offset };
}

/**
 * A day and a time of day in a time zone, written with its offset. A time that the clocks skip in
 * spring moves forward, and one that they repeat in autumn means the first of the two.
 */
export function zonedIso(day: string, time: string, timeZone: string): string {
  const zone = zoneOf(timeZone);
  const wall = Date.parse(`${day}T${time.length === 5 ? `${time}:00` : time}Z`);
  const offsets = [-1, 1].map(side => clockIn(wall + side * 86_400_000, zone).offset);
  const fitting = offsets.map(offset => wall - offset * 60_000).filter((at, i) => clockIn(at, zone).offset === offsets[i]);
  const instant = fitting.length > 0 ? Math.min(...fitting) : wall - offsets[0] * 60_000;
  const shown = clockIn(instant, zone);
  const minutes = Math.abs(shown.offset);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${shown.day}T${shown.time}${shown.offset < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** The day in the channel's time zone. A time without an offset already is a local one. */
function dayOf(publishAt: string, timeZone: string): string {
  return HAS_ZONE.test(publishAt) ? clockIn(Date.parse(publishAt), zoneOf(timeZone)).day : publishAt.slice(0, 10);
}

/** Either the day that is written in publishAt or the day the channel sees at that moment. */
export function daysAgree(targetDate: string, publishAt: string, timeZone: string): boolean {
  return publishAt.slice(0, 10) === targetDate || dayOf(publishAt, timeZone) === targetDate;
}

function timeOf(publishAt: string, timeZone: string, fallback: string): string {
  const match = DAY_AND_TIME.exec(publishAt);
  if (!match || !Number.isFinite(Date.parse(publishAt))) return fallback;
  return HAS_ZONE.test(publishAt) ? clockIn(Date.parse(publishAt), zoneOf(timeZone)).time : publishAt.slice(11).padEnd(8, ":00").slice(0, 8);
}

export interface ChannelClock {
  timezone: string;
  defaultPostTime: string;
}

export interface Slot {
  targetDate: string;
  publishAt: string;
}

const postTimeOf = (channel: ChannelClock) =>
  CLOCK.test(channel.defaultPostTime) ? channel.defaultPostTime : "10:00";

const disagree = () =>
  badRequest("targetDate and publishAt name different days. Send one of them, or both for the same day. Nothing was changed.");

/** The slot of a new post. Vespera fills in whichever of the two is missing. */
export function newSlot(input: { targetDate?: unknown; publishAt?: unknown }, channel: ChannelClock): Slot {
  const publishAt = input.publishAt === undefined || input.publishAt === null ? undefined : checkPublishAt(input.publishAt);
  const targetDate = input.targetDate === undefined || input.targetDate === null ? undefined : checkTargetDate(input.targetDate);
  if (publishAt) {
    if (targetDate && !daysAgree(targetDate, publishAt, channel.timezone)) throw disagree();
    return { targetDate: targetDate ?? dayOf(publishAt, channel.timezone), publishAt };
  }
  const day = targetDate ?? clockIn(Date.now(), zoneOf(channel.timezone)).day;
  return { targetDate: day, publishAt: zonedIso(day, postTimeOf(channel), channel.timezone) };
}

/**
 * The new slot of a changed post, or nothing when neither value changes. Only a value that differs
 * counts, because the web app sends both with every save.
 */
export function changedSlot(
  input: { targetDate?: unknown; publishAt?: unknown },
  current: Slot,
  channel: ChannelClock,
): Partial<Slot> {
  const publishAt =
    input.publishAt === undefined || input.publishAt === current.publishAt ? undefined : checkPublishAt(input.publishAt);
  const targetDate =
    input.targetDate === undefined || input.targetDate === current.targetDate ? undefined : checkTargetDate(input.targetDate);
  if (publishAt) {
    if (targetDate && !daysAgree(targetDate, publishAt, channel.timezone)) throw disagree();
    return { publishAt, targetDate: targetDate ?? dayOf(publishAt, channel.timezone) };
  }
  if (!targetDate) return {};
  const time = timeOf(current.publishAt, channel.timezone, postTimeOf(channel));
  return { targetDate, publishAt: zonedIso(targetDate, time, channel.timezone) };
}

/** For a bulk move, which needs both, and whose posts can belong to channels in different time zones. */
export function checkBulkSlot(targetDate: unknown, publishAt: unknown, timeZones: string[]): Slot {
  const slot = { targetDate: checkTargetDate(targetDate), publishAt: checkPublishAt(publishAt) };
  const zones = timeZones.length > 0 ? timeZones : ["UTC"];
  if (!zones.every(zone => daysAgree(slot.targetDate, slot.publishAt, zone))) throw disagree();
  return slot;
}

// ---------------- Wording ----------------

/** Says why nothing happens with some posts. Empty when no post waits for an account. */
export function describePausedPosts(count: number, of = ""): string {
  if (count === 0) return "";
  const posts = of ? `${count} of ${of}` : count === 1 ? "1 post" : `${count} posts`;
  return `${posts} ${count === 1 ? "waits" : "wait"} on an account that is switched off.`;
}

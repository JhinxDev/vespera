/**
 * Plain calendar dates (YYYY-MM-DD), the weeks and months built from them, and the time of a post as a
 * clock in its channel's zone shows it.
 */
import { formatDate, formatTime12h } from "../../format";
import type { VideoGroup } from "../../jobGroups";
import type { ChannelConfig } from "../../types";
import { instantOf, wallTimeAt, wallTimeOf } from "../../zonedTime";

const DAY_MS = 86_400_000;
const toUtc = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const toIso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const addDays = (iso: string, days: number) => toIso(toUtc(iso) + days * DAY_MS);

export const daysBetween = (from: string, to: string) => Math.round((toUtc(to) - toUtc(from)) / DAY_MS);

/** Monday is 0, Sunday is 6. */
const weekdayOf = (iso: string) => (new Date(toUtc(iso)).getUTCDay() + 6) % 7;

export const mondayOf = (iso: string) => addDays(iso, -weekdayOf(iso));

export const weekDates = (monday: string) => Array.from({ length: 7 }, (_, i) => addDays(monday, i));

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** The month that is `offset` months away from the one of `todayIso`. */
export function monthOf(todayIso: string, offset: number) {
  const [year, month] = todayIso.split("-").map(Number);
  const first = new Date(Date.UTC(year, month - 1 + offset, 1));
  const firstIso = toIso(first.getTime());
  const length = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return {
    title: first.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }),
    leadingBlanks: weekdayOf(firstIso),
    dates: Array.from({ length }, (_, i) => addDays(firstIso, i)),
  };
}

/** "Dec 30" */
export const shortDate = (iso: string) =>
  new Date(toUtc(iso)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** "Dec 29 to Jan 4, 2027" */
export const weekLabel = (monday: string) => {
  const sunday = addDays(monday, 6);
  return `${shortDate(monday)} to ${shortDate(sunday)}, ${sunday.slice(0, 4)}`;
};

export const dayLabel = (iso: string) => formatDate(iso);

/** Today in the channels' time zone when they share one, else the browser's. */
export function todayFor(channels: Array<Pick<ChannelConfig, "timezone">>, nowMs = Date.now()): string {
  const zones = new Set(channels.map(channel => channel.timezone));
  return wallTimeAt(nowMs, zones.size === 1 ? [...zones][0] : undefined).date;
}

const HAS_OFFSET = /(z|[+-]\d\d:?\d\d)$/i;

/** The instant at which a post is due, in milliseconds. */
export function postInstant(publishAt: string, timeZone?: string): number {
  return HAS_OFFSET.test(publishAt) ? Date.parse(publishAt) : instantOf(wallTimeOf(publishAt, timeZone), timeZone);
}

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "10:00 AM" on the channel's clock, with the zone when that is not the browser's: "10:00 AM GMT+9". */
export function clockLabel(publishAt: string, timeZone?: string): string {
  const time = formatTime12h(wallTimeOf(publishAt, timeZone).time || publishAt);
  if (!timeZone || timeZone === browserZone) return time;
  try {
    const zoneName = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
      .formatToParts(postInstant(publishAt, timeZone))
      .find(part => part.type === "timeZoneName")?.value;
    return zoneName ? `${time} ${zoneName}` : time;
  } catch {
    // A channel with a mistyped zone, or a post without a real time, must not take the page down.
    return time;
  }
}

/** The videos of every date, in the order in which they go out, paused ones last. */
export function videosByDate(
  groups: VideoGroup[],
  zoneOf: (channelId: string) => string | undefined,
): Map<string, VideoGroup[]> {
  const at = (group: VideoGroup) => postInstant(group.publishAt, zoneOf(group.channelId)) || 0;
  const days = new Map<string, VideoGroup[]>();
  const order = (a: VideoGroup, b: VideoGroup) =>
    Number(a.isPaused) - Number(b.isPaused) || at(a) - at(b) || a.channelId.localeCompare(b.channelId);
  for (const group of [...groups].sort(order)) {
    const list = days.get(group.targetDate);
    if (list) list.push(group);
    else days.set(group.targetDate, [group]);
  }
  return days;
}

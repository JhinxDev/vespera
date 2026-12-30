/**
 * Dates and times of a post are wall times in the channel's time zone, while the browser can be anywhere.
 * These turn one into the other.
 */
import { buildChannelZonedIso } from "./api";

export interface WallTime {
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM, 24 hours */
  time: string;
}

/** What a clock in `timeZone` shows at this instant. Without a zone, the browser's own clock. */
export function wallTimeAt(instant: number | Date, timeZone?: string): WallTime {
  let parts: Intl.DateTimeFormatPart[];
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  try {
    parts = new Intl.DateTimeFormat("en-US", { ...options, timeZone }).formatToParts(instant);
  } catch {
    parts = new Intl.DateTimeFormat("en-US", options).formatToParts(instant);
  }
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? "";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}

/**
 * The date and time of a stored publishing time, in the channel's zone. A time without an offset already
 * is a wall time and stays as written.
 */
export function wallTimeOf(publishAt: string, timeZone?: string): WallTime {
  const written = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/.exec(publishAt);
  const hasOffset = /(z|[+-]\d\d:?\d\d)$/i.test(publishAt);
  const instant = Date.parse(publishAt);
  if (hasOffset && Number.isFinite(instant)) return wallTimeAt(instant, timeZone);
  return { date: written?.[1] ?? "", time: written?.[2] ?? "" };
}

export const isWallTime = ({ date, time }: WallTime) => /^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{2}:\d{2}$/.test(time);

/** The instant of a wall time in the channel's zone, in milliseconds. */
export function instantOf({ date, time }: WallTime, timeZone?: string): number {
  return Date.parse(buildChannelZonedIso(date, time, timeZone));
}

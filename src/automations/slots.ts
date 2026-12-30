/** Days and times as the channel's clock shows them, so that a slot keeps its hour all year. */
import { zonedIso, type Slot } from "../http/post-rules.js";

const DAY_MS = 86_400_000;

/** The day and time of day in a time zone. A time without an offset already is a local one. */
export function wallTime(publishAt: string, timeZone: string): { day: string; time: string } | undefined {
  if (!Number.isFinite(Date.parse(publishAt))) return undefined;
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(publishAt)) {
    return { day: publishAt.slice(0, 10), time: publishAt.slice(11, 19).padEnd(8, ":00") };
  }
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(Date.parse(publishAt));
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = format(timeZone);
  } catch {
    parts = format("UTC");
  }
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? "00";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}:${get("second")}` };
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

const slotAt = (publishAt: string): Slot => ({ targetDate: publishAt.slice(0, 10), publishAt });

/**
 * The next slot of a repeating post: the same time of day, whole days later. With `after`, the slots
 * up to that moment are skipped.
 */
export function nextRepeatSlot(publishAt: string, timeZone: string, repeatDays: number, after?: number): Slot | undefined {
  const local = wallTime(publishAt, timeZone);
  if (!local || !(repeatDays > 0)) return undefined;
  const start = Date.parse(zonedIso(local.day, local.time, timeZone));
  const at = (steps: number): string => {
    if (Number.isInteger(repeatDays)) return zonedIso(addDays(local.day, steps * repeatDays), local.time, timeZone);
    const moved = wallTime(new Date(start + steps * repeatDays * DAY_MS).toISOString(), timeZone)!;
    return zonedIso(moved.day, moved.time, timeZone);
  };
  let steps = after === undefined ? 1 : Math.max(1, Math.floor((after - start) / (repeatDays * DAY_MS)));
  while (after !== undefined && Date.parse(at(steps)) <= after) steps += 1;
  return slotAt(at(steps));
}

/** The minute a post is due, to compare slots that are written in different ways. */
export function slotMinute(publishAt: string, timeZone: string): number | undefined {
  const local = wallTime(publishAt, timeZone);
  return local ? Math.floor(Date.parse(zonedIso(local.day, local.time, timeZone)) / 60_000) : undefined;
}

/** The first day whose slot at `time` is now or still to come and that no post has. */
export function nextFreeSlot(time: string, timeZone: string, taken: Set<number>, now = Date.now()): Slot {
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : "10:00";
  let day = wallTime(new Date(now).toISOString(), timeZone)!.day;
  // A slot in the running minute still counts: the post is due now.
  const thisMinute = Math.floor(now / 60_000);
  for (;;) {
    const publishAt = zonedIso(day, clock, timeZone);
    const minute = Math.floor(Date.parse(publishAt) / 60_000);
    if (minute >= thisMinute && !taken.has(minute)) return slotAt(publishAt);
    day = addDays(day, 1);
  }
}

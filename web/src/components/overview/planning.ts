/** What goes out next, what went out last, and how far ahead each channel is planned. */
import { isPausedJob, type ActiveAccounts, type VideoGroup } from "../../jobGroups";
import type { ChannelConfig, JobStatus, PublishJob } from "../../types";
import { daysBetween, postInstant } from "../calendar/days";

const WAITING: ReadonlySet<JobStatus> = new Set(["queued", "scheduled", "running"]);
/** A queued post this long past its time is late. */
const LATE_AFTER_MS = 60_000;

type ZoneOf = (channelId: string) => string | undefined;

export interface UpcomingVideo {
  group: VideoGroup;
  /** The post of this video that goes out next. */
  job: PublishJob;
  at: number;
  late: boolean;
}

/** Videos with a post still to go out, soonest first. */
export function listUpcoming(groups: VideoGroup[], zoneOf: ZoneOf, nowMs: number): UpcomingVideo[] {
  return groups
    .flatMap(group => {
      const [next] = group.activeJobs
        .filter(job => WAITING.has(job.status) && !group.pausedJobs.includes(job))
        .map(job => ({ job, at: postInstant(job.publishAt, zoneOf(job.channelId)) }))
        .sort((a, b) => a.at - b.at);
      if (!next) return [];
      const late = next.job.status === "queued" && next.at < nowMs - LATE_AFTER_MS;
      return [{ group, job: next.job, at: next.at, late }];
    })
    .sort((a, b) => a.at - b.at);
}

/** Late videos come first as their own day. The rest keeps the date of the video in its channel. */
export function groupByDay(videos: UpcomingVideo[]): Array<{ day: string; videos: UpcomingVideo[] }> {
  const days = new Map<string, UpcomingVideo[]>();
  for (const video of videos) {
    const day = video.late ? "late" : video.job.targetDate;
    const list = days.get(day);
    if (list) list.push(video);
    else days.set(day, [video]);
  }
  return [...days].map(([day, list]) => ({ day, videos: list }));
}

/** Videos that have gone out somewhere and wait for nothing, the newest first. */
export function listLatest(groups: VideoGroup[], limit: number): Array<{ group: VideoGroup; job: PublishJob }> {
  return groups
    .flatMap(group => {
      if (group.hasQueued) return [];
      const [newest] = group.activeJobs
        .filter(job => job.status === "published")
        .sort((a, b) => Date.parse(b.publishAt) - Date.parse(a.publishAt));
      return newest ? [{ group, job: newest }] : [];
    })
    .sort((a, b) => Date.parse(b.job.publishAt) - Date.parse(a.job.publishAt))
    .slice(0, limit);
}

export interface Runway {
  /** The last date that has a post waiting, from today on. */
  lastDate?: string;
  daysAhead?: number;
  next?: PublishJob;
}

/** How far ahead a channel is planned. Posts of switched-off accounts do not count. */
export function channelRunway(
  jobs: PublishJob[],
  channel: Pick<ChannelConfig, "id" | "timezone">,
  active: ActiveAccounts,
  today: string,
): Runway {
  const waiting = jobs.filter(
    job =>
      job.channelId === channel.id &&
      WAITING.has(job.status) &&
      active.has(`${job.channelId}:${job.platform}`) &&
      !isPausedJob(job, active),
  );
  const dates = waiting.map(job => job.targetDate).filter(date => date >= today);
  const lastDate = dates.sort().at(-1);
  const [next] = [...waiting].sort(
    (a, b) => postInstant(a.publishAt, channel.timezone) - postInstant(b.publishAt, channel.timezone),
  );
  return { lastDate, daysAhead: lastDate ? daysBetween(today, lastDate) : undefined, next };
}

/** A channel that posts on a schedule and runs out within three days. */
export function runsOutSoon(channel: ChannelConfig, runway: Runway): boolean {
  if (channel.cadenceMode === "ad_hoc" || !channel.connections.some(connection => connection.enabled)) return false;
  return runway.daysAhead === undefined || runway.daysAhead <= 3;
}

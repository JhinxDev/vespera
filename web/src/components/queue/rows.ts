/** Which videos the queue shows, in which order, and which posts an action on them may touch. */
import { mayBePublic } from "../../api";
import { jobUrgencyRank, type VideoGroup } from "../../jobGroups";
import type { AccountCheck, JobStatus, PublishJob } from "../../types";
import { instantOf, wallTimeAt } from "../../zonedTime";

export const QUEUE_FILTERS = [
  { id: "all", label: "All", always: true },
  { id: "queued", label: "Queued", always: true },
  { id: "held", label: "On hold" },
  { id: "published", label: "Published", always: true },
  { id: "paused", label: "Paused" },
  { id: "missing", label: "Not on platform" },
  { id: "attention", label: "Needs attention" },
  { id: "failed", label: "Failed" },
  { id: "draft", label: "Draft" },
  { id: "cancelled", label: "Cancelled" },
] as const;

export type QueueStatusFilter = (typeof QUEUE_FILTERS)[number]["id"];

/** Posts that Vespera has as published but that their platform does not list, by post id. */
export function missingPostIds(checks: AccountCheck[] = []): ReadonlySet<string> {
  return new Set(checks.flatMap(check => check.missing.map(post => post.jobId)));
}

const isGone = (group: VideoGroup) => group.jobs.every(job => job.status === "cancelled");

/** It is out somewhere and nothing waits to go out. A draft that is left over does not count. */
const isDone = (group: VideoGroup) =>
  group.hasPublished && !group.hasQueued && !group.hasHeld && !group.hasAttention;

export function matchesFilter(group: VideoGroup, filter: QueueStatusFilter, missing: ReadonlySet<string>): boolean {
  if (filter === "cancelled") return group.hasCancelled;
  if (isGone(group)) return false;
  switch (filter) {
    case "all":
      return true;
    case "queued":
      return group.hasQueued;
    case "held":
      return group.hasHeld;
    case "published":
      return isDone(group);
    case "paused":
      return group.pausedJobs.length > 0;
    case "missing":
      return group.activeJobs.some(job => missing.has(job.id));
    case "attention":
      return group.hasAttention;
    case "failed":
      return group.hasFailed;
    case "draft":
      return group.hasDraft;
  }
}

export function countFilters(groups: VideoGroup[], missing: ReadonlySet<string>): Record<QueueStatusFilter, number> {
  return Object.fromEntries(
    QUEUE_FILTERS.map(filter => [filter.id, groups.filter(group => matchesFilter(group, filter.id, missing)).length]),
  ) as Record<QueueStatusFilter, number>;
}

export function matchesSearch(group: VideoGroup, search: string, channelName: string): boolean {
  const words = search.trim().toLowerCase();
  if (!words) return true;
  const posts = group.jobs.map(job => `${job.platform} ${job.handle} ${job.lastError ?? ""}`).join(" ");
  return `${group.title} ${group.episode} ${group.targetDate} ${channelName} ${posts}`.toLowerCase().includes(words);
}

const timeOf = (value: string) => Date.parse(value) || 0;

/** The most urgent first, then the earliest. Paused videos come at the end. */
export function sortByUrgency(groups: VideoGroup[]): VideoGroup[] {
  return [...groups].sort(
    (a, b) =>
      Number(a.isPaused) - Number(b.isPaused) ||
      jobUrgencyRank(a.status) - jobUrgencyRank(b.status) ||
      timeOf(a.nextPublishAt ?? a.publishAt) - timeOf(b.nextPublishAt ?? b.publishAt),
  );
}

export const sortNewestFirst = (groups: VideoGroup[]) =>
  [...groups].sort((a, b) => timeOf(b.publishAt) - timeOf(a.publishAt));

/** The parts of the "All" list: what is still to come, what waits on a switched-off account, what is out. */
export function splitRows(groups: VideoGroup[]) {
  return {
    upcoming: sortByUrgency(groups.filter(group => !group.isPaused && !isDone(group))),
    paused: sortByUrgency(groups.filter(group => group.isPaused)),
    published: sortNewestFirst(groups.filter(isDone)),
  };
}

/** A selection never keeps a video that is not on screen. */
export function pruneSelection(selected: string[], visible: ReadonlySet<string>): string[] {
  const kept = selected.filter(key => visible.has(key));
  return kept.length === selected.length ? selected : kept;
}

/** The posts of the selected videos. Cancelled ones count only in the list of cancelled posts. */
export function selectedPosts(rows: VideoGroup[], selected: string[], filter: QueueStatusFilter): PublishJob[] {
  const byKey = new Map(rows.map(row => [row.key, row]));
  return selected.flatMap(key => {
    const row = byKey.get(key);
    if (!row) return [];
    return filter === "cancelled" ? row.jobs : row.activeJobs;
  });
}

const STOPPED: ReadonlySet<JobStatus> = new Set(["failed", "needs_login", "needs_human_action"]);

/**
 * What "Retry" puts back in the queue: stopped posts, and cancelled ones in the list of cancelled posts.
 * A draft is never queued this way, and a post that may be public already needs a look first.
 */
export function retryTargets(posts: PublishJob[], filter: QueueStatusFilter): PublishJob[] {
  return posts.filter(
    job => (STOPPED.has(job.status) || (filter === "cancelled" && job.status === "cancelled")) && !mayBePublic(job),
  );
}

/** What "Retry all failed" puts back in the queue, from the videos on screen. */
export function failedPosts(rows: VideoGroup[]): PublishJob[] {
  return rows.flatMap(row => row.issueJobs).filter(job => job.status === "failed" && !mayBePublic(job));
}

/** What is public stays public, so there is nothing to cancel there. */
export const cancelTargets = (posts: PublishJob[]) =>
  posts.filter(job => job.status !== "published" && job.status !== "cancelled");

type Zones = Array<string | undefined>;

/** Whether this clock time is over in one of these time zones. A post that moves there would go out at once. */
export const isPastSlot = (date: string, time: string, zones: Zones, nowMs: number): boolean =>
  zones.some(zone => instantOf({ date, time }, zone) <= nowMs);

/** The first day on which this clock time is still to come in all of these time zones. */
export function nextDayFor(time: string, zones: Zones, nowMs: number): string {
  const today = zones.map(zone => wallTimeAt(nowMs, zone).date).sort()[0] ?? wallTimeAt(nowMs).date;
  for (let days = 0; days < 3; days += 1) {
    const day = new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
    if (!isPastSlot(day, time, zones, nowMs)) return day;
  }
  return today;
}

/** One request per time zone, so that the same clock time means that time in every channel. */
export function groupByZone(posts: PublishJob[], zoneOf: (channelId: string) => string | undefined) {
  const zones = new Map<string | undefined, string[]>();
  for (const post of posts) {
    const zone = zoneOf(post.channelId);
    const ids = zones.get(zone);
    if (ids) ids.push(post.id);
    else zones.set(zone, [post.id]);
  }
  return [...zones].map(([zone, jobIds]) => ({ zone, jobIds }));
}

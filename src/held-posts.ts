import type { VesperaStore } from "./db.js";
import type { OfflineBreak, PublishJob } from "./types.js";

/**
 * Held posts: what happens to posts that Vespera missed while it was off.
 *
 * Such a post may be public already, cancelled or moved. That is the normal case after a backup was
 * restored, because the older database still lists it as waiting. So after a long break these posts
 * wait until someone releases or cancels them.
 */

export const HOLD_AFTER_OFFLINE_MINUTES = { default: 30, min: 5, max: 10_080 } as const;

export const HELD_POST_MESSAGE =
  "This post is on hold because Vespera was off for a while. Check that it is not public yet, then release it.";

/**
 * Judges a break by the time Vespera last said it was running. No time at all counts as a long break:
 * a database from before this check has none, and a backup of it must not publish by itself. The same
 * goes for a time in the future, because either the clock or the database is wrong then.
 */
export function wasOffTooLong(lastAliveAt: string | undefined, nowMs: number, limitMinutes: number): boolean {
  const lastAliveMs = Date.parse(lastAliveAt ?? "");
  if (!Number.isFinite(lastAliveMs)) return true;
  return Math.abs(nowMs - lastAliveMs) > limitMinutes * 60_000;
}

export interface HeldPostsReport {
  count: number;
  holdAfterOfflineMinutes: number;
  lastBreak?: OfflineBreak;
  jobs: PublishJob[];
}

/**
 * While the server is stopped nobody has held the missed posts yet. Doing it here means a restored
 * database can be checked with the CLI before Vespera starts for the first time.
 */
function holdMissedPosts(store: VesperaStore): void {
  const { newBreak, jobs } = store.findMissedJobs();
  if (newBreak || jobs.length > 0) store.checkIn();
}

export function getHeldPosts(store: VesperaStore): HeldPostsReport {
  holdMissedPosts(store);
  const jobs = store.listJobs({ status: "held" });
  return {
    count: jobs.length,
    holdAfterOfflineMinutes: store.getAutomationSettings().holdAfterOfflineMinutes,
    lastBreak: store.getLastBreak(),
    jobs,
  };
}

/** For whoever just ran the due posts and wonders why some did not go out. */
export function getHeldPostsHint(store: VesperaStore): string | undefined {
  const count = store.countHeldJobs() + store.findMissedJobs().jobs.length;
  return count > 0 ? describeHeldPosts(count) : undefined;
}

export type HeldPostsAction = "release" | "cancel";

export interface HeldPostsChange {
  action: HeldPostsAction;
  count: number;
  jobs: PublishJob[];
  /** Asked for, but not on hold (any more). */
  skippedIds: string[];
  /** What happens next, in plain words. */
  message: string;
}

/**
 * Releases or cancels held posts. Needs either their ids or an explicit `all`, never an empty request.
 * `all` means the posts that were on hold when it was asked for, not ones that nobody has seen yet.
 */
export function changeHeldPosts(
  store: VesperaStore,
  action: HeldPostsAction,
  selection: { jobIds?: unknown; all?: unknown },
): HeldPostsChange {
  const ids = Array.isArray(selection.jobIds) ? selection.jobIds.map(String).filter(Boolean) : [];
  const all = selection.all === true;
  if (all === ids.length > 0) {
    throw Object.assign(new Error(`Say which posts to ${action}: either their ids or all of them.`), { statusCode: 400 });
  }

  const heldBefore = store.listJobs({ status: "held" }).map(job => job.id);
  holdMissedPosts(store);
  const wanted = all ? heldBefore : [...new Set(ids)];
  const jobs = action === "release" ? store.releaseHeldJobs(wanted) : store.cancelHeldJobs(wanted);
  if (!all && jobs.length === 0) {
    throw Object.assign(new Error("None of these posts is on hold."), { statusCode: 404 });
  }
  const changedIds = new Set(jobs.map(job => job.id));
  return {
    action,
    count: jobs.length,
    jobs,
    skippedIds: wanted.filter(id => !changedIds.has(id)),
    message: [describeChange(store, action, jobs), all ? describeNewlyHeld(store.countHeldJobs()) : ""].filter(Boolean).join(" "),
  };
}

export function countPosts(count: number): string {
  return count === 1 ? "1 post" : `${count} posts`;
}

export function describeHeldPosts(count: number): string {
  return count === 1
    ? "1 post is on hold because Vespera was off for a while. It did not go out."
    : `${count} posts are on hold because Vespera was off for a while. They did not go out.`;
}

function describeNewlyHeld(count: number): string {
  return count === 0 ? "" : `${countPosts(count)} went on hold just now. Look at the list before you decide.`;
}

function describeChange(store: VesperaStore, action: HeldPostsAction, jobs: PublishJob[]): string {
  if (jobs.length === 0) return "No posts were on hold.";
  if (action === "cancel") return `Cancelled ${countPosts(jobs.length)}.`;

  const released = `Released ${countPosts(jobs.length)}.`;
  if (store.getSetting("auto_scheduler_enabled") !== "true") {
    return `${released} Auto-Post is paused, so nothing goes out until you turn it on or run due posts.`;
  }
  const runnable = new Set(store.listRunnableJobs().map(job => job.id));
  const goingOut = jobs.filter(job => runnable.has(job.id)).length;
  if (goingOut === jobs.length) {
    return `${released} Vespera publishes ${goingOut === 1 ? "it" : "them"} within the next few minutes.`;
  }
  if (goingOut === 0) return `${released} Nothing goes out yet: the time has not come, or the account is paused.`;
  return `${released} Vespera publishes ${goingOut} within the next few minutes. The rest wait for their time or a paused account.`;
}

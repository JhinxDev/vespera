import type { VesperaStore } from "./db.js";
import type { OfflineBreak, PublishJob } from "./types.js";

/**
 * Held posts: what happens to posts that Vespera missed while it was off.
 *
 * Such a post may be public already, cancelled or moved. That is the normal case after a backup was
 * restored, because the older database still lists it as waiting. So after a long break these posts
 * wait until someone releases or cancels them. The same goes for posts that were due while their account
 * was switched off, once it is switched on again.
 */

export const HOLD_AFTER_OFFLINE_MINUTES = { default: 30, min: 5, max: 10_080 } as const;

export const HELD_POST_MESSAGE =
  "This post is on hold, because it was overdue when Vespera or its account came back. Check that it is not public yet, then release it.";

export const NO_HOLD_BY_HAND_MESSAGE = "Vespera puts posts on hold by itself. Use 'draft' to keep a post back.";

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

export function getHeldPosts(store: VesperaStore): HeldPostsReport {
  // While the server is stopped nobody has held the missed posts yet. Doing it here means a restored
  // database can be checked with the CLI before Vespera starts for the first time.
  const missed = store.findMissedJobs();
  if (missed.newBreak || missed.jobs.length > 0) store.checkIn();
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
  // Also counts as a sign of life. Without the server running, a released post would otherwise go
  // back on hold at the next start, even right after the release.
  store.checkIn();
  const wanted = all ? heldBefore : [...new Set(ids)];
  const jobs = action === "release" ? store.releaseHeldJobs(wanted) : store.cancelHeldJobs(wanted);
  if (!all && jobs.length === 0) {
    throw Object.assign(new Error("None of these posts is on hold."), { statusCode: 404 });
  }
  const changedIds = new Set(jobs.map(job => job.id));
  const skippedIds = wanted.filter(id => !changedIds.has(id));
  const notes = [
    describeChange(store, action, jobs),
    skippedIds.length > 0 ? `Skipped ${countPosts(skippedIds.length)} that ${skippedIds.length === 1 ? "was" : "were"} not on hold.` : "",
    all ? describeNewlyHeld(store.countHeldJobs()) : "",
  ];
  return { action, count: jobs.length, jobs, skippedIds, message: notes.filter(Boolean).join(" ") };
}

export function countPosts(count: number): string {
  return count === 1 ? "1 post" : `${count} posts`;
}

export function describeHeldPosts(count: number): string {
  return count === 1
    ? "1 post is on hold. It was overdue when Vespera or its account came back, so it did not go out by itself."
    : `${count} posts are on hold. They were overdue when Vespera or their account came back, so they did not go out by themselves.`;
}

function describeNewlyHeld(count: number): string {
  return count === 0 ? "" : `${countPosts(count)} went on hold just now. Look at the list before you decide.`;
}

function describeChange(store: VesperaStore, action: HeldPostsAction, jobs: PublishJob[]): string {
  if (jobs.length === 0) return "No posts were on hold.";
  if (action === "cancel") {
    const repeating = jobs.filter(job => job.payload.repeatIntervalDays).length;
    return `Cancelled ${countPosts(jobs.length)}.${repeating > 0 ? ` That also ends the repeats of ${countPosts(repeating)}.` : ""}`;
  }

  const released = `Released ${countPosts(jobs.length)}.`;
  const runnable = new Set(store.listRunnableJobs().map(job => job.id));
  const goingOut = jobs.filter(job => runnable.has(job.id)).length;
  if (goingOut === 0) return `${released} Nothing goes out yet: the time has not come, or the account is paused.`;
  if (store.getSetting("auto_scheduler_enabled") !== "true") {
    return `${released} Auto-Post is paused, so nothing goes out until you turn it on or run due posts.`;
  }
  const when = goingOut === 1 ? "within the next few minutes" : "one after another, starting within the next few minutes";
  if (goingOut === jobs.length) return `${released} Vespera publishes ${goingOut === 1 ? "it" : "them"} ${when}.`;
  return `${released} Vespera publishes ${goingOut} of them ${when}. The rest wait for their time or a paused account.`;
}

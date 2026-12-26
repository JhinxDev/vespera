import type { ExecutionResult, JobStatus, PublishJob } from "./types.js";

/**
 * What keeps a post from going out twice.
 *
 * An upload can break off after Vespera has sent the post. Nobody can tell from here whether it is
 * public then, so it is never tried again by itself. Someone has to look first.
 *
 * This text is always the first line of the saved message. Alerts show only that line, and the queue
 * and the web app recognize such a post by it.
 */
export const MAYBE_PUBLIC_MESSAGE =
  "This post may be public already. Check it on the platform before you publish it again.";

/** Goes after "Not started:" or "Not deleted:". */
export const UPLOADING_MESSAGE = "this post is being uploaded right now. Wait until that has ended.";

export const UPLOAD_STARTED_NOTICE =
  "The upload of this post has already started, so the old version may still go out. Your change only counts if the upload fails.";

export function maybePublic(reason: string, details: Partial<ExecutionResult> = {}): ExecutionResult {
  return { ...details, status: "needs_human_action", message: `${MAYBE_PUBLIC_MESSAGE}\n${reason}` };
}

export function saysMaybePublic(message: string | undefined): boolean {
  return Boolean(message?.startsWith(MAYBE_PUBLIC_MESSAGE));
}

/** For a post that was out, and that someone then stopped in Vespera only. */
export const STOPPED_HERE_MESSAGE = maybePublic("It was out already, and someone only stopped it in Vespera.").message;

/** What went wrong, without the first line. For notes about the account instead of the post. */
export function reasonOf(message: string): string {
  return saysMaybePublic(message) ? message.slice(MAYBE_PUBLIC_MESSAGE.length).trim() : message;
}

/** Public, or handed over to the platform with a time. */
export function isOut(post: Pick<PublishJob, "status">): boolean {
  return post.status === "published" || post.status === "scheduled";
}

const STOPPED: JobStatus[] = ["failed", "needs_login", "needs_human_action", "cancelled", "draft"];

export function isStopped(status: JobStatus): boolean {
  return STOPPED.includes(status);
}

/**
 * Stopped here, but the platform can still have it: its upload broke off after it was sent, or it was
 * out once and someone only cancelled it in Vespera. Before it goes out again, someone has to look.
 */
export function mayBePublic(post: PublishJob): boolean {
  if (!isStopped(post.status)) return false;
  return saysMaybePublic(post.lastError) || Boolean(post.remoteId && !post.payload.remoteDeletedAt);
}

/**
 * The saved message after someone gave a post another status. As long as the post is stopped, it keeps
 * saying that it may be public. Not every platform tells Vespera an id, so nothing else would show it.
 */
export function messageAfterChange(post: PublishJob, status: JobStatus, message: string | undefined): string | undefined {
  if (!isStopped(status)) return saysMaybePublic(message) ? undefined : message;
  if (saysMaybePublic(post.lastError)) return post.lastError;
  const wasOut = mayBePublic(post) || (isOut(post) && !post.payload.remoteDeletedAt);
  return wasOut ? STOPPED_HERE_MESSAGE : message;
}

/** An answer like this says nothing about the post: the platform may have published it all the same. */
export function isUnclearHttpAnswer(status: number): boolean {
  return status >= 500 || status === 408;
}

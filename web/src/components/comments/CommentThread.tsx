import { ArrowLeft, CheckCircle2, ExternalLink, EyeOff, Heart, Mail, MailOpen, RotateCcw, ThumbsUp } from "lucide-react";
import type { ReactNode } from "react";
import type { ChannelComment, CommentReplyItem } from "../../types";
import { Avatar } from "./Avatar";
import { canCommentHeart, canCommentLike, canCommentReply } from "./platforms";

export type CommentAction = "done" | "undone" | "remove" | "putBack" | "read" | "unread";

interface Props {
  comment: ChannelComment;
  channelName: string;
  platformName: string;
  /** The action that waits for the server. */
  busy: string | null;
  onAction: (action: CommentAction) => void;
  onReact: (action: "like" | "heart", reply?: CommentReplyItem) => void;
  onMention: (handle: string) => void;
  /** Present on a phone, where the thread takes the place of the list. */
  onBack?: () => void;
  composer: ReactNode;
}

function status(comment: ChannelComment): { text: string; color: string } {
  if (comment.isDismissed) return { text: "Removed from the inbox", color: "text-[var(--text-muted)]" };
  if (comment.repliedByOwner) return { text: "You replied", color: "text-[var(--text-success)]" };
  if (comment.isHandled) return { text: "Done, no reply needed", color: "text-[var(--text-success)]" };
  return { text: "Waiting for your reply", color: "text-[var(--text-warning)]" };
}

export function CommentThread({ comment, channelName, platformName, busy, onAction, onReact, onMention, onBack, composer }: Props) {
  const { text: statusText, color } = status(comment);
  const link = comment.commentUrl || comment.videoUrl;
  const liveActions = !comment.isDismissed;
  const reacting = busy?.startsWith("react:") ?? false;
  const ownReplyMissing =
    comment.repliedByOwner &&
    comment.ownerReplyText &&
    !comment.replies.some(r => r.isOwnerReply && r.text.trim() === comment.ownerReplyText.trim());

  return (
    <article
      aria-label={`Comment by ${comment.authorName}`}
      className="vsp-card min-w-0 p-4 sm:p-5 min-[1900px]:grid min-[1900px]:grid-cols-2 min-[1900px]:items-start min-[1900px]:gap-8"
    >
      <div className="min-w-0 space-y-4">
        {onBack && (
          <button type="button" className="vsp-button" onClick={onBack}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back to comments
          </button>
        )}

        <header className="flex items-start gap-3">
          <Avatar name={comment.authorName} url={comment.authorAvatarUrl} className="h-10 w-10" />
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold break-words text-[var(--text-primary)]">{comment.authorName}</h2>
            <p className="text-xs text-[var(--text-muted)]">
              {channelName} on {platformName}
              {comment.publishedLabel ? `, ${comment.publishedLabel}` : ""}
            </p>
            {comment.videoTitle && (
              <p className="mt-0.5 text-[13px] break-words text-[var(--text-secondary)]">
                {comment.videoUrl ? (
                  <a href={comment.videoUrl} target="_blank" rel="noreferrer" className="vsp-tap inline-flex items-center hover:underline">
                    {comment.videoTitle}
                  </a>
                ) : (
                  comment.videoTitle
                )}
              </p>
            )}
          </div>
        </header>

        <p className="text-[15px] leading-relaxed break-words whitespace-pre-wrap text-[var(--text-primary)]">{comment.text}</p>

        <p className={`text-[13px] font-semibold ${color}`}>{statusText}</p>

        <div className="flex flex-wrap gap-2">
          {comment.isDismissed ? (
            <button type="button" className="vsp-button" disabled={busy !== null} onClick={() => onAction("putBack")}>
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              Put back in the inbox
            </button>
          ) : (
            !comment.repliedByOwner && (
              <button
                type="button"
                className="vsp-button"
                disabled={busy !== null}
                onClick={() => onAction(comment.isHandled ? "undone" : "done")}
              >
                {comment.isHandled ? <RotateCcw className="h-4 w-4" aria-hidden="true" /> : <CheckCircle2 className="h-4 w-4" aria-hidden="true" />}
                {comment.isHandled ? "Undo done" : "Done"}
              </button>
            )
          )}
          {liveActions && canCommentLike(comment.platform) && (
            <button type="button" className="vsp-button" aria-pressed={comment.likedByOwner} disabled={reacting} onClick={() => onReact("like")}>
              <ThumbsUp className={`h-4 w-4 ${comment.likedByOwner ? "fill-current text-[var(--accent-text)]" : ""}`} aria-hidden="true" />
              {comment.likedByOwner ? "Liked" : "Like"}
              {comment.likeCount > 0 && <span className="tabular-nums text-[var(--text-muted)]">{comment.likeCount}</span>}
            </button>
          )}
          {liveActions && canCommentHeart(comment.platform) && (
            <button type="button" className="vsp-button" aria-pressed={comment.heartedByOwner} disabled={reacting} onClick={() => onReact("heart")}>
              <Heart className={`h-4 w-4 ${comment.heartedByOwner ? "fill-current text-[var(--text-danger)]" : ""}`} aria-hidden="true" />
              {comment.heartedByOwner ? "Hearted" : "Heart"}
            </button>
          )}
          {link && (
            <a className="vsp-button" href={link} target="_blank" rel="noreferrer">
              Open on {platformName}
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </a>
          )}
          {liveActions && (
            <>
              <button
                type="button"
                className="vsp-icon-button"
                disabled={busy !== null}
                onClick={() => onAction(comment.isRead ? "unread" : "read")}
                title={comment.isRead ? "Mark as unread" : "Mark as read"}
                aria-label={comment.isRead ? "Mark as unread" : "Mark as read"}
              >
                {comment.isRead ? <MailOpen className="h-4 w-4" aria-hidden="true" /> : <Mail className="h-4 w-4" aria-hidden="true" />}
              </button>
              <button
                type="button"
                className="vsp-icon-button"
                disabled={busy !== null}
                onClick={() => onAction("remove")}
                title="Remove from the inbox"
                aria-label="Remove from the inbox"
              >
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              </button>
            </>
          )}
        </div>

        {comment.replies.length > 0 && (
          <ul aria-label="Replies" className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
            {comment.replies.map(reply => (
              <li key={reply.id} className="py-3">
                <div className="flex items-center gap-2">
                  <Avatar name={reply.authorName} url={reply.authorAvatarUrl} className="h-7 w-7" />
                  <p className="min-w-0 flex-1 text-[13px] break-words">
                    <span className="font-semibold text-[var(--text-primary)]">{reply.isOwnerReply ? "You" : reply.authorName}</span>
                    <span className="ml-2 text-xs text-[var(--text-muted)]">{reply.publishedLabel}</span>
                  </p>
                </div>
                <p className="mt-1 pl-9 text-sm leading-relaxed break-words whitespace-pre-wrap text-[var(--text-secondary)]">{reply.text}</p>
                {!reply.isOwnerReply && liveActions && (
                  <div className="mt-1 flex flex-wrap gap-1 pl-7">
                    {canCommentLike(comment.platform) && (
                      <button
                        type="button"
                        className="vsp-tap rounded-md px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        aria-pressed={reply.likedByOwner}
                        disabled={reacting}
                        onClick={() => onReact("like", reply)}
                      >
                        {reply.likedByOwner ? "Liked" : "Like"}
                        {reply.likeCount > 0 ? ` (${reply.likeCount})` : ""}
                      </button>
                    )}
                    {canCommentHeart(comment.platform) && (
                      <button
                        type="button"
                        className="vsp-tap rounded-md px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        aria-pressed={reply.heartedByOwner}
                        disabled={reacting}
                        onClick={() => onReact("heart", reply)}
                      >
                        {reply.heartedByOwner ? "Hearted" : "Heart"}
                      </button>
                    )}
                    {canCommentReply(comment.platform) && (
                      <button
                        type="button"
                        className="vsp-tap rounded-md px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        onClick={() => onMention(reply.authorHandle || reply.authorName)}
                      >
                        Reply to {reply.authorName}
                      </button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {ownReplyMissing && (
          <div className="border-t border-[var(--border-subtle)] pt-3">
            <p className="text-[13px] font-semibold text-[var(--text-primary)]">Your reply</p>
            <p className="mt-1 text-sm break-words whitespace-pre-wrap text-[var(--text-secondary)]">{comment.ownerReplyText}</p>
          </div>
        )}
      </div>

      <div className="mt-4 min-w-0 border-t border-[var(--border-subtle)] pt-4 min-[1900px]:mt-0 min-[1900px]:border-t-0 min-[1900px]:pt-0">
        {composer}
      </div>
    </article>
  );
}

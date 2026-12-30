import type { ChannelComment } from "../../types";
import { Skeleton } from "../Skeleton";
import { Avatar } from "./Avatar";

interface Props {
  comments: ChannelComment[];
  total: number;
  openId: string | null;
  loading: boolean;
  loadingMore: boolean;
  /** A search hides some of the loaded comments. */
  searching: boolean;
  loaded: number;
  channelName: (id: string) => string;
  platformName: (id: string) => string;
  onOpen: (id: string) => void;
  onLoadMore: () => void;
}

const commentCount = (n: number) => (n === 1 ? "1 comment" : `${n.toLocaleString("en-US")} comments`);
const replyCount = (n: number) => (n === 1 ? "1 reply" : `${n} replies`);

export function CommentList(props: Props) {
  const { comments, total, loaded, searching } = props;

  if (props.loading) {
    return (
      <div role="status" className="vsp-card space-y-2 p-3">
        <span className="sr-only">Loading comments</span>
        {[0, 1, 2, 3, 4].map(i => (
          <Skeleton key={i} className="h-20" />
        ))}
      </div>
    );
  }

  return (
    <section aria-label="Comment list" className="vsp-card flex min-w-0 flex-col overflow-hidden">
      <p className="border-b border-[var(--border-subtle)] px-4 py-2.5 text-[13px] tabular-nums text-[var(--text-secondary)]">
        {searching
          ? `${comments.length} of ${commentCount(loaded)} match your search${loaded < total ? ". Load more to search older ones." : ""}`
          : commentCount(total)}
      </p>

      <ul className="divide-y divide-[var(--border-subtle)] lg:max-h-[calc(100dvh-19rem)] lg:min-h-64 lg:overflow-y-auto">
        {comments.map(comment => {
          const open = comment.id === props.openId;
          return (
            <li key={comment.id}>
              <button
                type="button"
                onClick={() => props.onOpen(comment.id)}
                aria-current={open ? "true" : undefined}
                className={`vsp-transition flex w-full items-start gap-3 px-4 py-3 text-left ${
                  open ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--bg-hover)]"
                }`}
              >
                <Avatar name={comment.authorName} url={comment.authorAvatarUrl} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2">
                    {!comment.isRead && (
                      <span className="h-2 w-2 shrink-0 self-center rounded-full bg-[var(--accent-text)]">
                        <span className="sr-only">Unread</span>
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--text-primary)]">
                      {comment.authorName}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-[var(--text-muted)]">{comment.publishedLabel}</span>
                  </span>
                  <span className="mt-0.5 line-clamp-2 text-sm break-words text-[var(--text-secondary)]">{comment.text}</span>
                  <span className="mt-1 flex items-center gap-2 text-xs text-[var(--text-muted)]">
                    <span className="min-w-0 flex-1 truncate">
                      {props.channelName(comment.channelId)} on {props.platformName(comment.platform)}
                      {comment.videoTitle ? `, ${comment.videoTitle}` : ""}
                    </span>
                    {comment.repliedByOwner ? (
                      <span className="shrink-0 font-semibold text-[var(--text-success)]">Replied</span>
                    ) : comment.isHandled ? (
                      <span className="shrink-0 font-semibold text-[var(--text-secondary)]">Done</span>
                    ) : comment.replies.length > 0 ? (
                      <span className="shrink-0 tabular-nums">{replyCount(comment.replies.length)}</span>
                    ) : null}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {loaded < total && (
        <div className="border-t border-[var(--border-subtle)] p-3">
          <button type="button" className="vsp-button w-full" disabled={props.loadingMore} onClick={props.onLoadMore}>
            {props.loadingMore ? "Loading" : `Load more (${loaded} of ${total} shown)`}
          </button>
        </div>
      )}
    </section>
  );
}

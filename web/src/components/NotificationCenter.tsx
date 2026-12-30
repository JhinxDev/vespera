import { AlertTriangle, Bell, Check, CheckCheck, CirclePause, MessageSquare, RefreshCw } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { api } from "../api";
import { formatRelativeTime } from "../format";
import type { BootstrapPayload, ChannelComment, PlatformDefinition } from "../types";
import { PlatformIcon } from "./PlatformIcon";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  attentionJobsCount: number;
  heldJobsCount: number;
  brokenConnectionsCount: number;
  onNavigateComments: (channelId?: string, focusCommentId?: string) => void;
  onNavigateQueue: () => void;
  onNavigateChannels: () => void;
  onShowHeldPosts: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const POPOVER_ID = "vsp-notifications-popover";

export function NotificationCenter({
  data,
  attentionJobsCount,
  heldJobsCount,
  brokenConnectionsCount,
  onNavigateComments,
  onNavigateQueue,
  onNavigateChannels,
  onShowHeldPosts,
  onNotify,
  onRefresh,
}: Props) {
  const [syncing, setSyncing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Rendered again on opening, so "5m ago" is right even when no new data came in.
  const [, setOpenedAt] = useState(0);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const summary = data.comments?.summary ?? {
    unreadCount: 0,
    needsReplyCount: 0,
    handledCount: 0,
    dismissedCount: 0,
    totalCount: 0,
  };
  const items = data.comments?.items ?? [];

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformDefinition>();
    for (const p of data.platforms) map.set(p.id, p);
    return map;
  }, [data.platforms]);

  const previewComments = useMemo<ChannelComment[]>(() => {
    return items.filter(c => !c.isRead).slice(0, 6);
  }, [items]);

  const alertCount = attentionJobsCount + brokenConnectionsCount;
  const badgeTotal = summary.unreadCount + alertCount + heldJobsCount;
  const badge = badgeTotal > 99 ? "99+" : String(badgeTotal);

  function closePopover() {
    try {
      (popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null)?.hidePopover?.();
    } catch {
      // Ignore if already closed.
    }
  }

  async function handleSync() {
    setSyncing(true);
    try {
      const { newComments, errors = [] } = await api.post<{ newComments: number; errors?: string[] }>("/api/comments/sync", {});
      await onRefresh();
      const found = newComments === 1 ? "1 new comment." : `${newComments} new comments.`;
      if (errors.length > 0) onNotify("warning", `${found} Some accounts could not be checked: ${errors[0]}`);
      else onNotify("success", newComments > 0 ? `Found ${found}` : "No new comments.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }

  async function handleMarkAllRead() {
    setBusyId("all");
    try {
      await api.post("/api/comments/mark-all-read", {});
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleMarkOneRead(id: string) {
    setBusyId(id);
    try {
      await api.post(`/api/comments/${encodeURIComponent(id)}/read`, { isRead: true });
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleOpenComment(c: ChannelComment) {
    if (!c.isRead) {
      void api.post(`/api/comments/${encodeURIComponent(c.id)}/read`, { isRead: true }).then(() => onRefresh()).catch(() => {});
    }
    closePopover();
    onNavigateComments(c.channelId, c.id);
  }

  return (
    <>
      <button
        type="button"
        popoverTarget={POPOVER_ID}
        aria-label={`Notifications${badgeTotal > 0 ? ` (${badge} unread)` : ""}`}
        className="vsp-notif-trigger vsp-icon-button relative min-h-9 min-w-9 border border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
      >
        <Bell className="h-4 w-4" aria-hidden="true" />
        {badgeTotal > 0 && (
          <span className="absolute -right-1.5 -top-1.5 inline-flex min-w-5 items-center justify-center rounded-full bg-[var(--accent-primary)] px-1 text-xs font-semibold tabular-nums text-white">
            {badge}
          </span>
        )}
      </button>

      <div
        ref={popoverRef}
        id={POPOVER_ID}
        popover="auto"
        onToggle={() => setOpenedAt(Date.now())}
        aria-label="Notification center"
        className="vsp-notif-popover vsp-card p-0"
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-[var(--text-primary)]">Notifications</span>
            {summary.unreadCount > 0 && (
              <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 tabular-nums text-xs font-semibold text-[var(--accent-text)]">
                {summary.unreadCount} new
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {summary.unreadCount > 0 && (
              <button
                type="button"
                disabled={busyId === "all"}
                onClick={() => void handleMarkAllRead()}
                className="vsp-tap inline-flex min-h-7 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <CheckCheck className="h-3 w-3" />
                Mark read
              </button>
            )}
            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSync()}
              aria-label="Sync comments"
              className="vsp-icon-button border border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="divide-y divide-[var(--border-subtle)]">
          {heldJobsCount > 0 && (
            <div className="flex items-center justify-between gap-2 bg-[var(--status-violet)]/8 px-4 py-2.5 text-xs">
              <div className="flex min-w-0 items-center gap-2 text-[var(--status-violet)]">
                <CirclePause className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-medium">
                  {heldJobsCount} post{heldJobsCount === 1 ? "" : "s"} on hold
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  closePopover();
                  onShowHeldPosts();
                }}
                className="vsp-tap min-h-7 shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                Show
              </button>
            </div>
          )}

          {alertCount > 0 && (
            <div className="flex items-center justify-between gap-2 bg-rose-500/8 px-4 py-2.5 text-xs">
              <div className="flex min-w-0 items-center gap-2 text-[var(--text-danger)]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-medium">
                  {brokenConnectionsCount > 0
                    ? `${brokenConnectionsCount} session(s) need sign-in`
                    : `${attentionJobsCount} queue item(s) need attention`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  closePopover();
                  if (brokenConnectionsCount > 0) onNavigateChannels();
                  else onNavigateQueue();
                }}
                className="vsp-tap min-h-7 shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                Inspect
              </button>
            </div>
          )}

          {previewComments.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-[var(--text-muted)]">
              No unread viewer comments right now. Sync to check for new replies on YouTube, TikTok, and Reddit.
            </div>
          ) : (
            previewComments.map(c => {
              const chName = data.channels.find(ch => ch.id === c.channelId)?.name ?? c.channelId;
              const pDef = platformById.get(c.platform);
              return (
                <div
                  key={c.id}
                  className="flex items-start gap-2.5 px-4 py-3 hover:bg-[var(--bg-hover)]/50"
                >
                  <PlatformIcon platformId={c.platform} platform={pDef} size="sm" />
                  <button
                    type="button"
                    onClick={() => void handleOpenComment(c)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                        {!c.isRead && <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-[var(--accent-primary)]" />}
                        {c.authorName}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-[var(--text-muted)]">
                        {c.publishedLabel || (c.firstSeenAt ? formatRelativeTime(c.firstSeenAt) : "")}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[13px] text-[var(--text-secondary)]">
                      {c.text}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 truncate text-xs text-[var(--text-muted)]">
                      <span>{chName}{c.videoTitle ? ` · ${c.videoTitle}` : ""}</span>
                      {!c.repliedByOwner && !c.isHandled && (
                        <span
                          className={`rounded px-1.5 py-0.5 text-xs font-semibold ${
                            (c.replies ?? []).some(r => !r.isOwnerReply)
                              ? "bg-sky-500/12 text-[var(--text-info)]"
                              : "bg-amber-500/12 text-[var(--text-warning)]"
                          }`}
                        >
                          {(c.replies ?? []).some(r => !r.isOwnerReply) ? "Community Reply" : "Needs Reply"}
                        </span>
                      )}
                    </div>
                  </button>
                  {!c.isRead && (
                    <button
                      type="button"
                      disabled={busyId === c.id}
                      onClick={() => void handleMarkOneRead(c.id)}
                      aria-label={`Mark comment from ${c.authorName} as read`}
                      className="vsp-icon-button text-[var(--text-muted)] hover:text-[var(--text-success)]"
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-4 py-2.5">
          <button
            type="button"
            onClick={() => {
              closePopover();
              onNavigateComments();
            }}
            className="vsp-tap flex min-h-8 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
          >
            <MessageSquare className="h-3.5 w-3.5 text-[var(--accent-text)]" aria-hidden="true" />
            <span>
              Open Comments Inbox{summary.needsReplyCount > 0 ? ` (${summary.needsReplyCount} awaiting reply)` : ""}
            </span>
          </button>
        </div>
      </div>
    </>
  );
}

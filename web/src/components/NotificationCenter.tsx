import { AlertTriangle, Bell, Check, CheckCheck, CirclePause, MessageSquare, RefreshCw } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { api } from "../api";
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

function formatRelativeTime(iso?: string): string {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return iso.slice(0, 10);
  const mins = Math.round(ms / 60_000);
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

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
      const res = await api.post<{ ok: boolean; synced: number; newComments: number }>("/api/comments/sync", {});
      await onRefresh();
      onNotify(
        "success",
        res.newComments > 0
          ? `Found ${res.newComments} new viewer comment(s).`
          : `Synced ${res.synced} comment(s); inbox is up to date.`,
      );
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
        {...({ popovertarget: POPOVER_ID } as Record<string, string>)}
        aria-label={`Notifications${badgeTotal > 0 ? ` (${badgeTotal} unread)` : ""}`}
        className="vsp-notif-trigger vsp-transition relative inline-flex items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
      >
        <Bell className="h-3.5 w-3.5" />
        {badgeTotal > 0 && (
          <span className="absolute -right-1 -top-1 inline-flex min-w-4 items-center justify-center rounded-full bg-[var(--accent-primary)] px-1 font-mono-num text-[9px] font-bold text-white">
            {badgeTotal > 99 ? "99+" : badgeTotal}
          </span>
        )}
      </button>

      <div
        ref={popoverRef}
        id={POPOVER_ID}
        {...({ popover: "auto" } as Record<string, string>)}
        aria-label="Notification center"
        className="vsp-notif-popover vsp-card p-0"
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-[var(--text-primary)]">Notifications</span>
            {summary.unreadCount > 0 && (
              <span className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 font-mono-num text-xs font-semibold text-[var(--accent-primary)]">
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
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${syncing ? "animate-spin" : ""}`} />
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
                className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                Show
              </button>
            </div>
          )}

          {alertCount > 0 && (
            <div className="flex items-center justify-between gap-2 bg-rose-500/8 px-4 py-2.5 text-xs">
              <div className="flex min-w-0 items-center gap-2 text-[var(--status-rose)]">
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
                className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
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
                      <span className="shrink-0 font-mono-num text-xs text-[var(--text-muted)]">
                        {c.publishedLabel || formatRelativeTime(c.firstSeenAt)}
                      </span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[13px] text-[var(--text-secondary)]">
                      {c.text}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 truncate font-mono-num text-xs text-[var(--text-muted)]">
                      <span>{chName}{c.videoTitle ? ` · ${c.videoTitle}` : ""}</span>
                      {!c.repliedByOwner && !c.isHandled && (
                        <span
                          className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                            (c.replies ?? []).some(r => !r.isOwnerReply)
                              ? "bg-sky-500/12 text-sky-400"
                              : "bg-amber-500/12 text-amber-400"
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
                      className="shrink-0 rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--status-green)]"
                    >
                      <Check className="h-3.5 w-3.5" />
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
            className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]"
          >
            <MessageSquare className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span>
              Open Comments Inbox{summary.needsReplyCount > 0 ? ` (${summary.needsReplyCount} awaiting reply)` : ""}
            </span>
          </button>
        </div>
      </div>
    </>
  );
}

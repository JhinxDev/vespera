import {
  Check,
  CheckCheck,
  CheckCircle2,
  ExternalLink,
  Heart,
  MessageSquare,
  RefreshCw,
  Reply,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  ThumbsUp,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type {
  BootstrapPayload,
  ChannelComment,
  CommentInboxSummary,
  CommentReplyItem,
  CommentReplySuggestion,
  PlatformDefinition,
} from "../types";
import { PlatformIcon } from "./PlatformIcon";
import { PlatformBadge } from "./PlatformPill";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  activeChannelId: string;
  focusedCommentId?: string | null;
  onSelectChannel: (channelId: string) => void;
  onOpenAiSettings?: () => void;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

type StatusFilter = "needs_reply" | "unread" | "replied" | "handled" | "all" | "dismissed";

function canCommentReply(platform: string): boolean {
  const p = platform.toLowerCase();
  return p === "youtube" || p === "tiktok" || p === "reddit";
}

function canCommentLike(platform: string): boolean {
  const p = platform.toLowerCase();
  return p === "youtube" || p === "tiktok";
}

function canCommentHeart(platform: string): boolean {
  return platform.toLowerCase() === "youtube";
}

function formatSyncTime(iso?: string): string {
  if (!iso) return "Never";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return iso.slice(0, 10);
  const mins = Math.round(ms / 60_000);
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return iso.slice(0, 10);
}

export function CommentsView({
  data,
  activeChannelId,
  focusedCommentId,
  onSelectChannel,
  onOpenAiSettings,
  onNotify,
  onRefresh,
}: Props) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(() => {
    const items = data.comments?.items ?? [];
    const scopedNeedsReply = items.filter(
      c =>
        (activeChannelId === "all" || c.channelId === activeChannelId) &&
        !c.isRead &&
        !c.repliedByOwner &&
        !c.isHandled,
    ).length;
    const scopedTotal = items.filter(c => activeChannelId === "all" || c.channelId === activeChannelId).length;
    return scopedNeedsReply === 0 && scopedTotal > 0 ? "all" : "needs_reply";
  });
  const [userPickedFilter, setUserPickedFilter] = useState(false);
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [reactingKey, setReactingKey] = useState<string | null>(null);
  const [handlingId, setHandlingId] = useState<string | null>(null);
  const [dismissedItems, setDismissedItems] = useState<ChannelComment[]>([]);
  const [loadingDismissed, setLoadingDismissed] = useState(false);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(focusedCommentId ?? null);
  const [replyDraft, setReplyDraft] = useState("");
  const [sendingReply, setSendingReply] = useState(false);
  const [aiHint, setAiHint] = useState("");
  const [suggestingId, setSuggestingId] = useState<string | null>(null);
  const [suggestionsByComment, setSuggestionsByComment] = useState<
    Record<string, { provider: string; model: string; suggestions: CommentReplySuggestion[] }>
  >({});
  const [aiError, setAiError] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const fetchDismissed = useCallback(async () => {
    setLoadingDismissed(true);
    try {
      const qs = new URLSearchParams({ dismissedOnly: "true", limit: "100" });
      if (activeChannelId !== "all") qs.set("channelId", activeChannelId);
      const res = await api.get<{ ok: boolean; comments: ChannelComment[] }>(`/api/comments?${qs.toString()}`);
      setDismissedItems(res.comments ?? []);
    } catch {
      setDismissedItems([]);
    } finally {
      setLoadingDismissed(false);
    }
  }, [activeChannelId]);

  useEffect(() => {
    if (statusFilter === "dismissed") {
      void fetchDismissed();
    }
  }, [statusFilter, fetchDismissed]);

  useEffect(() => {
    if (!focusedCommentId) return;
    const item = (data.comments?.items ?? []).find(c => c.id === focusedCommentId);
    if (item) {
      if ((item.isRead || item.repliedByOwner || item.isHandled) && statusFilter === "needs_reply") {
        setStatusFilter("all");
      }
      setSelectedCommentId(item.id);
    }
  }, [focusedCommentId, data.comments?.items, statusFilter]);

  const allItems = data.comments?.items ?? [];
  const summary: CommentInboxSummary = data.comments?.summary ?? {
    unreadCount: 0,
    needsReplyCount: 0,
    handledCount: 0,
    dismissedCount: 0,
    totalCount: 0,
  };

  const scopedCounts = useMemo(() => {
    const scoped = allItems.filter(c => activeChannelId === "all" || c.channelId === activeChannelId);
    return {
      total: scoped.length,
      needsReply: scoped.filter(c => !c.isRead && !c.repliedByOwner && !c.isHandled).length,
      unread: scoped.filter(c => !c.isRead).length,
      replied: scoped.filter(c => c.repliedByOwner).length,
      handled: scoped.filter(c => c.isHandled).length,
      dismissed: activeChannelId === "all" ? summary.dismissedCount : dismissedItems.length,
    };
  }, [allItems, activeChannelId, summary.dismissedCount, dismissedItems.length]);

  useEffect(() => {
    if (userPickedFilter) return;
    if (scopedCounts.needsReply === 0 && scopedCounts.total > 0 && statusFilter === "needs_reply") {
      setStatusFilter("all");
    }
  }, [userPickedFilter, scopedCounts.needsReply, scopedCounts.total, statusFilter]);

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformDefinition>();
    for (const p of data.platforms) map.set(p.id, p);
    return map;
  }, [data.platforms]);

  const availablePlatforms = useMemo(() => {
    const set = new Set<string>();
    const source = statusFilter === "dismissed" ? dismissedItems : allItems;
    for (const c of source) {
      if (activeChannelId === "all" || c.channelId === activeChannelId) {
        set.add(c.platform);
      }
    }
    return Array.from(set);
  }, [allItems, dismissedItems, activeChannelId, statusFilter]);

  const visibleComments = useMemo<ChannelComment[]>(() => {
    const source = statusFilter === "dismissed" ? dismissedItems : allItems;
    const q = searchQuery.trim().toLowerCase();
    return source.filter(c => {
      if (activeChannelId !== "all" && c.channelId !== activeChannelId) return false;
      if (platformFilter !== "all" && c.platform !== platformFilter) return false;
      if (statusFilter === "needs_reply" && (c.isRead || c.repliedByOwner || c.isHandled)) return false;
      if (statusFilter === "unread" && c.isRead) return false;
      if (statusFilter === "replied" && !c.repliedByOwner) return false;
      if (statusFilter === "handled" && !c.isHandled) return false;
      if (q) {
        const replyBlob = (c.replies ?? []).map(r => `${r.authorName} ${r.text}`).join(" ");
        const hay = `${c.authorName} ${c.authorHandle} ${c.text} ${c.videoTitle} ${c.ownerReplyText} ${replyBlob}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allItems, dismissedItems, activeChannelId, platformFilter, statusFilter, searchQuery]);

  const activeComment = useMemo(() => {
    if (visibleComments.length === 0) return null;
    if (selectedCommentId) {
      const exact = visibleComments.find(c => c.id === selectedCommentId);
      if (exact) return exact;
    }
    return visibleComments[0] ?? null;
  }, [visibleComments, selectedCommentId]);

  const tabOptions = useMemo(
    () => [
      { id: "all", label: "All Channels" },
      ...data.channels.map(ch => ({ id: ch.id, label: ch.name })),
    ],
    [data.channels],
  );

  function handleSelectThread(c: ChannelComment) {
    setSelectedCommentId(c.id);
    setReplyDraft("");
    setAiHint("");
    setAiError(null);
  }

  function handleTabKeyDown(idx: number, e: React.KeyboardEvent<HTMLButtonElement>) {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabOptions.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabOptions.length) % tabOptions.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabOptions.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    onSelectChannel(tabOptions[nextIdx].id);
    setPlatformFilter("all");
    const btn = tabRefs.current[nextIdx];
    btn?.focus();
    btn?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  async function handleSyncComments() {
    setSyncing(true);
    try {
      const res = await api.post<{
        ok: boolean;
        synced: number;
        newComments: number;
        errors?: string[];
      }>("/api/comments/sync", {
        channelId: activeChannelId === "all" ? undefined : activeChannelId,
        platform: platformFilter === "all" ? undefined : platformFilter,
      });
      await onRefresh();
      const errNote = res.errors && res.errors.length > 0 ? ` (${res.errors.length} note: ${res.errors[0]})` : "";
      onNotify(
        "success",
        `Synced ${res.synced} comment(s)${res.newComments > 0 ? `, ${res.newComments} new` : ""}${errNote}.`,
      );
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  }

  async function handleMarkAllRead() {
    try {
      await api.post("/api/comments/mark-all-read", {
        channelId: activeChannelId === "all" ? undefined : activeChannelId,
      });
      await onRefresh();
      onNotify("success", "Marked comments as seen.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleRead(c: ChannelComment) {
    try {
      await api.post(`/api/comments/${encodeURIComponent(c.id)}/read`, { isRead: !c.isRead });
      await onRefresh();
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleHandled(c: ChannelComment) {
    setHandlingId(c.id);
    try {
      const nextHandled = !c.isHandled;
      await api.post(`/api/comments/${encodeURIComponent(c.id)}/handle`, { isHandled: nextHandled });
      await onRefresh();
      onNotify("success", nextHandled ? "Marked thread as handled." : "Moved thread back to active queue.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setHandlingId(null);
    }
  }

  async function handleDismiss(c: ChannelComment) {
    try {
      await api.post(`/api/comments/${encodeURIComponent(c.id)}/dismiss`, {});
      await onRefresh();
      onNotify("success", "Dismissed comment from inbox.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRestore(c: ChannelComment) {
    setHandlingId(c.id);
    try {
      await api.post(`/api/comments/${encodeURIComponent(c.id)}/restore`, {});
      await Promise.all([onRefresh(), fetchDismissed()]);
      onNotify("success", "Restored comment to inbox.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setHandlingId(null);
    }
  }

  async function handleReact(c: ChannelComment, action: "like" | "heart", reply?: CommentReplyItem) {
    const key = reply ? `${c.id}:${reply.id}:${action}` : `${c.id}:${action}`;
    setReactingKey(key);
    try {
      await api.post(`/api/comments/${encodeURIComponent(c.id)}/react`, {
        action,
        replyId: reply?.id,
      });
      await onRefresh();
      const targetLabel = reply ? `${reply.authorName}'s reply` : "comment";
      onNotify(
        "success",
        action === "heart"
          ? `Updated Creator Heart on ${targetLabel}.`
          : `Updated Like on ${targetLabel} (${c.platform}).`,
      );
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setReactingKey(null);
    }
  }

  async function handleSuggestReplies(c: ChannelComment) {
    setSuggestingId(c.id);
    setAiError(null);
    try {
      const res = await api.post<{
        ok: boolean;
        provider: string;
        model: string;
        suggestions: CommentReplySuggestion[];
      }>(`/api/comments/${encodeURIComponent(c.id)}/suggest-replies`, {
        hint: aiHint.trim() || undefined,
      });
      setSuggestionsByComment(prev => ({
        ...prev,
        [c.id]: {
          provider: res.provider,
          model: res.model,
          suggestions: res.suggestions,
        },
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAiError(msg);
      onNotify("error", msg);
    } finally {
      setSuggestingId(null);
    }
  }

  async function handlePostReply(e: React.FormEvent, c: ChannelComment) {
    e.preventDefault();
    if (!replyDraft.trim()) return;
    setSendingReply(true);
    try {
      await api.post(`/api/comments/${encodeURIComponent(c.id)}/reply`, {
        text: replyDraft.trim(),
      });
      setReplyDraft("");
      setAiHint("");
      setAiError(null);
      if (statusFilter === "needs_reply" && scopedCounts.needsReply <= 1) {
        setStatusFilter("all");
      }
      await onRefresh();
      onNotify("success", `Reply verified and posted live to ${platformById.get(c.platform)?.name ?? c.platform}.`);
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSendingReply(false);
    }
  }

  function focusComposerWithMention(mentionHandle?: string) {
    if (mentionHandle) {
      const clean = mentionHandle.startsWith("@") ? mentionHandle : `@${mentionHandle.replace(/^@+/, "")}`;
      setReplyDraft(prev => (prev.trim().startsWith(clean) ? prev : `${clean} `));
    }
    composerRef.current?.focus();
  }

  const filterPills: Array<{ id: StatusFilter; label: string }> = [
    { id: "needs_reply", label: `Needs Reply (${scopedCounts.needsReply})` },
    { id: "unread", label: `Unread (${scopedCounts.unread})` },
    { id: "replied", label: `Replied (${scopedCounts.replied})` },
    { id: "handled", label: `Handled (${scopedCounts.handled})` },
    { id: "all", label: `All (${scopedCounts.total})` },
    ...(summary.dismissedCount > 0 || statusFilter === "dismissed"
      ? [{ id: "dismissed" as const, label: `Dismissed (${summary.dismissedCount})` }]
      : []),
  ];

  const activeChName = activeComment
    ? data.channels.find(ch => ch.id === activeComment.channelId)?.name ?? activeComment.channelId
    : "";
  const activePlatformDef = activeComment ? platformById.get(activeComment.platform) : undefined;
  const activeReplies = activeComment?.replies ?? [];
  const activeCommunityReplies = activeReplies.filter(r => !r.isOwnerReply);
  const ownerReplyAlreadyInList =
    Boolean(activeComment?.ownerReplyText) &&
    activeReplies.some(r => r.isOwnerReply && r.text.trim() === activeComment?.ownerReplyText.trim());
  const commentReacting = activeComment ? reactingKey?.startsWith(`${activeComment.id}:`) ?? false : false;
  const likeCapable = activeComment ? canCommentLike(activeComment.platform) : false;
  const heartCapable = activeComment ? canCommentHeart(activeComment.platform) : false;
  const replyCapable = activeComment ? canCommentReply(activeComment.platform) : false;
  const hasAiKey = data.aiSettings?.hasApiKey ?? false;
  const activeAiBundle = activeComment ? suggestionsByComment[activeComment.id] : undefined;
  const isSuggestingActive = activeComment ? suggestingId === activeComment.id : false;

  return (
    <div className="space-y-3">
      {/* Top Bar: Channel Tabs + Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
        <div role="tablist" aria-label="Filter comments by channel" className="vsp-tablist">
          {tabOptions.map((tab, idx) => {
            const selected = activeChannelId === tab.id;
            return (
              <button
                key={tab.id}
                ref={el => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={e => {
                  onSelectChannel(tab.id);
                  setPlatformFilter("all");
                  e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
                }}
                onKeyDown={e => handleTabKeyDown(idx, e)}
                className="vsp-tab"
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {summary.unreadCount > 0 && (
            <button
              type="button"
              onClick={() => void handleMarkAllRead()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--bg-hover)]"
            >
              <CheckCheck className="h-3.5 w-3.5" />
              Mark All Read
            </button>
          )}
          <button
            type="button"
            disabled={syncing}
            onClick={() => void handleSyncComments()}
            className="vsp-press inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
            {syncing ? "Syncing..." : "Sync Comments"}
          </button>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Filter comments by status"
            className="inline-flex flex-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5"
          >
            {filterPills.map(opt => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setUserPickedFilter(true);
                  setStatusFilter(opt.id);
                }}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                  statusFilter === opt.id
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] font-semibold"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {availablePlatforms.length > 1 && (
            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => setPlatformFilter("all")}
                className={`rounded-md px-2 py-1 text-[11px] font-medium ${
                  platformFilter === "all"
                    ? "bg-[var(--accent-soft)] text-[var(--accent-hover)] font-semibold"
                    : "bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                All Platforms
              </button>
              {availablePlatforms.map(pid => (
                <button
                  key={pid}
                  type="button"
                  onClick={() => setPlatformFilter(pid)}
                  className={`rounded-md px-2 py-1 text-[11px] font-medium ${
                    platformFilter === pid
                      ? "bg-[var(--accent-soft)] text-[var(--accent-hover)] font-semibold"
                      : "bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {platformById.get(pid)?.name ?? pid}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[190px]">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Search comments..."
              aria-label="Search comments"
              className="vsp-input w-full rounded-lg pl-8 pr-3 py-1 text-xs"
            />
          </div>
          <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
            Synced {formatSyncTime(summary.lastSyncedAt)}
          </span>
        </div>
      </div>

      {/* Master-Detail Split Inbox */}
      {statusFilter === "dismissed" && loadingDismissed ? (
        <div className="vsp-card px-4 py-10 text-center text-xs text-[var(--text-muted)]">
          Loading dismissed comments...
        </div>
      ) : visibleComments.length === 0 ? (
        <div className="vsp-card px-4 py-10 text-center text-xs text-[var(--text-muted)]">
          <MessageSquare className="mx-auto mb-1.5 h-5 w-5 opacity-40" />
          <div className="font-medium text-[var(--text-secondary)]">
            {statusFilter === "needs_reply"
              ? "No unseen unanswered comments right now."
              : statusFilter === "dismissed"
                ? "No dismissed comments."
                : "No comments match this filter."}
          </div>
          <p className="mt-1">
            Click <span className="font-semibold text-[var(--text-primary)]">Sync Comments</span> to check YouTube Studio, TikTok Studio, and Reddit.
          </p>
          {statusFilter === "needs_reply" && scopedCounts.replied > 0 && (
            <button
              type="button"
              onClick={() => {
                setUserPickedFilter(true);
                setStatusFilter("replied");
              }}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              View {scopedCounts.replied} Replied
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 items-start">
          {/* Left Compact Thread List Rail */}
          <section className="lg:col-span-5 vsp-card overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3 py-2">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                Inbox ({visibleComments.length})
              </span>
              <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
                Select thread to act
              </span>
            </div>
            <div className="max-h-[calc(100vh-235px)] divide-y divide-[var(--border-subtle)] overflow-y-auto">
              {visibleComments.map(c => {
                const chName = data.channels.find(ch => ch.id === c.channelId)?.name ?? c.channelId;
                const pDef = platformById.get(c.platform);
                const isSelected = activeComment?.id === c.id;
                const replyTotal = c.replies?.length ?? c.replyCount ?? 0;

                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => handleSelectThread(c)}
                    className={`vsp-transition flex w-full items-start gap-2.5 px-3 py-2.5 text-left ${
                      isSelected
                        ? "bg-[var(--accent-soft)]"
                        : "hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {c.authorAvatarUrl ? (
                      <img
                        src={c.authorAvatarUrl}
                        alt=""
                        className="mt-0.5 h-7 w-7 shrink-0 rounded-full border border-[var(--border-subtle)] object-cover"
                      />
                    ) : (
                      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-mono-num text-[11px] font-semibold text-[var(--text-secondary)]">
                        {c.authorName.replace(/^[@u/]+/, "").slice(0, 1).toUpperCase() || "V"}
                      </div>
                    )}

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {!c.isRead && (
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-primary)]" title="Unread" />
                          )}
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">{c.authorName}</span>
                          <PlatformIcon platformId={c.platform} platform={pDef} size="xs" />
                          <span className="truncate font-mono-num text-[10px] text-[var(--text-muted)]">{chName}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {c.repliedByOwner && (
                            <span className="rounded bg-emerald-500/12 px-1 py-0.5 font-mono-num text-[9px] font-semibold text-[var(--status-green)]">
                              Replied
                            </span>
                          )}
                          {!c.repliedByOwner && c.isHandled && (
                            <span className="rounded bg-emerald-500/10 px-1 py-0.5 font-mono-num text-[9px] font-semibold text-emerald-300">
                              Handled
                            </span>
                          )}
                          {replyTotal > 0 && !c.repliedByOwner && !c.isHandled && (
                            <span className="rounded bg-sky-500/12 px-1 py-0.5 font-mono-num text-[9px] font-semibold text-sky-400">
                              {replyTotal}r
                            </span>
                          )}
                          {c.publishedLabel && (
                            <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
                              {c.publishedLabel}
                            </span>
                          )}
                        </div>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">
                        {c.text}
                      </p>
                      {c.videoTitle && (
                        <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
                          {c.videoTitle}
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Right Focused Thread & Composer Workspace */}
          {activeComment && (
            <section className="lg:col-span-7 vsp-card p-4 space-y-3 lg:sticky lg:top-16">
              {/* Thread Header */}
              <div className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  {activeComment.authorAvatarUrl ? (
                    <img
                      src={activeComment.authorAvatarUrl}
                      alt=""
                      className="h-9 w-9 shrink-0 rounded-full border border-[var(--border-subtle)] object-cover"
                    />
                  ) : (
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-mono-num text-xs font-semibold text-[var(--text-secondary)]">
                      {activeComment.authorName.replace(/^[@u/]+/, "").slice(0, 1).toUpperCase() || "V"}
                    </div>
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                        {activeComment.authorName}
                      </span>
                      <PlatformBadge platformId={activeComment.platform} platform={activePlatformDef} size="xs" />
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--text-secondary)]">
                        {activeChName}
                      </span>
                      {activeComment.repliedByOwner && (
                        <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-[var(--status-green)]">
                          Replied
                        </span>
                      )}
                      {activeComment.isHandled && (
                        <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-emerald-300">
                          Handled
                        </span>
                      )}
                      {!activeComment.repliedByOwner && !activeComment.isHandled && activeCommunityReplies.length > 0 && (
                        <span className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-sky-400">
                          Community Reply ({activeCommunityReplies.length})
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                      {activeComment.videoTitle && (
                        <span className="truncate text-[var(--text-secondary)]">
                          On: <strong className="font-medium text-[var(--text-primary)]">{activeComment.videoTitle}</strong>
                        </span>
                      )}
                      {activeComment.publishedLabel && (
                        <span className="font-mono-num">· {activeComment.publishedLabel}</span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {statusFilter === "dismissed" ? (
                    <button
                      type="button"
                      disabled={handlingId === activeComment.id}
                      onClick={() => void handleRestore(activeComment)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Restore
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleToggleRead(activeComment)}
                        title={activeComment.isRead ? "Mark unread" : "Mark as seen (clears from Needs Reply)"}
                        className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        aria-label={activeComment.isRead ? "Mark unread" : "Mark as seen"}
                      >
                        <Check className={`h-3.5 w-3.5 ${activeComment.isRead ? "text-[var(--status-green)]" : ""}`} />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDismiss(activeComment)}
                        title="Dismiss from inbox"
                        className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--status-rose)]"
                        aria-label="Dismiss comment"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </>
                  )}
                  {(activeComment.commentUrl || activeComment.videoUrl) && (
                    <a
                      href={activeComment.commentUrl || activeComment.videoUrl}
                      target="_blank"
                      rel="noreferrer"
                      title={`Open on ${activePlatformDef?.name ?? activeComment.platform}`}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--accent-hover)] hover:bg-[var(--bg-hover)]"
                    >
                      Open
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              </div>

              {/* Main Comment Text */}
              <p className="text-[13px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap">
                {activeComment.text}
              </p>

              {/* Quick Reaction Bar */}
              {statusFilter !== "dismissed" && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {likeCapable && (
                    <button
                      type="button"
                      disabled={commentReacting}
                      onClick={() => void handleReact(activeComment, "like")}
                      className={`vsp-press inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-mono-num text-[11px] font-medium transition disabled:opacity-60 ${
                        activeComment.likedByOwner
                          ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-hover)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <ThumbsUp className={`h-3 w-3 ${reactingKey === `${activeComment.id}:like` ? "animate-pulse" : ""}`} />
                      <span>
                        {reactingKey === `${activeComment.id}:like`
                          ? "Saving..."
                          : `${activeComment.likedByOwner ? "Liked" : "Like"}${activeComment.likeCount > 0 ? ` (${activeComment.likeCount})` : ""}`}
                      </span>
                    </button>
                  )}

                  {heartCapable && (
                    <button
                      type="button"
                      disabled={commentReacting}
                      onClick={() => void handleReact(activeComment, "heart")}
                      className={`vsp-press inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-60 ${
                        activeComment.heartedByOwner
                          ? "border-rose-500/45 bg-rose-500/12 text-[var(--status-rose)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--status-rose)]"
                      }`}
                    >
                      <Heart className={`h-3 w-3 ${activeComment.heartedByOwner ? "fill-current" : ""} ${reactingKey === `${activeComment.id}:heart` ? "animate-pulse" : ""}`} />
                      <span>{reactingKey === `${activeComment.id}:heart` ? "Saving..." : activeComment.heartedByOwner ? "Hearted" : "Heart"}</span>
                    </button>
                  )}

                  {!activeComment.repliedByOwner && (
                    <button
                      type="button"
                      disabled={handlingId === activeComment.id}
                      onClick={() => void handleToggleHandled(activeComment)}
                      title={activeComment.isHandled ? "Move back to Needs Reply" : "Mark handled without replying"}
                      className={`vsp-press inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                        activeComment.isHandled
                          ? "border-emerald-500/40 bg-emerald-500/12 text-[var(--status-green)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      <span>{activeComment.isHandled ? "Handled" : "Mark Handled"}</span>
                    </button>
                  )}
                </div>
              )}

              {/* Threaded Replies */}
              {activeReplies.length > 0 && (
                <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)] pt-2">
                  {activeReplies.map(rep => {
                    const repLikeBusy = reactingKey === `${activeComment.id}:${rep.id}:like`;
                    const repHeartBusy = reactingKey === `${activeComment.id}:${rep.id}:heart`;
                    return (
                      <div key={rep.id} className="space-y-1.5 py-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            {rep.authorAvatarUrl ? (
                              <img
                                src={rep.authorAvatarUrl}
                                alt=""
                                className="h-5 w-5 shrink-0 rounded-full border border-[var(--border-subtle)] object-cover"
                              />
                            ) : (
                              <PlatformIcon platformId={activeComment.platform} platform={activePlatformDef} size="xs" />
                            )}
                            <span className="truncate font-semibold text-[var(--text-primary)]">{rep.authorName}</span>
                            {rep.isOwnerReply ? (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono-num text-[9px] font-semibold uppercase tracking-wider text-[var(--status-green)]">
                                You
                              </span>
                            ) : (
                              <span className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono-num text-[9px] font-semibold text-sky-400">
                                Community
                              </span>
                            )}
                            {rep.publishedLabel && (
                              <span className="font-mono-num text-[10px] text-[var(--text-muted)]">· {rep.publishedLabel}</span>
                            )}
                          </div>

                          {!rep.isOwnerReply && statusFilter !== "dismissed" && (likeCapable || heartCapable || replyCapable) && (
                            <div className="flex shrink-0 items-center gap-1">
                              {likeCapable && (
                                <button
                                  type="button"
                                  disabled={commentReacting}
                                  onClick={() => void handleReact(activeComment, "like", rep)}
                                  className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono-num text-[10px] disabled:opacity-60 ${
                                    rep.likedByOwner
                                      ? "border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--accent-hover)]"
                                      : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                  }`}
                                >
                                  <ThumbsUp className="h-2.5 w-2.5" />
                                  <span>{repLikeBusy ? "..." : `${rep.likedByOwner ? "Liked" : "Like"}${rep.likeCount > 0 ? ` (${rep.likeCount})` : ""}`}</span>
                                </button>
                              )}
                              {heartCapable && (
                                <button
                                  type="button"
                                  disabled={commentReacting}
                                  onClick={() => void handleReact(activeComment, "heart", rep)}
                                  className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] disabled:opacity-60 ${
                                    rep.heartedByOwner
                                      ? "border-rose-500/45 bg-rose-500/12 text-[var(--status-rose)]"
                                      : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--status-rose)]"
                                  }`}
                                >
                                  <Heart className={`h-2.5 w-2.5 ${rep.heartedByOwner ? "fill-current" : ""}`} />
                                  <span>{repHeartBusy ? "..." : rep.heartedByOwner ? "Hearted" : "Heart"}</span>
                                </button>
                              )}
                              {replyCapable && (
                                <button
                                  type="button"
                                  onClick={() => focusComposerWithMention(rep.authorHandle || rep.authorName)}
                                  className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                >
                                  <Reply className="h-2.5 w-2.5" />
                                  Reply
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                        <p className="whitespace-pre-wrap pl-7 leading-relaxed text-[var(--text-secondary)]">
                          {rep.text}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}

              {activeComment.repliedByOwner && activeComment.ownerReplyText && !ownerReplyAlreadyInList && (
                <div className="border-t border-[var(--border-subtle)] pt-2.5 flex items-start gap-2 text-xs">
                  <PlatformIcon platformId={activeComment.platform} platform={activePlatformDef} size="xs" />
                  <div className="min-w-0 flex-1">
                    <div className="font-mono-num text-[10px] font-semibold uppercase tracking-wider text-[var(--status-green)]">
                      Your Reply {activeComment.ownerRepliedAt ? `· ${formatSyncTime(activeComment.ownerRepliedAt)}` : ""}
                    </div>
                    <p className="mt-0.5 text-[var(--text-secondary)]">{activeComment.ownerReplyText}</p>
                  </div>
                </div>
              )}

              {/* Always-Ready Reply Workspace */}
              {replyCapable && statusFilter !== "dismissed" && (
                <form
                  onSubmit={e => void handlePostReply(e, activeComment)}
                  className="space-y-2 border-t border-[var(--border-subtle)] pt-3 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={aiHint}
                      onChange={e => setAiHint(e.target.value)}
                      placeholder="Optional AI draft angle..."
                      className="vsp-input min-w-[180px] flex-1 rounded-lg px-2.5 py-1 text-[11px]"
                    />
                    <button
                      type="button"
                      disabled={isSuggestingActive}
                      onClick={() => void handleSuggestReplies(activeComment)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    >
                      <Sparkles className={`h-3 w-3 text-[var(--accent-primary)] ${isSuggestingActive ? "animate-pulse" : ""}`} />
                      <span>
                        {isSuggestingActive
                          ? "Drafting..."
                          : activeAiBundle
                            ? "Regenerate"
                            : "Suggest Reply"}
                      </span>
                    </button>
                  </div>

                  {!hasAiKey && (
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                      <span>Configure Gemini or OpenRouter in AI Reply Assistant for 1-click drafts.</span>
                      {onOpenAiSettings && (
                        <button
                          type="button"
                          onClick={onOpenAiSettings}
                          className="font-semibold text-[var(--accent-hover)] hover:underline"
                        >
                          Settings
                        </button>
                      )}
                    </div>
                  )}

                  {aiError && (
                    <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-[var(--status-rose)]">
                      {aiError}
                    </div>
                  )}

                  {activeAiBundle && activeAiBundle.suggestions.length > 0 && (
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                      {activeAiBundle.suggestions.map((opt, idx) => (
                        <button
                          key={`${opt.label}-${idx}`}
                          type="button"
                          onClick={() => setReplyDraft(opt.text)}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 text-left transition hover:border-[var(--accent-primary)] hover:bg-[var(--bg-hover)]"
                        >
                          <div className="mb-1 inline-block rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-hover)]">
                            {opt.label}
                          </div>
                          <p className="line-clamp-3 text-[11px] leading-snug text-[var(--text-secondary)]">
                            {opt.text}
                          </p>
                        </button>
                      ))}
                    </div>
                  )}

                  <textarea
                    ref={composerRef}
                    rows={2}
                    required
                    placeholder={`Reply as ${activeChName}...`}
                    value={replyDraft}
                    onChange={e => setReplyDraft(e.target.value)}
                    className="vsp-input w-full rounded-lg px-2.5 py-1.5 text-xs"
                  />
                  <div className="flex items-center justify-end gap-2">
                    {replyDraft.trim() && (
                      <button
                        type="button"
                        onClick={() => setReplyDraft("")}
                        className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] hover:bg-[var(--bg-hover)]"
                      >
                        Clear
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={sendingReply || !replyDraft.trim()}
                      className="vsp-press inline-flex items-center gap-1 rounded-lg bg-[var(--accent-primary)] px-3 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                    >
                      <Send className="h-3 w-3" />
                      {sendingReply ? "Posting..." : "Post Reply"}
                    </button>
                  </div>
                </form>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}

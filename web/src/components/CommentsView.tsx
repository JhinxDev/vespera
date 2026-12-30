import { MessageSquare } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../api";
import type { BootstrapPayload, ChannelComment } from "../types";
import { CommentList } from "./comments/CommentList";
import { CommentThread } from "./comments/CommentThread";
import {
  countsFor,
  draftOf,
  EMPTY_INBOX,
  inboxReducer,
  matchesScope,
  openComment,
  type InboxScope,
  type StatusFilter,
  type InboxAction,
} from "./comments/inbox";
import { InboxToolbar } from "./comments/InboxToolbar";
import { ReplyComposer } from "./comments/ReplyComposer";
import { useCommentActions } from "./comments/useCommentActions";
import { useCommentList } from "./comments/useCommentList";
import { useKept } from "./automations/useKept";
import { EmptyState } from "./EmptyState";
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

const WIDE = "(min-width: 1024px)";

function useWideScreen(): boolean {
  return useSyncExternalStore(
    onChange => {
      const media = window.matchMedia(WIDE);
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    },
    () => window.matchMedia(WIDE).matches,
  );
}

const firstFilter = (counts: Record<StatusFilter, number>): StatusFilter =>
  counts.needs_reply === 0 && counts.all > 0 ? "all" : "needs_reply";

const searchText = (c: ChannelComment) =>
  [c.authorName, c.authorHandle, c.text, c.videoTitle, c.ownerReplyText, ...c.replies.map(r => `${r.authorName} ${r.text}`)]
    .join(" ")
    .toLowerCase();

export function CommentsView({
  data,
  activeChannelId,
  focusedCommentId,
  onSelectChannel,
  onOpenAiSettings,
  onNotify,
  onRefresh,
}: Props) {
  const summary = data.comments?.summary;
  // Kept outside the page, so a typed reply is still there after a visit to another one.
  const [inbox, setInbox] = useKept("comments.inbox", EMPTY_INBOX);
  const dispatch = useCallback((action: InboxAction) => setInbox(state => inboxReducer(state, action)), [setInbox]);
  const [view, setView] = useState(() => ({
    channelId: activeChannelId,
    filter: firstFilter(countsFor(summary, activeChannelId)),
    platform: "all",
    picked: false,
  }));
  if (view.channelId !== activeChannelId) {
    setView({
      channelId: activeChannelId,
      filter: view.picked ? view.filter : firstFilter(countsFor(summary, activeChannelId)),
      platform: "all",
      picked: view.picked,
    });
  }
  const [search, setSearch] = useState("");
  const [syncing, setSyncing] = useState(false);
  const wide = useWideScreen();
  const textRef = useRef<HTMLTextAreaElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);

  const scope: InboxScope = { state: view.filter, channelId: activeChannelId, platform: view.platform };
  const seen = useCallback((comments: ChannelComment[]) => dispatch({ type: "seen", comments }), []);
  const list = useCommentList(scope, data.comments, seen);
  const refresh = () => {
    list.reload();
    void onRefresh();
  };
  const actions = useCommentActions({ dispatch, onNotify, refresh });

  useEffect(() => {
    seen(data.comments?.items ?? []);
  }, [data.comments, seen]);

  // Only the drafts stay. The next visit starts at the list, and a notification counts again.
  useEffect(
    () => () => {
      dispatch({ type: "close" });
      dispatch({ type: "focus", id: null });
    },
    [dispatch],
  );

  useEffect(() => {
    dispatch({ type: "focus", id: focusedCommentId ?? null });
    if (focusedCommentId) setView(current => ({ ...current, filter: "all", platform: "all", picked: true }));
  }, [focusedCommentId]);

  const open = openComment(inbox);
  const otherChannel = open !== null && activeChannelId !== "all" && open.channelId !== activeChannelId;
  useEffect(() => {
    if (otherChannel) dispatch({ type: "close" });
  }, [otherChannel]);

  const query = search.trim().toLowerCase();
  const rows = list.ids.map(id => inbox.known[id]).filter(Boolean);
  const visible = query ? rows.filter(c => searchText(c).includes(query)) : rows;

  const firstId = visible[0]?.id;
  useEffect(() => {
    if (wide && !inbox.openId && firstId) dispatch({ type: "openFirst", id: firstId });
  }, [wide, inbox.openId, firstId]);

  // On a phone the thread takes the list's place, so it starts at its own top.
  const phoneThread = !wide && open !== null;
  useEffect(() => {
    if (phoneThread) threadRef.current?.scrollIntoView({ block: "start" });
    else if (listScroll.current) window.scrollTo(0, listScroll.current);
  }, [phoneThread]);

  const channelName = (id: string) => data.channels.find(c => c.id === id)?.name ?? id;
  const platformName = (id: string) => data.platforms.find(p => p.id === id)?.name ?? id;
  const platforms = useMemo(() => {
    const ids = Object.values(inbox.known)
      .filter(c => activeChannelId === "all" || c.channelId === activeChannelId)
      .map(c => c.platform);
    return [...new Set(ids)].sort().map(id => ({ id, name: data.platforms.find(p => p.id === id)?.name ?? id }));
  }, [inbox.known, activeChannelId, data.platforms]);

  function show(change: Partial<typeof view>) {
    const next = { ...view, ...change, picked: view.picked || "filter" in change };
    setView(next);
    const nextScope = { state: next.filter, channelId: activeChannelId, platform: next.platform };
    if (open && !matchesScope(open, nextScope)) dispatch({ type: "close" });
  }

  function openThread(id: string) {
    if (!wide) listScroll.current = window.scrollY;
    dispatch({ type: "open", id });
  }

  async function sync() {
    setSyncing(true);
    try {
      const answer = await api.post<{ newComments: number; errors?: string[] }>("/api/comments/sync", {
        channelId: activeChannelId === "all" ? undefined : activeChannelId,
        platform: view.platform === "all" ? undefined : view.platform,
      });
      const found = answer.newComments === 1 ? "1 new comment." : `${answer.newComments} new comments.`;
      if (answer.errors?.length) onNotify("warning", `${found} Some accounts could not be checked: ${answer.errors[0]}`);
      else onNotify("success", answer.newComments > 0 ? `Found ${found}` : "No new comments.");
    } catch (error) {
      onNotify("error", error instanceof Error ? error.message : String(error));
    } finally {
      setSyncing(false);
      refresh();
    }
  }

  async function markAllRead() {
    try {
      await api.post("/api/comments/mark-all-read", {
        channelId: activeChannelId === "all" ? undefined : activeChannelId,
        platform: view.platform === "all" ? undefined : view.platform,
      });
      for (const comment of Object.values(inbox.known)) {
        const isShown = view.platform === "all" || comment.platform === view.platform;
        if (isShown && (activeChannelId === "all" || comment.channelId === activeChannelId)) {
          dispatch({ type: "change", id: comment.id, patch: { isRead: true } });
        }
      }
      onNotify("success", view.platform === "all" ? "All comments are marked as read." : "All comments of this platform are marked as read.");
      refresh();
    } catch (error) {
      onNotify("error", error instanceof Error ? error.message : String(error));
    }
  }

  function mention(handle: string) {
    if (!open) return;
    const name = `@${handle.replace(/^@+/, "")}`;
    const text = draftOf(inbox, open.id).text;
    if (!text.trim().startsWith(name)) dispatch({ type: "draft", id: open.id, draft: { text: `${name} ${text}` } });
    textRef.current?.focus();
  }

  const thread = open && !otherChannel && (
    <CommentThread
      key={open.id}
      comment={open}
      channelName={channelName(open.channelId)}
      platformName={platformName(open.platform)}
      busy={actions.busy?.id === open.id ? actions.busy.action : null}
      onAction={action => void actions.run(open, action)}
      onReact={(action, reply) => void actions.react(open, action, reply)}
      onMention={mention}
      onBack={wide ? undefined : () => dispatch({ type: "close" })}
      composer={
        <ReplyComposer
          comment={open}
          draft={draftOf(inbox, open.id)}
          channelName={channelName(open.channelId)}
          platformName={platformName(open.platform)}
          hasAiKey={data.aiSettings?.hasApiKey ?? false}
          textRef={textRef}
          onChange={draft => dispatch({ type: "draft", id: open.id, draft })}
          onSend={() => void actions.reply(open, draftOf(inbox, open.id).text, platformName(open.platform))}
          onSuggest={() => void actions.suggest(open, draftOf(inbox, open.id).hint)}
          onOpenAiSettings={onOpenAiSettings}
        />
      }
    />
  );

  const empty = (
    <EmptyState
      icon={MessageSquare}
      className="vsp-card"
      title={
        list.error
          ? "Comments could not be loaded."
          : query
            ? "No comment matches your search."
            : view.filter === "needs_reply"
              ? "Nothing waits for a reply."
              : "No comments here."
      }
      action={
        list.error ? (
          <button type="button" className="vsp-button" onClick={list.reload}>
            Try again
          </button>
        ) : view.filter === "needs_reply" && !query ? (
          <button type="button" className="vsp-button" onClick={() => show({ filter: "all" })}>
            See all comments
          </button>
        ) : undefined
      }
    >
      {list.error ?? "Check for new comments to read the latest ones."}
    </EmptyState>
  );

  const nothingListed = !list.loading && visible.length === 0;
  const listPane = nothingListed ? (
    empty
  ) : (
    <CommentList
      comments={visible}
      total={list.total}
      loaded={rows.length}
      searching={query !== ""}
      openId={inbox.openId}
      loading={list.loading}
      loadingMore={list.loadingMore}
      channelName={channelName}
      platformName={platformName}
      onOpen={openThread}
      onLoadMore={() => void list.loadMore()}
    />
  );
  const counts = countsFor(summary, activeChannelId);

  return (
    <div className="space-y-4">
      {!phoneThread && (
        <InboxToolbar
          channels={[
            { id: "all", name: "All channels", waiting: countsFor(summary, "all").needs_reply },
            ...data.channels.map(c => ({ id: c.id, name: c.name, waiting: countsFor(summary, c.id).needs_reply })),
          ]}
          channelId={activeChannelId}
          onChannel={onSelectChannel}
          filter={view.filter}
          counts={counts}
          onFilter={filter => show({ filter })}
          platforms={platforms}
          platform={view.platform}
          onPlatform={platform => show({ platform })}
          search={search}
          onSearch={setSearch}
          lastSyncedAt={summary?.lastSyncedAt}
          syncError={data.automationSettings?.commentsAutoSyncLastError}
          syncing={syncing}
          onSync={() => void sync()}
          onMarkAllRead={() => void markAllRead()}
        />
      )}

      {wide ? (
        nothingListed && !thread ? (
          empty
        ) : (
          <div className="grid grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)] items-start gap-4 2xl:grid-cols-[30rem_minmax(0,1fr)]">
            {listPane}
            <div className="sticky top-20 max-h-[calc(100dvh-6rem)] min-w-0 overflow-y-auto">
              {thread || <p className="vsp-card p-5 text-sm text-[var(--text-muted)]">Pick a comment to read and answer it.</p>}
            </div>
          </div>
        )
      ) : (
        <div ref={threadRef}>{thread || listPane}</div>
      )}
    </div>
  );
}

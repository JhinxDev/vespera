import { AlertTriangle, Monitor, Play, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, mayBePublic } from "./api";
import { lazyPart, useNewVersion } from "./appUpdate";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary, OverlayBoundary, UpdateNotice, ViewError } from "./components/ErrorBoundary";
import { HELD_POSTS_ID, HeldPostsNotice, heldPostsToReview } from "./components/HeldPostsNotice";
import type { LeaveGuard } from "./components/JobInspectorDrawer";
import type { LiveVerifyResult } from "./components/LiveBrowserModal";
import { MobileMenu } from "./components/MobileMenu";
import type { NavBadges } from "./components/NavList";
import { NotificationCenter } from "./components/NotificationCenter";
import { OverviewView } from "./components/OverviewView";
import type { QueueStatusFilter } from "./components/QueueView";
import { failedPosts, matchesFilter } from "./components/queue/rows";
import { Sidebar } from "./components/Sidebar";
import { ToastStack } from "./components/ToastStack";
import { TopBar } from "./components/TopBar";
import { ViewSkeleton } from "./components/ViewSkeleton";
import { DOUBLE_CLICK_MS, usePauseAfterChange } from "./doubleClick";
import { asShown, describeBulkResult, getSiblingJobs, groupJobsByVideo, listActiveAccounts } from "./jobGroups";
import { NAV_ITEMS, parseRoute, useRoute, type NavView } from "./routing";
import type { LiveBrowserSession, PlatformDefinition, PublishJob, SchedulerStatus } from "./types";
import { useBootstrap } from "./useBootstrap";
import { useToasts } from "./useToasts";

export type { NavView };

// Loaded when first needed, or a moment before: on hover or focus of what opens them.
const AnalyticsView = lazyPart(() => import("./components/AnalyticsView").then(m => m.AnalyticsView));
const ApiMcpView = lazyPart(() => import("./components/ApiMcpView").then(m => m.ApiMcpView));
const AutomationsView = lazyPart(() => import("./components/AutomationsView").then(m => m.AutomationsView));
const CalendarView = lazyPart(() => import("./components/CalendarView").then(m => m.CalendarView));
const ChannelsView = lazyPart(() => import("./components/ChannelsView").then(m => m.ChannelsView));
const CommentsView = lazyPart(() => import("./components/CommentsView").then(m => m.CommentsView));
const ConnectAppView = lazyPart(() => import("./components/ConnectAppView").then(m => m.ConnectAppView));
const JobInspectorDrawer = lazyPart(() => import("./components/JobInspectorDrawer").then(m => m.JobInspectorDrawer));
const LiveBrowserModal = lazyPart(() => import("./components/LiveBrowserModal").then(m => m.LiveBrowserModal));
const NewChannelModal = lazyPart(() => import("./components/NewChannelModal").then(m => m.NewChannelModal));
const NewPostModal = lazyPart(() => import("./components/NewPostModal").then(m => m.NewPostModal));
const QueueView = lazyPart(() => import("./components/QueueView").then(m => m.QueueView));

const LAZY_VIEWS: Partial<Record<NavView, { prefetch: () => void }>> = {
  analytics: AnalyticsView,
  api: ApiMcpView,
  automations: AutomationsView,
  calendar: CalendarView,
  channels: ChannelsView,
  comments: CommentsView,
  queue: QueueView,
};

const prefetchView = (view: NavView) => LAZY_VIEWS[view]?.prefetch();

// The page in the address bar is loaded at once, side by side with its data.
if (window.location.pathname.replace(/\/+$/, "") !== "/connect") prefetchView(parseRoute().view);

const NO_IDS: ReadonlySet<string> = new Set();
const AUTO_POST_BUTTON_ID = "auto-post-button";

/**
 * When a notice goes away, everything below it jumps up at once. This pause is longer than the one for a
 * double tap, because a second tap can also come a little later, and it could hit "Run due posts" then.
 */
const PAGE_MOVED_MS = 1_200;

/** A button that was switched off or is gone has lost the keyboard focus, so this gives it a place again. */
function keepFocus(button: Element | null) {
  if (document.activeElement !== document.body) return;
  const place = button instanceof HTMLElement && button.isConnected ? button : document.querySelector("main");
  place?.focus({ preventScroll: true });
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function App() {
  const isConnectRoute = window.location.pathname.replace(/\/+$/, "") === "/connect";

  const { toasts, pushToast, dismissToast } = useToasts();
  const { data, error, refreshing, justSynced, updatedAt, load: loadData } = useBootstrap({
    polls: !isConnectRoute,
    onManualError: message => pushToast("error", message),
  });
  const newVersion = useNewVersion();

  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("vespera-sidebar-collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [newPostOpen, setNewPostOpen] = useState(false);
  const [newPostDate, setNewPostDate] = useState<string | undefined>(undefined);
  const [newChannelOpen, setNewChannelOpen] = useState(false);
  const [focusedCommentId, setFocusedCommentId] = useState<string | null>(null);
  const [queueFilterOverride, setQueueFilterOverride] = useState<{ filter: QueueStatusFilter; nonce: number } | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [liveSession, setLiveSession] = useState<LiveBrowserSession | null>(null);
  const [heldListOpen, setHeldListOpen] = useState(false);
  const [schedulerBusy, setSchedulerBusy] = useState(false);
  /** When someone asked to turn Auto-Post on while posts are overdue. Null while nobody asks. */
  const [autoPostAskedAt, setAutoPostAskedAt] = useState<number | null>(null);
  /** Set by the open post while it has unsaved edits. */
  const leaveRef: LeaveGuard = useRef(null);
  const seenJobRef = useRef<PublishJob | null>(null);

  /** A filter or a focused comment belongs to the one visit that asked for it. */
  function forgetViewRequests() {
    setQueueFilterOverride(null);
    setFocusedCommentId(null);
  }

  const route = useRoute({
    holdsBack: () => {
      const ask = leaveRef.current;
      if (!ask) return false;
      ask(() => route.closePost());
      return true;
    },
    onTravel: forgetViewRequests,
  });
  const { view, workspace: activeChannelId, postId, selectWorkspace, openPost, closePost } = route;

  function navigateView(nextView: NavView, workspace?: string, ask?: { queueFilter?: QueueStatusFilter; commentId?: string }) {
    setQueueFilterOverride(ask?.queueFilter ? { filter: ask.queueFilter, nonce: Date.now() } : null);
    setFocusedCommentId(ask?.commentId ?? null);
    route.navigate(nextView, workspace);
  }

  const openJob = (job: PublishJob) => openPost(job.id);

  const selectedJob = useMemo(() => {
    if (!postId) return null;
    const seen = seenJobRef.current;
    // A post that was deleted elsewhere while open stays on screen until it is closed.
    return data?.jobs.find(j => j.id === postId) ?? (seen?.id === postId ? seen : null);
  }, [data, postId]);
  seenJobRef.current = selectedJob ?? seenJobRef.current;

  useEffect(() => {
    if (isConnectRoute || !data || !postId || selectedJob) return;
    pushToast("warning", "That post does not exist any more.");
    closePost();
  }, [isConnectRoute, data, postId, selectedJob, pushToast, closePost]);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (leaveRef.current) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [leaveRef]);

  useEffect(() => {
    if (isConnectRoute) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      // Search does not open on top of another dialog.
      setCmdOpen(open => !open && !document.querySelector("dialog[open]"));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isConnectRoute]);

  // The post drawer and the New Post form load once someone starts using the page.
  useEffect(() => {
    if (isConnectRoute) return;
    const warmUp = () => {
      JobInspectorDrawer.prefetch();
      NewPostModal.prefetch();
    };
    window.addEventListener("pointerover", warmUp, { once: true });
    window.addEventListener("keydown", warmUp, { once: true });
    return () => {
      window.removeEventListener("pointerover", warmUp);
      window.removeEventListener("keydown", warmUp);
    };
  }, [isConnectRoute]);

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", next === "dark" ? "#0c0d12" : "#ffffff");
    remember("vespera-theme", next);
  }

  function toggleSidebarCollapse() {
    setSidebarCollapsed(prev => {
      remember("vespera-sidebar-collapsed", String(!prev));
      return !prev;
    });
  }

  function openNewPost(date?: string) {
    setNewPostDate(date);
    setNewPostOpen(true);
  }

  const platformById = useMemo(() => {
    const map = new Map<string, PlatformDefinition>();
    for (const p of data?.platforms ?? []) map.set(p.id, p);
    return map;
  }, [data?.platforms]);

  const groupedAllVideos = useMemo(() => {
    if (!data) return [];
    // Posts on a switched-off account are neither next, nor overdue, nor in need of attention.
    return groupJobsByVideo(data.jobs, listActiveAccounts(data.channels));
  }, [data]);

  const overdueQueuedCount = useMemo(() => {
    return groupedAllVideos.filter(g => g.isOverdue).length;
  }, [groupedAllVideos]);

  const heldJobs = useMemo(() => (data ? heldPostsToReview(data) : []), [data]);

  const dueCount = data?.scheduler?.dueCount ?? 0;
  const isAskingAutoPost = autoPostAskedAt !== null;
  // Nothing left to ask: someone turned it on elsewhere, or nothing is due any more.
  if (isAskingAutoPost && (data?.scheduler?.enabled || dueCount === 0)) setAutoPostAskedAt(null);

  function answerAutoPost(handler: () => void) {
    if (autoPostAskedAt !== null && performance.now() - autoPostAskedAt >= DOUBLE_CLICK_MS) handler();
  }

  function keepAutoPostPaused() {
    const button = document.activeElement;
    flushSync(() => setAutoPostAskedAt(null));
    keepFocus(button);
  }

  const attentionGroups = useMemo(() => {
    return groupedAllVideos.filter(g => g.hasAttention);
  }, [groupedAllVideos]);

  const attentionJobs = useMemo(() => {
    return attentionGroups.flatMap(g => g.issueJobs);
  }, [attentionGroups]);

  const brokenConnections = useMemo(() => {
    if (!data) return [];
    return data.channels.flatMap(ch =>
      ch.connections
        // A webhook has no sign-in.
        .filter(c => c.enabled && c.adapter !== "webhook" && c.sessionStatus !== "signed_in")
        .map(c => ({ channel: ch, conn: c })),
    );
  }, [data]);

  // Everything that stands above the page and moves it when it comes, goes or changes.
  usePauseAfterChange(
    data &&
      JSON.stringify([
        error,
        newVersion,
        heldJobs.map(j => j.id),
        heldListOpen,
        data.scheduler?.enabled,
        overdueQueuedCount > 0,
        attentionGroups.length > 0 || brokenConnections.length > 0,
      ]),
    PAGE_MOVED_MS,
  );
  usePauseAfterChange(isAskingAutoPost ? String(dueCount) : "");

  /** Of the workspace on screen only, because the button next to the number publishes them. */
  const failedOnScreen = useMemo(
    () => failedPosts(attentionGroups.filter(g => activeChannelId === "all" || g.channelId === activeChannelId)),
    [attentionGroups, activeChannelId],
  );
  const unreadCommentsCount = data?.comments?.summary?.unreadCount ?? 0;

  const firstLoginIssue = useMemo(() => {
    const broken = brokenConnections[0];
    if (broken) return { channelId: broken.channel.id, platform: broken.conn.platform, channelName: broken.channel.name };
    const loginJob = attentionJobs.find(
      j => j.status === "needs_login" || (j.status === "needs_human_action" && !mayBePublic(j)),
    );
    if (loginJob) return { channelId: loginJob.channelId, platform: loginJob.platform, channelName: loginJob.channelId };
    return null;
  }, [brokenConnections, attentionJobs]);

  async function handleFixFirstLogin() {
    if (!firstLoginIssue) return;
    setSchedulerBusy(true);
    try {
      const res = await api.post<{ ok: boolean; session?: LiveBrowserSession }>("/api/live-browser/start", {
        channelId: firstLoginIssue.channelId,
        platform: firstLoginIssue.platform,
      });
      if (res.session) {
        setLiveSession(res.session);
      }
      await loadData(false);
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  }

  async function handleRetryAllFailed() {
    setSchedulerBusy(true);
    try {
      const result = describeBulkResult(
        "retry",
        await api.post("/api/jobs/bulk", { action: "retry", ...asShown(failedOnScreen) }),
      );
      await loadData(false);
      pushToast(result.tone, result.text);
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSchedulerBusy(false);
    }
  }

  async function setAutoPost(enabled: boolean) {
    await api.post("/api/scheduler", { enabled });
    await loadData(false);
    pushToast(
      enabled ? "success" : "info",
      enabled
        ? "Auto-Post enabled: Vespera will dispatch due jobs every 60 seconds."
        : "Auto-Post paused: queued jobs will wait until triggered manually.",
    );
  }

  /** Switches the Auto-Post buttons off while something runs. */
  async function runAutoPostStep(step: () => Promise<void>) {
    const button = document.activeElement;
    setSchedulerBusy(true);
    try {
      await step();
    } catch (err) {
      pushToast("error", err instanceof Error ? err.message : String(err));
    }
    flushSync(() => setSchedulerBusy(false));
    keepFocus(button);
  }

  /**
   * Turning Auto-Post on publishes everything that is due, so that asks first. Only the server knows
   * what is due: this page can be minutes old, and the browser can be in another time zone.
   * `confirmed` is the number of posts that someone already said yes to.
   */
  async function turnAutoPostOn(confirmed = 0) {
    let mustAsk = false;
    await runAutoPostStep(async () => {
      const { scheduler } = await api.getFresh<{ scheduler: SchedulerStatus }>("/api/scheduler");
      mustAsk = !scheduler.enabled && scheduler.dueCount > 0 && scheduler.dueCount !== confirmed;
      // The question needs the newest number. And if someone turned it on elsewhere, only show that.
      if (mustAsk || scheduler.enabled) await loadData(false);
      else await setAutoPost(true);
    });
    if (!mustAsk) return;
    if (confirmed > 0) pushToast("warning", "The number of overdue posts changed, so please read the question again.");
    flushSync(() => setAutoPostAskedAt(performance.now()));
    document.getElementById(AUTO_POST_BUTTON_ID)?.focus();
  }

  function handleAutoPostButton() {
    if (data?.scheduler?.enabled) void runAutoPostStep(() => setAutoPost(false));
    else void turnAutoPostOn();
  }

  async function handleLiveBrowserClosed(outcome?: { verified: boolean; results?: LiveVerifyResult[] }) {
    setLiveSession(null);
    await loadData(false);
    if (!outcome?.verified) {
      pushToast("info", "Closed container Live Browser.");
      return;
    }
    const list = outcome.results ?? [];
    if (list.length === 1) {
      const item = list[0];
      const ok = item.status === "signed_in";
      const label = platformById.get(item.platform)?.name ?? item.platform;
      pushToast(
        ok ? "success" : "warning",
        ok
          ? `${label} verified: SIGNED IN${item.observedHandle ? ` as ${item.observedHandle}` : ""}.`
          : `${label} status: ${item.status.replace(/_/g, " ").toUpperCase()}${item.note ? ` (${item.note})` : ""}.`,
      );
    } else if (list.length > 1) {
      const signedIn = list.filter(x => x.status === "signed_in").length;
      pushToast(signedIn === list.length ? "success" : "warning", `Verified ${signedIn}/${list.length} sessions.`);
    } else {
      pushToast("success", "Saved container Live Browser profile.");
    }
  }

  function hideLiveBrowser() {
    setLiveSession(null);
    void loadData(false);
    pushToast("info", "The Live Browser keeps running. Resume it from the banner.");
  }

  const selectedSiblingJobs = useMemo(() => {
    if (!data || !selectedJob) return [];
    return getSiblingJobs(data.jobs, selectedJob);
  }, [data, selectedJob]);

  const counts = useMemo(() => {
    if (!data) return null;
    let queued = 0;
    let published = 0;
    for (const g of groupedAllVideos) {
      if (g.jobs.every(j => j.status === "cancelled")) continue;
      if (g.hasQueued) queued += 1;
      else if (matchesFilter(g, "published", NO_IDS)) published += 1;
    }
    const channels = data.summary.channels;
    return {
      channels: `${channels} ${channels === 1 ? "channel" : "channels"}`,
      posts: `${queued} queued · ${published} published`,
    };
  }, [data, groupedAllVideos]);

  if (isConnectRoute) {
    const loading = (
      <div className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] text-[var(--text-secondary)] text-xs">
        {error ?? "Loading Vespera Connect..."}
      </div>
    );
    return (
      <ErrorBoundary fallback={failure => <div className="p-4"><ViewError error={failure} /></div>}>
          {newVersion && <div className="px-4 pt-3"><UpdateNotice /></div>}
          {data ? (
            <ConnectAppView
              placeholder={loading}
              data={data}
              refreshing={refreshing}
              justSynced={justSynced}
              lastSyncedAt={updatedAt}
              onRefresh={() => loadData(true)}
            />
          ) : loading}
      </ErrorBoundary>
    );
  }

  const badges: NavBadges = {
    queue: attentionGroups.length,
    channels: brokenConnections.length,
    comments: unreadCommentsCount,
  };

  function renderView() {
    const placeholder = <ViewSkeleton view={view} />;
    if (!data) return placeholder;
    switch (view) {
      case "overview":
        return (
          <OverviewView
            data={data}
            activeChannelId={activeChannelId}
            onSelectChannel={selectWorkspace}
            onSelectJob={openJob}
            onOpenNewPost={openNewPost}
            onOpenNewChannel={() => setNewChannelOpen(true)}
            onNavigateChannels={() => navigateView("channels")}
            onNavigateCalendar={() => navigateView("calendar")}
            onNavigateAnalytics={() => navigateView("analytics")}
            onNavigateAutomations={() => navigateView("automations")}
            onNavigateQueue={filter => navigateView("queue", undefined, { queueFilter: filter })}
            onNavigateComments={(chId, focusId) => navigateView("comments", chId, { commentId: focusId })}
            onOpenLiveBrowser={setLiveSession}
            onNotify={pushToast}
            onRefresh={() => loadData(false)}
          />
        );
      case "calendar":
        return (
          <CalendarView
            placeholder={placeholder}
            data={data}
            activeChannelId={activeChannelId}
            onSelectJob={openJob}
            onOpenNewPost={openNewPost}
          />
        );
      case "queue":
        return (
          <QueueView
            placeholder={placeholder}
            data={data}
            activeChannelId={activeChannelId}
            initialStatusFilter={queueFilterOverride?.filter}
            initialStatusFilterNonce={queueFilterOverride?.nonce}
            onSelectJob={openJob}
            onOpenLiveBrowser={setLiveSession}
            onNotify={pushToast}
            onRefresh={() => loadData(false)}
          />
        );
      case "analytics":
        return (
          <AnalyticsView
            placeholder={placeholder}
            data={data}
            activeChannelId={activeChannelId}
            onSelectChannel={selectWorkspace}
            onNotify={pushToast}
            onRefresh={() => loadData(false)}
          />
        );
      case "comments":
        return (
          <CommentsView
            placeholder={placeholder}
            data={data}
            activeChannelId={activeChannelId}
            focusedCommentId={focusedCommentId}
            onSelectChannel={selectWorkspace}
            onOpenAiSettings={() => navigateView("automations")}
            onNotify={pushToast}
            onRefresh={() => loadData(false)}
          />
        );
      case "channels":
        return (
          <ChannelsView
            placeholder={placeholder}
            data={data}
            activeChannelId={activeChannelId}
            onSelectChannel={selectWorkspace}
            onOpenLiveBrowser={setLiveSession}
            onNotify={pushToast}
            onRefresh={() => loadData(false)}
          />
        );
      case "automations":
        return <AutomationsView placeholder={placeholder} data={data} onNotify={pushToast} onRefresh={() => loadData(false)} />;
      default:
        return <ApiMcpView placeholder={placeholder} data={data} onNotify={pushToast} onRefresh={() => loadData(false)} />;
    }
  }

  return (
    <div className="flex min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <Sidebar
        view={view}
        badges={badges}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={toggleSidebarCollapse}
        onNavigate={navigateView}
        onIntent={prefetchView}
        onNewPost={() => openNewPost()}
        onNewPostIntent={NewPostModal.prefetch}
        theme={theme}
        onToggleTheme={toggleTheme}
        mode={data?.mode}
        version={data?.version}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          title={(NAV_ITEMS.find(i => i.id === view) ?? NAV_ITEMS[0]).label}
          counts={counts}
          updatedAt={updatedAt}
          channels={data?.channels}
          workspace={activeChannelId}
          autoPost={data?.scheduler?.enabled}
          autoPostBusy={schedulerBusy}
          refreshing={refreshing}
          justSynced={justSynced}
          onOpenMenu={() => setMobileNavOpen(true)}
          onOpenSearch={() => setCmdOpen(true)}
          onSelectWorkspace={selectWorkspace}
          onAutoPost={handleAutoPostButton}
          onRefresh={() => void loadData(true)}
          alerts={
            data && (
              <NotificationCenter
                data={data}
                attentionJobsCount={attentionGroups.length}
                heldJobsCount={heldJobs.length}
                brokenConnectionsCount={brokenConnections.length}
                onNavigateComments={(chId, focusId) => navigateView("comments", chId, { commentId: focusId })}
                onNavigateQueue={() => navigateView("queue", undefined, { queueFilter: "attention" })}
                onNavigateChannels={() => navigateView("channels")}
                onShowHeldPosts={() => {
                  flushSync(() => setHeldListOpen(true));
                  document.getElementById(HELD_POSTS_ID)?.focus();
                }}
                onNotify={pushToast}
                onRefresh={() => loadData(false)}
              />
            )
          }
        />

        <main tabIndex={-1} className="flex-1 w-full p-4 outline-none md:p-6">
          <UpdateNotice />
          {error && (
            <div role="alert" className="mb-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-[13px] text-[var(--text-danger)]">
              {error}
            </div>
          )}

          {data && (
            <HeldPostsNotice
              data={data}
              activeChannelId={activeChannelId}
              open={heldListOpen}
              onToggle={() => setHeldListOpen(open => !open)}
              onSelectJob={openJob}
              onNotify={pushToast}
              onRefresh={() => loadData(false)}
            />
          )}

          {data && !data.scheduler?.enabled && (isAskingAutoPost || overdueQueuedCount > 0) && (
            <div
              onKeyDown={e => {
                if (e.key === "Escape" && !schedulerBusy) keepAutoPostPaused();
              }}
              className="mb-3 vsp-card flex flex-wrap items-center justify-between gap-2.5 border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-[13px]"
            >
              <div className="flex items-center gap-2 text-[var(--text-primary)]">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--status-amber)]" aria-hidden="true" />
                <span aria-live="polite">
                  {isAskingAutoPost ? (
                    <>
                      <strong>Enable Auto-Post?</strong>{" "}
                      {dueCount === 1
                        ? "1 overdue post goes public within the next few minutes."
                        : `${dueCount} overdue posts go public one after another, starting within the next few minutes.`}
                    </>
                  ) : (
                    <>
                      <strong>Auto-Post is paused</strong> with{" "}
                      <strong className="tabular-nums">{overdueQueuedCount}</strong> overdue queued video(s) past their scheduled slot.
                    </>
                  )}
                </span>
              </div>
              <div className="ml-auto flex gap-2">
                {isAskingAutoPost && (
                  <button
                    type="button"
                    disabled={schedulerBusy}
                    onClick={() => answerAutoPost(() => void turnAutoPostOn(dueCount))}
                    className="vsp-tap min-h-8 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-60"
                  >
                    Enable and publish
                  </button>
                )}
                {/* Stays in its place while the question is open, so clicking twice publishes nothing. */}
                <button
                  type="button"
                  id={AUTO_POST_BUTTON_ID}
                  disabled={schedulerBusy}
                  onClick={() => {
                    if (isAskingAutoPost) answerAutoPost(keepAutoPostPaused);
                    else handleAutoPostButton();
                  }}
                  className={`vsp-tap inline-flex min-h-8 min-w-36 items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold disabled:opacity-60 ${
                    isAskingAutoPost
                      ? "border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      : "border-amber-500 bg-amber-500 text-slate-950 hover:bg-amber-400"
                  }`}
                >
                  {isAskingAutoPost ? (
                    "Keep paused"
                  ) : (
                    <>
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      Enable Auto-Post
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* The overview lists the same things itself, one by one. */}
          {data && view !== "overview" && (attentionGroups.length > 0 || brokenConnections.length > 0) && (
            <div className="mb-3 vsp-card flex flex-wrap items-center justify-between gap-2.5 border border-rose-500/35 bg-rose-500/8 px-4 py-3 text-[13px]">
              <div className="flex items-center gap-2 text-[var(--text-primary)]">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--text-danger)]" aria-hidden="true" />
                <span>
                  {attentionGroups.length > 0 && (
                    <>
                      <strong className="tabular-nums">{attentionGroups.length}</strong> video(s) need attention
                      {brokenConnections.length > 0 ? " · " : ""}
                    </>
                  )}
                  {brokenConnections.length > 0 && (
                    <>
                      <strong className="tabular-nums">{brokenConnections.length}</strong> enabled connection(s) need sign-in verification
                    </>
                  )}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {firstLoginIssue && (
                  <button
                    type="button"
                    disabled={schedulerBusy}
                    onClick={() => void handleFixFirstLogin()}
                    className="vsp-tap inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-60"
                  >
                    <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                    Fix Login ({firstLoginIssue.channelName} · {firstLoginIssue.platform})
                  </button>
                )}
                {/* The queue has this button itself. */}
                {view !== "queue" && failedOnScreen.length > 0 && (
                  <button
                    type="button"
                    disabled={schedulerBusy}
                    onClick={() => void handleRetryAllFailed()}
                    className="vsp-tap inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-xs font-semibold text-[var(--text-warning)] hover:bg-amber-500/25 disabled:opacity-60"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    Retry failed ({failedOnScreen.length})
                  </button>
                )}
                {view !== "queue" && attentionGroups.length > 0 && (
                  <button
                    type="button"
                    onClick={() => navigateView("queue")}
                    className="vsp-tap min-h-8 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    Open Queue
                  </button>
                )}
              </div>
            </div>
          )}

          {data?.liveBrowser?.session?.active && !liveSession && (
            <div className="mb-4 vsp-card flex flex-wrap items-center justify-between gap-3 border border-emerald-500/35 bg-emerald-500/8 px-4 py-3 text-xs">
              <div className="flex items-center gap-2.5">
                <Monitor className="h-4 w-4 text-[var(--text-success)]" aria-hidden="true" />
                <span>
                  <strong>Active Live Browser:</strong>{" "}
                  {data.liveBrowser.session.channelId}
                  {data.liveBrowser.session.platform ? ` (${data.liveBrowser.session.platform})` : ""} is running on the server.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setLiveSession(data.liveBrowser?.session ?? null)}
                onPointerEnter={LiveBrowserModal.prefetch}
                className="vsp-tap inline-flex min-h-8 items-center gap-1.5 rounded-xl bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600"
              >
                <Monitor className="h-3.5 w-3.5" aria-hidden="true" />
                Resume Live Browser
              </button>
            </div>
          )}

          {/* One page that fails or does not load leaves the rest of the app usable. */}
          <ErrorBoundary key={data ? view : "loading"} fallback={failure => <ViewError error={failure} />}>
            {renderView()}
          </ErrorBoundary>
        </main>
      </div>

      {mobileNavOpen && (
        <MobileMenu
          view={view}
          badges={badges}
          channels={data?.channels}
          workspace={activeChannelId}
          autoPost={data?.scheduler?.enabled}
          autoPostBusy={schedulerBusy}
          theme={theme}
          onClose={() => setMobileNavOpen(false)}
          onNavigate={next => {
            setMobileNavOpen(false);
            navigateView(next);
          }}
          onIntent={prefetchView}
          onNewPost={() => {
            setMobileNavOpen(false);
            openNewPost();
          }}
          onSelectWorkspace={selectWorkspace}
          onAutoPost={() => {
            // The question stands on the page, behind the menu.
            flushSync(() => setMobileNavOpen(false));
            handleAutoPostButton();
          }}
          onToggleTheme={toggleTheme}
        />
      )}

      {cmdOpen && data && (
        <CommandPalette
          videos={groupedAllVideos}
          channels={data.channels}
          platforms={data.platforms}
          onClose={() => setCmdOpen(false)}
          onNavigate={(next, workspace) => navigateView(next, workspace)}
          onIntent={prefetchView}
          onOpenPost={openJob}
        />
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast} />

      {selectedJob && (
        <OverlayBoundary onClose={closePost}>
          <JobInspectorDrawer
            job={selectedJob}
            data={data}
            platformDef={platformById.get(selectedJob.platform)}
            siblingJobs={selectedSiblingJobs}
            platforms={data?.platforms}
            onSwitchJob={openJob}
            onClose={closePost}
            onOpenLiveBrowser={setLiveSession}
            onNotify={pushToast}
            onUpdated={() => loadData(false)}
            leaveRef={leaveRef}
          />
        </OverlayBoundary>
      )}

      {data && newPostOpen && (
        <OverlayBoundary onClose={() => setNewPostOpen(false)}>
          <NewPostModal
            open
            defaultDate={newPostDate}
            activeChannelId={activeChannelId}
            data={data}
            onClose={() => setNewPostOpen(false)}
            onCreated={() => loadData(false)}
          />
        </OverlayBoundary>
      )}

      {data && newChannelOpen && (
        <OverlayBoundary onClose={() => setNewChannelOpen(false)}>
          <NewChannelModal
            open
            platforms={data.platforms}
            onClose={() => setNewChannelOpen(false)}
            onCreated={async newId => {
              await loadData(false);
              selectWorkspace(newId);
            }}
          />
        </OverlayBoundary>
      )}

      {liveSession && (
        <OverlayBoundary onClose={hideLiveBrowser}>
          <LiveBrowserModal
            session={liveSession}
            onClosed={handleLiveBrowserClosed}
            onError={msg => pushToast("error", msg)}
            onHide={hideLiveBrowser}
          />
        </OverlayBoundary>
      )}
    </div>
  );
}

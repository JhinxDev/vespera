import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect } from "node:net";
import { basename, extname, join } from "node:path";
import {
  applyStorageStateToProfile,
  formatFriendlyError,
  isProfileInUseByEdge,
  type EdgeStudioAdapter,
} from "./adapters/edge-studio.js";
import { normalizeYouTubeBenchmarkHandle, syncChannelBenchmark } from "./analytics/benchmarks.js";
import { collectChannelAnalytics } from "./analytics/collector.js";
import { buildVideoIntelligence } from "./analytics/intelligence.js";
import { announceHeldPosts, dispatchWebhookEvent, sendTestWebhook, syncRssFeed } from "./automations/engine.js";
import { generateCommentReplySuggestions } from "./comments/ai-replies.js";
import {
  reactToChannelComment,
  replyToChannelComment,
  syncChannelComments,
} from "./comments/collector.js";
import type { RuntimeConfig } from "./config.js";
import type { VesperaStore } from "./db.js";
import {
  changeHeldPosts,
  getHeldPosts,
  HELD_POST_MESSAGE,
  type HeldPostsAction,
  NO_HOLD_BY_HAND_MESSAGE,
} from "./held-posts.js";
import {
  buildOAuthStartUrl,
  getOAuthProviderStatus,
  handleOAuthCallback,
  isOAuthProviderConfigured,
  isSupportedOAuthPlatform,
  verifyOAuthSession,
} from "./oauth.js";
import { verifySignedMediaToken } from "./media-signing.js";
import { LiveBrowserManager } from "./live-browser.js";
import { handleMcpRequest, type JsonRpcRequest } from "./mcp.js";
import { isOut, mayBePublic, UPLOADING_MESSAGE, UPLOAD_STARTED_NOTICE } from "./publish-once.js";
import type {
  AdapterKind,
  AiProviderKind,
  AnalyticsGranularity,
  AnalyticsRange,
  AutomationSettings,
  ExistingReceipt,
  JobStatus,
  LearningCategory,
  LearningConfidence,
  LearningStatus,
  OfflineBreak,
  PublishingManifest,
  PublishJob,
  SessionCheckResult,
  YouTubeVisibility,
} from "./types.js";
import type { PublishWorker } from "./worker.js";
import { VESPERA_VERSION } from "./version.js";

const MIME_MAP: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
};

interface CallerKnows {
  /** What the web app shows can be 30 seconds old, so it also sends the status that it shows. */
  expectedStatus?: unknown;
  /** True once someone was asked and wants a post out again that is out or may be out. */
  publishAgain?: unknown;
}

/**
 * A post must not go out again just because someone did not know that it is out. A page from before
 * 1.13.0 sends no status at all. And a status alone does not show that a post may be public: that only
 * changes the message next to it.
 */
function isOutdated(job: PublishJob, body: CallerKnows, publishes: boolean): boolean {
  if (!isOut(job) && !mayBePublic(job)) return body.expectedStatus !== undefined && body.expectedStatus !== job.status;
  return body.expectedStatus !== job.status || (publishes && body.publishAgain !== true);
}

function describeOutdated(job: PublishJob): string {
  const now = mayBePublic(job) ? `'${job.status}' and may be public already` : `'${job.status}' now`;
  const again = isOut(job) || mayBePublic(job) ? ", and publishAgain: true to publish it again" : "";
  return `this post is ${now}. Reload the page. Scripts have to send this status as expectedStatus${again}.`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

async function readBodyJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      const err = new Error("JSON request body exceeds 2 MB limit.") as Error & { statusCode?: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  try {
    return (JSON.parse(raw) ?? {}) as T;
  } catch {
    const err = new Error("Invalid JSON request body.") as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }
}

/**
 * For requests that publish or delete in public and have `dryRun` as the safe way to try them. A typo
 * like `dryrun` must not end in the real thing, so a field that does not exist is refused.
 */
async function readStrictJson<T extends object>(req: IncomingMessage, fields: Array<keyof T & string>): Promise<T> {
  const body = await readBodyJson<T>(req);
  const unknown = Object.keys(body).find(key => !(fields as string[]).includes(key));
  if (unknown !== undefined) {
    const error = new Error(`Unknown field '${unknown}'. Nothing was changed. Use: ${fields.join(", ")}.`);
    throw Object.assign(error, { statusCode: 400 });
  }
  return body;
}

function streamVideoFile(req: IncomingMessage, res: ServerResponse, filePath: string): void {
  if (!filePath || !existsSync(filePath)) {
    res.writeHead(404).end("Video file not found");
    return;
  }
  const stat = statSync(filePath);
  const total = stat.size;
  const contentType = MIME_MAP[extname(filePath).toLowerCase()] ?? "video/mp4";
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` }).end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    if (start > end || start >= total) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` }).end();
      return;
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      "Content-Type": contentType,
      "Cache-Control": "private, max-age=3600",
    });
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    "Accept-Ranges": "bytes",
    "Content-Length": String(total),
    "Content-Type": contentType,
    "Cache-Control": "private, max-age=3600",
  });
  createReadStream(filePath).pipe(res);
}

export interface SchedulerStatus {
  enabled: boolean;
  running: boolean;
  intervalSeconds: number;
  lastTickAt?: string;
  lastRunCount: number;
  lastError?: string;
  dueCount: number;
  overdueCount: number;
  heldCount: number;
  lastBreak?: OfflineBreak;
}

export interface SchedulerManager {
  status: () => SchedulerStatus;
  setEnabled: (enabled: boolean) => SchedulerStatus;
  setIdleMaintenance: (fn: () => Promise<void>) => void;
  tick: (opts?: { forceRun?: boolean; dryRun?: boolean }) => Promise<{ ran: number; results: unknown[] }>;
  start: (intervalMs?: number) => void;
  stop: () => void;
}

export function createSchedulerManager(
  store: VesperaStore,
  worker: PublishWorker,
  hooks?: { onIdleMaintenance?: () => Promise<void> },
): SchedulerManager {
  let running = false;
  let lastTickAt: string | undefined;
  let lastRunCount = 0;
  let lastError: string | undefined;
  let intervalSeconds = 60;
  let timer: NodeJS.Timeout | undefined;
  let startupTimer: NodeJS.Timeout | undefined;
  let maintenanceRunning = false;
  let idleMaintenanceFn = hooks?.onIdleMaintenance;
  const bootedAt = Date.now();

  const isEnabled = () => store.getSetting("auto_scheduler_enabled") === "true";

  const buildStatus = (): SchedulerStatus => ({
    enabled: isEnabled(),
    running,
    intervalSeconds,
    lastTickAt,
    lastRunCount,
    lastError,
    dueCount: store.countDueQueuedJobs(),
    overdueCount: store.countOverdueQueuedJobs(),
    heldCount: store.countHeldJobs(),
    lastBreak: store.getLastBreak(),
  });

  // Not part of tick(): that one does nothing while Auto-Post is paused or an upload is running, and
  // Vespera is not off during that time.
  function checkIn(): void {
    try {
      store.checkIn();
    } catch (err) {
      console.error(`[scheduler] check-in error: ${err instanceof Error ? err.message : String(err)}`);
    }
    void announceHeldPosts(store);
  }

  async function tick(opts: { forceRun?: boolean; dryRun?: boolean } = {}): Promise<{ ran: number; results: unknown[] }> {
    if (running) return { ran: 0, results: [] };
    if (!opts.forceRun && !isEnabled()) {
      // Allow idle RSS/Watchdog/Analytics maintenance if configured, after startup grace window.
      if (idleMaintenanceFn && !maintenanceRunning && Date.now() - bootedAt > 120_000) {
        maintenanceRunning = true;
        void idleMaintenanceFn().finally(() => {
          maintenanceRunning = false;
        });
      }
      return { ran: 0, results: [] };
    }

    running = true;
    lastTickAt = new Date().toISOString();
    try {
      const results = await worker.runDueJobs({
        limit: 4,
        dryRun: Boolean(opts.dryRun),
      });
      lastRunCount = results.length;
      lastError = undefined;
      if (results.length > 0 || opts.forceRun) {
        console.log(
          `[scheduler] tick dryRun=${Boolean(opts.dryRun)} ran=${results.length} dueRemaining=${store.countDueQueuedJobs()}`,
        );
      }
      if (!opts.forceRun && !opts.dryRun && results.length === 0 && store.countDueQueuedJobs() === 0) {
        if (idleMaintenanceFn && !maintenanceRunning && Date.now() - bootedAt > 120_000) {
          maintenanceRunning = true;
          void idleMaintenanceFn().finally(() => {
            maintenanceRunning = false;
          });
        }
      }
      return { ran: results.length, results };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] tick error: ${lastError}`);
      return { ran: 0, results: [] };
    } finally {
      running = false;
    }
  }

  return {
    status: buildStatus,
    setEnabled: (enabled: boolean) => {
      store.setSetting("auto_scheduler_enabled", enabled ? "true" : "false");
      console.log(`[scheduler] Auto-Post ${enabled ? "ENABLED" : "PAUSED"}`);
      return buildStatus();
    },
    setIdleMaintenance: (fn: () => Promise<void>) => {
      idleMaintenanceFn = fn;
    },
    tick,
    start: (intervalMs = 60_000) => {
      intervalSeconds = Math.max(10, Math.round(intervalMs / 1000));
      if (timer) clearInterval(timer);
      if (startupTimer) clearTimeout(startupTimer);
      checkIn();
      timer = setInterval(() => {
        checkIn();
        void tick();
      }, intervalMs);
      timer.unref?.();
      if (isEnabled()) {
        startupTimer = setTimeout(() => {
          void tick();
        }, 5000);
        startupTimer.unref?.();
      }
    },
    stop: () => {
      if (timer) clearInterval(timer);
      if (startupTimer) clearTimeout(startupTimer);
      timer = undefined;
      startupTimer = undefined;
    },
  };
}

export interface ServerDependencies {
  config: RuntimeConfig;
  store: VesperaStore;
  edgeAdapter: EdgeStudioAdapter;
  worker: PublishWorker;
  scheduler?: SchedulerManager;
  onObservedPublicBaseUrl?: (origin: string) => void;
}

export function createVesperaServer(deps: ServerDependencies): Server {
  const { config, store, edgeAdapter, worker } = deps;
  const scheduler = deps.scheduler ?? createSchedulerManager(store, worker);
  const liveBrowser = new LiveBrowserManager();
  worker.setChannelBusyGuard(channelId => {
    const active = liveBrowser.getSession();
    return Boolean(active?.active && active.channelId === channelId);
  });
  const webDistDir = join(config.rootDir, "dist", "web");
  const activeConnectWatchers = new Map<string, NodeJS.Timeout>();
  const runtimeMode = process.env.VESPERA_DOCKER ? "docker" : "local";

  async function verifyAllEnabledSessions(opts: { source: "manual" | "watchdog" }): Promise<{
    results: SessionCheckResult[];
    checked: number;
    signedIn: number;
    degraded: number;
    summary: string;
  }> {
    const channels = store.listChannels();
    const results: SessionCheckResult[] = [];
    let degraded = 0;

    for (const channel of channels) {
      const activeSession = liveBrowser.getSession();
      if (activeSession?.active && activeSession.channelId === channel.id) continue;

      const enabledConns = channel.connections.filter(c => c.enabled);
      if (enabledConns.length === 0) continue;

      const prevStatusByPlat = new Map(enabledConns.map(c => [c.platform, c.sessionStatus]));
      const channelResults: SessionCheckResult[] = [];
      const browserConns = [];

      for (const conn of enabledConns) {
        if (isSupportedOAuthPlatform(conn.platform) && store.getOAuthToken(channel.id, conn.platform)) {
          channelResults.push(await verifyOAuthSession(store, channel.id, conn.platform, conn.handle));
        } else if (opts.source === "watchdog" && conn.sessionStatus === "challenge") {
          console.warn(
            `[watchdog] skipping challenged browser session ${channel.id}/${conn.platform} until manual recovery`,
          );
        } else {
          browserConns.push(conn);
        }
      }

      if (browserConns.length > 0) {
        try {
          const browserRes = await edgeAdapter.checkSessions({ ...channel, connections: browserConns }, { headless: true });
          channelResults.push(...browserRes);
        } catch (err) {
          console.warn(`[watchdog] skipped ${channel.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      for (const r of channelResults) {
        store.saveSessionCheck(r);
        results.push(r);
        const prev = prevStatusByPlat.get(r.platform);
        if (r.status !== "signed_in") {
          degraded += 1;
          if (prev === "signed_in" || opts.source === "watchdog") {
            const eventName =
              r.status === "challenge"
                ? "session.challenge"
                : r.status === "wrong_account"
                  ? "session.wrong_account"
                  : "session.expired";
            await dispatchWebhookEvent(store, eventName, {
              channelId: channel.id,
              platform: r.platform,
              handle: r.expectedHandle,
              message: formatFriendlyError(r.note) || `${r.platform} session requires attention (${r.status}).`,
            }).catch(() => {});
          }
        }
      }
    }

    const signedIn = results.filter(r => r.status === "signed_in").length;
    const summary = `${signedIn}/${results.length} signed in${degraded > 0 ? ` (${degraded} need attention)` : ""}`;
    store.updateAutomationSettings({
      sessionWatchdogLastAt: new Date().toISOString(),
      sessionWatchdogLastSummary: summary,
    });
    return { results, checked: results.length, signedIn, degraded, summary };
  }

  async function runIdleMaintenance(): Promise<void> {
    if (liveBrowser.getSession()?.active) return;
    const settings = store.getAutomationSettings();
    const nowMs = Date.now();

    // 1. RSS auto-poll
    if (settings.rssAutoSyncEnabled) {
      const feeds = store.listRssFeeds().filter(f => f.enabled);
      const lastMs = settings.rssAutoSyncLastAt ? Date.parse(settings.rssAutoSyncLastAt) : 0;
      if (feeds.length > 0 && nowMs - lastMs >= settings.rssAutoSyncMinutes * 60_000) {
        for (const feed of feeds) {
          await syncRssFeed(store, feed).catch(() => {});
        }
        store.updateAutomationSettings({ rssAutoSyncLastAt: new Date().toISOString() });
      }
    }

    // 2. Session health watchdog (skips during local unit test runs with 0 connections)
    if (settings.sessionWatchdogEnabled) {
      const enabledCount = store.listChannels().reduce((acc, c) => acc + c.connections.filter(x => x.enabled).length, 0);
      const lastWatchdogMs = settings.sessionWatchdogLastAt ? Date.parse(settings.sessionWatchdogLastAt) : 0;
      if (enabledCount > 0 && nowMs - lastWatchdogMs >= settings.sessionWatchdogHours * 3_600_000) {
        const outcome = await verifyAllEnabledSessions({ source: "watchdog" });
        console.log(`[watchdog] ${outcome.summary}`);
      }
    }

    // 3. Scheduled analytics auto-sync
    if (settings.analyticsAutoSyncEnabled) {
      const enabledCount = store.listChannels().reduce((acc, c) => acc + c.connections.filter(x => x.enabled).length, 0);
      const lastAnalyticsMs = settings.analyticsAutoSyncLastAt ? Date.parse(settings.analyticsAutoSyncLastAt) : 0;
      if (enabledCount > 0 && nowMs - lastAnalyticsMs >= settings.analyticsAutoSyncHours * 3_600_000) {
        await collectChannelAnalytics(store, {}).catch(() => {});
        store.updateAutomationSettings({ analyticsAutoSyncLastAt: new Date().toISOString() });
      }
    }

    // 4. Scheduled comments inbox auto-sync
    if (settings.commentsAutoSyncEnabled) {
      const enabledCount = store.listChannels().reduce((acc, c) => acc + c.connections.filter(x => x.enabled).length, 0);
      const lastCommentsMs = settings.commentsAutoSyncLastAt ? Date.parse(settings.commentsAutoSyncLastAt) : 0;
      if (enabledCount > 0 && nowMs - lastCommentsMs >= settings.commentsAutoSyncMinutes * 60_000) {
        await syncChannelComments(store, {}).catch(() => {});
        store.updateAutomationSettings({ commentsAutoSyncLastAt: new Date().toISOString() });
      }
    }
  }

  scheduler.setIdleMaintenance?.(runIdleMaintenance);

  function assertNoLiveBrowserCollision(channelId?: string): void {
    const active = liveBrowser.getSession();
    if (!active?.active) return;
    if (!channelId || active.channelId === channelId) {
      const err = new Error(
        `Live Browser is currently open for '${active.channelId}'. Click Done & Verify or Close before running automation on that channel.`,
      ) as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }
  }

  function resolveCallbackBaseUrl(req: IncomingMessage): string {
    if (config.publicBaseUrl) return config.publicBaseUrl.replace(/\/+$/, "");
    const xfProto = req.headers["x-forwarded-proto"];
    const xfHost = req.headers["x-forwarded-host"];
    const proto = (Array.isArray(xfProto) ? xfProto[0] : xfProto)?.split(",")[0]?.trim() || "http";
    const host = (Array.isArray(xfHost) ? xfHost[0] : xfHost)?.split(",")[0]?.trim() || req.headers.host || `127.0.0.1:${config.port}`;
    const origin = `${proto}://${host}`;
    if (proto === "https" && host && !host.startsWith("127.0.0.1") && !host.startsWith("localhost")) {
      deps.onObservedPublicBaseUrl?.(origin);
    }
    return origin;
  }

  function scheduleAutoVerifyAfterClose(channelId: string, platformId?: string): void {
    const prev = activeConnectWatchers.get(channelId);
    if (prev) clearInterval(prev);

    let sawRunning = false;
    let ticks = 0;
    let runningCheck = false;

    const timer = setInterval(() => {
      if (runningCheck) return;
      ticks += 1;
      if (ticks > 240) {
        clearInterval(timer);
        if (activeConnectWatchers.get(channelId) === timer) activeConnectWatchers.delete(channelId);
        return;
      }

      const freshChannel = store.getChannel(channelId);
      if (!freshChannel) {
        clearInterval(timer);
        activeConnectWatchers.delete(channelId);
        return;
      }

      void (async () => {
        const locked = await isProfileInUseByEdge(freshChannel.profileDir);
        if (locked) {
          sawRunning = true;
          return;
        }
        if (!sawRunning && ticks < 4) {
          return;
        }
        runningCheck = true;
        clearInterval(timer);
        if (activeConnectWatchers.get(channelId) === timer) activeConnectWatchers.delete(channelId);
        try {
          const results = await edgeAdapter.checkSessions(freshChannel, {
            platform: platformId,
            headless: true,
          });
          for (const r of results) {
            store.saveSessionCheck(r);
            if (r.status === "signed_in") {
              const conn = freshChannel.connections.find(c => c.platform === r.platform);
              if (conn && !conn.enabled) {
                store.updateConnectionFields(freshChannel.id, conn.id, { enabled: true });
              }
            }
          }
        } catch {
          // Non-fatal: user can re-verify explicitly from the dashboard.
        }
      })();
    }, 2500);
    timer.unref?.();
    activeConnectWatchers.set(channelId, timer);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const pathname = decodeURIComponent(url.pathname);
      const method = (req.method ?? "GET").toUpperCase();
      if (!config.publicBaseUrl) {
        const xfProto = req.headers["x-forwarded-proto"];
        const proto = (Array.isArray(xfProto) ? xfProto[0] : xfProto)?.split(",")[0]?.trim();
        if (proto === "https") {
          resolveCallbackBaseUrl(req);
        }
      }

      // If an explicit Authorization: Bearer token is provided by an API client, verify it cleanly.
      const authHeader = req.headers.authorization;
      if (authHeader) {
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
        const valid = bearer && (bearer === config.apiToken || store.verifyApiKey(bearer));
        if (!valid) {
          sendJson(res, 401, { ok: false, error: "Invalid Bearer API key." });
          return;
        }
      }

      // ---------------- Health & Bootstrap ----------------

      if (pathname === "/api/health" && (method === "GET" || method === "HEAD")) {
        const body = JSON.stringify({
          ok: true,
          name: "Vespera",
          version: VESPERA_VERSION,
          mode: runtimeMode,
          mcpEnabled: true,
          oauth: getOAuthProviderStatus(),
          liveBrowser: {
            available: liveBrowser.isAvailable(),
            engine: liveBrowser.getEngine(),
            session: liveBrowser.getSession(),
          },
          scheduler: scheduler.status(),
          automationSettings: store.getAutomationSettings(),
          summary: store.statusSummary(),
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(method === "HEAD" ? undefined : body);
        return;
      }

      // Streamable HTTP MCP endpoint (JSON-RPC 2.0)
      if (pathname === "/mcp") {
        if (method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === "GET") {
          sendJson(res, 405, {
            error: "Use POST /mcp with JSON-RPC 2.0 payloads for Streamable HTTP MCP.",
          });
          return;
        }
        if (method === "POST") {
          let payload: unknown;
          try {
            payload = await readBodyJson<unknown>(req);
          } catch (error) {
            sendJson(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32700,
                message: error instanceof Error ? error.message : "Invalid JSON payload",
              },
            });
            return;
          }
          if (Array.isArray(payload)) {
            const replies: unknown[] = [];
            for (const entry of payload) {
              const reply = await handleMcpRequest(store, entry as JsonRpcRequest, worker);
              if (reply !== null) replies.push(reply);
            }
            if (replies.length === 0) {
              res.writeHead(202);
              res.end();
              return;
            }
            sendJson(res, 200, replies);
            return;
          }
          const reply = await handleMcpRequest(store, payload as JsonRpcRequest, worker);
          if (reply === null) {
            res.writeHead(202);
            res.end();
            return;
          }
          sendJson(res, 200, reply);
          return;
        }
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      if (pathname === "/api/bootstrap" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          name: "Vespera",
          version: VESPERA_VERSION,
          mode: runtimeMode,
          oauth: getOAuthProviderStatus(),
          liveBrowser: {
            available: liveBrowser.isAvailable(),
            engine: liveBrowser.getEngine(),
            session: liveBrowser.getSession(),
          },
          oauthConnections: store.listOAuthConnections(),
          scheduler: scheduler.status(),
          automationSettings: store.getAutomationSettings(),
          summary: store.statusSummary(),
          platforms: store.listAllPlatforms(),
          groups: store.listGroups(),
          channels: store.listChannels(),
          jobs: store.listJobs(),
          postingSets: store.listPostingSets(),
          signatures: store.listSignatures(),
          plugs: store.listPlugs(),
          rssFeeds: store.listRssFeeds(),
          webhooks: store.listWebhooks().map(w => ({ ...w, secret: `${w.secret.slice(0, 10)}...` })),
          apiKeys: store.listApiKeys().map(({ keyHash: _ignored, ...rest }) => rest),
          analytics: {
            snapshots: store.listLatestChannelSnapshots(),
            history: store.listChannelSnapshotHistory(),
            videos: store.listVideoMetrics(),
            playbooks: store.listChannelPlaybooks(),
            learnings: store.listChannelLearnings(),
            benchmarks: store.listChannelBenchmarks(),
            intelligence: buildVideoIntelligence(store),
          },
          comments: {
            items: store.listChannelComments({ limit: 80 }),
            summary: store.commentSummary(),
          },
          aiSettings: store.getAiReplySettings(),
        });
        return;
      }

      // ---------------- Platforms ----------------

      if (pathname === "/api/platforms" && method === "GET") {
        sendJson(res, 200, { ok: true, platforms: store.listAllPlatforms() });
        return;
      }

      if (pathname === "/api/platforms" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const created = store.upsertCustomPlatform({
          id: String(body.id ?? body.name ?? ""),
          name: String(body.name ?? ""),
          shortCode: body.shortCode ? String(body.shortCode) : undefined,
          accentHex: body.accentHex ? String(body.accentHex) : undefined,
          loginUrl: String(body.loginUrl ?? ""),
          composeUrl: body.composeUrl ? String(body.composeUrl) : undefined,
          analyticsUrl: body.analyticsUrl ? String(body.analyticsUrl) : undefined,
          supportsVideo: body.supportsVideo !== false,
          supportsScheduling: Boolean(body.supportsScheduling),
          supportsSubreddit: Boolean(body.supportsSubreddit),
          supportsCustomThumbnail: Boolean(body.supportsCustomThumbnail),
          supportsFirstComment: Boolean(body.supportsFirstComment),
          authModes: Array.isArray(body.authModes) ? (body.authModes as AdapterKind[]) : undefined,
          notes: body.notes ? String(body.notes) : undefined,
        });
        sendJson(res, 201, { ok: true, platform: created });
        return;
      }

      const platformMatch = /^\/api\/platforms\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (platformMatch && method === "DELETE") {
        const deleted = store.deleteCustomPlatform(platformMatch[1]);
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }

      // ---------------- Groups ----------------

      if (pathname === "/api/groups" && method === "POST") {
        const body = await readBodyJson<{ id?: string; name: string; color?: string }>(req);
        const group = store.upsertGroup({
          id: body.id || body.name,
          name: body.name,
          color: body.color,
        });
        sendJson(res, 201, { ok: true, group });
        return;
      }

      const groupMatch = /^\/api\/groups\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (groupMatch && method === "DELETE") {
        const deleted = store.deleteGroup(groupMatch[1]);
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }

      // ---------------- Channels & Connections ----------------

      if (pathname === "/api/channels" && method === "GET") {
        sendJson(res, 200, { ok: true, channels: store.listChannels() });
        return;
      }

      if (pathname === "/api/channels" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const rawCadence = body.cadenceMode !== undefined ? String(body.cadenceMode).trim().toLowerCase() : undefined;
        if (rawCadence !== undefined && rawCadence !== "scheduled" && rawCadence !== "ad_hoc") {
          sendJson(res, 400, { ok: false, error: "cadenceMode must be 'scheduled' or 'ad_hoc'." });
          return;
        }
        const ch = store.upsertChannel({
          id: String(body.id ?? body.name ?? ""),
          name: String(body.name ?? ""),
          groupId: body.groupId ? String(body.groupId) : undefined,
          timezone: body.timezone ? String(body.timezone) : undefined,
          defaultPostTime: body.defaultPostTime ? String(body.defaultPostTime) : undefined,
          cadenceMode: rawCadence,
        });
        sendJson(res, 201, { ok: true, channel: ch });
        return;
      }

      const channelItemMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (channelItemMatch && method === "PATCH") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const rawCadence = body.cadenceMode !== undefined ? String(body.cadenceMode).trim().toLowerCase() : undefined;
        if (rawCadence !== undefined && rawCadence !== "scheduled" && rawCadence !== "ad_hoc") {
          sendJson(res, 400, { ok: false, error: "cadenceMode must be 'scheduled' or 'ad_hoc'." });
          return;
        }
        const updated = store.updateChannelFields(channelItemMatch[1], {
          name: body.name !== undefined ? String(body.name) : undefined,
          groupId: body.groupId === null ? null : body.groupId !== undefined ? String(body.groupId) : undefined,
          timezone: body.timezone !== undefined ? String(body.timezone) : undefined,
          defaultPostTime: body.defaultPostTime !== undefined ? String(body.defaultPostTime) : undefined,
          cadenceMode: rawCadence,
        });
        sendJson(res, updated ? 200 : 404, { ok: Boolean(updated), channel: updated });
        return;
      }

      if (channelItemMatch && method === "DELETE") {
        const deleted = store.deleteChannel(channelItemMatch[1]);
        if (!deleted && store.getChannel(channelItemMatch[1])) {
          const error = "Not deleted: a post of this channel is being uploaded right now. Wait until that has ended.";
          sendJson(res, 409, { ok: false, error });
          return;
        }
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }

      const channelConnMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/connections$/.exec(pathname);
      if (channelConnMatch && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const conn = store.upsertConnection({
          channelId: channelConnMatch[1],
          platform: String(body.platform ?? ""),
          handle: String(body.handle ?? "@account"),
          enabled: body.enabled !== false,
          adapter: body.adapter ? (String(body.adapter) as AdapterKind) : undefined,
          customLoginUrl: body.customLoginUrl ? String(body.customLoginUrl) : undefined,
          customComposeUrl: body.customComposeUrl ? String(body.customComposeUrl) : undefined,
          customAnalyticsUrl: body.customAnalyticsUrl ? String(body.customAnalyticsUrl) : undefined,
          webhookUrl: body.webhookUrl ? String(body.webhookUrl) : undefined,
        });
        sendJson(res, 201, { ok: true, connection: conn });
        return;
      }

      const connItemMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/connections\/([^/]+)$/.exec(pathname);
      if (connItemMatch && method === "PATCH") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const updated = store.updateConnectionFields(connItemMatch[1], decodeURIComponent(connItemMatch[2]), {
          handle: body.handle !== undefined ? String(body.handle) : undefined,
          enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
          adapter: body.adapter !== undefined ? (String(body.adapter) as AdapterKind) : undefined,
          customLoginUrl: body.customLoginUrl === null ? null : body.customLoginUrl ? String(body.customLoginUrl) : undefined,
          customComposeUrl: body.customComposeUrl === null ? null : body.customComposeUrl ? String(body.customComposeUrl) : undefined,
          customAnalyticsUrl: body.customAnalyticsUrl === null ? null : body.customAnalyticsUrl ? String(body.customAnalyticsUrl) : undefined,
          webhookUrl: body.webhookUrl === null ? null : body.webhookUrl ? String(body.webhookUrl) : undefined,
        });
        sendJson(res, updated ? 200 : 404, { ok: Boolean(updated), connection: updated });
        return;
      }

      if (connItemMatch && method === "DELETE") {
        const deleted = store.deleteConnection(connItemMatch[1], decodeURIComponent(connItemMatch[2]));
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }

      // ---------------- OAuth2 & Portable Session Sync ----------------

      if (pathname === "/api/oauth/config" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          ...getOAuthProviderStatus(),
          connections: store.listOAuthConnections(),
        });
        return;
      }

      const oauthStartMatch = /^\/api\/oauth\/([a-zA-Z0-9_-]+)\/start$/.exec(pathname);
      if (oauthStartMatch && method === "GET") {
        const plat = oauthStartMatch[1].toLowerCase();
        const channelId = url.searchParams.get("channelId")?.trim() ?? "";
        if (!isSupportedOAuthPlatform(plat)) {
          sendJson(res, 400, { ok: false, error: `Unsupported OAuth platform '${plat}'.` });
          return;
        }
        if (!channelId || !store.getChannel(channelId)) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${channelId}'.` });
          return;
        }
        const built = buildOAuthStartUrl(plat, channelId, resolveCallbackBaseUrl(req));
        if (!built.ok) {
          sendJson(res, 400, { ok: false, error: built.error });
          return;
        }
        res.writeHead(302, { Location: built.authUrl });
        res.end();
        return;
      }

      const oauthCbMatch = /^\/api\/oauth\/([a-zA-Z0-9_-]+)\/callback$/.exec(pathname);
      if (oauthCbMatch && method === "GET") {
        const plat = oauthCbMatch[1].toLowerCase();
        const code = url.searchParams.get("code") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const oauthErr = url.searchParams.get("error");
        if (!isSupportedOAuthPlatform(plat)) {
          sendJson(res, 400, { ok: false, error: `Unsupported OAuth platform '${plat}'.` });
          return;
        }
        if (oauthErr || !code || !state) {
          res.writeHead(302, { Location: `/channels?oauth=error&reason=${encodeURIComponent(oauthErr ?? "missing_code")}` });
          res.end();
          return;
        }
        const result = await handleOAuthCallback(store, plat, code, state);
        res.writeHead(302, { Location: `/channels?workspace=${encodeURIComponent(result.channelId)}&oauth=ok` });
        res.end();
        return;
      }

      // Single-platform Connect (OAuth redirect / local native Edge sync in Docker, or desktop launcher locally)
      const connectMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/connect$/.exec(pathname);
      if (connectMatch && method === "POST") {
        const channel = store.getChannel(connectMatch[1]);
        if (!channel) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${connectMatch[1]}'` });
          return;
        }
        const body = await readBodyJson<{ platform?: string; customUrl?: string; forceBrowser?: boolean }>(req);
        const platformId = body.platform?.trim().toLowerCase();
        let targetUrl = body.customUrl?.trim();

        if (platformId) {
          let conn = channel.connections.find(c => c.platform === platformId);
          if (!conn) {
            conn = store.upsertConnection({
              channelId: channel.id,
              platform: platformId,
              handle: platformId === "reddit" ? `u/${channel.id}` : `@${channel.id}`,
              adapter: "edge_studio",
              enabled: true,
            });
          } else if (!conn.enabled) {
            store.updateConnectionFields(channel.id, conn.id, { enabled: true });
          }
          if (!targetUrl) {
            targetUrl = edgeAdapter.resolveConnectionUrls(conn).loginUrl;
          }
        }
        if (!targetUrl) {
          sendJson(res, 400, { ok: false, error: "Provide 'platform' or 'customUrl' to launch single-platform Connect." });
          return;
        }

        if (!body.customUrl && !body.forceBrowser && platformId && isSupportedOAuthPlatform(platformId)) {
          if (isOAuthProviderConfigured(platformId)) {
            sendJson(res, 200, {
              ok: true,
              mode: "oauth",
              channelId: channel.id,
              platform: platformId,
              oauthUrl: `/api/oauth/${platformId}/start?channelId=${encodeURIComponent(channel.id)}`,
              url: targetUrl,
            });
            return;
          }
        }

        if (runtimeMode === "docker" && !body.customUrl) {
          if (liveBrowser.isAvailable()) {
            const session = await liveBrowser.start({ channel, platform: platformId, url: targetUrl });
            sendJson(res, 200, {
              ok: true,
              mode: "live_browser",
              channelId: channel.id,
              platform: platformId,
              url: targetUrl,
              session,
            });
            return;
          }
          const cmd = platformId
            ? `npm run sync-sessions -- ${channel.id} ${platformId}`
            : `npm run sync-sessions -- --export-only ${channel.id}`;
          sendJson(res, 200, {
            ok: true,
            mode: "local_sync",
            channelId: channel.id,
            platform: platformId,
            command: cmd,
            url: targetUrl,
          });
          return;
        }

        if (runtimeMode === "docker" && liveBrowser.isAvailable()) {
          const session = await liveBrowser.start({ channel, platform: platformId, url: targetUrl });
          sendJson(res, 200, {
            ok: true,
            mode: "live_browser",
            channelId: channel.id,
            platform: platformId,
            url: targetUrl,
            session,
          });
          return;
        }

        const launched = await edgeAdapter.openPlatformConnect(channel, targetUrl, { waitForClose: false });
        scheduleAutoVerifyAfterClose(channel.id, platformId);
        sendJson(res, 200, { ok: true, mode: "local_browser", channelId: channel.id, platform: platformId, autoVerifyArmed: true, ...launched });
        return;
      }

      // ---------------- On-Demand Container Live Browser ----------------

      if (pathname === "/api/live-browser" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          available: liveBrowser.isAvailable(),
          engine: liveBrowser.getEngine(),
          session: liveBrowser.getSession(),
        });
        return;
      }

      if (pathname === "/api/live-browser/staged-files" && method === "GET") {
        const stagedDir = join(config.dataDir, "media", "staged");
        mkdirSync(stagedDir, { recursive: true });
        const files = readdirSync(stagedDir)
          .map(name => {
            const fullPath = join(stagedDir, name);
            try {
              const st = statSync(fullPath);
              if (!st.isFile()) return null;
              return { name, path: fullPath, bytes: st.size, updatedAt: st.mtime.toISOString() };
            } catch {
              return null;
            }
          })
          .filter((item): item is { name: string; path: string; bytes: number; updatedAt: string } => Boolean(item))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        sendJson(res, 200, { ok: true, dir: stagedDir, files });
        return;
      }

      if (pathname === "/api/live-browser/stage-file" && method === "POST") {
        const MAX_STAGE_BYTES = 50 * 1024 * 1024;
        const rawFilename = url.searchParams.get("filename") || "upload.bin";
        const safeName = basename(rawFilename).replace(/[^a-zA-Z0-9._-]/g, "_") || "upload.bin";
        const declaredLen = Number(req.headers["content-length"] ?? 0);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_STAGE_BYTES) {
          sendJson(res, 413, { ok: false, error: "Staged file exceeds 50 MB limit." });
          return;
        }

        const stagedDir = join(config.dataDir, "media", "staged");
        mkdirSync(stagedDir, { recursive: true });
        const finalName = `${Date.now()}-${safeName}`;
        const destPath = join(stagedDir, finalName);
        const outStream = createWriteStream(destPath);
        let bytes = 0;

        try {
          for await (const rawChunk of req) {
            const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            bytes += buf.length;
            if (bytes > MAX_STAGE_BYTES) {
              outStream.destroy();
              rmSync(destPath, { force: true });
              sendJson(res, 413, { ok: false, error: "Staged file exceeds 50 MB limit." });
              return;
            }
            if (!outStream.write(buf)) {
              await new Promise<void>((resolveDrain, rejectDrain) => {
                outStream.once("drain", resolveDrain);
                outStream.once("error", rejectDrain);
              });
            }
          }
          await new Promise<void>((resolveFinish, rejectFinish) => {
            outStream.once("finish", resolveFinish);
            outStream.once("error", rejectFinish);
            outStream.end();
          });
        } catch (err) {
          outStream.destroy();
          rmSync(destPath, { force: true });
          throw err;
        }

        if (bytes === 0) {
          rmSync(destPath, { force: true });
          sendJson(res, 400, { ok: false, error: "Uploaded file body was empty." });
          return;
        }

        sendJson(res, 201, {
          ok: true,
          name: finalName,
          path: destPath,
          bytes,
        });
        return;
      }

      const stagedDeleteMatch = /^\/api\/live-browser\/staged-files\/([^/]+)$/.exec(pathname);
      if (stagedDeleteMatch && method === "DELETE") {
        const safeName = basename(stagedDeleteMatch[1]);
        const stagedDir = join(config.dataDir, "media", "staged");
        const target = join(stagedDir, safeName);
        if (!target.startsWith(stagedDir) || !existsSync(target)) {
          sendJson(res, 404, { ok: false, error: "Staged file not found." });
          return;
        }
        rmSync(target, { force: true });
        sendJson(res, 200, { ok: true, deleted: safeName });
        return;
      }

      if (pathname === "/api/live-browser/start" && method === "POST") {
        const body = await readBodyJson<{ channelId?: string; platform?: string; url?: string }>(req);
        const channelId = body.channelId?.trim() ?? "";
        const channel = store.getChannel(channelId);
        if (!channel) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${channelId}'.` });
          return;
        }
        const platformId = body.platform?.trim().toLowerCase() || undefined;
        let targetUrl = body.url?.trim();
        if (!targetUrl && platformId) {
          const conn = channel.connections.find(c => c.platform === platformId);
          targetUrl = conn
            ? edgeAdapter.resolveConnectionUrls(conn).loginUrl
            : store.getPlatformDefinition(platformId)?.loginUrl;
        }
        if (!targetUrl) {
          targetUrl = "https://studio.youtube.com/";
        }
        const session = await liveBrowser.start({ channel, platform: platformId, url: targetUrl });
        sendJson(res, 200, { ok: true, session });
        return;
      }

      if (pathname === "/api/live-browser/stop" && method === "POST") {
        const body = await readBodyJson<{ verify?: boolean }>(req);
        const stopped = await liveBrowser.stop();
        let results: SessionCheckResult[] | undefined;
        if (body.verify && stopped.channelId) {
          const ch = store.getChannel(stopped.channelId);
          if (ch) {
            results = await edgeAdapter.checkSessions(ch, {
              platform: stopped.platform,
              headless: true,
            });
            for (const r of results) {
              store.saveSessionCheck(r);
              if (r.status === "signed_in") {
                store.setConnectionAuthMethod(ch.id, r.platform, "live_browser");
                const conn = ch.connections.find(c => c.platform === r.platform);
                if (conn && !conn.enabled) {
                  store.updateConnectionFields(ch.id, conn.id, { enabled: true });
                }
              }
            }
          }
        }
        sendJson(res, 200, { ok: true, stopped, ...(results ? { results } : {}) });
        return;
      }

      const sessionStateMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/session-state$/.exec(pathname);
      if (sessionStateMatch && method === "POST") {
        if (!authHeader) {
          sendJson(res, 401, { ok: false, error: "Authorization: Bearer token is required for session state import." });
          return;
        }
        const channel = store.getChannel(sessionStateMatch[1]);
        if (!channel) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${sessionStateMatch[1]}'` });
          return;
        }
        const body = await readBodyJson<{ cookies?: Array<Record<string, unknown>> }>(req);
        if (!Array.isArray(body.cookies)) {
          sendJson(res, 400, { ok: false, error: "Expected 'cookies' array in request body." });
          return;
        }
        assertNoLiveBrowserCollision(channel.id);
        const applied = await applyStorageStateToProfile(channel.profileDir, body);
        store.setConnectionAuthMethod(channel.id, undefined, "cookie_sync");
        sendJson(res, 200, { ok: true, channelId: channel.id, ...applied });
        return;
      }

      if (pathname === "/api/channels/check-all" && method === "POST") {
        const outcome = await verifyAllEnabledSessions({ source: "manual" });
        sendJson(res, 200, { ok: true, ...outcome });
        return;
      }

      const checkMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/check$/.exec(pathname);
      if (checkMatch && method === "POST") {
        const channel = store.getChannel(checkMatch[1]);
        if (!channel) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${checkMatch[1]}'` });
          return;
        }
        assertNoLiveBrowserCollision(channel.id);
        const body = await readBodyJson<{ platform?: string; headless?: boolean }>(req);
        const targetPlatform = body.platform?.trim().toLowerCase();
        const selectedConns = channel.connections.filter(c =>
          targetPlatform ? c.platform === targetPlatform : c.enabled,
        );
        if (selectedConns.length === 0) {
          sendJson(res, 400, {
            ok: false,
            error: targetPlatform
              ? `Platform '${targetPlatform}' is not configured on '${channel.id}'. Add it first before verifying.`
              : `No enabled connections configured on '${channel.id}' to verify.`,
          });
          return;
        }

        const results: SessionCheckResult[] = [];
        const browserConns = [];
        for (const conn of selectedConns) {
          if (isSupportedOAuthPlatform(conn.platform) && store.getOAuthToken(channel.id, conn.platform)) {
            results.push(await verifyOAuthSession(store, channel.id, conn.platform, conn.handle));
          } else {
            browserConns.push(conn);
          }
        }
        if (browserConns.length > 0) {
          const filteredChannel = { ...channel, connections: browserConns };
          const browserResults = await edgeAdapter.checkSessions(filteredChannel, {
            platform: targetPlatform,
            headless: body.headless ?? true,
          });
          results.push(...browserResults);
        }

        for (const r of results) {
          store.saveSessionCheck(r);
          if (r.status === "signed_in") {
            const conn = channel.connections.find(c => c.platform === r.platform);
            if (conn && !conn.enabled) {
              store.updateConnectionFields(channel.id, conn.id, { enabled: true });
            }
          }
        }
        sendJson(res, 200, { ok: true, results });
        return;
      }

      // ---------------- Jobs & Attempts ----------------

      if (pathname === "/api/jobs" && method === "GET") {
        const channelId = url.searchParams.get("channelId") ?? undefined;
        const platform = url.searchParams.get("platform") ?? undefined;
        const status = (url.searchParams.get("status") ?? undefined) as JobStatus | undefined;
        sendJson(res, 200, { ok: true, jobs: store.listJobs({ channelId, platform, status }) });
        return;
      }

      if (pathname === "/api/jobs" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const channelId = String(body.channelId ?? "");
        const platforms = Array.isArray(body.platforms)
          ? body.platforms.map(String)
          : [String(body.platform ?? "")].filter(Boolean);

        if (!channelId || platforms.length === 0) {
          sendJson(res, 400, { ok: false, error: "channelId and platform(s) are required." });
          return;
        }
        if (String(body.status) === "held") {
          sendJson(res, 400, { ok: false, error: NO_HOLD_BY_HAND_MESSAGE });
          return;
        }

        const rawVisibility = body.visibility !== undefined ? String(body.visibility).trim().toLowerCase() : undefined;
        if (rawVisibility !== undefined && rawVisibility !== "public" && rawVisibility !== "unlisted" && rawVisibility !== "private") {
          sendJson(res, 400, { ok: false, error: "visibility must be 'public', 'unlisted', or 'private'." });
          return;
        }
        const visibility = rawVisibility === "unlisted" || rawVisibility === "private" || rawVisibility === "public" ? rawVisibility : undefined;

        const videoId = body.videoId ? String(body.videoId) : `post-${Date.now()}`;
        const targetDate = String(body.targetDate ?? new Date().toISOString().slice(0, 10));
        const publishAt = String(body.publishAt ?? `${targetDate}T10:00:00`);
        const platformOverrides =
          typeof body.platformOverrides === "object" && body.platformOverrides !== null
            ? (body.platformOverrides as Record<string, { title?: string; copy?: string; hashtags?: string[] }>)
            : undefined;
        const createdJobs = [];

        for (const platform of platforms) {
          const override = platformOverrides?.[platform];
          const resolvedTitle = override?.title?.trim() || String(body.title ?? "Untitled Post");
          const resolvedCopy = override?.copy?.trim();
          const resolvedHashtags = Array.isArray(override?.hashtags)
            ? override.hashtags.map(String)
            : Array.isArray(body.hashtags)
              ? body.hashtags.map(String)
              : undefined;
          const resJob = store.enqueueJob({
            idempotencyKey: body.idempotencyKey ? `${body.idempotencyKey}:${platform}` : undefined,
            channelId,
            videoId,
            episode: body.episode ? String(body.episode) : targetDate,
            title: resolvedTitle,
            platform,
            targetDate,
            publishAt,
            publishNowIfPastSlot: body.publishNowIfPastSlot !== false,
            videoPath: body.videoPath ? String(body.videoPath) : undefined,
            videoSha256: body.videoSha256 ? String(body.videoSha256) : undefined,
            videoBytes: typeof body.videoBytes === "number" ? body.videoBytes : undefined,
            coverPath: body.coverPath ? String(body.coverPath) : undefined,
            coverSha256: body.coverSha256 ? String(body.coverSha256) : undefined,
            status: body.status ? (String(body.status) as JobStatus) : "queued",
            payload: {
              title: resolvedTitle,
              description: resolvedCopy ?? (body.description ? String(body.description) : undefined),
              caption: resolvedCopy ?? (body.caption ? String(body.caption) : undefined),
              postText: resolvedCopy ? resolvedCopy.slice(0, 280) : body.postText ? String(body.postText) : undefined,
              hashtags: resolvedHashtags,
              tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
              category: body.category ? String(body.category) : undefined,
              videoLanguage: body.videoLanguage ? String(body.videoLanguage) : undefined,
              visibility,
              subreddit: body.subreddit ? String(body.subreddit) : undefined,
              captionsPath: body.captionsPath ? String(body.captionsPath) : undefined,
              aiDisclosure: body.aiDisclosure !== false,
              signatureId: body.signatureId ? String(body.signatureId) : undefined,
              repeatIntervalDays: typeof body.repeatIntervalDays === "number" ? body.repeatIntervalDays : undefined,
              repeatMax: typeof body.repeatMax === "number" ? body.repeatMax : undefined,
              delayCommentMinutes: typeof body.delayCommentMinutes === "number" ? body.delayCommentMinutes : undefined,
              followUpComment: body.followUpComment ? String(body.followUpComment) : undefined,
            },
          });
          createdJobs.push(resJob.job);
        }

        await dispatchWebhookEvent(store, "job.created", { count: createdJobs.length, channelId, platforms }).catch(() => {});
        sendJson(res, 201, { ok: true, jobs: createdJobs });
        return;
      }

      if (pathname === "/api/jobs/bulk" && method === "POST") {
        const body = await readBodyJson<{
          action?: "retry" | "cancel" | "delete" | "reschedule";
          jobIds?: string[];
          filterStatus?: JobStatus;
          channelId?: string;
          targetDate?: string;
          publishAt?: string;
        }>(req);
        const action = body.action;
        const jobIds = Array.isArray(body.jobIds) ? body.jobIds.map(String) : [];
        let affected = 0;

        if (action === "retry") {
          // Without either, this would publish everything that was ever cancelled.
          if (jobIds.length === 0 && !body.filterStatus) {
            sendJson(res, 400, { ok: false, error: "Say which posts to retry: jobIds or a filterStatus." });
            return;
          }
          affected = store.bulkRetryJobs(jobIds.length > 0 ? jobIds : undefined, {
            channelId: body.channelId,
            status: body.filterStatus,
          });
        } else if (action === "cancel") {
          affected = store.bulkCancelJobs(jobIds);
        } else if (action === "delete") {
          affected = store.bulkDeleteJobs(jobIds);
        } else if (action === "reschedule") {
          if (!body.targetDate || !body.publishAt) {
            sendJson(res, 400, { ok: false, error: "targetDate and publishAt are required for bulk reschedule." });
            return;
          }
          affected = store.bulkRescheduleJobs(jobIds, body.targetDate, body.publishAt);
        } else {
          sendJson(res, 400, { ok: false, error: "Unsupported bulk action." });
          return;
        }
        const isRequeue = action === "retry" || action === "reschedule";
        const selected =
          action === "retry" && jobIds.length === 0
            ? store.listJobs({ channelId: body.channelId, status: body.filterStatus })
            : jobIds.flatMap(id => store.getJob(id) ?? []);
        sendJson(res, 200, {
          ok: true,
          action,
          affected,
          // Neither a retry nor a new time takes a post off hold, so say how many stay there.
          onHold: selected.filter(job => job.status === "held").length,
          // Their upload goes on and may still publish them the way they were.
          uploading: selected.filter(job => job.uploadingSince).length,
          // Left alone, because someone has to check them before they go out again.
          maybePublic: isRequeue ? selected.filter(mayBePublic).length : 0,
        });
        return;
      }

      // ---------------- Held posts ----------------

      if (pathname === "/api/held-posts" && method === "GET") {
        sendJson(res, 200, { ok: true, ...getHeldPosts(store) });
        return;
      }

      const heldActionMatch = /^\/api\/held-posts\/(release|cancel)$/.exec(pathname);
      if (heldActionMatch && method === "POST") {
        const body = await readBodyJson<{ jobIds?: string[]; all?: boolean }>(req);
        sendJson(res, 200, { ok: true, ...changeHeldPosts(store, heldActionMatch[1] as HeldPostsAction, body) });
        return;
      }

      const jobMatch = /^\/api\/jobs\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (jobMatch && method === "GET") {
        const job = store.getJob(jobMatch[1]);
        if (!job) {
          sendJson(res, 404, { ok: false, error: "Job not found" });
          return;
        }
        sendJson(res, 200, { ok: true, job, attempts: store.listAttempts(job.id) });
        return;
      }

      if (jobMatch && method === "PATCH") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const current = store.getJob(jobMatch[1]);
        if (!current) {
          sendJson(res, 404, { ok: false, error: "Job not found" });
          return;
        }
        const isHeld = current.status === "held";
        const nextStatus = body.status !== undefined ? (String(body.status) as JobStatus) : undefined;
        if (isHeld && (nextStatus === "queued" || nextStatus === "running")) {
          sendJson(res, 409, { ok: false, error: HELD_POST_MESSAGE });
          return;
        }
        if (!isHeld && nextStatus === "held") {
          sendJson(res, 400, { ok: false, error: NO_HOLD_BY_HAND_MESSAGE });
          return;
        }
        // Stopping a post, or noting that it is public, cannot publish anything. So it counts even from
        // an old page, as long as Vespera does not know the post as out.
        const isSafe = !isOut(current) && ["cancelled", "draft", "published"].includes(nextStatus ?? "");
        const changesStatus = nextStatus !== undefined && nextStatus !== current.status;
        const publishes = nextStatus === "queued" || nextStatus === "running";
        if (changesStatus && !isSafe && isOutdated(current, body, publishes)) {
          sendJson(res, 409, { ok: false, error: `Not saved: ${describeOutdated(current)}` });
          return;
        }
        const backInQueue = nextStatus === "queued" && current.status !== "queued";
        const newTime = body.publishAt !== undefined && String(body.publishAt) !== current.publishAt;
        const updated = store.updateJob(current.id, {
          confirmedAt: !isHeld && (backInQueue || newTime) ? new Date().toISOString() : undefined,
          title: body.title !== undefined ? String(body.title) : undefined,
          status: nextStatus,
          targetDate: body.targetDate !== undefined ? String(body.targetDate) : undefined,
          publishAt: body.publishAt !== undefined ? String(body.publishAt) : undefined,
          publishNowIfPastSlot: body.publishNowIfPastSlot !== undefined ? Boolean(body.publishNowIfPastSlot) : undefined,
          remoteId: body.remoteId === null ? null : typeof body.remoteId === "string" ? body.remoteId : undefined,
          remoteUrl: body.remoteUrl === null ? null : typeof body.remoteUrl === "string" ? body.remoteUrl : undefined,
          lastError: body.lastError === null ? null : undefined,
          nextRetryAt: body.nextRetryAt === null ? null : undefined,
          attemptsCount: typeof body.attemptsCount === "number" ? body.attemptsCount : undefined,
          payload: typeof body.payload === "object" && body.payload !== null ? (body.payload as Record<string, unknown>) : undefined,
        });
        const notice = current.uploadingSince ? UPLOAD_STARTED_NOTICE : undefined;
        sendJson(res, updated ? 200 : 404, { ok: Boolean(updated), job: updated, notice });
        return;
      }

      if (jobMatch && method === "DELETE") {
        const deleted = store.deleteJob(jobMatch[1]);
        if (!deleted && store.getJob(jobMatch[1])) {
          sendJson(res, 409, { ok: false, error: `Not deleted: ${UPLOADING_MESSAGE}` });
          return;
        }
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }

      const jobRunMatch = /^\/api\/jobs\/([a-zA-Z0-9_-]+)\/run$/.exec(pathname);
      if (jobRunMatch && method === "POST") {
        const job = store.getJob(jobRunMatch[1]);
        if (!job) {
          sendJson(res, 404, { ok: false, error: "Job not found" });
          return;
        }
        const body = await readStrictJson<CallerKnows & { dryRun?: boolean; headless?: boolean }>(req, [
          "dryRun",
          "headless",
          "expectedStatus",
          "publishAgain",
        ]);
        if (job.status === "held" && !body.dryRun) {
          sendJson(res, 409, { ok: false, error: HELD_POST_MESSAGE });
          return;
        }
        if (job.uploadingSince && !body.dryRun) {
          sendJson(res, 409, { ok: false, error: `Not started: ${UPLOADING_MESSAGE}` });
          return;
        }
        if (!body.dryRun && isOutdated(job, body, true)) {
          sendJson(res, 409, { ok: false, error: `Not started: ${describeOutdated(job)}` });
          return;
        }
        assertNoLiveBrowserCollision(job.channelId);
        // Someone asks for this post right now, so an automatic retry of it must not end up on hold.
        const requested = body.dryRun ? job : { ...job, confirmedAt: new Date().toISOString() };
        const result = await worker.runSingleJob(requested, {
          dryRun: Boolean(body.dryRun),
          headless: body.headless,
        });
        sendJson(res, 200, { ok: true, result, job: store.getJob(job.id), attempts: store.listAttempts(job.id) });
        return;
      }

      const jobDeleteRemoteMatch = /^\/api\/jobs\/([a-zA-Z0-9_-]+)\/delete-remote$/.exec(pathname);
      if (jobDeleteRemoteMatch && method === "POST") {
        const job = store.getJob(jobDeleteRemoteMatch[1]);
        if (!job) {
          sendJson(res, 404, { ok: false, error: "Job not found" });
          return;
        }
        const body = await readStrictJson<{
          dryRun?: boolean;
          confirm?: boolean;
          headless?: boolean;
          markJobCancelled?: boolean;
        }>(req, ["dryRun", "confirm", "headless", "markJobCancelled"]);
        if (!body.dryRun && body.confirm !== true) {
          sendJson(res, 400, {
            ok: false,
            error: "Pass confirm: true (or dryRun: true) to delete a published video from YouTube.",
          });
          return;
        }
        assertNoLiveBrowserCollision(job.channelId);
        const result = await worker.deleteRemoteVideo({
          jobId: job.id,
          dryRun: Boolean(body.dryRun),
          headless: body.headless,
          markJobCancelled: body.markJobCancelled,
        });
        sendJson(res, result.ok ? 200 : 400, {
          ok: result.ok,
          result,
          job: store.getJob(job.id),
          attempts: store.listAttempts(job.id),
        });
        return;
      }

      const chDeleteYouTubeMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/youtube\/delete-video$/.exec(pathname);
      if (chDeleteYouTubeMatch && method === "POST") {
        const channelId = chDeleteYouTubeMatch[1];
        if (!store.getChannel(channelId)) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${channelId}'.` });
          return;
        }
        const body = await readStrictJson<{
          remoteId?: string;
          dryRun?: boolean;
          confirm?: boolean;
          headless?: boolean;
        }>(req, ["remoteId", "dryRun", "confirm", "headless"]);
        if (!body.remoteId || !body.remoteId.trim()) {
          sendJson(res, 400, { ok: false, error: "remoteId (YouTube video ID or URL) is required." });
          return;
        }
        if (!body.dryRun && body.confirm !== true) {
          sendJson(res, 400, {
            ok: false,
            error: "Pass confirm: true (or dryRun: true) to delete a published video from YouTube.",
          });
          return;
        }
        assertNoLiveBrowserCollision(channelId);
        const result = await worker.deleteRemoteVideo({
          channelId,
          remoteId: body.remoteId.trim(),
          dryRun: Boolean(body.dryRun),
          headless: body.headless,
        });
        sendJson(res, result.ok ? 200 : 400, { ok: result.ok, result });
        return;
      }

      const jobReplaceMatch = /^\/api\/jobs\/([a-zA-Z0-9_-]+)\/replace-video$/.exec(pathname);
      if (jobReplaceMatch && method === "POST") {
        const job = store.getJob(jobReplaceMatch[1]);
        if (!job) {
          sendJson(res, 404, { ok: false, error: "Job not found" });
          return;
        }
        const body = await readStrictJson<{
          videoPath?: string;
          videoSha256?: string;
          videoBytes?: number;
          coverPath?: string;
          coverSha256?: string;
          title?: string;
          description?: string;
          visibility?: string;
          deleteOld?: boolean;
          dryRun?: boolean;
          headless?: boolean;
        }>(req, [
          "videoPath",
          "videoSha256",
          "videoBytes",
          "coverPath",
          "coverSha256",
          "title",
          "description",
          "visibility",
          "deleteOld",
          "dryRun",
          "headless",
        ]);
        if (!body.videoPath || !body.videoPath.trim()) {
          sendJson(res, 400, { ok: false, error: "videoPath is required to replace a YouTube video." });
          return;
        }
        const rawVis = body.visibility !== undefined ? String(body.visibility).trim().toLowerCase() : undefined;
        if (rawVis !== undefined && rawVis !== "public" && rawVis !== "unlisted" && rawVis !== "private") {
          sendJson(res, 400, { ok: false, error: "visibility must be 'public', 'unlisted', or 'private'." });
          return;
        }
        assertNoLiveBrowserCollision(job.channelId);
        const result = await worker.replaceYouTubeVideo({
          jobId: job.id,
          videoPath: body.videoPath.trim(),
          videoSha256: body.videoSha256 ? String(body.videoSha256) : undefined,
          videoBytes: typeof body.videoBytes === "number" ? body.videoBytes : undefined,
          coverPath: body.coverPath ? String(body.coverPath) : undefined,
          coverSha256: body.coverSha256 ? String(body.coverSha256) : undefined,
          title: body.title !== undefined ? String(body.title) : undefined,
          description: body.description !== undefined ? String(body.description) : undefined,
          visibility: rawVis as YouTubeVisibility | undefined,
          deleteOld: body.deleteOld,
          dryRun: Boolean(body.dryRun),
          headless: body.headless,
        });
        sendJson(res, result.ok ? 200 : 400, {
          ok: result.ok,
          result,
          oldJob: store.getJob(job.id),
          newJob: result.newJobId ? store.getJob(result.newJobId) : undefined,
        });
        return;
      }

      if (pathname === "/api/import-manifest" && method === "POST") {
        const body = await readBodyJson<{ manifestPath: string; receiptsPath?: string }>(req);
        if (!body.manifestPath || !existsSync(body.manifestPath)) {
          sendJson(res, 400, { ok: false, error: "Valid manifestPath is required." });
          return;
        }
        const manifest = JSON.parse(readFileSync(body.manifestPath, "utf8")) as PublishingManifest;
        const receipts = body.receiptsPath && existsSync(body.receiptsPath)
          ? (JSON.parse(readFileSync(body.receiptsPath, "utf8")) as { receipts?: ExistingReceipt[] } | ExistingReceipt[])
          : [];
        const receiptList = Array.isArray(receipts) ? receipts : receipts.receipts ?? [];
        const summary = store.importManifest(manifest, receiptList);
        sendJson(res, 200, { ok: true, summary });
        return;
      }

      // ---------------- Analytics ----------------

      if (pathname === "/api/analytics/overview" && method === "GET") {
        const channelId = url.searchParams.get("channelId") ?? undefined;
        const platform = url.searchParams.get("platform") ?? undefined;
        sendJson(res, 200, {
          ok: true,
          snapshots: store.listLatestChannelSnapshots(channelId),
          history: store.listChannelSnapshotHistory(channelId),
          videos: store.listVideoMetrics({ channelId, platform }),
        });
        return;
      }

      if (pathname === "/api/analytics/intelligence" && method === "GET") {
        const channelId = url.searchParams.get("channelId") ?? undefined;
        const platform = url.searchParams.get("platform") ?? undefined;
        const rawRange = url.searchParams.get("range");
        const range: AnalyticsRange | undefined =
          rawRange === "7d" || rawRange === "30d" || rawRange === "90d" || rawRange === "all"
            ? rawRange
            : undefined;
        const rawGranularity = url.searchParams.get("granularity");
        const granularity: AnalyticsGranularity | undefined =
          rawGranularity === "daily" || rawGranularity === "weekly" || rawGranularity === "monthly"
            ? rawGranularity
            : undefined;
        sendJson(res, 200, {
          ok: true,
          report: buildVideoIntelligence(store, { channelId, platform, range, granularity }),
        });
        return;
      }

      if (pathname === "/api/analytics/sync" && method === "POST") {
        const body = await readBodyJson<{ channelId?: string; platform?: string; headless?: boolean }>(req);
        assertNoLiveBrowserCollision(body.channelId);
        const resSync = await collectChannelAnalytics(store, {
          channelId: body.channelId,
          platform: body.platform,
          headless: body.headless,
        });
        sendJson(res, 200, {
          ok: true,
          ...resSync,
          intelligence: buildVideoIntelligence(store, { channelId: body.channelId, platform: body.platform }),
        });
        return;
      }

      if (pathname === "/api/analytics/playbooks" && method === "GET") {
        const channelId = url.searchParams.get("channelId") ?? undefined;
        const statusParam = url.searchParams.get("status") ?? undefined;
        const status =
          statusParam === "active" || statusParam === "testing" || statusParam === "retired"
            ? statusParam
            : undefined;
        sendJson(res, 200, {
          ok: true,
          playbooks: store.listChannelPlaybooks(channelId),
          learnings: store.listChannelLearnings({ channelId, status }),
        });
        return;
      }

      const playbookMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/playbook$/.exec(pathname);
      if (playbookMatch && method === "PUT") {
        const channelId = playbookMatch[1];
        if (!store.getChannel(channelId)) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${channelId}'.` });
          return;
        }
        const body = await readBodyJson<Record<string, unknown>>(req);
        const toList = (v: unknown): string[] | undefined =>
          Array.isArray(v)
            ? v.map(x => String(x).trim()).filter(Boolean)
            : typeof v === "string"
              ? v
                  .split(/\r?\n|,/)
                  .map(s => s.trim())
                  .filter(Boolean)
              : undefined;
        const playbook = store.upsertChannelPlaybook({
          channelId,
          targetDurationSec: body.targetDurationSec !== undefined ? String(body.targetDurationSec) : undefined,
          hookFormula: body.hookFormula !== undefined ? String(body.hookFormula) : undefined,
          winningLanes: toList(body.winningLanes),
          avoidPatterns: toList(body.avoidPatterns),
          visualRules: toList(body.visualRules),
          packagingNotes: body.packagingNotes !== undefined ? String(body.packagingNotes) : undefined,
        });
        sendJson(res, 200, { ok: true, playbook });
        return;
      }

      const learningMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/learnings$/.exec(pathname);
      if (learningMatch && method === "POST") {
        const channelId = learningMatch[1];
        if (!store.getChannel(channelId)) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${channelId}'.` });
          return;
        }
        const body = await readBodyJson<Record<string, unknown>>(req);
        const title = String(body.title ?? "").trim();
        const insight = String(body.insight ?? "").trim();
        if (!title || !insight) {
          sendJson(res, 400, { ok: false, error: "title and insight are required." });
          return;
        }
        const validCategories = new Set<LearningCategory>([
          "hook",
          "topic",
          "pacing",
          "visual",
          "packaging",
          "distribution",
          "experiment",
        ]);
        const rawCat = String(body.category ?? "topic") as LearningCategory;
        const category = validCategories.has(rawCat) ? rawCat : "topic";
        const rawStatus = body.status ? String(body.status) : undefined;
        const status: LearningStatus | undefined =
          rawStatus === "active" || rawStatus === "testing" || rawStatus === "retired" ? rawStatus : undefined;
        const rawConf = body.confidence ? String(body.confidence) : undefined;
        const confidence: LearningConfidence | undefined =
          rawConf === "high" || rawConf === "medium" || rawConf === "low" ? rawConf : undefined;

        const learning = store.upsertChannelLearning({
          id: body.id ? String(body.id) : undefined,
          channelId,
          category,
          status,
          title,
          insight,
          evidence: body.evidence !== undefined ? String(body.evidence) : undefined,
          actionRule: body.actionRule !== undefined ? String(body.actionRule) : undefined,
          confidence,
          sourcePeriod: body.sourcePeriod !== undefined ? String(body.sourcePeriod) : undefined,
        });
        sendJson(res, 201, { ok: true, learning });
        return;
      }

      const learningDelMatch = /^\/api\/learnings\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (learningDelMatch && method === "DELETE") {
        const deleted = store.deleteChannelLearning(learningDelMatch[1]);
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }

      if (pathname === "/api/analytics/benchmarks" && method === "GET") {
        const channelId = url.searchParams.get("channelId") ?? undefined;
        sendJson(res, 200, { ok: true, benchmarks: store.listChannelBenchmarks(channelId) });
        return;
      }

      if (pathname === "/api/analytics/benchmarks/sync" && method === "POST") {
        const body = await readBodyJson<{ channelId?: string }>(req).catch(() => ({} as { channelId?: string }));
        const targets = store.listChannelBenchmarks(body.channelId);
        const updated = [];
        for (const item of targets) {
          try {
            updated.push(await syncChannelBenchmark(store, item.id));
          } catch {
            updated.push(item);
          }
        }
        sendJson(res, 200, { ok: true, benchmarks: updated });
        return;
      }

      const benchCreateMatch = /^\/api\/channels\/([a-zA-Z0-9_-]+)\/benchmarks$/.exec(pathname);
      if (benchCreateMatch && method === "POST") {
        const channelId = benchCreateMatch[1];
        if (!store.getChannel(channelId)) {
          sendJson(res, 404, { ok: false, error: `Unknown channel '${channelId}'.` });
          return;
        }
        const body = await readBodyJson<Record<string, unknown>>(req);
        const rawHandle = String(body.handle ?? body.channelUrl ?? "").trim();
        if (!rawHandle) {
          sendJson(res, 400, { ok: false, error: "handle or channelUrl is required." });
          return;
        }
        const normalized = normalizeYouTubeBenchmarkHandle(rawHandle);
        const takeaways = Array.isArray(body.takeaways)
          ? body.takeaways.map(x => String(x).trim()).filter(Boolean)
          : typeof body.takeaways === "string"
            ? body.takeaways.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
            : [];
        const created = store.upsertChannelBenchmark({
          id: body.id ? String(body.id) : undefined,
          channelId,
          platform: body.platform ? String(body.platform) : "youtube",
          handle: normalized.handle,
          displayName: body.displayName ? String(body.displayName) : undefined,
          channelUrl: normalized.channelUrl,
          nicheNote: body.nicheNote !== undefined ? String(body.nicheNote) : "",
          takeaways,
        });
        let finalRecord = created;
        if (body.skipSync !== true) {
          try {
            finalRecord = await syncChannelBenchmark(store, created.id);
          } catch {
            // Preserve newly created benchmark record when offline or throttled.
          }
        }
        sendJson(res, 201, { ok: true, benchmark: finalRecord });
        return;
      }

      const benchUpdateMatch = /^\/api\/benchmarks\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (benchUpdateMatch && method === "PUT") {
        const existing = store.getChannelBenchmark(benchUpdateMatch[1]);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Unknown benchmark '${benchUpdateMatch[1]}'.` });
          return;
        }
        const body = await readBodyJson<Record<string, unknown>>(req);
        const takeaways = Array.isArray(body.takeaways)
          ? body.takeaways.map(x => String(x).trim()).filter(Boolean)
          : typeof body.takeaways === "string"
            ? body.takeaways.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
            : existing.takeaways;
        const benchmark = store.upsertChannelBenchmark({
          id: existing.id,
          channelId: existing.channelId,
          platform: existing.platform,
          handle: existing.handle,
          displayName: body.displayName !== undefined ? String(body.displayName) : existing.displayName,
          nicheNote: body.nicheNote !== undefined ? String(body.nicheNote) : existing.nicheNote,
          takeaways,
        });
        sendJson(res, 200, { ok: true, benchmark });
        return;
      }

      const benchSyncMatch = /^\/api\/benchmarks\/([a-zA-Z0-9_-]+)\/sync$/.exec(pathname);
      if (benchSyncMatch && method === "POST") {
        const existing = store.getChannelBenchmark(benchSyncMatch[1]);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Unknown benchmark '${benchSyncMatch[1]}'.` });
          return;
        }
        const benchmark = await syncChannelBenchmark(store, existing.id);
        sendJson(res, 200, { ok: true, benchmark });
        return;
      }

      const benchDelMatch = /^\/api\/benchmarks\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (benchDelMatch && method === "DELETE") {
        const deleted = store.deleteChannelBenchmark(benchDelMatch[1]);
        sendJson(res, deleted ? 200 : 404, { ok: deleted });
        return;
      }

      // ---------------- Comments Inbox & Notification Center ----------------

      if (pathname === "/api/comments" && method === "GET") {
        const channelId = url.searchParams.get("channelId") ?? undefined;
        const platform = url.searchParams.get("platform") ?? undefined;
        const unreadOnly = url.searchParams.get("unreadOnly") === "true";
        const needsReplyOnly = url.searchParams.get("needsReplyOnly") === "true";
        const handledOnly = url.searchParams.get("handledOnly") === "true";
        const dismissedOnly = url.searchParams.get("dismissedOnly") === "true";
        const includeDismissed = url.searchParams.get("includeDismissed") === "true";
        const rawLimit = Number(url.searchParams.get("limit"));
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 100;
        sendJson(res, 200, {
          ok: true,
          comments: store.listChannelComments({
            channelId,
            platform,
            unreadOnly,
            needsReplyOnly,
            handledOnly,
            dismissedOnly,
            includeDismissed,
            limit,
          }),
          summary: store.commentSummary(channelId),
        });
        return;
      }

      if (pathname === "/api/comments/sync" && method === "POST") {
        const body = await readBodyJson<{ channelId?: string; platform?: string; headless?: boolean }>(req).catch(
          () => ({} as { channelId?: string; platform?: string; headless?: boolean }),
        );
        assertNoLiveBrowserCollision(body.channelId);
        const resSync = await syncChannelComments(store, {
          channelId: body.channelId,
          platform: body.platform,
          headless: body.headless,
        });
        sendJson(res, 200, {
          ok: true,
          ...resSync,
          comments: store.listChannelComments({ channelId: body.channelId, limit: 100 }),
          summary: store.commentSummary(),
        });
        return;
      }

      if (pathname === "/api/comments/mark-all-read" && method === "POST") {
        const body = await readBodyJson<{ channelId?: string }>(req).catch(() => ({} as { channelId?: string }));
        const updated = store.markAllCommentsRead(body.channelId);
        sendJson(res, 200, {
          ok: true,
          updated,
          summary: store.commentSummary(),
        });
        return;
      }

      const commentReadMatch = /^\/api\/comments\/([a-zA-Z0-9_-]+)\/read$/.exec(pathname);
      if (commentReadMatch && method === "POST") {
        const body = await readBodyJson<{ isRead?: boolean }>(req).catch(() => ({} as { isRead?: boolean }));
        const comment = store.markCommentRead(commentReadMatch[1], body.isRead !== false);
        if (!comment) {
          sendJson(res, 404, { ok: false, error: `Unknown comment '${commentReadMatch[1]}'.` });
          return;
        }
        sendJson(res, 200, { ok: true, comment, summary: store.commentSummary() });
        return;
      }

      const commentDismissMatch = /^\/api\/comments\/([a-zA-Z0-9_-]+)\/dismiss$/.exec(pathname);
      if (commentDismissMatch && method === "POST") {
        const dismissed = store.dismissComment(commentDismissMatch[1]);
        if (!dismissed) {
          sendJson(res, 404, { ok: false, error: `Unknown comment '${commentDismissMatch[1]}'.` });
          return;
        }
        sendJson(res, 200, { ok: true, summary: store.commentSummary() });
        return;
      }

      const commentRestoreMatch = /^\/api\/comments\/([a-zA-Z0-9_-]+)\/restore$/.exec(pathname);
      if (commentRestoreMatch && method === "POST") {
        const comment = store.restoreComment(commentRestoreMatch[1]);
        if (!comment) {
          sendJson(res, 404, { ok: false, error: `Unknown comment '${commentRestoreMatch[1]}'.` });
          return;
        }
        sendJson(res, 200, { ok: true, comment, summary: store.commentSummary() });
        return;
      }

      const commentHandleMatch = /^\/api\/comments\/([a-zA-Z0-9_-]+)\/handle$/.exec(pathname);
      if (commentHandleMatch && method === "POST") {
        const body = await readBodyJson<{ isHandled?: boolean }>(req).catch(() => ({} as { isHandled?: boolean }));
        const comment = store.markCommentHandled(commentHandleMatch[1], body.isHandled !== false);
        if (!comment) {
          sendJson(res, 404, { ok: false, error: `Unknown comment '${commentHandleMatch[1]}'.` });
          return;
        }
        sendJson(res, 200, { ok: true, comment, summary: store.commentSummary() });
        return;
      }

      const commentReplyMatch = /^\/api\/comments\/([a-zA-Z0-9_-]+)\/reply$/.exec(pathname);
      if (commentReplyMatch && method === "POST") {
        const existing = store.getChannelComment(commentReplyMatch[1]);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Unknown comment '${commentReplyMatch[1]}'.` });
          return;
        }
        const body = await readBodyJson<{ text?: string }>(req);
        const text = String(body.text ?? "").trim();
        if (!text) {
          sendJson(res, 400, { ok: false, error: "Reply text is required." });
          return;
        }
        assertNoLiveBrowserCollision(existing.channelId);
        const comment = await replyToChannelComment(store, existing.id, text);
        sendJson(res, 200, { ok: true, comment, summary: store.commentSummary() });
        return;
      }

      const commentReactMatch = /^\/api\/comments\/([a-zA-Z0-9_-]+)\/react$/.exec(pathname);
      if (commentReactMatch && method === "POST") {
        const existing = store.getChannelComment(commentReactMatch[1]);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Unknown comment '${commentReactMatch[1]}'.` });
          return;
        }
        const body = await readBodyJson<{ action?: string; replyId?: string }>(req);
        if (body.action !== "like" && body.action !== "heart") {
          sendJson(res, 400, { ok: false, error: "action must be 'like' or 'heart'." });
          return;
        }
        const replyId = typeof body.replyId === "string" && body.replyId.trim() ? body.replyId.trim() : undefined;
        if (replyId && !existing.replies.some(r => r.id === replyId)) {
          sendJson(res, 404, { ok: false, error: `Unknown reply '${replyId}' on comment '${existing.id}'.` });
          return;
        }
        assertNoLiveBrowserCollision(existing.channelId);
        const comment = await reactToChannelComment(store, existing.id, body.action, replyId);
        sendJson(res, 200, { ok: true, comment, summary: store.commentSummary() });
        return;
      }

      const commentSuggestMatch = /^\/api\/comments\/([a-zA-Z0-9_-]+)\/suggest-replies$/.exec(pathname);
      if (commentSuggestMatch && method === "POST") {
        const existing = store.getChannelComment(commentSuggestMatch[1]);
        if (!existing) {
          sendJson(res, 404, { ok: false, error: `Unknown comment '${commentSuggestMatch[1]}'.` });
          return;
        }
        const body = await readBodyJson<{ hint?: string }>(req).catch(() => ({} as { hint?: string }));
        if (!store.getResolvedAiConfig().apiKey) {
          sendJson(res, 400, {
            ok: false,
            error:
              "AI reply suggestions need an API key. Add a Gemini or OpenRouter/OpenAI key in Automations -> AI Reply Assistant.",
          });
          return;
        }
        try {
          const result = await generateCommentReplySuggestions(store, existing.id, {
            hint: typeof body.hint === "string" ? body.hint : undefined,
          });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 502, { ok: false, error: msg });
        }
        return;
      }

      if (pathname === "/api/ai/settings" && method === "GET") {
        sendJson(res, 200, { ok: true, aiSettings: store.getAiReplySettings() });
        return;
      }

      if (pathname === "/api/ai/settings" && method === "PUT") {
        const body = await readBodyJson<{
          provider?: string;
          model?: string;
          baseUrl?: string;
          customInstructions?: string;
          apiKey?: string;
          clearApiKey?: boolean;
        }>(req);
        if (
          body.provider !== undefined &&
          body.provider !== "gemini" &&
          body.provider !== "openai_compatible"
        ) {
          sendJson(res, 400, { ok: false, error: "provider must be 'gemini' or 'openai_compatible'." });
          return;
        }
        const aiSettings = store.updateAiReplySettings({
          provider: body.provider as AiProviderKind | undefined,
          model: typeof body.model === "string" ? body.model : undefined,
          baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
          customInstructions: typeof body.customInstructions === "string" ? body.customInstructions : undefined,
          apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
          clearApiKey: body.clearApiKey === true,
        });
        sendJson(res, 200, { ok: true, aiSettings });
        return;
      }

      // ---------------- Automations ----------------

      if (pathname === "/api/posting-sets" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const set = store.upsertPostingSet({
          id: body.id ? String(body.id) : undefined,
          name: String(body.name ?? "Daily Slot"),
          timezone: String(body.timezone ?? "America/New_York"),
          slots: Array.isArray(body.slots) ? (body.slots as Array<{ dayOfWeek: number; time: string }>) : [],
          platforms: Array.isArray(body.platforms) ? body.platforms.map(String) : [],
          active: body.active !== false,
        });
        sendJson(res, 201, { ok: true, postingSet: set });
        return;
      }

      const psDelMatch = /^\/api\/posting-sets\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (psDelMatch && method === "DELETE") {
        sendJson(res, 200, { ok: store.deletePostingSet(psDelMatch[1]) });
        return;
      }

      if (pathname === "/api/signatures" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const sig = store.upsertSignature({
          id: body.id ? String(body.id) : undefined,
          name: String(body.name ?? "Default Signature"),
          channelId: body.channelId ? String(body.channelId) : undefined,
          platform: body.platform ? String(body.platform) : undefined,
          body: String(body.body ?? ""),
          autoAppend: Boolean(body.autoAppend),
        });
        sendJson(res, 201, { ok: true, signature: sig });
        return;
      }

      const sigDelMatch = /^\/api\/signatures\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (sigDelMatch && method === "DELETE") {
        sendJson(res, 200, { ok: store.deleteSignature(sigDelMatch[1]) });
        return;
      }

      if (pathname === "/api/plugs" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const plug = store.upsertPlug({
          id: body.id ? String(body.id) : undefined,
          name: String(body.name ?? "Automation Plug"),
          scope: body.scope === "global" ? "global" : "internal",
          channelId: body.channelId ? String(body.channelId) : undefined,
          triggerType: (body.triggerType as "on_publish") ?? "on_publish",
          actionType: (body.actionType as "follow_up_comment") ?? "follow_up_comment",
          config: typeof body.config === "object" && body.config ? (body.config as Record<string, unknown>) : {},
          enabled: body.enabled !== false,
        });
        sendJson(res, 201, { ok: true, plug });
        return;
      }

      const plugDelMatch = /^\/api\/plugs\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (plugDelMatch && method === "DELETE") {
        sendJson(res, 200, { ok: store.deletePlug(plugDelMatch[1]) });
        return;
      }

      if (pathname === "/api/rss" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const feed = store.upsertRssFeed({
          id: body.id ? String(body.id) : undefined,
          name: String(body.name ?? "Feed"),
          feedUrl: String(body.feedUrl ?? ""),
          channelId: String(body.channelId ?? ""),
          platforms: Array.isArray(body.platforms) ? body.platforms.map(String) : ["x"],
          autoPublish: Boolean(body.autoPublish),
          defaultTime: String(body.defaultTime ?? "10:00"),
          enabled: body.enabled !== false,
        });
        sendJson(res, 201, { ok: true, feed });
        return;
      }

      const rssSyncMatch = /^\/api\/rss\/([a-zA-Z0-9_-]+)\/sync$/.exec(pathname);
      if (rssSyncMatch && method === "POST") {
        const feed = store.listRssFeeds().find(f => f.id === rssSyncMatch[1]);
        if (!feed) {
          sendJson(res, 404, { ok: false, error: "Feed not found" });
          return;
        }
        const outcome = await syncRssFeed(store, feed);
        sendJson(res, 200, { ok: true, outcome });
        return;
      }

      const rssDelMatch = /^\/api\/rss\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (rssDelMatch && method === "DELETE") {
        sendJson(res, 200, { ok: store.deleteRssFeed(rssDelMatch[1]) });
        return;
      }

      if (pathname === "/api/webhooks" && method === "POST") {
        const body = await readBodyJson<Record<string, unknown>>(req);
        const hook = store.upsertWebhook({
          id: body.id ? String(body.id) : undefined,
          name: String(body.name ?? "Webhook"),
          targetUrl: String(body.targetUrl ?? ""),
          secret: body.secret ? String(body.secret) : undefined,
          events: Array.isArray(body.events) ? body.events.map(String) : ["*"],
          enabled: body.enabled !== false,
        });
        sendJson(res, 201, { ok: true, webhook: hook });
        return;
      }

      const hookTestMatch = /^\/api\/webhooks\/([a-zA-Z0-9_-]+)\/test$/.exec(pathname);
      if (hookTestMatch && method === "POST") {
        const outcome = await sendTestWebhook(store, hookTestMatch[1]);
        sendJson(res, 200, outcome);
        return;
      }

      const hookDelMatch = /^\/api\/webhooks\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (hookDelMatch && method === "DELETE") {
        sendJson(res, 200, { ok: store.deleteWebhook(hookDelMatch[1]) });
        return;
      }

      if (pathname === "/api/automation-settings" && method === "GET") {
        sendJson(res, 200, { ok: true, settings: store.getAutomationSettings() });
        return;
      }

      if (pathname === "/api/automation-settings" && method === "PATCH") {
        const body = await readBodyJson<Partial<AutomationSettings>>(req);
        const settings = store.updateAutomationSettings(body);
        sendJson(res, 200, { ok: true, settings });
        return;
      }

      if (pathname === "/api/watchdog/run" && method === "POST") {
        const outcome = await verifyAllEnabledSessions({ source: "watchdog" });
        sendJson(res, 200, { ok: true, ...outcome, settings: store.getAutomationSettings() });
        return;
      }

      if (pathname === "/api/api-keys" && method === "POST") {
        const body = await readBodyJson<{ name?: string }>(req);
        const created = store.createApiKey(String(body.name ?? "CLI / Agent Key"));
        sendJson(res, 201, {
          ok: true,
          rawKey: created.rawKey,
          record: {
            id: created.record.id,
            name: created.record.name,
            keyPrefix: created.record.keyPrefix,
            createdAt: created.record.createdAt,
          },
        });
        return;
      }

      const keyDelMatch = /^\/api\/api-keys\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (keyDelMatch && method === "DELETE") {
        sendJson(res, 200, { ok: store.deleteApiKey(keyDelMatch[1]) });
        return;
      }

      // ---------------- Scheduler Controls ----------------

      if (pathname === "/api/scheduler" && method === "GET") {
        sendJson(res, 200, { ok: true, scheduler: scheduler.status() });
        return;
      }

      if (pathname === "/api/scheduler" && method === "POST") {
        const body = await readStrictJson<{ enabled?: boolean; runNow?: boolean; dryRun?: boolean }>(req, [
          "enabled",
          "runNow",
          "dryRun",
        ]);
        if (typeof body.enabled === "boolean") {
          scheduler.setEnabled(body.enabled);
        }
        let outcome: { ran: number; results: unknown[] } | undefined;
        if (body.runNow) {
          outcome = await scheduler.tick({ forceRun: true, dryRun: Boolean(body.dryRun) });
        }
        sendJson(res, 200, {
          ok: true,
          scheduler: scheduler.status(),
          ...(outcome ?? {}),
        });
        return;
      }

      // ---------------- Signed Public Media Delivery (Meta Reels / Threads ingest) ----------------

      const publicMediaMatch = /^\/api\/public-media\/([A-Za-z0-9._-]+)$/.exec(pathname);
      if (publicMediaMatch && (method === "GET" || method === "HEAD")) {
        const allowedRoots = [join(config.dataDir, "media"), ...config.allowedMediaDirs];
        const verified = verifySignedMediaToken(
          publicMediaMatch[1],
          config.mediaSigningSecret,
          allowedRoots,
        );
        if (!verified.ok) {
          sendJson(res, verified.statusCode, { ok: false, error: verified.error });
          return;
        }

        const st = statSync(verified.filePath);
        const totalSize = st.size;
        const ct = MIME_MAP[extname(verified.filePath).toLowerCase()] ?? "application/octet-stream";
        const rangeHeader = req.headers.range;

        if (rangeHeader) {
          const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
          if (match) {
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= totalSize) {
              res.writeHead(416, { "Content-Range": `bytes */${totalSize}` });
              res.end();
              return;
            }
            res.writeHead(206, {
              "Content-Type": ct,
              "Content-Length": end - start + 1,
              "Content-Range": `bytes ${start}-${end}/${totalSize}`,
              "Accept-Ranges": "bytes",
              "Cache-Control": "private, max-age=300",
            });
            if (method === "HEAD") {
              res.end();
              return;
            }
            createReadStream(verified.filePath, { start, end }).pipe(res);
            return;
          }
        }

        res.writeHead(200, {
          "Content-Type": ct,
          "Content-Length": totalSize,
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, max-age=300",
        });
        if (method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(verified.filePath).pipe(res);
        return;
      }

      // ---------------- Media & Evidence Streaming ----------------

      if (pathname === "/api/media/upload" && method === "POST") {
        const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
        const rawKind = url.searchParams.get("kind");
        const kind = rawKind === "cover" ? "cover" : rawKind === "captions" ? "captions" : "video";
        const defaultName = kind === "cover" ? "cover.jpg" : kind === "captions" ? "captions.srt" : "video.mp4";
        const rawFilename = url.searchParams.get("filename") || defaultName;
        const safeName = basename(rawFilename).replace(/[^a-zA-Z0-9._-]/g, "_") || defaultName;
        const ext = extname(safeName).toLowerCase();
        const allowed =
          kind === "cover"
            ? new Set([".jpg", ".jpeg", ".png", ".webp"])
            : kind === "captions"
              ? new Set([".srt", ".vtt", ".sbv"])
              : new Set([".mp4", ".mov", ".webm", ".m4v"]);

        if (!allowed.has(ext)) {
          sendJson(res, 400, { ok: false, error: `Unsupported ${kind} file extension '${ext || "(none)"}'.` });
          return;
        }
        const declaredLen = Number(req.headers["content-length"] ?? 0);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_UPLOAD_BYTES) {
          sendJson(res, 413, { ok: false, error: "File exceeds 512 MB upload limit." });
          return;
        }

        const uploadDir = join(config.dataDir, "media", "uploads");
        mkdirSync(uploadDir, { recursive: true });
        const finalName = `${Date.now()}-${safeName}`;
        const destPath = join(uploadDir, finalName);
        const hash = createHash("sha256");
        const outStream = createWriteStream(destPath);
        let bytes = 0;

        try {
          for await (const rawChunk of req) {
            const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            bytes += buf.length;
            if (bytes > MAX_UPLOAD_BYTES) {
              outStream.destroy();
              rmSync(destPath, { force: true });
              sendJson(res, 413, { ok: false, error: "File exceeds 512 MB upload limit." });
              return;
            }
            hash.update(buf);
            if (!outStream.write(buf)) {
              await new Promise<void>((resolveDrain, rejectDrain) => {
                outStream.once("drain", resolveDrain);
                outStream.once("error", rejectDrain);
              });
            }
          }
          await new Promise<void>((resolveFinish, rejectFinish) => {
            outStream.once("finish", resolveFinish);
            outStream.once("error", rejectFinish);
            outStream.end();
          });
        } catch (err) {
          outStream.destroy();
          rmSync(destPath, { force: true });
          throw err;
        }

        if (bytes === 0) {
          rmSync(destPath, { force: true });
          sendJson(res, 400, { ok: false, error: "Uploaded file body was empty." });
          return;
        }

        sendJson(res, 201, {
          ok: true,
          path: destPath,
          sha256: hash.digest("hex"),
          bytes,
          filename: finalName,
        });
        return;
      }

      const videoMatch = /^\/api\/media\/video\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (videoMatch && method === "GET") {
        const job = store.getJob(videoMatch[1]);
        if (!job?.videoPath) {
          res.writeHead(404).end("No video associated with job");
          return;
        }
        streamVideoFile(req, res, job.videoPath);
        return;
      }

      const thumbMatch = /^\/api\/media\/thumb\/([a-zA-Z0-9_-]+)$/.exec(pathname);
      if (thumbMatch && method === "GET") {
        const job = store.getJob(thumbMatch[1]);
        const thumbPath = job?.payload.thumbnailPath ?? job?.coverPath;
        if (!thumbPath || !existsSync(thumbPath)) {
          res.writeHead(404).end("Thumbnail not found");
          return;
        }
        const ct = MIME_MAP[extname(thumbPath).toLowerCase()] ?? "image/jpeg";
        res.writeHead(200, { "Content-Type": ct, "Cache-Control": "private, max-age=3600" });
        createReadStream(thumbPath).pipe(res);
        return;
      }

      const evMatch = /^\/api\/evidence\/([a-zA-Z0-9._-]+)$/.exec(pathname);
      if (evMatch && method === "GET") {
        const safeName = basename(evMatch[1]);
        const target = join(config.evidenceDir, safeName);
        if (!existsSync(target)) {
          res.writeHead(404).end("Evidence screenshot not found");
          return;
        }
        const ct = MIME_MAP[extname(safeName).toLowerCase()] ?? "image/png";
        res.writeHead(200, { "Content-Type": ct });
        createReadStream(target).pipe(res);
        return;
      }

      // ---------------- Live Browser noVNC HTTP Proxy ----------------

      if (pathname === "/live-browser" || pathname === "/live-browser/") {
        const active = liveBrowser.getSession();
        if (!active) {
          sendJson(res, 404, { ok: false, error: "No active Live Browser session." });
          return;
        }
        res.writeHead(302, { Location: active.viewerPath });
        res.end();
        return;
      }

      if (pathname.startsWith("/live-browser/")) {
        const active = liveBrowser.getSession();
        if (!active) {
          sendJson(res, 404, { ok: false, error: "No active Live Browser session." });
          return;
        }
        const strippedPath = (req.url ?? "/").replace(/^\/live-browser/, "") || "/";
        await new Promise<void>(resolveProxy => {
          const proxyReq = httpRequest(
            {
              hostname: "127.0.0.1",
              port: liveBrowser.getProxyPort(),
              path: strippedPath,
              method,
              headers: {
                ...req.headers,
                host: `127.0.0.1:${liveBrowser.getProxyPort()}`,
              },
            },
            proxyRes => {
              res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
              proxyRes.pipe(res);
              proxyRes.once("end", resolveProxy);
              proxyRes.once("error", resolveProxy);
            },
          );
          proxyReq.once("error", err => {
            if (!res.headersSent) {
              sendJson(res, 502, { ok: false, error: `Live Browser proxy error: ${err.message}` });
            } else {
              res.end();
            }
            resolveProxy();
          });
          req.pipe(proxyReq);
        });
        return;
      }

      // ---------------- Static SPA Serving ----------------

      if (existsSync(webDistDir)) {
        const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
        const candidate = join(webDistDir, rel);
        if (candidate.startsWith(webDistDir) && existsSync(candidate) && statSync(candidate).isFile()) {
          const ct = MIME_MAP[extname(candidate).toLowerCase()] ?? "application/octet-stream";
          res.writeHead(200, { "Content-Type": ct });
          createReadStream(candidate).pipe(res);
          return;
        }
        const fallbackHtml = join(webDistDir, "index.html");
        if (existsSync(fallbackHtml) && !pathname.startsWith("/api/")) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          createReadStream(fallbackHtml).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
    } catch (error) {
      const statusCode =
        typeof (error as { statusCode?: unknown })?.statusCode === "number"
          ? ((error as { statusCode: number }).statusCode)
          : 500;
      sendJson(res, statusCode, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  server.on("upgrade", (req, socket, head) => {
    const rawUrl = req.url ?? "";
    if (!rawUrl.startsWith("/live-browser/") || !liveBrowser.getSession()) {
      socket.destroy();
      return;
    }

    const targetPath = rawUrl.replace(/^\/live-browser/, "") || "/websockify";
    const upstream = netConnect(liveBrowser.getProxyPort(), "127.0.0.1");

    const closeBoth = () => {
      if (!socket.destroyed) socket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    upstream.once("error", closeBoth);
    socket.once("error", closeBoth);
    upstream.once("close", () => {
      if (!socket.destroyed) socket.end();
    });
    socket.once("close", () => {
      if (!upstream.destroyed) upstream.end();
    });

    upstream.once("connect", () => {
      const headerLines: string[] = [`GET ${targetPath} HTTP/${req.httpVersion || "1.1"}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1] ?? "";
        if (name.toLowerCase() === "host") {
          headerLines.push(`${name}: 127.0.0.1:${liveBrowser.getProxyPort()}`);
        } else {
          headerLines.push(`${name}: ${value}`);
        }
      }
      upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
  });

  server.on("close", () => {
    void liveBrowser.stop();
  });

  return server;
}

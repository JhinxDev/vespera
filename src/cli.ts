import { existsSync, readFileSync } from "node:fs";
import { EdgeStudioAdapter } from "./adapters/edge-studio.js";
import { MetaApiAdapter } from "./adapters/meta-api.js";
import { WebhookAdapter } from "./adapters/webhook.js";
import { YouTubeApiAdapter } from "./adapters/youtube-api.js";
import { collectChannelAnalytics } from "./analytics/collector.js";
import { resolveRuntimeConfig } from "./config.js";
import { VesperaStore } from "./db.js";
import { changeHeldPosts, describeHeldPosts, getHeldPosts, getHeldPostsHint } from "./held-posts.js";
import { LiveBrowserManager } from "./live-browser.js";
import { startMcpStdioServer } from "./mcp.js";
import { getOAuthProviderStatus } from "./oauth.js";
import { createSchedulerManager, createVesperaServer } from "./server.js";
import type { ExistingReceipt, PublishingManifest, YouTubeVisibility } from "./types.js";
import { PublishWorker } from "./worker.js";

/** Flags that never take a value, so `release-held --json <id>` keeps the id. */
const SWITCHES = new Set(["all", "json"]);

function parseArgs(argv: string[]) {
  const [command = "status", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--") || SWITCHES.has(key)) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, positional, flags };
}

function runHeldPostsCommand(
  store: VesperaStore,
  command: string,
  ids: string[],
  flags: Record<string, string | boolean>,
): void {
  const asJson = flags.json === true;
  try {
    // Something like --dry-run does not exist here, and must not end in a real release.
    const unknown = Object.keys(flags).find(flag => !SWITCHES.has(flag));
    if (unknown) throw new Error(`Unknown option --${unknown}. Nothing was changed. Use --all or --json.`);

    if (command === "held") {
      const report = getHeldPosts(store);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, ...report }, null, 2));
        return;
      }
      if (report.count === 0) {
        console.log("No posts are on hold.");
        return;
      }
      console.log(`${describeHeldPosts(report.count)}\n`);
      for (const job of report.jobs) {
        console.log(`${job.id}  ${job.publishAt}  ${job.channelId}/${job.platform}  ${job.title}`);
      }
      console.log("\nCheck that a post is not public yet before you release it.");
      console.log("Release:  vespera release-held <id...>  or --all");
      console.log("Cancel:   vespera cancel-held <id...>   or --all");
      return;
    }

    const action = command === "release-held" ? "release" : "cancel";
    const change = changeHeldPosts(store, action, { jobIds: ids, all: flags.all === true });
    if (asJson) {
      console.log(JSON.stringify({ ok: true, ...change }, null, 2));
      return;
    }
    console.log(change.message);
    if (change.skippedIds.length > 0) console.log(`Not on hold: ${change.skippedIds.join(", ")}`);
    if (action === "release" && change.count > 0) {
      const limit = store.getAutomationSettings().holdAfterOfflineMinutes;
      console.log(`If Vespera is off, start it within ${limit} minutes. After that, the posts go on hold again.`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (asJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else console.error(message);
    process.exitCode = 1;
  }
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  const config = resolveRuntimeConfig();
  const store = new VesperaStore(config.dbPath, config.profilesDir);

  if (store.listChannels().length === 0 && existsSync(config.channelsFile)) {
    store.importChannelsFile(config.channelsFile);
  }

  let observedPublicBaseUrl: string | undefined;
  const edgeAdapter = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const youtubeApiAdapter = new YouTubeApiAdapter(config.youtubePythonPath, config.youtubeDirectScriptPath);
  const webhookAdapter = new WebhookAdapter();
  const metaApiAdapter = new MetaApiAdapter(store, {
    mediaSigningSecret: config.mediaSigningSecret,
    resolvePublicBaseUrl: () => config.publicBaseUrl ?? observedPublicBaseUrl,
  });
  const worker = new PublishWorker(store, edgeAdapter, youtubeApiAdapter, webhookAdapter, metaApiAdapter);

  if (command === "serve") {
    const scheduler = createSchedulerManager(store, worker);
    const server = createVesperaServer({
      config,
      store,
      edgeAdapter,
      worker,
      scheduler,
      onObservedPublicBaseUrl: origin => {
        observedPublicBaseUrl = origin;
      },
    });
    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[shutdown] Received ${signal}; draining scheduler, Live Browser, HTTP server, and SQLite.`);
      scheduler.stop();
      server.close(() => {
        store.close();
        process.exit(0);
      });
      setTimeout(() => {
        try {
          store.close();
        } catch {
          // Ignore already closed SQLite store on forced exit.
        }
        process.exit(0);
      }, 6000).unref?.();
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
    server.listen(config.port, config.host, () => {
      // Not before the port is ours. A start that fails, or a second one by mistake, must not touch the
      // queue, and it does not count as Vespera being back. No request is answered before this is done.
      const recovered = store.recoverStaleRunningJobs();
      if (recovered.length > 0) {
        console.warn(`[startup] Recovered ${recovered.length} stale 'running' job(s) to needs_human_action.`);
      }
      scheduler.start(60_000);
      const { enabled, dueCount, overdueCount, heldCount } = scheduler.status();
      console.log(`Vespera running at http://${config.host}:${config.port}`);
      console.log(`Data directory: ${config.dataDir}`);
      console.log(
        `Scheduler: ${enabled ? "ENABLED" : "PAUSED"} (${dueCount} due, ${overdueCount} overdue, ${heldCount} on hold)`,
      );
    });
    return;
  }

  if (command === "mcp") {
    startMcpStdioServer(store, worker);
    return;
  }

  if (command === "connect") {
    const channelId = positional[0];
    if (!channelId) {
      console.error("Usage: vespera connect <channel-id> [platform] [--url <custom-url>]");
      process.exitCode = 1;
      store.close();
      return;
    }
    const channel = store.getChannel(channelId);
    if (!channel) {
      throw new Error(`Unknown channel '${channelId}'. Configured channels: ${store.listChannels().map(c => c.id).join(", ")}`);
    }
    const platformId = positional[1]?.toLowerCase();
    let targetUrl = typeof flags.url === "string" ? flags.url : undefined;
    if (!targetUrl && platformId) {
      const conn = channel.connections.find(c => c.platform === platformId);
      targetUrl = conn
        ? edgeAdapter.resolveConnectionUrls(conn).loginUrl
        : store.getPlatformDefinition(platformId)?.loginUrl;
    }
    if (!targetUrl) {
      const firstConn = channel.connections.find(c => c.enabled) ?? channel.connections[0];
      if (!firstConn) {
        throw new Error(`Channel '${channelId}' has no connections configured; pass a platform name or --url.`);
      }
      targetUrl = edgeAdapter.resolveConnectionUrls(firstConn).loginUrl;
    }
    console.log(`Opening persistent profile for '${channel.id}' at ${targetUrl}. Close the Edge window when finished.`);
    const res = await edgeAdapter.openPlatformConnect(channel, targetUrl, { waitForClose: true });
    console.log(JSON.stringify({ ok: true, channelId: channel.id, ...res }, null, 2));
    store.close();
    return;
  }

  if (command === "check") {
    const channelId = positional[0];
    const platform = positional[1]?.toLowerCase();
    const visible = Boolean(flags.visible);
    const targets = channelId
      ? store.listChannels().filter(c => c.id === channelId)
      : store.listChannels();
    const allResults = [];
    for (const ch of targets) {
      const res = await edgeAdapter.checkSessions(ch, { platform, headless: !visible });
      for (const item of res) {
        store.saveSessionCheck(item);
      }
      allResults.push(...res);
    }
    console.log(JSON.stringify(allResults, null, 2));
    store.close();
    return;
  }

  if (command === "sync-analytics") {
    const channelId = positional[0] ?? (typeof flags.channel === "string" ? flags.channel : undefined);
    const platform = positional[1] ?? (typeof flags.platform === "string" ? flags.platform : undefined);
    const outcome = await collectChannelAnalytics(store, {
      channelId,
      platform,
      headless: flags.visible ? false : undefined,
    });
    console.log(JSON.stringify(outcome, null, 2));
    store.close();
    return;
  }

  if (command === "import-channels") {
    const file = positional[0] ?? config.channelsFile;
    const summary = store.importChannelsFile(file);
    console.log(JSON.stringify({ ok: true, file, ...summary }, null, 2));
    store.close();
    return;
  }

  if (command === "import-manifest") {
    const manifestPath = positional[0];
    const receiptsPath = positional[1];
    if (!manifestPath || !existsSync(manifestPath)) {
      throw new Error(`Manifest file not found: ${manifestPath ?? "(missing path)"}`);
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PublishingManifest;
    let receipts: ExistingReceipt[] = [];
    if (receiptsPath && existsSync(receiptsPath)) {
      const parsed = JSON.parse(readFileSync(receiptsPath, "utf8")) as { receipts?: ExistingReceipt[] } | ExistingReceipt[];
      receipts = Array.isArray(parsed) ? parsed : parsed.receipts ?? [];
    }
    const summary = store.importManifest(manifest, receipts);
    console.log(JSON.stringify(summary, null, 2));
    store.close();
    return;
  }

  if (command === "worker") {
    const results = await worker.runDueJobs({
      channelId: typeof flags.channel === "string" ? flags.channel : undefined,
      platform: typeof flags.platform === "string" ? flags.platform : undefined,
      jobId: typeof flags["job-id"] === "string" ? flags["job-id"] : undefined,
      dryRun: Boolean(flags["dry-run"]),
      headless: flags.visible ? false : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
    });
    console.log(JSON.stringify(results, null, 2));
    const hint = getHeldPostsHint(store);
    if (hint) console.error(`${hint} List them with 'vespera held'.`);
    store.close();
    return;
  }

  if (command === "held" || command === "release-held" || command === "cancel-held") {
    runHeldPostsCommand(store, command, positional, flags);
    store.close();
    return;
  }

  if (command === "delete-video") {
    const jobId = typeof flags["job-id"] === "string" ? flags["job-id"] : undefined;
    const channelId = typeof flags.channel === "string" ? flags.channel : undefined;
    const remoteId = typeof flags["remote-id"] === "string" ? flags["remote-id"] : undefined;
    const dryRun = Boolean(flags["dry-run"]);
    const confirm = Boolean(flags.confirm);
    if (!jobId && (!channelId || !remoteId)) {
      console.error("Usage: vespera delete-video [--job-id <id> | --channel <id> --remote-id <idOrUrl>] [--confirm] [--dry-run] [--visible]");
      process.exitCode = 1;
      store.close();
      return;
    }
    if (!dryRun && !confirm) {
      console.error("Refusing to delete a live YouTube video without --confirm (or pass --dry-run).");
      process.exitCode = 1;
      store.close();
      return;
    }
    const result = await worker.deleteRemoteVideo({
      jobId,
      channelId,
      remoteId,
      dryRun,
      headless: flags.visible ? false : undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    store.close();
    return;
  }

  if (command === "replace-video") {
    const jobId = typeof flags["job-id"] === "string" ? flags["job-id"] : undefined;
    const videoPath = typeof flags.video === "string" ? flags.video : undefined;
    if (!jobId || !videoPath) {
      console.error("Usage: vespera replace-video --job-id <id> --video <path> [--cover <path>] [--title <str>] [--visibility <public|unlisted|private>] [--keep-old] [--dry-run] [--visible]");
      process.exitCode = 1;
      store.close();
      return;
    }
    const rawVis = typeof flags.visibility === "string" ? flags.visibility.trim().toLowerCase() : undefined;
    const visibility =
      rawVis === "public" || rawVis === "unlisted" || rawVis === "private"
        ? (rawVis as YouTubeVisibility)
        : undefined;
    const result = await worker.replaceYouTubeVideo({
      jobId,
      videoPath,
      coverPath: typeof flags.cover === "string" ? flags.cover : undefined,
      title: typeof flags.title === "string" ? flags.title : undefined,
      visibility,
      deleteOld: !flags["keep-old"],
      dryRun: Boolean(flags["dry-run"]),
      headless: flags.visible ? false : undefined,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    store.close();
    return;
  }

  const probeLiveBrowser = new LiveBrowserManager();
  console.log(JSON.stringify({
    summary: store.statusSummary(),
    oauth: getOAuthProviderStatus(),
    liveBrowserEngine: probeLiveBrowser.getEngine(),
    channels: store.listChannels().map(c => ({
      id: c.id,
      name: c.name,
      connections: c.connections.map(x => `${x.platform}:${x.handle}:${x.sessionStatus}`),
    })),
  }, null, 2));
  store.close();
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});

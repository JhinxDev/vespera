import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectAuthOrChallengeSnapshot, EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import {
  collectInstagramApiAnalytics,
  collectThreadsApiAnalytics,
  MetaApiAdapter,
  replyInstagramApiComment,
  replyThreadsApiComment,
  syncInstagramApiComments,
  syncThreadsApiComments,
} from "../src/adapters/meta-api.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { buildKasmVncArgs, LiveBrowserManager } from "../src/live-browser.js";
import { createSignedMediaToken, verifySignedMediaToken } from "../src/media-signing.js";
import {
  buildOAuthStartUrl,
  ensureFreshMetaToken,
  getOAuthProviderStatus,
  handleOAuthCallback,
  isSupportedOAuthPlatform,
  verifyOAuthSession,
} from "../src/oauth.js";
import { createVesperaServer } from "../src/server.js";
import { PublishWorker } from "../src/worker.js";

function withTempWorkspace(fn: (ctx: {
  dir: string;
  mediaDir: string;
  store: VesperaStore;
  secret: string;
}) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), "vespera-v112-"));
  const mediaDir = join(dir, "media");
  const profilesDir = join(dir, "profiles");
  mkdirSync(mediaDir, { recursive: true });
  mkdirSync(profilesDir, { recursive: true });
  const store = new VesperaStore(join(dir, "vespera.sqlite"), profilesDir);
  const secret = "test-signing-secret-0123456789abcdef";
  return Promise.resolve()
    .then(() => fn({ dir, mediaDir, store, secret }))
    .finally(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

test("detectAuthOrChallengeSnapshot classifies suspended and checkpoint URLs as challenge", () => {
  const suspended = detectAuthOrChallengeSnapshot(
    "https://www.instagram.com/accounts/suspended/?next=https%3A%2F%2Fwww.instagram.com%2F%3F__coig_ufac%3D1",
    "Instagram",
    "instagram",
  );
  assert.equal(suspended.status, "challenge");

  const selfieText = detectAuthOrChallengeSnapshot(
    "https://www.instagram.com/",
    "Upload a verification selfie to continue",
    "instagram",
  );
  assert.equal(selfieText.status, "challenge");

  const fbCheckpoint = detectAuthOrChallengeSnapshot(
    "https://www.facebook.com/checkpoint/12345",
    "Security check",
    "facebook",
  );
  assert.equal(fbCheckpoint.status, "challenge");

  const normalLogin = detectAuthOrChallengeSnapshot(
    "https://www.instagram.com/accounts/login/",
    "Log into Instagram",
    "instagram",
  );
  assert.equal(normalLogin.status, "logged_out");
});

test("media-signing validates tokens, blocks expiry, tampering, and path traversal", () =>
  withTempWorkspace(({ dir, mediaDir, secret }) => {
    const validFile = join(mediaDir, "reel.mp4");
    writeFileSync(validFile, Buffer.from("fake-mp4-bytes"));
    const outsideFile = join(dir, "secret.txt");
    writeFileSync(outsideFile, Buffer.from("do-not-expose"));

    const token = createSignedMediaToken(validFile, secret, 600);
    const verified = verifySignedMediaToken(token, secret, [mediaDir]);
    assert.equal(verified.ok, true);
    if (verified.ok) assert.ok(verified.filePath.endsWith("reel.mp4"));

    // Tampered signature rejected
    const tampered = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;
    const tamperedRes = verifySignedMediaToken(tampered, secret, [mediaDir]);
    assert.equal(tamperedRes.ok, false);
    if (!tamperedRes.ok) assert.equal(tamperedRes.statusCode, 403);

    // Expired token rejected
    const expiredRes = verifySignedMediaToken(token, secret, [mediaDir], Date.now() + 3600_000);
    assert.equal(expiredRes.ok, false);
    if (!expiredRes.ok) assert.equal(expiredRes.statusCode, 403);

    // Path traversal / outside root rejected
    const outsideToken = createSignedMediaToken(outsideFile, secret, 600);
    const outsideRes = verifySignedMediaToken(outsideToken, secret, [mediaDir]);
    assert.equal(outsideRes.ok, false);
    if (!outsideRes.ok) assert.equal(outsideRes.statusCode, 403);
  }));

test("server serves GET/HEAD/Range on /api/public-media/:token and watchdog skips challenged browser sessions", () =>
  withTempWorkspace(async ({ dir, mediaDir, store }) => {
    const videoFile = join(mediaDir, "clip.mp4");
    writeFileSync(videoFile, Buffer.from("0123456789abcdef"));

    const config = resolveRuntimeConfig({
      rootDir: dir,
      dataDir: dir,
      port: 0,
      apiToken: "test-api-token-0123456789abcdef",
      mediaSigningSecret: "test-signing-secret-0123456789abcdef",
    });

    const channel = store.upsertChannel({
      id: "lab-test",
      name: "Lab Test",
    });
    store.upsertConnection({
      channelId: channel.id,
      platform: "instagram",
      handle: "@labtest",
      adapter: "edge_studio",
      enabled: true,
    });
    store.saveSessionCheck({
      channelId: channel.id,
      platform: "instagram",
      status: "challenge",
      expectedHandle: "@labtest",
      checkedAt: new Date().toISOString(),
      url: "https://www.instagram.com/accounts/suspended/",
      note: "Suspended checkpoint",
    });

    let checkSessionsCalled = 0;
    const edgeAdapter = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
    edgeAdapter.checkSessions = async () => {
      checkSessionsCalled += 1;
      return [];
    };

    const worker = new PublishWorker(
      store,
      edgeAdapter,
      new YouTubeApiAdapter(),
      new WebhookAdapter(),
    );
    const server = createVesperaServer({ config, store, edgeAdapter, worker });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      const token = createSignedMediaToken(videoFile, config.mediaSigningSecret, 300);

      // HEAD
      const headRes = await fetch(`${base}/api/public-media/${token}`, { method: "HEAD" });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("accept-ranges"), "bytes");
      assert.equal(headRes.headers.get("content-length"), "16");

      // Range GET
      const rangeRes = await fetch(`${base}/api/public-media/${token}`, {
        headers: { Range: "bytes=2-5" },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("content-range"), "bytes 2-5/16");
      assert.equal(await rangeRes.text(), "2345");

      // Invalid token rejected
      const badRes = await fetch(`${base}/api/public-media/bad.token`);
      assert.equal(badRes.status, 403);

      // Health reports engine + oauth provider flags
      const healthRes = await fetch(`${base}/api/health`);
      const health = (await healthRes.json()) as {
        ok: boolean;
        liveBrowser?: { engine?: string };
        oauth?: Record<string, boolean>;
      };
      assert.equal(health.ok, true);
      assert.ok(typeof health.liveBrowser?.engine === "string");
      assert.ok("instagramConfigured" in (health.oauth ?? {}));
      assert.ok("threadsConfigured" in (health.oauth ?? {}));

      // Watchdog skips challenged browser connection
      const wdRes = await fetch(`${base}/api/watchdog/run`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.apiToken}` },
      });
      assert.equal(wdRes.status, 200);
      assert.equal(checkSessionsCalled, 0);

      // Stage file lifecycle
      const stageRes = await fetch(`${base}/api/live-browser/stage-file?filename=note.txt`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "hello container",
      });
      assert.equal(stageRes.status, 201);
      const staged = (await stageRes.json()) as { ok: boolean; name: string; path: string };
      assert.equal(staged.ok, true);
      assert.ok(staged.name.endsWith("note.txt"));

      const listRes = await fetch(`${base}/api/live-browser/staged-files`);
      const listJson = (await listRes.json()) as { ok: boolean; files: Array<{ name: string }> };
      assert.equal(listJson.files.some(f => f.name === staged.name), true);

      const delRes = await fetch(`${base}/api/live-browser/staged-files/${encodeURIComponent(staged.name)}`, {
        method: "DELETE",
      });
      assert.equal(delRes.status, 200);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }));

test("Instagram & Threads OAuth flow, auto-refresh, publishing, analytics, and comments work end-to-end with mocked fetch", () =>
  withTempWorkspace(async ({ mediaDir, store, secret }) => {
    const prevIgId = process.env.INSTAGRAM_APP_ID;
    const prevIgSecret = process.env.INSTAGRAM_APP_SECRET;
    const prevThId = process.env.THREADS_APP_ID;
    const prevThSecret = process.env.THREADS_APP_SECRET;

    process.env.INSTAGRAM_APP_ID = "ig-app-123";
    process.env.INSTAGRAM_APP_SECRET = "ig-secret-456";
    process.env.THREADS_APP_ID = "th-app-789";
    process.env.THREADS_APP_SECRET = "th-secret-abc";

    try {
      assert.equal(isSupportedOAuthPlatform("instagram"), true);
      assert.equal(isSupportedOAuthPlatform("threads"), true);
      const oauthStatus = getOAuthProviderStatus();
      assert.equal(oauthStatus.instagramConfigured, true);
      assert.equal(oauthStatus.threadsConfigured, true);

      const channel = store.upsertChannel({
        id: "creator-demo",
        name: "Creator Demo",
      });
      store.upsertConnection({
        channelId: channel.id,
        platform: "instagram",
        handle: "@creatordemo",
        adapter: "edge_studio",
        enabled: true,
      });
      store.upsertConnection({
        channelId: channel.id,
        platform: "threads",
        handle: "@creatordemo",
        adapter: "edge_studio",
        enabled: true,
      });

      const videoPath = join(mediaDir, "demo.mp4");
      writeFileSync(videoPath, Buffer.from("mp4-video-content"));

      const igStart = buildOAuthStartUrl("instagram", channel.id, "https://vespera.example.com");
      assert.equal(igStart.ok, true);
      if (igStart.ok) {
        assert.ok(igStart.authUrl.includes("https://www.instagram.com/oauth/authorize"));
        assert.ok(igStart.authUrl.includes("instagram_business_content_publish"));
      }

      const thStart = buildOAuthStartUrl("threads", channel.id, "https://vespera.example.com");
      assert.equal(thStart.ok, true);
      if (thStart.ok) {
        assert.ok(thStart.authUrl.includes("https://threads.net/oauth/authorize"));
        assert.ok(thStart.authUrl.includes("threads_content_publish"));
      }

      const jsonRes = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

      const mockFetch: typeof fetch = async (input, init) => {
        const u = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        // Instagram OAuth
        if (u.startsWith("https://api.instagram.com/oauth/access_token")) {
          return jsonRes({ access_token: "ig-short-tok", user_id: "17841400001" });
        }
        if (u.startsWith("https://graph.instagram.com/access_token?grant_type=ig_exchange_token")) {
          return jsonRes({ access_token: "ig-long-tok", expires_in: 5184000 });
        }
        if (u.startsWith("https://graph.instagram.com/refresh_access_token")) {
          return jsonRes({ access_token: "ig-refreshed-tok", expires_in: 5184000 });
        }
        if (u.includes("graph.instagram.com/v22.0/me?fields=user_id,id,username,followers_count")) {
          return jsonRes({ user_id: "17841400001", username: "creatordemo", followers_count: 1200, media_count: 9 });
        }
        if (u.includes("graph.instagram.com/v22.0/me?fields=user_id,id,username,name")) {
          return jsonRes({ user_id: "17841400001", username: "creatordemo", name: "Creator Demo" });
        }
        // Instagram Reels publish
        if (u.endsWith("/17841400001/media") && method === "POST") {
          return jsonRes({ id: "ig-container-99" });
        }
        if (u.includes("/ig-container-99?fields=status_code")) {
          return jsonRes({ status_code: "FINISHED" });
        }
        if (u.endsWith("/17841400001/media_publish") && method === "POST") {
          return jsonRes({ id: "ig-media-777" });
        }
        if (u.includes("/ig-media-777?fields=id,permalink")) {
          return jsonRes({ id: "ig-media-777", permalink: "https://www.instagram.com/reel/ABC123/" });
        }
        if (u.endsWith("/ig-media-777/comments") && method === "POST") {
          return jsonRes({ id: "ig-c-first" });
        }
        // Instagram analytics & comments
        if (u.includes("/17841400001/media?fields=")) {
          return jsonRes({
            data: [
              {
                id: "ig-media-777",
                caption: "Demo Reel Title\nMore context",
                permalink: "https://www.instagram.com/reel/ABC123/",
                timestamp: "2026-12-20T01:00:00Z",
                like_count: 42,
                comments_count: 3,
                media_type: "REELS",
              },
            ],
          });
        }
        if (u.includes("/ig-media-777/insights?")) {
          return jsonRes({
            data: [
              { name: "views", values: [{ value: 950 }] },
              { name: "shares", values: [{ value: 12 }] },
              { name: "saved", values: [{ value: 8 }] },
            ],
          });
        }
        if (u.includes("/ig-media-777/comments?fields=")) {
          return jsonRes({
            data: [{ id: "ig-c-1", text: "Great reel!", username: "viewer1", timestamp: "2026-12-20T02:00:00Z", like_count: 2 }],
          });
        }
        if (u.endsWith("/ig-c-1/replies") && method === "POST") {
          return jsonRes({ id: "ig-r-1" });
        }

        // Threads OAuth
        if (u.startsWith("https://graph.threads.net/oauth/access_token")) {
          return jsonRes({ access_token: "th-short-tok", user_id: "90000001" });
        }
        if (u.startsWith("https://graph.threads.net/access_token?grant_type=th_exchange_token")) {
          return jsonRes({ access_token: "th-long-tok", expires_in: 5184000 });
        }
        if (u.includes("graph.threads.net/v1.0/me?fields=id,username,name")) {
          return jsonRes({ id: "90000001", username: "creatordemo", name: "Creator Demo" });
        }
        if (u.includes("graph.threads.net/v1.0/me?fields=id,username")) {
          return jsonRes({ id: "90000001", username: "creatordemo" });
        }
        // Threads publish & replies
        if (u.endsWith("/90000001/threads") && method === "POST") {
          return jsonRes({ id: "th-container-55" });
        }
        if (u.includes("/th-container-55?fields=status")) {
          return jsonRes({ status: "FINISHED" });
        }
        if (u.endsWith("/90000001/threads_publish") && method === "POST") {
          return jsonRes({ id: "th-post-888" });
        }
        if (u.includes("/th-post-888?fields=id,permalink")) {
          return jsonRes({ id: "th-post-888", permalink: "https://www.threads.net/@creatordemo/post/XYZ" });
        }
        if (u.includes("/90000001/threads_insights?")) {
          return jsonRes({
            data: [
              { name: "followers_count", total_value: { value: 350 } },
              { name: "views", total_value: { value: 2400 } },
              { name: "likes", total_value: { value: 90 } },
            ],
          });
        }
        if (u.includes("/90000001/threads?fields=")) {
          return jsonRes({
            data: [{ id: "th-post-888", text: "Hello Threads!", permalink: "https://www.threads.net/@creatordemo/post/XYZ", timestamp: "2026-12-20T01:30:00Z" }],
          });
        }
        if (u.includes("/th-post-888/replies?fields=")) {
          return jsonRes({
            data: [{ id: "th-r-1", text: "Nice post!", username: "fan42", timestamp: "2026-12-20T02:10:00Z" }],
          });
        }

        return jsonRes({ error: { message: `Unhandled mock URL: ${method} ${u}` } }, 404);
      };

      assert.equal(igStart.ok, true);
      assert.equal(thStart.ok, true);
      if (!igStart.ok || !thStart.ok) return;

      const igCb = await handleOAuthCallback(store, "instagram", "code123#_", igStart.state, mockFetch);
      assert.equal(igCb.accountLabel, "@creatordemo");

      const thCb = await handleOAuthCallback(store, "threads", "code456#_", thStart.state, mockFetch);
      assert.equal(thCb.accountLabel, "@creatordemo");

      // Verify OAuth session probes
      const igVerify = await verifyOAuthSession(store, channel.id, "instagram", "@creatordemo", mockFetch);
      assert.equal(igVerify.status, "signed_in");
      const thVerify = await verifyOAuthSession(store, channel.id, "threads", "@creatordemo", mockFetch);
      assert.equal(thVerify.status, "signed_in");

      // Force near-expiry to test auto-refresh
      store.saveOAuthToken({
        channelId: channel.id,
        platform: "instagram",
        accessToken: "ig-expiring-soon",
        expiresAt: new Date(Date.now() + 2 * 24 * 3600_000).toISOString(),
      });
      const refreshed = await ensureFreshMetaToken(store, channel.id, "instagram", mockFetch);
      assert.equal(refreshed?.accessToken, "ig-refreshed-tok");

      const meta = new MetaApiAdapter(store, {
        fetchImpl: mockFetch,
        mediaSigningSecret: secret,
        resolvePublicBaseUrl: () => "https://vespera.example.com",
        pollIntervalMs: 1,
        pollTimeoutMs: 500,
      });

      const updatedChannel = store.getChannel(channel.id)!;
      const igConn = updatedChannel.connections.find(c => c.platform === "instagram")!;
      const thConn = updatedChannel.connections.find(c => c.platform === "threads")!;
      assert.equal(igConn.adapter, "instagram_graph_api");
      assert.equal(thConn.adapter, "threads_api");

      const { job: igJob } = store.enqueueJob({
        channelId: channel.id,
        platform: "instagram",
        title: "Demo Reel",
        targetDate: "2026-12-20",
        publishAt: new Date(Date.now() - 60_000).toISOString(),
        publishNowIfPastSlot: true,
        videoPath,
        payload: { caption: "Demo Reel", followUpComment: "First!" },
      });
      const igRes = await meta.executeInstagram(igJob, updatedChannel, igConn);
      assert.equal(igRes.status, "published");
      assert.equal(igRes.remoteUrl, "https://www.instagram.com/reel/ABC123/");

      const { job: thJob } = store.enqueueJob({
        channelId: channel.id,
        platform: "threads",
        title: "Hello Threads!",
        targetDate: "2026-12-20",
        publishAt: new Date(Date.now() - 60_000).toISOString(),
        publishNowIfPastSlot: true,
        videoPath,
        payload: { caption: "Hello Threads!" },
      });
      const thRes = await meta.executeThreads(thJob, updatedChannel, thConn);
      assert.equal(thRes.status, "published");
      assert.equal(thRes.remoteUrl, "https://www.threads.net/@creatordemo/post/XYZ");

      // Analytics
      const igAna = await collectInstagramApiAnalytics(store, updatedChannel, igConn, mockFetch);
      assert.equal(igAna.videosUpserted, 1);
      assert.equal(igAna.snapshot.followers, 1200);
      assert.equal(igAna.snapshot.totalViews, 950);

      const thAna = await collectThreadsApiAnalytics(store, updatedChannel, thConn, mockFetch);
      assert.equal(thAna.videosUpserted, 1);
      assert.equal(thAna.snapshot.followers, 350);
      assert.equal(thAna.snapshot.totalViews, 2400);

      // Comments & Replies
      const igComments = await syncInstagramApiComments(store, updatedChannel, mockFetch);
      assert.equal(igComments.comments.length, 1);
      const igReply = await replyInstagramApiComment(store, channel.id, "ig-c-1", "Thanks!", mockFetch);
      assert.equal(igReply.replyId, "ig-r-1");

      const thComments = await syncThreadsApiComments(store, updatedChannel, mockFetch);
      assert.equal(thComments.comments.length, 1);
      const thReply = await replyThreadsApiComment(store, channel.id, "th-r-1", "Appreciate it!", mockFetch);
      assert.equal(thReply.replyId, "th-post-888");
    } finally {
      if (prevIgId === undefined) delete process.env.INSTAGRAM_APP_ID;
      else process.env.INSTAGRAM_APP_ID = prevIgId;
      if (prevIgSecret === undefined) delete process.env.INSTAGRAM_APP_SECRET;
      else process.env.INSTAGRAM_APP_SECRET = prevIgSecret;
      if (prevThId === undefined) delete process.env.THREADS_APP_ID;
      else process.env.THREADS_APP_ID = prevThId;
      if (prevThSecret === undefined) delete process.env.THREADS_APP_SECRET;
      else process.env.THREADS_APP_SECRET = prevThSecret;
    }
  }));

test("buildKasmVncArgs configures embedded HTTP/WebSocket without basic auth and reports engine", () => {
  const args = buildKasmVncArgs({ display: ":99", geometry: "1360x900", websocketPort: 6080 });
  assert.ok(args.includes("-websocketPort"));
  assert.ok(args.includes("6080"));
  assert.ok(args.includes("-disableBasicAuth"));
  assert.ok(args.includes("-sslOnly"));
  assert.ok(args.includes("-httpd"));
  assert.ok(args.includes("127.0.0.1"));

  const mgr = new LiveBrowserManager();
  assert.ok(["kasmvnc", "novnc", "unavailable"].includes(mgr.getEngine()));
});

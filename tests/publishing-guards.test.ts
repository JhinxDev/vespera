import assert from "node:assert/strict";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { chromium } from "playwright";
import {
  assertWebAddress,
  buildLinuxBrowserConnectArgs,
  buildNativeEdgeLoginArgs,
  isPageUnavailable,
  isYouTubeDeleteConfirmed,
  isYouTubeVideoAlreadyMissingSnapshot,
  linuxUserAgent,
  pruneOldEvidence,
  youTubeOEmbedSaysMissing,
} from "../src/adapters/edge-studio.js";
import { collectInstagramApiAnalytics } from "../src/adapters/meta-api.js";
import { trimProfileCaches } from "../src/adapters/profile-cache.js";
import { holdChannelProfileLock, isChannelProfileLocked, withChannelProfileLock } from "../src/adapters/profile-lock.js";
import { startVirtualDisplay } from "../src/adapters/virtual-display.js";
import { LiveBrowserManager } from "../src/live-browser.js";
import { buildOAuthStartUrl, handleOAuthCallback, isExpectedAccount, verifyOAuthSession } from "../src/oauth.js";
import { boot, tempDir } from "./helpers.js";

const answers = (status: number, body = "") => (async () => new Response(body, { status })) as typeof fetch;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

test("an outage is told apart from a signed-out or signed-in page", () => {
  assert.equal(isPageUnavailable("chrome-error://chromewebdata/", ""), true);
  assert.equal(isPageUnavailable("https://studio.youtube.com/", "This site can't be reached\nERR_NAME_NOT_RESOLVED"), true);
  assert.equal(isPageUnavailable("https://studio.youtube.com/", "  "), true);
  assert.equal(isPageUnavailable("https://studio.youtube.com/", "Channel dashboard, content, analytics and comments"), false);
  assert.equal(isPageUnavailable("https://x.com/home", `A long timeline. ERR_TIMED_OUT ${"word ".repeat(300)}`), false);
  assert.equal(isPageUnavailable("https://accounts.google.com/signin", "Sign in to continue to YouTube"), false);
});

test("a YouTube video counts as gone only when YouTube says so", async () => {
  const edit = "https://studio.youtube.com/video/abc12345678/edit";
  assert.equal(isYouTubeVideoAlreadyMissingSnapshot(edit, "Oops, something went wrong.", "abc12345678"), false);

  assert.equal(await youTubeOEmbedSaysMissing("abc12345678", answers(404, "Not Found")), true);
  assert.equal(await youTubeOEmbedSaysMissing("abc12345678", answers(400, "Not Found")), true);
  // A private video answers 401 or 403. It is still there.
  for (const status of [200, 400, 401, 403, 429, 500]) {
    assert.equal(await youTubeOEmbedSaysMissing("abc12345678", answers(status, "no")), false, String(status));
  }
  const offline = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  assert.equal(await youTubeOEmbedSaysMissing("abc12345678", offline), false);

  const list = "https://studio.youtube.com/channel/UC123/videos/upload";
  assert.equal(isYouTubeDeleteConfirmed(list, "Channel content", "Delete forever?"), true);
  assert.equal(isYouTubeDeleteConfirmed(edit, "Video deleted", "Delete forever?"), true);
  assert.equal(isYouTubeDeleteConfirmed(edit, "Video permanently deleted?", "Video permanently deleted?"), false);
  assert.equal(isYouTubeDeleteConfirmed("https://accounts.google.com/signin", "Sign in", ""), false);
  assert.equal(isYouTubeDeleteConfirmed("chrome-error://chromewebdata/", "", ""), false);
});

test("only web addresses reach the browser, and never as a switch", () => {
  assert.equal(assertWebAddress("https://studio.youtube.com/"), "https://studio.youtube.com/");
  for (const bad of ["--remote-debugging-port=9222", "file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "https://"]) {
    assert.throws(() => assertWebAddress(bad), { statusCode: 400 }, bad);
  }
  for (const build of [buildLinuxBrowserConnectArgs, buildNativeEdgeLoginArgs]) {
    assert.deepEqual(build("profile", ["https://x.com/"]).slice(-2), ["--", "https://x.com/"]);
  }
  assert.match(linuxUserAgent("Chromium 141.0.7390.37 built on Debian"), /Chrome\/141\.0\.0\.0 /);
  assert.match(linuxUserAgent(undefined), /Chrome\/\d+\.0\.0\.0 /);
});

test("session check shots cannot push out proof of publishing", t => {
  const dir = tempDir(t);
  const add = (name: string, minutesAgo: number) => {
    writeFileSync(join(dir, name), "shot");
    const time = new Date(Date.now() - minutesAgo * 60_000);
    utimesSync(join(dir, name), time, time);
  };
  add("studio-tiktok-done-1.png", 50);
  add("studio-tiktok-may-be-2.png", 40);
  add("studio-tiktok-check-3.png", 30);
  add("studio-tiktok-check-4.png", 20);
  add("studio-tiktok-err-5.png", 10);
  add("studio-tiktok-err-6.png", 5);
  pruneOldEvidence(dir, 1, 2, 1);
  const kept = ["done-1", "may-be-2", "check-3", "check-4", "err-5", "err-6"].filter(part =>
    existsSync(join(dir, `studio-tiktok-${part}.png`)),
  );
  assert.deepEqual(kept, ["done-1", "may-be-2", "check-4", "err-6"]);
});

test("only caches are removed from a large profile that nothing uses", async t => {
  const profile = tempDir(t);
  const caches = [
    "GrShaderCache/a",
    "component_crx_cache/b",
    "Default/Cache/c",
    "Default/Code Cache/d",
    "Default/Service Worker/CacheStorage/e",
  ];
  const kept = [
    "Local State",
    "Default/Cookies",
    "Default/Login Data",
    "Default/Preferences",
    "Default/Local Storage/f",
    "Default/IndexedDB/g",
    "Default/Sessions/h",
    "Default/Service Worker/Database/i",
  ];
  for (const file of [...caches, ...kept]) {
    mkdirSync(dirname(join(profile, file)), { recursive: true });
    writeFileSync(join(profile, file), "x".repeat(100));
  }
  const all = () => [...caches, ...kept].filter(file => existsSync(join(profile, file)));

  assert.equal((await trimProfileCaches(profile)).trimmed, false);
  const release = holdChannelProfileLock(profile)!;
  assert.equal((await trimProfileCaches(profile, { limitBytes: 10 })).trimmed, false);
  release();
  assert.deepEqual(all(), [...caches, ...kept]);

  assert.equal((await trimProfileCaches(profile, { limitBytes: 10 })).trimmed, true);
  assert.deepEqual(all(), kept);
  assert.equal(isChannelProfileLocked(profile), false);
});

test("work waits while a profile is held, and a held profile cannot be taken again", async t => {
  const profile = tempDir(t);
  const release = holdChannelProfileLock(profile)!;
  assert.equal(holdChannelProfileLock(`${profile}/`), null);
  let ran = false;
  const work = withChannelProfileLock(profile, async () => void (ran = true));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ran, false);
  release();
  await work;
  assert.equal(ran, true);
  assert.equal(isChannelProfileLocked(profile), false);
});

function liveBrowser(t: TestContext) {
  const manager = new LiveBrowserManager();
  t.mock.method(manager, "getEngine", () => "novnc" as const);
  const launches: string[] = [];
  let fail = false;
  // The screen and the browser are not started here. The rules around them are what is tested.
  t.mock.method(manager as unknown as { launch: (...args: unknown[]) => Promise<unknown> }, "launch", async (...args: unknown[]) => {
    if (fail) throw new Error("no screen");
    launches.push(String(args[3]));
    return { active: true };
  });
  return { manager, launches, breakNext: () => (fail = true) };
}

test("the Live Browser and other work never have one profile at the same time", async t => {
  const dir = tempDir(t);
  const channel = { id: "studio", name: "Studio", profileDir: join(dir, "profile") } as Parameters<LiveBrowserManager["start"]>[0]["channel"];
  const { manager, launches, breakNext } = liveBrowser(t);
  const start = (url = "https://www.tiktok.com/") => manager.start({ channel, url });

  await assert.rejects(start("--disable-web-security"), { statusCode: 400 });

  const job = holdChannelProfileLock(channel.profileDir)!;
  await assert.rejects(start(), { statusCode: 409 });
  job();
  assert.deepEqual(launches, []);

  await start();
  assert.equal(holdChannelProfileLock(channel.profileDir), null);
  // Opening it again for the same channel replaces the open one.
  await start("https://x.com/");
  assert.equal(launches.length, 2);
  await manager.stop();
  assert.equal(isChannelProfileLocked(channel.profileDir), false);

  breakNext();
  await assert.rejects(start(), /no screen/);
  assert.equal(isChannelProfileLocked(channel.profileDir), false);
});

test("each virtual screen has its own number, and a server that never answers is stopped", async t => {
  const dir = tempDir(t);
  const server = (body: string) => {
    const file = join(dir, `server-${body.length}.mjs`);
    writeFileSync(file, `import { writeSync } from "node:fs";\n${body}\nsetInterval(() => {}, 1000);\n`);
    return [process.execPath, file];
  };
  const screen = await startVirtualDisplay({ command: server('writeSync(3, "107\\n");'), waitMs: 20_000 });
  assert.equal(screen?.display, ":107");
  screen?.stop();
  assert.equal(await startVirtualDisplay({ command: server(""), waitMs: 300 }), undefined);
  assert.equal(await startVirtualDisplay({ command: [join(dir, "no-such-program")], waitMs: 5_000 }), undefined);
});

function youTubeChannel(t: TestContext) {
  const { store } = boot(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform: "youtube", handle: "@studiofilms", adapter: "youtube_api" });
  return store;
}

const account = (handle: string) => json({ items: [{ id: "UC1", snippet: { customUrl: handle } }] });

test("only a refused token signs an OAuth account out, and another account is named", async t => {
  const store = youTubeChannel(t);
  store.saveOAuthToken({ channelId: "studio", platform: "youtube", accessToken: "test-token", expiresAt: "2999-01-01T00:00:00.000Z" });
  const check = async (answer: () => Response) =>
    (await verifyOAuthSession(store, "studio", "youtube", "@studiofilms", (async () => answer()) as typeof fetch)).status;

  assert.equal(await check(() => { throw new TypeError("fetch failed"); }), "unknown");
  assert.equal(await check(() => json({ error: "backend" }, 503)), "unknown");
  assert.equal(await check(() => json({ error: "rate" }, 429)), "unknown");
  assert.equal(await check(() => json({}, 401)), "logged_out");
  assert.equal(await check(() => account("@studiofilms")), "signed_in");
  assert.equal(await check(() => account("@someoneelse")), "wrong_account");
});

test("connecting the wrong account saves no token", async t => {
  const store = youTubeChannel(t);
  const before = [process.env.YOUTUBE_CLIENT_ID, process.env.YOUTUBE_CLIENT_SECRET];
  process.env.YOUTUBE_CLIENT_ID = "test-client";
  process.env.YOUTUBE_CLIENT_SECRET = "test-value";
  t.after(() => {
    for (const [index, name] of ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET"].entries()) {
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
    }
  });
  const connect = (handle: string) => {
    const started = buildOAuthStartUrl("youtube", "studio", "https://vespera.example.com");
    assert.ok(started.ok);
    return handleOAuthCallback(store, "youtube", "code", started.state, (async (url: string | URL | Request) =>
      String(url).includes("/token") ? json({ access_token: "test-token" }) : account(handle)) as typeof fetch);
  };
  const connection = () => store.getChannel("studio")!.connections.find(c => c.platform === "youtube")!;

  await assert.rejects(connect("@someoneelse"), { statusCode: 409 });
  assert.equal(store.getOAuthToken("studio", "youtube"), undefined);
  assert.equal(connection().sessionStatus, "wrong_account");

  await connect("@studiofilms");
  assert.ok(store.getOAuthToken("studio", "youtube"));
  assert.equal(connection().sessionStatus, "signed_in");

  // Connect made these names up, so the first sign-in says which account it is, and then only that one counts.
  for (const madeUp of ["@studio", "u/studio", "@account"]) {
    store.updateConnectionFields("studio", "youtube", { handle: madeUp });
    await connect("@realname");
    assert.deepEqual([connection().handle, connection().sessionStatus], ["@realname", "signed_in"], madeUp);
    await assert.rejects(connect("@someoneelse"), { statusCode: 409 });
  }

  // An account can really be called like its channel. From the first sign-in on, it is the only one that counts.
  store.updateConnectionFields("studio", "youtube", { handle: "@studio" });
  await connect("@studio");
  await assert.rejects(connect("@someoneelse"), { statusCode: 409 });
  assert.equal(connection().handle, "@studio");

  // The name can belong to a second connection of the channel already. It stays there, and the sign-in is saved.
  store.upsertConnection({ channelId: "studio", platform: "youtube", handle: "@zweite", adapter: "youtube_api" });
  store.updateConnectionFields("studio", connection().id, { handle: "@account" });
  await connect("@zweite");
  assert.deepEqual(store.getChannel("studio")!.connections.map(c => c.handle).sort(), ["@account", "@zweite"]);
});

test("a post goes out on a connection that an older version saved with a made-up name", () => {
  const signedIn = { names: ["@realname"], userId: "7" };
  const connection = (handle: string) => ({ channelId: "history", handle });
  for (const handle of ["@history", "u/history", "@History", "@account", ""]) {
    assert.equal(isExpectedAccount(signedIn, connection(handle)), true, handle);
  }
  assert.equal(isExpectedAccount(signedIn, connection("@realname")), true);
  assert.equal(isExpectedAccount(signedIn, connection("@othername")), false);
  // A pinned YouTube channel counts whatever the name says.
  assert.equal(isExpectedAccount(signedIn, { ...connection("@history"), metadata: { youtubeChannelId: "8" } }), false);
});

test("a number that Instagram leaves out keeps what was saved", async t => {
  const { store } = boot(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform: "instagram", handle: "@studio", adapter: "instagram_graph_api" });
  store.saveOAuthToken({ channelId: "studio", platform: "instagram", accessToken: "test-token", expiresAt: "2999-01-01T00:00:00.000Z" });
  store.setConnectionMetadata("studio", "instagram", { instagramUserId: "7" });
  let complete = true;
  const api = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/insights")) {
      return complete ? json({ data: [{ name: "views", values: [{ value: 900 }] }] }) : json({}, 500);
    }
    if (url.includes("/media?")) return json({ data: [{ id: "m1", ...(complete ? { like_count: 40, comments_count: 3 } : {}) }] });
    return json({ user_id: "7", username: "studio", followers_count: 5 });
  }) as typeof fetch;
  const channel = () => store.getChannel("studio")!;
  const collect = () => collectInstagramApiAnalytics(store, channel(), channel().connections[0]!, api);

  await collect();
  complete = false;
  const { snapshot } = await collect();
  const [video] = store.listVideoMetrics({ channelId: "studio", platform: "instagram" });
  assert.deepEqual([video.views, video.likes, video.comments], [900, 40, 3]);
  assert.deepEqual([snapshot.totalViews, snapshot.totalLikes], [900, 40]);
});

test("cancelling a post or switching its account off counts while it waits for the browser", async t => {
  const { store, worker } = boot(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform: "tiktok", handle: "@studio", adapter: "edge_studio" });
  const launches = t.mock.method(chromium, "launchPersistentContext", async () => {
    throw new Error("no browser in tests");
  });
  const profile = store.getChannel("studio")!.profileDir;
  const conn = () => store.getChannel("studio")!.connections[0]!;
  const videoPath = join(tempDir(t), "clip.mp4");
  writeFileSync(videoPath, "video");
  const runWhileWaiting = async (title: string, change: (id: string) => void) => {
    const job = store.enqueueJob({
      idempotencyKey: title, channelId: "studio", title, platform: "tiktok", adapter: "edge_studio", videoPath,
      targetDate: new Date().toISOString().slice(0, 10), publishAt: new Date(Date.now() - 60_000).toISOString(),
    }).job;
    const free = holdChannelProfileLock(profile)!;
    const run = worker.runSingleJob(job);
    while (store.getJob(job.id)?.status !== "running") await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setTimeout(resolve, 5));
    change(job.id);
    free();
    const result = await run;
    return { result, now: store.getJob(job.id)! };
  };

  const cancelled = await runWhileWaiting("cancelled", id => store.updateJob(id, { status: "cancelled" }));
  assert.equal(cancelled.now.status, "cancelled");
  const off = await runWhileWaiting("off", () => store.updateConnectionFields("studio", conn().id, { enabled: false }));
  assert.deepEqual([off.now.status, off.now.uploadingSince], ["queued", undefined]);
  store.updateConnectionFields("studio", conn().id, { enabled: true });
  const moved = await runWhileWaiting("moved", id => store.updateJob(id, { payload: { title: "new title" } }));
  assert.deepEqual([moved.now.status, moved.now.payload.title], ["queued", "new title"]);
  assert.equal(launches.mock.callCount(), 0);

  const byHand = await runWhileWaiting("by hand", id =>
    store.updateJob(id, { status: "published", remoteUrl: "https://example.invalid/by-hand", payload: { title: "by hand, edited" } }));
  assert.deepEqual(
    [byHand.now.status, byHand.now.remoteUrl, byHand.now.payload.title],
    ["published", "https://example.invalid/by-hand", "by hand, edited"],
  );

  // Without a change it starts.
  await runWhileWaiting("unchanged", () => {});
  assert.equal(launches.mock.callCount(), 1);
});

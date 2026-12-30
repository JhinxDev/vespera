import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { chromium } from "playwright";
import { MetaApiAdapter } from "../src/adapters/meta-api.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import type { EnqueueJobInput } from "../src/db.js";
import { handleMcpRequest } from "../src/mcp.js";
import type { ExecutionResult, PublishJob } from "../src/types.js";
import { PublishWorker } from "../src/worker.js";
import {
  addChannel,
  addPost,
  at,
  boot,
  cli,
  collectAlerts,
  passTime,
  runFor,
  serve,
  START,
  statusOf,
  tempDir,
  useClock,
} from "./helpers.js";

const MAYBE_PUBLIC = "This post may be public already. Check it on the platform before you publish it again.";
const PUBLISHED: ExecutionResult = { status: "published", message: "Recorded." };

const BROWSER_PLATFORMS = ["tiktok", "youtube", "x", "instagram", "facebook", "reddit", "threads"];
const YOUTUBE_ID = "UC1234567890abcdefghijkl";

/** The button that publishes, the way the code of each platform looks it up. */
const LAST_BUTTON = /^button \/(\^post\$|publish\|share\|post)\/i$|^#done-button$|^\[data-testid="tweetButton"\]$|text-is\("Share"\)/;
/** What a page shows only when something is wrong or when it wants something else first. */
const NOT_THERE = /verify|oops|retry|skip|got it|close|modal|discovery|anyway|\^ok\$/i;

/** What these pages can show after the click, although the post may be public by then. */
const PROBLEMS: Record<string, string> = {
  tiktok: "Complete the captcha",
  youtube: "Processing abandoned",
  x: "Something went wrong. Try again.",
};

/**
 * What each platform shows once it has really taken a post. TikTok shows it in its list of posts, and
 * YouTube in a dialog that this stand-in always has.
 */
const SIGNS: Record<string, { text?: string; url?: string }> = {
  x: { text: "Your post was sent." },
  instagram: { text: "Your reel has been shared." },
  facebook: { text: "Your post has been published." },
  reddit: { url: "https://www.reddit.com/r/demo/comments/abc123/demo/" },
  threads: { text: "Posted" },
};

type Breakdown =
  | "at the start"
  | "before the click"
  | "in the click"
  | "after the click"
  | "a problem on the page"
  | "hangs before the click"
  | "hangs after the click";

/**
 * Stands in for the browser. Its page has everything an upload looks for, and it stops answering where
 * `breakdown` says. It counts how often the button was pressed that publishes. Nothing leaves the process.
 */
function standInBrowser(t: TestContext) {
  const browser = {
    platform: "tiktok",
    clicks: 0,
    breakdown: undefined as Breakdown | undefined,
    /** What the page says after the click, for "a problem on the page". */
    problem: "",
    /** How often the button that publishes still says that it is disabled. */
    disabledFor: 0,
    /** Lets a page that hangs before the click go on. */
    unstick: () => {},
  };
  let isStuck = false;
  let hasProblem = false;
  let isSent = false;
  let isHanging = false;
  let typed = "";
  let onResponse: ((response: unknown) => void) | undefined;
  const timeout = (method: string) => new Error(`${method}: Timeout 30000ms exceeded.`);

  /** TikTok loads its list of posts again, with the new one in it. */
  function listThePost(): void {
    onResponse?.({
      url: () => "https://www.tiktok.com/tiktok/creator/manage/item_list/v1/",
      json: async () => ({
        item_list: [{ item_id: "7300000000000000001", desc: typed, create_time: String(Math.floor(Date.now() / 1000)) }],
      }),
    });
  }

  async function answer(method: string, element: string, args: unknown[]): Promise<unknown> {
    if (isStuck) throw timeout(method);
    if (isHanging && method === "waitForTimeout") return new Promise(() => {});
    if (method === "hover" && LAST_BUTTON.test(element) && browser.breakdown === "hangs before the click") {
      return new Promise<void>(resolve => (browser.unstick = resolve));
    }
    if (method === "isVisible") return !NOT_THERE.test(element);
    if (method === "isDisabled") return LAST_BUTTON.test(element) && browser.disabledFor-- > 0;
    if (method === "count") return 1;
    if (method === "innerText") {
      if (hasProblem) return browser.problem;
      const sign = isSent ? SIGNS[browser.platform]?.text : undefined;
      return `Everything is ready for the next post of @studio.${sign ? `\n${sign}` : ""}`;
    }
    if (method === "insertText") typed = String(args[0]);
    if (method === "on" && args[0] === "response") onResponse = args[1] as typeof onResponse;
    if (method === "getAttribute" || method === "evaluate") return null;
    if (method === "waitFor" && NOT_THERE.test(element)) return new Promise(() => {});
    if (!LAST_BUTTON.test(element) || (method !== "click" && method !== "hover")) return undefined;
    if (browser.breakdown === "before the click") throw timeout(method);
    if (method === "click") {
      browser.clicks += 1;
      hasProblem = browser.breakdown === "a problem on the page";
      isStuck = browser.breakdown !== undefined && !hasProblem && browser.breakdown !== "hangs after the click";
      if (browser.breakdown === "in the click") throw timeout(method);
      isSent = browser.breakdown === undefined;
      isHanging = browser.breakdown === "hangs after the click";
      if (isSent && browser.platform === "tiktok") listThePost();
    }
  }

  const find = (element: string): unknown =>
    new Proxy({}, {
      get(_target, key) {
        const method = String(key);
        if (method === "then") return undefined;
        if (method === "keyboard") return find("keyboard");
        if (method === "url") {
          return () => (isSent && SIGNS[browser.platform]?.url) || `https://studio.youtube.com/channel/${YOUTUBE_ID}`;
        }
        if (["first", "last", "nth", "filter", "or"].includes(method)) return () => find(element);
        if (method === "locator" || method === "getByText") return (what: unknown) => find(String(what));
        if (method === "getByRole") return (role: string, { name }: { name: RegExp }) => find(`${role} ${name}`);
        return (...args: unknown[]) => answer(method, element, args);
      },
    });

  t.mock.method(chromium, "launchPersistentContext", async () => {
    if (browser.breakdown === "at the start") throw timeout("launchPersistentContext");
    isStuck = false;
    hasProblem = false;
    isSent = false;
    isHanging = false;
    return { pages: () => [find("page")], addInitScript: async () => {}, close: async () => {} };
  });
  return browser;
}

function addBrowserPost(
  { store }: ReturnType<typeof boot>,
  dir: string,
  platform: string,
  title: string,
  publishAt: string,
): PublishJob {
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform, handle: "@studio", adapter: "edge_studio" });
  if (platform === "youtube") store.setConnectionMetadata("studio", platform, { youtubeChannelId: YOUTUBE_ID });
  const videoPath = join(dir, "clip.mp4");
  writeFileSync(videoPath, "clip");
  return addPost(store, title, publishAt, { platform, handle: "@studio", adapter: "edge_studio", videoPath });
}

/** A post whose upload broke off after it was sent. */
function addUnsurePost(store: ReturnType<typeof boot>["store"], title: string, extra: Partial<EnqueueJobInput> = {}): PublishJob {
  const post = addPost(store, title, at(-1), { status: "needs_human_action", ...extra });
  store.updateJob(post.id, { lastError: `${MAYBE_PUBLIC}\nTimeout 30000ms exceeded.` });
  return store.getJob(post.id)!;
}

async function callTool({ store, worker }: ReturnType<typeof boot>, name: string, args: Record<string, unknown>) {
  const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as const;
  const reply = (await handleMcpRequest(store, request, worker)) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return { isError: Boolean(reply.result.isError), text: reply.result.content[0].text };
}

for (const platform of BROWSER_PLATFORMS) {
  test(`${platform}: once the post was sent, an error asks someone to look instead of trying again`, async t => {
    const dir = tempDir(t);
    const vespera = boot(t, dir);
    const browser = standInBrowser(t);
    browser.platform = platform;
    const upload = async (breakdown?: Breakdown) => {
      browser.breakdown = breakdown;
      browser.clicks = 0;
      const due = new Date(Date.now() - 60_000).toISOString();
      const post = addBrowserPost(vespera, dir, platform, `breaks off ${breakdown ?? "never"}`, due);
      await vespera.worker.runSingleJob(post, { headless: true });
      return { clicks: browser.clicks, post: vespera.store.getJob(post.id)! };
    };

    const fine = await upload();
    assert.deepEqual([fine.clicks, fine.post.status], [1, "published"], fine.post.lastError);
    for (const breakdown of ["in the click", "after the click"] as const) {
      const { clicks, post } = await upload(breakdown);
      assert.deepEqual([clicks, post.status, post.nextRetryAt], [1, "needs_human_action", undefined]);
      assert.match(post.lastError ?? "", /Timeout 30000ms exceeded/);
      assert.ok(post.lastError?.startsWith(`${MAYBE_PUBLIC}\n`), post.lastError);
    }
    if (PROBLEMS[platform]) {
      browser.problem = PROBLEMS[platform];
      const { clicks, post } = await upload("a problem on the page");
      assert.deepEqual([clicks, post.status, post.nextRetryAt], [1, "needs_human_action", undefined], post.lastError);
      assert.ok(post.lastError?.startsWith(`${MAYBE_PUBLIC}\n`), post.lastError);
    }
    // Nothing has gone out yet here, so the automatic retry stays.
    for (const breakdown of ["at the start", "before the click"] as const) {
      const { clicks, post } = await upload(breakdown);
      assert.deepEqual([clicks, post.status], [0, "queued"], post.lastError);
      assert.ok(post.nextRetryAt);
    }
  });
}

test("an upload that hangs ends at the time limit, and never presses the button after it", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: START });
  const dir = tempDir(t);
  const vespera = boot(t, dir);
  const browser = standInBrowser(t);
  const settle = async () => {
    for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  };
  const hang = async (breakdown: Breakdown) => {
    browser.breakdown = breakdown;
    browser.clicks = 0;
    const post = addBrowserPost(vespera, dir, "tiktok", breakdown, at(-1));
    let hasEnded = false;
    void vespera.worker.runSingleJob(post, { headless: true }).then(() => (hasEnded = true));
    await settle();
    assert.equal(hasEnded, false);
    // The time limit, then the moment the hung work gets to end.
    for (const minutes of [30, 1]) {
      t.mock.timers.tick(minutes * 60_000);
      await settle();
    }
    assert.ok(hasEnded);
    return vespera.store.getJob(post.id)!;
  };

  const sent = await hang("hangs after the click");
  assert.deepEqual([browser.clicks, sent.status, sent.nextRetryAt], [1, "needs_human_action", undefined], sent.lastError);
  assert.ok(sent.lastError?.startsWith(`${MAYBE_PUBLIC}\n`), sent.lastError);

  const unsent = await hang("hangs before the click");
  assert.deepEqual([browser.clicks, unsent.status], [0, "queued"], unsent.lastError);
  assert.match(unsent.lastError ?? "", /Nothing was published/);
  browser.unstick();
  await settle();
  assert.equal(browser.clicks, 0);
});

test("in an hour of automatic retries, the button that publishes is pressed once", async t => {
  useClock(t);
  const dir = tempDir(t);
  const vespera = boot(t, dir);
  const browser = standInBrowser(t);
  browser.breakdown = "after the click";
  addBrowserPost(vespera, dir, "tiktok", "sent", at(1));
  vespera.store.setSetting("auto_scheduler_enabled", "true");
  vespera.scheduler.start();
  await runFor(t, 60);
  assert.equal(browser.clicks, 1);
  assert.equal(statusOf(vespera.store, "sent"), "needs_human_action");

  browser.breakdown = "before the click";
  addBrowserPost(vespera, dir, "tiktok", "not sent yet", at(61));
  await runFor(t, 3);
  assert.equal(browser.clicks, 1);
  browser.breakdown = undefined;
  await runFor(t, 30);
  assert.equal(browser.clicks, 2);
  assert.equal(statusOf(vespera.store, "not sent yet"), "published");
});

test("a button that is still disabled is pressed once it works, and never before", async t => {
  useClock(t);
  const dir = tempDir(t);
  const vespera = boot(t, dir);
  const browser = standInBrowser(t);
  browser.platform = "instagram";
  const upload = async (title: string, disabledFor: number) => {
    browser.disabledFor = disabledFor;
    browser.clicks = 0;
    const post = addBrowserPost(vespera, dir, "instagram", title, at(-1));
    let hasEnded = false;
    void vespera.worker.runSingleJob(post, { headless: true }).then(() => (hasEnded = true));
    for (let turn = 0; turn < 500 && !hasEnded; turn++) {
      t.mock.timers.tick(250);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(hasEnded);
    return [browser.clicks, statusOf(vespera.store, title)];
  };
  assert.deepEqual(await upload("a moment", 3), [1, "published"]);
  // Nothing went out, so this one is tried again later.
  assert.deepEqual(await upload("for good", Infinity), [0, "queued"]);
});

test("an unclear answer to the request that publishes is not tried again either", async t => {
  const dir = tempDir(t);
  const { store, edge } = boot(t, dir);
  const meta = new MetaApiAdapter(store, {
    fetchImpl: (...args) => fetch(...args),
    mediaSigningSecret: "x".repeat(32),
    resolvePublicBaseUrl: () => "https://vespera.example.com",
  });
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter(), meta);
  addChannel(store);
  const video = join(dir, "clip.mp4");
  writeFileSync(video, "clip");
  for (const platform of ["instagram", "threads", "reddit"]) {
    store.upsertConnection({ channelId: "studio", platform, handle: "studio", adapter: "edge_studio" });
    store.saveOAuthToken({ channelId: "studio", platform, accessToken: "token", scope: "user_id:1" });
  }

  let answer = 504;
  let sent = 0;
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    if (/media_publish|threads_publish|api\/submit|example\.invalid\/webhook/.test(String(input))) {
      sent += 1;
      return Response.json({}, { status: answer });
    }
    return Response.json({ id: "1", user_id: "1", name: "studio", username: "studio", status: "FINISHED", status_code: "FINISHED" });
  });
  const upload = async (platform: string) => {
    sent = 0;
    const post = addPost(store, `${platform} ${answer}`, new Date(Date.now() - 60_000).toISOString(), {
      platform,
      adapter: platform === "discord" ? "webhook" : "edge_studio",
      videoPath: video,
      payload: { subreddit: "studio" },
    });
    await worker.runSingleJob(post);
    return { sent, post: store.getJob(post.id)! };
  };

  for (const platform of ["instagram", "threads", "reddit", "discord"]) {
    const { sent, post } = await upload(platform);
    assert.deepEqual([sent, post.status], [1, "needs_human_action"], `${platform}: ${post.lastError}`);
    assert.ok(post.lastError?.startsWith(`${MAYBE_PUBLIC}\n`), post.lastError);
  }
  // This is a clear no, so nothing is public.
  answer = 400;
  for (const platform of ["reddit", "discord"]) assert.equal((await upload(platform)).post.status, "failed");
});

test("a restart during an upload does not publish the post again", async t => {
  useClock(t);
  const dir = tempDir(t);
  const before = boot(t, dir);
  addChannel(before.store);
  before.adapter.respond = () => new Promise(() => {});
  const uploads = Object.fromEntries(
    ["untouched", "queued", "cancelled", "published"].map(title => [title, addPost(before.store, title, at(0))]),
  );
  for (const post of Object.values(uploads)) void before.worker.runSingleJob(post);
  await runFor(t, 1);
  assert.equal(before.adapter.sent.length, 4);
  // Someone changes the other three while they are being uploaded.
  for (const status of ["queued", "cancelled", "published"] as const) before.store.updateJob(uploads[status].id, { status });
  before.store.setSetting("auto_scheduler_enabled", "true");
  before.shutDown();

  const { store, adapter, worker, scheduler } = boot(t, dir);
  const alerts = collectAlerts(t, store, "job.needs_human_action");
  worker.recoverInterruptedUploads();
  scheduler.start();
  await runFor(t, 60);
  assert.deepEqual(adapter.sent, []);
  assert.deepEqual(
    Object.keys(uploads).map(title => statusOf(store, title)),
    ["needs_human_action", "needs_human_action", "cancelled", "published"],
  );
  assert.match(store.getJob(uploads.cancelled.id)?.lastError ?? "", /^This post may be public already\./);
  assert.equal(store.getJob(uploads.published.id)?.lastError, undefined);
  assert.deepEqual(alerts.map(alert => alert.title).sort(), ["cancelled", "queued", "untouched"]);
  assert.ok(alerts.every(alert => alert.message === MAYBE_PUBLIC));
  // All of them can be changed again.
  assert.equal(store.bulkDeleteJobs(Object.values(uploads).map(post => post.id)), 4);
});

test("a retry or a new time for several posts leaves out those that may be public", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, call } = await serve(t, tempDir(t));
  addChannel(store);
  const prepare = (): string[] => {
    store.bulkDeleteJobs(store.listJobs().map(job => job.id));
    const wasOut = addPost(store, "cancelled after it was out", at(-1), { status: "cancelled" });
    store.updateJob(wasOut.id, { remoteId: "abc" });
    const deleted = addPost(store, "deleted there", at(-1), {
      status: "cancelled",
      payload: { remoteDeletedAt: at(-1) },
    });
    store.updateJob(deleted.id, { remoteId: "def" });
    const refused = addPost(store, "refused", at(-1), { status: "failed" });
    return [addUnsurePost(store, "unsure"), wasOut, deleted, refused].map(post => post.id);
  };

  const slot = { targetDate: at(-1).slice(0, 10), publishAt: at(-1) };
  for (const body of [{ action: "retry" }, { action: "reschedule", ...slot }]) {
    const reply = await call("POST", "/api/jobs/bulk", { ...body, jobIds: prepare() });
    assert.deepEqual([reply.body.affected, reply.body.maybePublic], [2, 2], body.action);
    await call("POST", "/api/scheduler", { runNow: true });
    assert.deepEqual(adapter.sent.splice(0).sort(), ["deleted there", "refused"]);
  }
  prepare();
  const all = await call("POST", "/api/jobs/bulk", { action: "retry", filterStatus: "needs_human_action" });
  assert.deepEqual([all.body.affected, all.body.maybePublic], [0, 1]);
});

test("a post that was out and is only stopped in Vespera does not go out again by itself", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, edge, worker, call } = await serve(t, tempDir(t));
  addChannel(store);
  // Like most platforms, this one does not tell an id.
  const stop = async (title: string, status: "published" | "scheduled", how: "one" | "bulk" | "queued" | "held") => {
    const { id } = addPost(store, title, at(-1));
    adapter.respond = () => ({ status, message: "Recorded." });
    await worker.runDueJobs();
    if (how === "bulk") await call("POST", "/api/jobs/bulk", { action: "cancel", jobIds: [id] });
    else if (how === "one") await call("PATCH", `/api/jobs/${id}`, { status: "cancelled", expectedStatus: status });
    else {
      // Back in the queue by mistake, or on hold there.
      const again = { status: "queued", expectedStatus: status, publishAgain: true };
      assert.equal((await call("PATCH", `/api/jobs/${id}`, again)).status, 200);
      if (how === "held") store.saveJob({ ...store.getJob(id)!, status: "held" });
      if (how === "held") await call("POST", "/api/held-posts/cancel", { jobIds: [id] });
      else await call("PATCH", `/api/jobs/${id}`, { status: "cancelled" });
    }
    assert.equal(store.getJob(id)?.status, "cancelled");
    return id;
  };
  const ids = [
    await stop("published", "published", "one"),
    await stop("scheduled", "scheduled", "one"),
    await stop("scheduled, several", "scheduled", "bulk"),
    await stop("queued again", "published", "queued"),
    await stop("on hold", "published", "held"),
  ];
  adapter.sent.length = 0;

  const slot = { targetDate: at(-1).slice(0, 10), publishAt: at(-1) };
  for (const body of [{ action: "retry" }, { action: "reschedule", ...slot }]) {
    const reply = await call("POST", "/api/jobs/bulk", { ...body, jobIds: ids });
    assert.deepEqual([reply.body.affected, reply.body.maybePublic], [0, 5], body.action);
  }
  // A sign-in puts posts back in the queue that waited for it.
  for (const id of ids) await call("PATCH", `/api/jobs/${id}`, { status: "needs_login", expectedStatus: "cancelled" });
  assert.equal(store.requeueNeedsLoginJobs("studio", "discord"), 0);
  for (const id of ids) {
    // No other change makes Vespera forget it.
    await call("PATCH", `/api/jobs/${id}`, { lastError: null, remoteId: null });
    await call("PATCH", `/api/jobs/${id}`, { status: "draft", lastError: null });
    assert.equal((await call("POST", `/api/jobs/${id}/run`, {})).status, 409);
    assert.equal((await call("PATCH", `/api/jobs/${id}`, { status: "queued" })).status, 409);
  }
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(adapter.sent, []);

  // Once it is deleted on the platform, it can go out again, and the next upload counts from the start.
  store.upsertConnection({ channelId: "studio", platform: "youtube", handle: "@studio", adapter: "webhook" });
  t.mock.method(edge, "deleteYouTubeVideo", async () => ({
    ok: true,
    status: "deleted",
    channelId: "studio",
    platform: "youtube",
    remoteId: "OLDVID12345",
    message: "Deleted.",
  }));
  adapter.respond = () => ({ status: "published", message: "Recorded.", remoteId: "OLDVID12345" });
  const { id } = addPost(store, "video", at(-1), { platform: "youtube" });
  for (const round of [1, 2]) {
    await worker.runDueJobs();
    assert.equal(adapter.sent.length, round);
    store.updateJob(id, { status: "cancelled" });
    assert.equal(store.bulkRetryJobs([id]), 0);
    assert.equal((await worker.deleteRemoteVideo({ jobId: id })).ok, true);
    assert.equal(store.bulkRetryJobs([id]), 1);
  }
});

test("a post that may be public stays marked when someone puts it in the queue and stops it there", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, worker, call } = await serve(t, tempDir(t));
  addChannel(store);
  adapter.respond = () => ({ status: "needs_human_action", message: `${MAYBE_PUBLIC}\nTimeout: sign-in` });
  const { id } = addPost(store, "unsure", at(-1));
  await worker.runDueJobs();
  for (const status of ["cancelled", "draft", "failed", "needs_login"]) {
    const again = { status: "queued", expectedStatus: store.getJob(id)?.status, publishAgain: true };
    assert.equal((await call("PATCH", `/api/jobs/${id}`, again)).status, 200);
    assert.equal(store.getJob(id)?.lastError, undefined);
    assert.equal((await call("PATCH", `/api/jobs/${id}`, { status })).status, 200);
    assert.equal(store.getJob(id)?.lastError, `${MAYBE_PUBLIC}\nTimeout: sign-in`, status);
    assert.equal(store.bulkRetryJobs([id]), 0);
    assert.equal(store.requeueNeedsLoginJobs("studio", "discord"), 0);
    assert.equal(store.requeueSessionBrokenFailedJobs("studio", "discord"), 0);
  }
  // Someone agreed to publish it again, and only the sign-in was missing. So a sign-in lets it go out.
  adapter.respond = () => ({ status: "needs_login", message: "Signed out." });
  await call("POST", `/api/jobs/${id}/run`, { expectedStatus: "needs_login", publishAgain: true });
  assert.equal(store.requeueNeedsLoginJobs("studio", "discord"), 1);
  assert.deepEqual(adapter.sent, ["unsure", "unsure"]);
});

test("the database of an older version brings no post along that could go out twice", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const dir = tempDir(t);
  const old = boot(t, dir);
  addChannel(old.store);
  const add = (title: string, status: PublishJob["status"], lastError?: string, nextRetryAt?: string) => {
    const { id } = addPost(old.store, title, at(-1), { status });
    old.store.updateJob(id, { lastError, nextRetryAt });
    return id;
  };
  add("broke off", "needs_human_action", "Check on the platform whether this post is public before you run it again. Publishing broke off: x");
  add("restart", "needs_human_action", "Server restarted while job was running; verify on platform before retrying.");
  const tried = (jobId: string, outcome: "published" | "failed" | "needs_human_action", message: string) =>
    old.store.recordAttempt({ jobId, adapter: "webhook", startedAt: at(-2), finishedAt: at(-2), outcome, message });
  const retry = "Timeout 30000ms exceeded. (Auto-retry 1/3 scheduled in 5m)";
  tried(add("retry", "queued", retry, at(-1)), "failed", retry);
  tried(add("retry after a sign-in", "queued"), "failed", retry);
  tried(add("retry met a sign-in", "needs_login", "Signed out."), "failed", retry);
  tried(add("no retry left", "failed", "Timeout 30000ms exceeded."), "failed", "Timeout 30000ms exceeded.");
  tried(add("cancelled before the retry", "cancelled"), "failed", retry);
  tried(add("captcha", "needs_human_action", "Complete the captcha."), "needs_human_action", "Complete the captcha.");
  tried(add("cancelled after it was out", "cancelled"), "published", "Recorded.");
  const held = add("on hold", "held", retry);
  tried(held, "failed", retry);
  add("waiting", "queued");
  tried(add("no file", "failed", "Missing video file: a.mp4"), "failed", "Missing video file: a.mp4");
  const asked = add("asked for since", "queued");
  tried(asked, "failed", retry);
  old.store.updateJob(asked, { confirmedAt: at(-1) });
  old.shutDown();
  const db = new DatabaseSync(join(dir, "vespera.sqlite"));
  db.exec("ALTER TABLE jobs DROP COLUMN uploading_since;");
  db.close();

  const { store, adapter, worker, shutDown } = boot(t, dir);
  assert.equal(statusOf(store, "on hold"), "held");
  store.cancelHeldJobs([held]);
  store.requeueNeedsLoginJobs("studio", "discord");
  store.requeueSessionBrokenFailedJobs("studio", "discord");
  store.bulkRetryJobs(store.listJobs().filter(job => job.status !== "queued").map(job => job.id));
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent.sort(), ["asked for since", "no file", "waiting"]);
  const messageOf = (title: string) => store.listJobs().find(job => job.title === title)?.lastError ?? "";
  for (const { title } of store.listJobs()) {
    if (!adapter.sent.includes(title)) assert.ok(messageOf(title).startsWith(`${MAYBE_PUBLIC}\n`), title);
  }
  assert.match(messageOf("retry"), /older version .*Timeout 30000ms exceeded\.$/);
  const before = store.listJobs();
  shutDown();
  assert.deepEqual(boot(t, dir).store.listJobs(), before);
});

test("a replacement goes up once, and not later by itself when it fails", async t => {
  useClock(t);
  const dir = tempDir(t);
  const vespera = boot(t, dir);
  const { store, edge, worker, scheduler } = vespera;
  const { id } = addBrowserPost(vespera, dir, "youtube", "old video", at(0));
  store.updateJob(id, { status: "published", remoteId: "OLDVID12345" });
  const videoPath = join(dir, "new.mp4");
  writeFileSync(videoPath, "new clip");
  let result: ExecutionResult = { status: "failed", message: "Timeout 30000ms exceeded." };
  const upload = t.mock.method(edge, "execute", async () => result);
  const remove = t.mock.method(edge, "deleteYouTubeVideo", async () => ({
    ok: true,
    status: "deleted",
    channelId: "studio",
    platform: "youtube",
    remoteId: "OLDVID12345",
    message: "Deleted.",
  }));
  store.setSetting("auto_scheduler_enabled", "true");
  scheduler.start();

  const failed = await worker.replaceYouTubeVideo({ jobId: id, videoPath });
  assert.deepEqual([failed.ok, failed.status, failed.oldVideoPreserved], [false, "failed", true]);
  await runFor(t, 60);
  assert.equal(upload.mock.callCount(), 1);

  result = { status: "needs_human_action", message: `${MAYBE_PUBLIC}\nTimeout 30000ms exceeded.` };
  const unsure = await worker.replaceYouTubeVideo({ jobId: id, videoPath });
  assert.match(unsure.message, /may be public already.*The old video is still online/);
  assert.equal(remove.mock.callCount(), 0);
  const tooEarly = await worker.replaceYouTubeVideo({ jobId: id, videoPath });
  assert.match(tooEarly.message, new RegExp(`may be public already\\. Check YouTube.*${unsure.newJobId}`));
  assert.equal(upload.mock.callCount(), 2);
  // Someone looked, and it is not there.
  store.deleteJob(unsure.newJobId!);

  // Whoever gets no answer in time and asks again must not get a second copy.
  result = { ...PUBLISHED, remoteId: "NEWVID12345" };
  upload.mock.resetCalls();
  const [first, second] = await Promise.all([
    worker.replaceYouTubeVideo({ jobId: id, videoPath }),
    worker.replaceYouTubeVideo({ jobId: id, videoPath }),
  ]);
  assert.deepEqual([first.ok, second.ok], [true, false]);
  const third = await worker.replaceYouTubeVideo({ jobId: id, videoPath });
  assert.match(third.message, /replaced already, by NEWVID12345\. Replace that one instead/);
  assert.equal(upload.mock.callCount(), 1);

  // YouTube did not show the id of this one, but it is there.
  upload.mock.resetCalls();
  result = PUBLISHED;
  const unnamed = addBrowserPost(vespera, dir, "youtube", "unnamed", at(0));
  store.updateJob(unnamed.id, { status: "published", remoteId: "OLDVID12345" });
  assert.match((await worker.replaceYouTubeVideo({ jobId: unnamed.id, videoPath })).message, /may be public already/);
  assert.match((await worker.replaceYouTubeVideo({ jobId: unnamed.id, videoPath })).message, /replaced already, by the post/);
  assert.equal(upload.mock.callCount(), 1);
  result = { ...PUBLISHED, remoteId: "NEWVID12345" };

  // The same if the old video stays online, whether on purpose or not.
  remove.mock.mockImplementation(async () => ({
    ok: false,
    status: "failed",
    channelId: "studio",
    platform: "youtube",
    remoteId: "OLDVID12345",
    message: "Timeout 30000ms exceeded.",
  }));
  for (const [title, deleteOld, status] of [
    ["kept", false, "replaced"],
    ["not deleted", true, "published_old_delete_failed"],
  ] as const) {
    upload.mock.resetCalls();
    const post = addBrowserPost(vespera, dir, "youtube", title, at(0));
    store.updateJob(post.id, { status: "published", remoteId: "OLDVID12345" });
    const done = await worker.replaceYouTubeVideo({ jobId: post.id, videoPath, deleteOld });
    assert.equal(done.status, status);
    const again = await worker.replaceYouTubeVideo({ jobId: post.id, videoPath, deleteOld });
    assert.match(again.message, /replaced already, by NEWVID12345\. The old one is still online/);
    // Also after someone removed the new post from Vespera only.
    store.deleteJob(done.newJobId!);
    assert.equal((await worker.replaceYouTubeVideo({ jobId: post.id, videoPath, deleteOld })).ok, false);
    assert.equal(upload.mock.callCount(), 1, title);
  }
});

test("a check that misses a file does not bring back a post that is out", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  for (const status of ["published", "scheduled"] as const) {
    const post = addPost(store, status, at(-1), { status, videoPath: "missing.mp4" });
    await worker.runSingleJob(post, { dryRun: true });
    assert.equal(store.getJob(post.id)?.status, status);
  }
  const unsure = addUnsurePost(store, "unsure", { videoPath: "missing.mp4" });
  for (const dryRun of [true, false]) {
    assert.match((await worker.runSingleJob(store.getJob(unsure.id)!, { dryRun })).message, /missing\.mp4/);
    assert.deepEqual([store.getJob(unsure.id)?.status, store.getJob(unsure.id)?.lastError], [unsure.status, unsure.lastError]);
  }
  store.bulkRetryJobs(undefined, { status: "failed" });
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent, []);
});

test("a sign-in check after the last click is noted for the account, not for the post", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  const alerts = collectAlerts(t, store, "session.challenge");
  const post = addPost(store, "sent", at(0));
  adapter.respond = () => ({ status: "needs_human_action", message: `${MAYBE_PUBLIC}\nComplete the captcha.` });
  await worker.runSingleJob(post);
  const account = store.getChannel("studio")?.connections.find(connection => connection.platform === "discord");
  assert.deepEqual([account?.sessionStatus, account?.sessionNote], ["challenge", "Complete the captcha."]);
  assert.deepEqual(alerts.map(alert => alert.message), ["Complete the captcha."]);
});

test("a caller that does not say what it saw cannot publish a post again that is out", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, call } = await serve(t, tempDir(t));
  addChannel(store);
  const wasOut = addPost(store, "cancelled after it was out", at(-1), { status: "cancelled" });
  store.updateJob(wasOut.id, { remoteId: "abc" });
  const posts = [
    addPost(store, "published", at(-1), { status: "published" }),
    addPost(store, "scheduled", at(-1), { status: "scheduled" }),
    addUnsurePost(store, "unsure"),
    store.getJob(wasOut.id)!,
  ];
  for (const { id, title, status } of posts) {
    const path = `/api/jobs/${id}`;
    const run = await call("POST", `${path}/run`, { dryRun: false });
    assert.equal(run.status, 409, title);
    assert.match(String(run.body.error), new RegExp(`^Not started: this post is '${status}'.*expectedStatus`));
    assert.equal((await call("PATCH", path, { status: "queued" })).status, 409, title);
    // The status alone can come from a page that shows an older message next to it.
    const old = await call("POST", `${path}/run`, { expectedStatus: status });
    assert.equal(old.status, 409, title);
    assert.match(String(old.body.error), /publishAgain: true/);
    for (const next of ["queued", "running"]) {
      assert.equal((await call("PATCH", path, { status: next, expectedStatus: status })).status, 409, title);
    }
    // None of this can publish anything.
    assert.equal((await call("POST", `${path}/run`, { dryRun: true })).status, 200, title);
    assert.equal((await call("PATCH", path, { status, title, lastError: null })).status, 200, title);
    assert.equal(store.getJob(id)?.status, status);
  }
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(adapter.sent, []);

  // It also keeps saying why it may be public.
  assert.equal(store.getJob(posts[2].id)?.lastError, posts[2].lastError);
  // Someone looked and found the post on the platform.
  assert.equal((await call("PATCH", `/api/jobs/${posts[2].id}`, { status: "published" })).status, 200);
  // Someone was asked and wants it out again. For a post that was never out, nobody has to say so.
  const known = { status: "queued", expectedStatus: "published", publishAgain: true };
  assert.equal((await call("PATCH", `/api/jobs/${posts[0].id}`, known)).status, 200);
  const draft = addPost(store, "draft", at(-1), { status: "draft" });
  assert.equal((await call("POST", `/api/jobs/${draft.id}/run`, {})).status, 200);
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(adapter.sent, ["draft", "published"]);
});

test("a second upload of a post cannot start before the first one has ended", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, worker, call } = await serve(t, tempDir(t));
  addChannel(store);
  const { id } = addPost(store, "old text", at(0));
  const result: ExecutionResult = { status: "failed", message: "The platform refused it." };
  adapter.respond = async () => {
    adapter.respond = () => PUBLISHED;
    const path = `/api/jobs/${id}`;
    assert.equal((await call("PATCH", path, { status: "cancelled", expectedStatus: "running" })).status, 200);
    const again = { status: "queued", expectedStatus: "cancelled", title: "new text" };
    assert.equal((await call("PATCH", path, again)).status, 200);
    const run = await call("POST", `${path}/run`, { expectedStatus: "queued" });
    assert.equal(run.status, 409);
    assert.match(String(run.body.error), /^Not started: this post is being uploaded right now\./);
    await call("POST", "/api/scheduler", { runNow: true });
    assert.match((await worker.runSingleJob(store.getJob(id)!)).message, /being uploaded right now/);
    return result;
  };
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent, ["old text"]);

  // The first one is over and nothing went out, so the new version can.
  assert.equal((await call("POST", `/api/jobs/${id}/run`, {})).status, 200);
  assert.deepEqual(adapter.sent, ["old text", "new text"]);
});

test("a post does not go on hold during its upload, because a release would publish it again", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  store.checkIn();
  const { id } = addPost(store, "sent", at(0));
  adapter.respond = async () => {
    store.updateJob(id, { status: "queued" });
    // The computer slept for two hours.
    passTime(t, 120);
    store.checkIn();
    assert.equal(statusOf(store, "sent"), "queued");
    return { status: "needs_human_action", message: `${MAYBE_PUBLIC}\nTimeout 30000ms exceeded.` };
  };
  await worker.runSingleJob(store.getJob(id)!);
  assert.equal(statusOf(store, "sent"), "needs_human_action");
});

test("whoever changes a post during its upload hears that the old version may still go out", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, worker, call } = await serve(t, tempDir(t));
  addChannel(store);
  const { id } = addPost(store, "on its way", at(0));
  const waiting = addPost(store, "waiting", at(60));
  const change = (jobId: string, body: object) => call("PATCH", `/api/jobs/${jobId}`, body);
  const cancelAll = () => call("POST", "/api/jobs/bulk", { action: "cancel", jobIds: [id, waiting.id] });
  adapter.respond = async () => {
    for (const body of [{ publishAt: at(120) }, { title: "corrected" }, { status: "cancelled", expectedStatus: "running" }]) {
      const reply = await change(id, body);
      assert.equal(reply.status, 200);
      assert.match(String(reply.body.notice), /already started, so the old version may still go out/);
    }
    assert.equal((await change(waiting.id, { title: "waiting" })).body.notice, undefined);
    const { body } = await cancelAll();
    assert.deepEqual([body.affected, body.uploading], [2, 1]);
    return PUBLISHED;
  };
  await worker.runDueJobs();
  assert.equal(store.getJob(id)?.status, "published");
  assert.equal((await change(id, { title: "corrected" })).body.notice, undefined);
  const { body } = await cancelAll();
  assert.deepEqual([body.affected, body.uploading], [1, 0]);
});

test("a post cannot be deleted during its upload and then added again", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, worker, call } = await serve(t, tempDir(t));
  addChannel(store);
  const { id } = addPost(store, "only once", at(0));
  adapter.respond = async () => {
    adapter.respond = () => PUBLISHED;
    const one = await call("DELETE", `/api/jobs/${id}`);
    assert.equal(one.status, 409);
    assert.match(String(one.body.error), /^Not deleted: this post is being uploaded right now\./);
    const several = await call("POST", "/api/jobs/bulk", { action: "delete", jobIds: [id] });
    assert.deepEqual([several.body.affected, several.body.uploading], [0, 1]);
    assert.equal((await call("DELETE", "/api/channels/studio")).status, 409);
    addPost(store, "only once", at(0));
    await call("POST", "/api/scheduler", { runNow: true });
    return PUBLISHED;
  };
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent, ["only once"]);
  assert.equal((await call("DELETE", `/api/jobs/${id}`)).status, 200);
  assert.equal((await call("DELETE", "/api/channels/studio")).status, 200);
});

test("a typo on the command line does not publish anything", async t => {
  const dir = tempDir(t);
  const { store, shutDown } = boot(t, dir);
  // Nobody listens here, so the attempt would be on record even if the typo was ignored.
  addChannel(store, "http://127.0.0.1:9/webhook");
  const { id } = addPost(store, "due", new Date(Date.now() - 60_000).toISOString());
  shutDown();

  const empty = tempDir(t);
  const [typo, noDatabase] = await Promise.all([cli(dir, "worker", "--dryrun"), cli(empty, "worker", "--dryrun", "--json")]);
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /Unknown option --dryrun\. Nothing was changed\. Usage: vespera worker .*\[--dry-run\]/);
  assert.equal(noDatabase.code, 1);
  assert.match(noDatabase.stdout + noDatabase.stderr, /"error": ?"Unknown option --dryrun/);
  assert.equal(existsSync(join(empty, "vespera.sqlite")), false);
  const after = boot(t, dir);
  assert.deepEqual([after.store.getJob(id)?.status, after.store.listAttempts(id)], ["queued", []]);
});

test("every command refuses what it does not know", async () => {
  const { describeCommands, parseArgs } = await import("../src/cli-args.js");
  const commands = describeCommands().split("\n").map(line => line.split(" ")[1]);
  assert.ok(commands.includes("worker") && commands.includes("delete-video"));
  for (const command of commands) {
    for (const typo of ["--dryrun", "--dry_run", "--Dry-Run", "-dry-run", "-n", "--"]) {
      assert.throws(() => parseArgs([command, typo], {}), /Unknown option .*Nothing was changed/, `${command} ${typo}`);
    }
  }
  const refused: Array<[string[], RegExp]> = [
    [["worker", "dry-run"], /Unexpected 'dry-run'/],
    [["worker", "--limit", "0"], /whole number from 1/],
    [["worker", "--limit", "1.5"], /whole number from 1/],
    [["worker", "--limit", "--dry-run"], /needs a value/],
    [["worker", "--job-id"], /needs a value/],
    [["replace-video", "--visibility", "hidden"], /cannot be 'hidden'/],
    [["publish"], /Unknown command 'publish'/],
  ];
  for (const [line, reason] of refused) assert.throws(() => parseArgs(line, {}), reason, line.join(" "));

  // Without the extra --, npm keeps the option and only leaves a variable with its own spelling behind.
  for (const kept of ["npm_config_dry_run", "npm_config_dryrun", "npm_config_dry_rn", "npm_config_limit"]) {
    assert.throws(() => parseArgs(["worker"], { [kept]: "true" }), /npm run worker -- --/, kept);
  }
  assert.deepEqual(parseArgs(["worker", "--limit", "2", "--dry-run"], { npm_config_cache: "/tmp" }), {
    command: "worker",
    positional: [],
    flags: { limit: "2", "dry-run": true },
  });
});

test("a typo in a request does not publish anything", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const vespera = await serve(t, tempDir(t));
  const { store, adapter, worker, call } = vespera;
  addChannel(store);
  const { id } = addPost(store, "due", at(-1));

  const run = await call("POST", `/api/jobs/${id}/run`, { dryrun: true });
  assert.equal(run.status, 400);
  assert.match(String(run.body.error), /Unknown field 'dryrun'\. Nothing was changed\. Use: dryRun/);
  assert.equal((await call("POST", "/api/scheduler", { runNow: true, dry_run: true })).status, 400);

  for (const args of [{ dry_run: true }, { limit: 0 }, { limit: "all" }]) {
    const reply = await callTool(vespera, "vespera_run_due_jobs", args);
    assert.ok(reply.isError, JSON.stringify(args));
    assert.match(reply.text, /Nothing was (changed|published)/);
  }
  await assert.rejects(worker.runDueJobs({ limit: Number.NaN }), /whole number from 1/);
  const post = { channelId: "studio", platforms: ["discord"], title: "private", targetDate: at(-1).slice(0, 10), publishAt: at(-1) };
  for (const typo of [{ visability: "private" }, { visibility: "hidden" }]) {
    assert.ok((await callTool(vespera, "vespera_schedule_post", { ...post, ...typo })).isError);
  }
  assert.equal(store.listJobs().length, 1);
  assert.deepEqual(adapter.sent, []);
  assert.equal((await callTool(vespera, "vespera_run_due_jobs", { limit: 1 })).isError, false);
  assert.deepEqual(adapter.sent, ["due"]);
});

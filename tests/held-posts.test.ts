import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import type { AdapterExecutionOptions } from "../src/adapters/types.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import { syncRssFeed } from "../src/automations/engine.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore, type EnqueueJobInput } from "../src/db.js";
import { changeHeldPosts, getHeldPosts, wasOffTooLong } from "../src/held-posts.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createSchedulerManager, createVesperaServer } from "../src/server.js";
import type { ChannelConfig, ChannelConnection, ExecutionResult, PublishJob } from "../src/types.js";
import { PublishWorker } from "../src/worker.js";

/** Notes what would have been published. Nothing leaves the process. */
class RecordingAdapter extends WebhookAdapter {
  readonly sent: string[] = [];
  respond: (job: PublishJob) => ExecutionResult | Promise<ExecutionResult> = () => ({
    status: "published",
    message: "Recorded.",
  });

  override async execute(
    job: PublishJob,
    _channel: ChannelConfig,
    _connection: ChannelConnection,
    options: AdapterExecutionOptions = {},
  ): Promise<ExecutionResult> {
    if (options.dryRun) return { status: "queued", dryRun: true, message: "Dry run." };
    this.sent.push(job.title);
    return this.respond(job);
  }
}

const START = Date.parse("2026-06-01T12:00:00.000Z");
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

const cleanups = new WeakMap<TestContext, Array<() => unknown>>();

/** Like t.after, but last in, first out: a database has to be closed before its folder can go. */
function onEnd(t: TestContext, cleanup: () => unknown): void {
  const list = cleanups.get(t) ?? [];
  if (list.length === 0) {
    cleanups.set(t, list);
    t.after(async () => {
      for (const run of list.reverse()) await run();
    });
  }
  list.push(cleanup);
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "vsp-held-"));
  onEnd(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One start of Vespera on the database in `dir`, up to the point where it accepts requests. */
function boot(t: TestContext, dir: string) {
  const store = new VesperaStore(join(dir, "vespera.sqlite"), join(dir, "profiles"));
  const adapter = new RecordingAdapter();
  const edge = new EdgeStudioAdapter(join(dir, "evidence"), id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), adapter);
  const scheduler = createSchedulerManager(store, worker);
  let open = true;
  const shutDown = () => {
    if (!open) return;
    open = false;
    scheduler.stop();
    store.close();
  };
  onEnd(t, shutDown);
  return { store, adapter, edge, worker, scheduler, shutDown };
}

function addChannel(store: VesperaStore, webhookUrl = "https://example.invalid/webhook"): void {
  store.upsertChannel({ id: "studio", name: "Studio" });
  for (const platform of ["discord", "telegram"]) {
    store.upsertConnection({ channelId: "studio", platform, handle: "studio", adapter: "webhook", webhookUrl });
  }
}

function addPost(store: VesperaStore, title: string, publishAt: string, extra: Partial<EnqueueJobInput> = {}): PublishJob {
  return store.enqueueJob({
    idempotencyKey: title,
    channelId: "studio",
    title,
    platform: "discord",
    adapter: "webhook",
    targetDate: publishAt.slice(0, 10),
    publishAt,
    ...extra,
  }).job;
}

const statusOf = (store: VesperaStore, title: string) => store.listJobs().find(job => job.title === title)?.status;
const heldTitles = (store: VesperaStore) => store.listJobs({ status: "held" }).map(job => job.title).sort();

function useClock(t: TestContext, minutes = 0): void {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: START + minutes * 60_000 });
}

/** Lets the clock run while Vespera is on, minute by minute. */
async function runFor(t: TestContext, minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute++) {
    t.mock.timers.tick(60_000);
    for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  }
}

/** Moves the clock while Vespera is off. */
function passTime(t: TestContext, minutes: number): void {
  t.mock.timers.setTime(Date.now() + minutes * 60_000);
}

/** A database with one post that was missed during a two hour break, seen just before the next start. */
function missOnePost(t: TestContext, dir: string): void {
  useClock(t);
  const before = boot(t, dir);
  addChannel(before.store);
  addPost(before.store, "missed", at(60));
  addPost(before.store, "later", at(600));
  before.store.setSetting("auto_scheduler_enabled", "true");
  before.scheduler.start();
  before.shutDown();
  passTime(t, 120);
}

test("posts that come due while Vespera runs go out as usual", async t => {
  useClock(t);
  const { store, adapter, scheduler } = boot(t, tempDir(t));
  addChannel(store);
  addPost(store, "due", at(2));
  store.setSetting("auto_scheduler_enabled", "true");
  scheduler.start();

  await runFor(t, 1);
  assert.deepEqual(adapter.sent, []);
  await runFor(t, 2);
  assert.deepEqual(adapter.sent, ["due"]);
  assert.equal(statusOf(store, "due"), "published");
  assert.equal(scheduler.status().heldCount, 0);
});

test("a short restart holds nothing", async t => {
  useClock(t);
  const dir = tempDir(t);
  const before = boot(t, dir);
  addChannel(before.store);
  addPost(before.store, "due during restart", at(15));
  before.store.setSetting("auto_scheduler_enabled", "true");
  before.scheduler.start();
  await runFor(t, 5);
  before.shutDown();

  passTime(t, 30);
  const after = boot(t, dir);
  after.scheduler.start();
  assert.deepEqual(heldTitles(after.store), []);
  await runFor(t, 1);
  assert.deepEqual(after.adapter.sent, ["due during restart"]);
});

test("a long outage holds what was missed, and later posts go out on time", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);

  const { store, adapter, scheduler } = boot(t, dir);
  scheduler.start();
  assert.deepEqual(heldTitles(store), ["missed"]);
  assert.deepEqual(scheduler.status().lastBreak, { startedAt: at(0), endedAt: at(120) });
  assert.equal(scheduler.status().heldCount, 1);
  assert.equal(scheduler.status().overdueCount, 0);
  const [step] = store.listAttempts(store.listJobs({ status: "held" })[0].id);
  assert.equal(step.outcome, "held");

  await runFor(t, 470);
  assert.deepEqual(adapter.sent, []);
  await runFor(t, 15);
  assert.deepEqual(adapter.sent, ["later"]);
  assert.deepEqual(heldTitles(store), ["missed"]);
});

test("one minute decides between a short restart and a long outage", () => {
  assert.equal(wasOffTooLong(at(0), START + 30 * 60_000, 30), false);
  assert.equal(wasOffTooLong(at(0), START + 31 * 60_000, 30), true);
  // No time, an unreadable time and a time in the future all count as a long break.
  assert.equal(wasOffTooLong(undefined, START, 30), true);
  assert.equal(wasOffTooLong("yesterday", START, 30), true);
  assert.equal(wasOffTooLong(at(31), START, 30), true);
});

test("a restored database publishes nothing a second time", async t => {
  useClock(t);
  const liveDir = tempDir(t);
  const restoredDir = tempDir(t);
  const live = boot(t, liveDir);
  addChannel(live.store);
  addPost(live.store, "first", at(60));
  addPost(live.store, "second", at(90));
  live.store.setSetting("auto_scheduler_enabled", "true");
  live.scheduler.start();
  await runFor(t, 10);
  live.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  cpSync(join(liveDir, "vespera.sqlite"), join(restoredDir, "vespera.sqlite"));
  await runFor(t, 110);
  assert.deepEqual(live.adapter.sent, ["first", "second"]);
  live.shutDown();

  const restored = boot(t, restoredDir);
  assert.equal(statusOf(restored.store, "first"), "queued");
  restored.scheduler.start();
  assert.deepEqual(heldTitles(restored.store), ["first", "second"]);
  assert.deepEqual(restored.scheduler.status().lastBreak, { startedAt: at(10), endedAt: at(120) });
  await runFor(t, 60);
  assert.deepEqual(restored.adapter.sent, []);
});

test("a database from before this feature holds its overdue posts at the first start", async t => {
  useClock(t);
  const dir = tempDir(t);
  const before = boot(t, dir);
  addChannel(before.store);
  addPost(before.store, "overdue", at(-600));
  addPost(before.store, "later", at(10));
  before.store.setSetting("auto_scheduler_enabled", "true");
  before.shutDown();
  const old = new DatabaseSync(join(dir, "vespera.sqlite"));
  old.exec(`
    ALTER TABLE jobs DROP COLUMN held_at;
    ALTER TABLE jobs DROP COLUMN confirmed_at;
    ALTER TABLE rss_feeds DROP COLUMN hold_next_items;
    DELETE FROM app_settings WHERE key = 'last_alive_at';
  `);
  old.close();

  passTime(t, 1);
  const after = boot(t, dir);
  after.scheduler.start();
  assert.deepEqual(heldTitles(after.store), ["overdue"]);
  assert.deepEqual(after.scheduler.status().lastBreak, { startedAt: undefined, endedAt: at(1) });
  await runFor(t, 15);
  assert.deepEqual(after.adapter.sent, ["later"]);
});

test("held posts stay held across restarts", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const first = boot(t, dir);
  first.scheduler.start();
  await runFor(t, 5);
  first.shutDown();

  for (const minutesOff of [1, 20, 500]) {
    passTime(t, minutesOff);
    const next = boot(t, dir);
    next.scheduler.start();
    await runFor(t, 5);
    const [job] = next.store.listJobs({ status: "held" });
    assert.equal(job?.title, "missed", `after ${minutesOff} minutes off`);
    assert.equal((await next.worker.runSingleJob(job)).status, "held");
    assert.ok(!next.adapter.sent.includes("missed"));
    next.shutDown();
  }
});

test("a released post goes out once, the others stay on hold", async t => {
  useClock(t);
  const dir = tempDir(t);
  const before = boot(t, dir);
  addChannel(before.store);
  for (const title of ["one", "two", "three"]) addPost(before.store, title, at(30));
  before.store.setSetting("auto_scheduler_enabled", "true");
  before.scheduler.start();
  before.shutDown();
  passTime(t, 120);

  const { store, adapter, scheduler } = boot(t, dir);
  scheduler.start();
  const [one] = store.listJobs({ status: "held" }).filter(job => job.title === "one");
  const change = changeHeldPosts(store, "release", { jobIds: [one.id, "unknown"] });
  assert.equal(change.count, 1);
  assert.deepEqual(change.skippedIds, ["unknown"]);
  assert.match(change.message, /publishes it within the next few minutes/);
  assert.equal(store.getJob(one.id)?.publishNowIfPastSlot, true);
  await runFor(t, 5);
  assert.deepEqual(adapter.sent, ["one"]);
  assert.deepEqual(heldTitles(store), ["three", "two"]);

  assert.equal(changeHeldPosts(store, "release", { all: true }).count, 2);
  await runFor(t, 5);
  assert.deepEqual([...adapter.sent].sort(), ["one", "three", "two"]);
});

test("a released post that is still waiting is held again after the next long outage", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const first = boot(t, dir);
  first.scheduler.setEnabled(false);
  first.scheduler.start();
  const change = changeHeldPosts(first.store, "release", { all: true });
  assert.match(change.message, /Auto-Post is paused/);
  await runFor(t, 5);
  assert.equal(statusOf(first.store, "missed"), "queued");
  first.shutDown();

  passTime(t, 120);
  const second = boot(t, dir);
  second.scheduler.setEnabled(true);
  second.scheduler.start();
  await runFor(t, 5);
  assert.equal(statusOf(second.store, "missed"), "held");
  assert.deepEqual(second.adapter.sent, []);
});

test("a cancelled post never goes out", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, adapter, scheduler } = boot(t, dir);
  scheduler.start();
  assert.equal(changeHeldPosts(store, "cancel", { all: true }).count, 1);
  assert.equal(statusOf(store, "missed"), "cancelled");
  await runFor(t, 60);
  assert.deepEqual(adapter.sent, []);
  assert.throws(() => changeHeldPosts(store, "release", { jobIds: [store.listJobs()[0].id] }), /None of these posts is on hold/);
});

test("releasing needs either ids or an explicit all", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store } = boot(t, dir);
  for (const selection of [{}, { jobIds: [] }, { all: false }, { all: "true" }, { jobIds: ["x"], all: true }]) {
    assert.throws(() => changeHeldPosts(store, "release", selection), /either their ids or all of them/);
  }
  // Nobody has seen this post yet, so "all" does not include it.
  const change = changeHeldPosts(store, "release", { all: true });
  assert.equal(change.count, 0);
  assert.match(change.message, /1 post went on hold just now/);
  assert.deepEqual(heldTitles(store), ["missed"]);
});

test("every way to run due posts skips held posts", async t => {
  await t.test("scheduler", async t => {
    const dir = tempDir(t);
    missOnePost(t, dir);
    const { store, adapter, scheduler } = boot(t, dir);
    // Without start(), so this run is the first thing that notices the break.
    await scheduler.tick();
    assert.deepEqual(adapter.sent, []);
    assert.deepEqual(heldTitles(store), ["missed"]);
  });

  await t.test("MCP", async t => {
    const dir = tempDir(t);
    missOnePost(t, dir);
    const { store, adapter, worker } = boot(t, dir);
    const reply = (await handleMcpRequest(
      store,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "vespera_run_due_jobs", arguments: {} } },
      worker,
    )) as { result: { content: Array<{ text: string }> } };
    assert.equal(reply.result.content[0].text, "[]");
    assert.match(reply.result.content[1].text, /1 post is on hold/);
    assert.deepEqual(adapter.sent, []);
    assert.deepEqual(heldTitles(store), ["missed"]);
  });

  await t.test("REST", async t => {
    const dir = tempDir(t);
    t.mock.timers.enable({ apis: ["Date"], now: START });
    const before = boot(t, dir);
    addChannel(before.store);
    addPost(before.store, "missed", at(60));
    before.shutDown();
    passTime(t, 120);
    const { store, adapter, scheduler, call } = await serve(t, dir);
    const run = await call("POST", "/api/scheduler", { runNow: true });
    assert.equal(run.status, 200);
    assert.deepEqual(adapter.sent, []);
    assert.deepEqual(heldTitles(store), ["missed"]);
    assert.equal(scheduler.status().enabled, false);
  });

  await t.test("CLI", async t => {
    const dir = tempDir(t);
    const received: string[] = [];
    const receiver = createServer((req, res) => {
      let body = "";
      req.on("data", chunk => (body += chunk));
      req.on("end", () => {
        received.push((JSON.parse(body) as { title: string }).title);
        res.end("ok");
      });
    });
    await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", () => resolve()));
    onEnd(t, () => receiver.close());
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    const { store, shutDown } = boot(t, dir);
    addChannel(store, `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`);
    addPost(store, "missed", hourAgo);
    addPost(store, "asked for after the break", hourAgo);
    const past = new Date(Date.now() - 7_200_000).toISOString();
    store.setSetting("last_alive_at", past);
    store.db.prepare("UPDATE jobs SET created_at = ?").run(past);
    // Proves that the run itself works: this one was put back in the queue after the break.
    store.db
      .prepare("UPDATE jobs SET confirmed_at = ? WHERE title = 'asked for after the break'")
      .run(new Date(Date.now() + 60_000).toISOString());
    shutDown();

    const run = await cli(dir, "worker");
    assert.equal(run.code, 0, run.stderr);
    assert.equal((JSON.parse(run.stdout.slice(run.stdout.indexOf("\n[\n"))) as unknown[]).length, 1);
    assert.match(run.stderr, /1 post is on hold/);
    assert.deepEqual(received, ["asked for after the break"]);
  });
});

test("nothing goes out when Vespera cannot tell what it missed", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, adapter, worker, scheduler } = boot(t, dir);
  t.mock.method(store, "checkIn", () => {
    throw new Error("database is locked");
  });
  scheduler.start();
  await runFor(t, 5);
  await assert.rejects(worker.runDueJobs(), /database is locked/);
  assert.deepEqual(adapter.sent, []);
  assert.match(scheduler.status().lastError ?? "", /database is locked/);
});

test("a hold that fails halfway changes nothing and does not count as a sign of life", t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store } = boot(t, dir);
  const record = t.mock.method(store, "recordAttempt", () => {
    throw new Error("disk full");
  });
  assert.throws(() => store.checkIn(), /disk full/);
  assert.equal(statusOf(store, "missed"), "queued");
  assert.equal(store.getSetting("last_alive_at"), at(0));
  record.mock.restore();
  assert.equal(store.checkIn().length, 1);
});

test("a dry run changes nothing and leaves out what would be held", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, worker } = boot(t, dir);
  assert.deepEqual(await worker.runDueJobs({ dryRun: true }), []);
  assert.equal(statusOf(store, "missed"), "queued");
  assert.equal(store.getSetting("last_alive_at"), at(0));
});

test("paused Auto-Post and a long upload do not look like an outage", async t => {
  useClock(t);
  const { store, adapter, scheduler } = boot(t, tempDir(t));
  addChannel(store);
  addPost(store, "due while paused", at(10));
  scheduler.start();
  await runFor(t, 120);
  assert.deepEqual(adapter.sent, []);

  let finishUpload = () => {};
  adapter.respond = () =>
    new Promise(resolve => {
      finishUpload = () => resolve({ status: "published", message: "Recorded." });
    });
  scheduler.setEnabled(true);
  await runFor(t, 1);
  assert.deepEqual(adapter.sent, ["due while paused"]);
  addPost(store, "due during the upload", at(130));
  await runFor(t, 90);
  finishUpload();
  adapter.respond = () => ({ status: "published", message: "Recorded." });
  await runFor(t, 2);
  assert.deepEqual(adapter.sent, ["due while paused", "due during the upload"]);
  assert.equal(scheduler.status().heldCount, 0);
});

test("a post that was cancelled during an earlier upload does not go out", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  addPost(store, "first", at(-2));
  const second = addPost(store, "second", at(-1));
  adapter.respond = () => {
    store.bulkCancelJobs([second.id]);
    return { status: "published", message: "Recorded." };
  };
  assert.equal((await worker.runDueJobs()).length, 1);
  assert.deepEqual(adapter.sent, ["first"]);
  assert.equal(statusOf(store, "second"), "cancelled");
});

test("a post that signing in puts back in the queue is held too, unless someone asked for it", async t => {
  useClock(t);
  const dir = tempDir(t);
  const before = boot(t, dir);
  addChannel(before.store);
  addPost(before.store, "waiting for login", at(-60), { status: "needs_login" });
  addPost(before.store, "retried by hand", at(-60), { status: "failed" });
  before.store.setSetting("auto_scheduler_enabled", "true");
  before.scheduler.start();
  before.shutDown();
  passTime(t, 120);

  const { store, adapter, scheduler } = boot(t, dir);
  scheduler.start();
  assert.deepEqual(heldTitles(store), []);
  store.saveSessionCheck({
    channelId: "studio",
    platform: "discord",
    status: "signed_in",
    expectedHandle: "studio",
    checkedAt: new Date().toISOString(),
  });
  store.bulkRetryJobs(undefined, { status: "failed" });
  await runFor(t, 3);
  assert.deepEqual(adapter.sent, ["retried by hand"]);
  assert.deepEqual(heldTitles(store), ["waiting for login"]);
});

test("a paused account hides nothing: its overdue posts are held as well", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, adapter, scheduler } = boot(t, dir);
  store.upsertConnection({ channelId: "studio", platform: "discord", handle: "studio", adapter: "webhook", enabled: false });
  scheduler.start();
  assert.deepEqual(heldTitles(store), ["missed"]);
  store.upsertConnection({ channelId: "studio", platform: "discord", handle: "studio", adapter: "webhook", enabled: true });
  await runFor(t, 5);
  assert.deepEqual(adapter.sent, []);
});

test("moving or retrying a held post does not release it", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, adapter, scheduler } = boot(t, dir);
  scheduler.start();
  const [job] = store.listJobs({ status: "held" });
  assert.equal(store.bulkRetryJobs([job.id]), 0);
  assert.equal(store.bulkRescheduleJobs([job.id], "2026-06-01", at(130)), 1);
  await runFor(t, 20);
  assert.equal(store.getJob(job.id)?.status, "held");
  assert.deepEqual(adapter.sent, []);

  store.bulkRescheduleJobs([job.id], "2026-06-01", at(180));
  assert.match(changeHeldPosts(store, "release", { jobIds: [job.id] }).message, /the time has not come/);
  await runFor(t, 30);
  assert.deepEqual(adapter.sent, []);
  await runFor(t, 15);
  assert.deepEqual(adapter.sent, ["missed"]);
});

test("new feed items are held once after a long break", async t => {
  const dir = tempDir(t);
  useClock(t);
  const before = boot(t, dir);
  addChannel(before.store);
  before.store.upsertRssFeed({
    name: "Blog",
    feedUrl: "https://example.invalid/feed.xml",
    channelId: "studio",
    platforms: ["discord"],
    autoPublish: true,
    defaultTime: "10:00",
    enabled: true,
  });
  before.scheduler.start();
  before.shutDown();
  passTime(t, 120);

  const { store, scheduler } = boot(t, dir);
  scheduler.start();
  let feedXml = "";
  let feedStatus = 503;
  t.mock.method(globalThis, "fetch", async () => new Response(feedXml, { status: feedStatus }));
  const sync = () => syncRssFeed(store, store.listRssFeeds()[0]);
  assert.match((await sync()).error ?? "", /503/);

  feedStatus = 200;
  feedXml = "<rss><item><guid>a</guid><title>Item A</title></item></rss>";
  assert.deepEqual(await sync(), { feedId: store.listRssFeeds()[0].id, queued: 0, held: 1, itemsSeen: 1 });
  assert.equal(statusOf(store, "Item A"), "held");

  feedXml = "<rss><item><guid>b</guid><title>Item B</title></item><item><guid>a</guid><title>Item A</title></item></rss>";
  assert.equal((await sync()).queued, 1);
  assert.equal(statusOf(store, "Item B"), "queued");
});

test("releasing a repeating post does not set off the repeats that were missed", async t => {
  const day = 24 * 60;
  useClock(t);
  const dir = tempDir(t);
  const before = boot(t, dir);
  addChannel(before.store);
  addPost(before.store, "weekly", at(day), { payload: { repeatIntervalDays: 7 } });
  before.store.setSetting("auto_scheduler_enabled", "true");
  before.scheduler.start();
  before.shutDown();

  passTime(t, 30 * day);
  const { store, adapter, scheduler } = boot(t, dir);
  scheduler.start();
  changeHeldPosts(store, "release", { all: true });
  await runFor(t, 10);
  assert.deepEqual(adapter.sent, ["weekly"]);
  const [next] = store.listJobs({ status: "queued" });
  assert.equal(Date.parse(next.publishAt), Date.parse(at(36 * day)));
});

test("an alert goes out once for all held posts", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, scheduler } = boot(t, dir);
  addPost(store, "second", at(90));
  store.db.prepare("UPDATE jobs SET created_at = ?").run(at(0));
  store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: ["job.held"], enabled: true });
  const alerts: Array<{ count: number; message: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string }) => {
    alerts.push((JSON.parse(init.body) as { data: { count: number; message: string } }).data);
    return new Response("ok");
  });
  scheduler.start();
  await runFor(t, 10);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].count, 2);
  assert.match(alerts[0].message, /2 posts are on hold.*They did not go out/);
});

test("the limit is a setting", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, scheduler } = boot(t, dir);
  assert.equal(store.getAutomationSettings().holdAfterOfflineMinutes, 30);
  assert.equal(store.updateAutomationSettings({ holdAfterOfflineMinutes: 1 }).holdAfterOfflineMinutes, 5);
  assert.equal(store.updateAutomationSettings({ holdAfterOfflineMinutes: 180 }).holdAfterOfflineMinutes, 180);
  scheduler.start();
  assert.deepEqual(heldTitles(store), []);
});

test("REST lists, releases and cancels held posts and blocks the ways around", async t => {
  const dir = tempDir(t);
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const before = boot(t, dir);
  addChannel(before.store);
  for (const title of ["one", "two", "three"]) addPost(before.store, title, at(60));
  addPost(before.store, "failed", at(60), { status: "failed" });
  addPost(before.store, "draft", at(60), { status: "draft" });
  before.shutDown();
  passTime(t, 120);

  const { store, adapter, call } = await serve(t, dir);
  const list = await call("GET", "/api/held-posts");
  assert.equal(list.body.count, 3);
  assert.equal(list.body.holdAfterOfflineMinutes, 30);
  const ids = new Map((list.body.jobs as PublishJob[]).map(job => [job.title, job.id]));

  assert.equal((await call("POST", `/api/jobs/${ids.get("one")}/run`, {})).status, 409);
  assert.equal((await call("PATCH", `/api/jobs/${ids.get("one")}`, { status: "queued" })).status, 409);
  assert.equal((await call("POST", `/api/jobs/${ids.get("one")}/run`, { dryRun: true })).status, 200);
  assert.equal((await call("PATCH", `/api/jobs/${ids.get("one")}`, { title: "one", publishAt: at(61) })).status, 200);
  await call("POST", "/api/jobs/bulk", { action: "retry", jobIds: [...ids.values()] });
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(heldTitles(store), ["one", "three", "two"]);
  assert.deepEqual(adapter.sent, []);

  assert.equal((await call("POST", "/api/held-posts/release", {})).status, 400);
  assert.equal((await call("POST", "/api/held-posts/release", { jobIds: ["unknown"] })).status, 404);
  const released = await call("POST", "/api/held-posts/release", { jobIds: [ids.get("one")] });
  assert.equal(released.body.count, 1);
  const cancelled = await call("POST", "/api/held-posts/cancel", { jobIds: [ids.get("two")] });
  assert.equal(cancelled.body.count, 1);
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(adapter.sent, ["one"]);
  assert.deepEqual(heldTitles(store), ["three"]);

  // A post that someone queues or runs by hand after the break is not held.
  const [draft] = store.listJobs({ status: "draft" });
  await call("PATCH", `/api/jobs/${draft.id}`, { status: "queued" });
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(adapter.sent, ["one", "draft"]);
  const [failed] = store.listJobs({ status: "failed" });
  assert.equal((await call("PATCH", `/api/jobs/${failed.id}`, { status: "held" })).status, 400);
  adapter.respond = () => ({ status: "failed", message: "Request timed out" });
  await call("POST", `/api/jobs/${failed.id}/run`, {});
  assert.equal(store.getJob(failed.id)?.status, "queued");
  store.checkIn();
  assert.equal(store.getJob(failed.id)?.status, "queued");
});

test("MCP releases only with an explicit confirmation", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, worker } = boot(t, dir);
  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = (await handleMcpRequest(
      store,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      worker,
    )) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    const { text } = reply.result.content[0];
    return { isError: Boolean(reply.result.isError), text, data: reply.result.isError ? {} : JSON.parse(text) };
  };
  const list = await callTool("vespera_list_held_posts");
  assert.equal(list.data.count, 1);
  const jobIds = [list.data.jobs[0].id];

  const refused = await callTool("vespera_release_held_posts", { jobIds });
  assert.ok(refused.isError);
  assert.match(refused.text, /confirm: true/);
  assert.deepEqual(heldTitles(store), ["missed"]);
  assert.equal((await callTool("vespera_release_held_posts", { jobIds, confirm: true })).data.count, 1);
  assert.equal(statusOf(store, "missed"), "queued");
  assert.ok((await callTool("vespera_cancel_held_posts", { jobIds })).isError);
});

test("CLI lists, releases and cancels held posts", async t => {
  const dir = tempDir(t);
  const past = new Date(Date.now() - 7_200_000).toISOString();
  const { store, shutDown } = boot(t, dir);
  addChannel(store);
  for (const title of ["one", "two", "three"]) addPost(store, title, new Date(Date.now() - 3_600_000).toISOString());
  store.setSetting("last_alive_at", past);
  store.db.prepare("UPDATE jobs SET created_at = ?").run(past);
  shutDown();

  const list = await cli(dir, "held", "--json");
  assert.equal(list.code, 0, list.stderr);
  const report = JSON.parse(list.stdout) as { count: number; jobs: PublishJob[] };
  assert.equal(report.count, 3);
  const id = (title: string) => report.jobs.find(job => job.title === title)?.id ?? "";

  const nothing = await cli(dir, "release-held");
  assert.equal(nothing.code, 1);
  assert.match(nothing.stderr, /either their ids or all of them/);
  const release = await cli(dir, "release-held", "--json", id("one"));
  assert.equal((JSON.parse(release.stdout) as { count: number }).count, 1);
  const cancel = await cli(dir, "cancel-held", "--all");
  assert.match(cancel.stdout, /Cancelled 2 posts/);
  assert.match((await cli(dir, "held")).stdout, /No posts are on hold/);

  const after = boot(t, dir);
  assert.deepEqual(after.store.listJobs().map(job => `${job.title} ${job.status}`).sort(), [
    "one queued",
    "three cancelled",
    "two cancelled",
  ]);
});

test("a new database has missed nothing", t => {
  useClock(t);
  const { store } = boot(t, tempDir(t));
  addChannel(store);
  addPost(store, "due right away", at(-5));
  assert.equal(getHeldPosts(store).count, 0);
  assert.equal(store.getLastBreak(), undefined);
});

async function serve(t: TestContext, dir: string) {
  const instance = boot(t, dir);
  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const server = createVesperaServer({
    config,
    store: instance.store,
    edgeAdapter: instance.edge,
    worker: instance.worker,
    scheduler: instance.scheduler,
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  onEnd(t, () => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { ...instance, call };
}

/** Runs the real CLI on the database in `dir`, and never on the one of whoever runs the tests. */
function cli(dir: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const { VESPERA_HOST: _host, VESPERA_PORT: _port, ...env } = process.env;
  return new Promise(resolve => {
    execFile(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...args],
      { cwd: dir, env: { ...env, VESPERA_DATA_DIR: dir, VESPERA_CHANNELS_FILE: join(dir, "channels.json") } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    );
  });
}

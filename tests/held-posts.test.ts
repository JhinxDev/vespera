import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { announceHeldPosts, syncRssFeed } from "../src/automations/engine.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore, type EnqueueJobInput } from "../src/db.js";
import { changeHeldPosts, getHeldPosts, wasOffTooLong } from "../src/held-posts.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createSchedulerManager, createVesperaServer } from "../src/server.js";
import type {
  ChannelConfig,
  ChannelConnection,
  ExecutionResult,
  PublishingManifest,
  PublishJob,
} from "../src/types.js";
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

interface Alert {
  title: string;
  count: number;
  message: string;
}

/** Adds a webhook and returns the alerts it gets. */
function collectAlerts(t: TestContext, store: VesperaStore, event = "job.held"): Alert[] {
  store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: [event], enabled: true });
  const alerts: Alert[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string }) => {
    alerts.push((JSON.parse(init.body) as { data: Alert }).data);
    return new Response("ok");
  });
  return alerts;
}

/** A database with one post that was missed during a two hour break, seen just before the next start. */
function missOnePost(t: TestContext, dir: string): void {
  useClock(t);
  const before = boot(t, dir);
  addChannel(before.store);
  addPost(before.store, "missed", at(60));
  addPost(before.store, "later", at(240));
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

  await runFor(t, 115);
  assert.deepEqual(adapter.sent, []);
  await runFor(t, 10);
  assert.deepEqual(adapter.sent, ["later"]);
  // Someone who adds a post for a time in the past wants it out now. It was not missed.
  addPost(store, "added afterwards", at(100));
  await runFor(t, 2);
  assert.deepEqual(adapter.sent, ["later", "added afterwards"]);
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

test("a leftover -wal file does not make a restored database look alive", async t => {
  useClock(t);
  const liveDir = tempDir(t);
  const restoredDir = tempDir(t);
  const live = boot(t, liveDir);
  addChannel(live.store);
  addPost(live.store, "first", at(60));
  live.store.setSetting("auto_scheduler_enabled", "true");
  live.scheduler.start();
  await runFor(t, 10);
  live.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  cpSync(join(liveDir, "vespera.sqlite"), join(restoredDir, "vespera.sqlite"));
  await runFor(t, 60);
  assert.deepEqual(live.adapter.sent, ["first"]);
  // SQLite empties the file by itself now and then. After that it holds only the newest changes.
  live.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  await runFor(t, 5);
  // The computer crashes, and only the main file is restored.
  cpSync(join(liveDir, "vespera.sqlite-wal"), join(restoredDir, "vespera.sqlite-wal"));
  live.shutDown();

  const restored = boot(t, restoredDir);
  assert.equal(statusOf(restored.store, "first"), "queued");
  restored.scheduler.start();
  assert.deepEqual(heldTitles(restored.store), ["first"]);
  await runFor(t, 10);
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
  for (const event of ["job.needs_human_action", "job.published"]) {
    before.store.upsertWebhook({ name: event, targetUrl: "https://example.invalid/alerts", events: [event], enabled: false });
  }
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
  assert.deepEqual(after.store.listWebhooks().map(hook => hook.events), [
    ["job.needs_human_action", "job.held"],
    ["job.published"],
  ]);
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

test("a post that is released while Vespera is off goes out after a start soon after", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const cliOnly = boot(t, dir);
  assert.equal(getHeldPosts(cliOnly.store).count, 1);
  passTime(t, 20);
  assert.equal(changeHeldPosts(cliOnly.store, "release", { all: true }).count, 1);
  cliOnly.shutDown();

  passTime(t, 25);
  const { store, adapter, scheduler } = boot(t, dir);
  scheduler.start();
  await runFor(t, 2);
  assert.deepEqual(adapter.sent, ["missed"]);
  assert.deepEqual(heldTitles(store), []);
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

test("the answer says what a release or a cancel really does", async t => {
  useClock(t);
  const dir = tempDir(t);
  const before = boot(t, dir);
  addChannel(before.store);
  for (const title of ["one", "two", "three", "four"]) addPost(before.store, title, at(30));
  addPost(before.store, "weekly", at(30), { payload: { repeatIntervalDays: 7 } });
  addPost(before.store, "paused account", at(30), { platform: "telegram" });
  before.store.checkIn();
  before.shutDown();
  passTime(t, 120);

  const { store } = boot(t, dir);
  getHeldPosts(store);
  const change = (action: "release" | "cancel", ...titles: string[]) =>
    changeHeldPosts(store, action, {
      jobIds: titles.map(title => store.listJobs().find(job => job.title === title)?.id ?? title),
    }).message;
  store.upsertConnection({ channelId: "studio", platform: "telegram", handle: "studio", adapter: "webhook", enabled: false });
  // Turning Auto-Post on would not help here, so the answer must not suggest it.
  assert.equal(
    change("release", "paused account"),
    "Released 1 post. Nothing goes out yet: the time has not come, or the account is paused.",
  );
  assert.match(change("release", "one"), /Auto-Post is paused, so nothing goes out/);
  store.setSetting("auto_scheduler_enabled", "true");
  assert.match(change("release", "two", "three"), /publishes them one after another, starting within the next few minutes/);
  assert.equal(change("cancel", "weekly"), "Cancelled 1 post. That also ends the repeats of 1 post.");
  assert.equal(change("cancel", "four", "one"), "Cancelled 1 post. Skipped 1 post that was not on hold.");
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

test("the CLI waits for a moment when the server writes to the database", t => {
  const { store } = boot(t, tempDir(t));
  assert.deepEqual({ ...store.db.prepare("PRAGMA busy_timeout").get() }, { timeout: 5000 });
});

test("a check does not wait for another program that reads the database", t => {
  const dir = tempDir(t);
  const { store } = boot(t, dir);
  addChannel(store);
  store.checkIn();
  const reader = new DatabaseSync(join(dir, "vespera.sqlite"));
  onEnd(t, () => reader.close());
  reader.exec("BEGIN;");
  reader.prepare("SELECT COUNT(*) FROM jobs").get();
  const startedAt = performance.now();
  store.checkIn();
  assert.ok(performance.now() - startedAt < 2000);
  assert.deepEqual({ ...store.db.prepare("PRAGMA busy_timeout").get() }, { timeout: 5000 });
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

test("a long upload in a run without the server does not look like an outage either", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  addPost(store, "long upload", at(-2));
  addPost(store, "next", at(-1));
  let finishUpload = () => {};
  adapter.respond = () =>
    new Promise(resolve => {
      finishUpload = () => resolve({ status: "published", message: "Recorded." });
    });
  const run = worker.runDueJobs();
  await runFor(t, 90);
  adapter.respond = () => ({ status: "published", message: "Recorded." });
  finishUpload();
  assert.equal((await run).length, 2);
  assert.deepEqual(adapter.sent, ["long upload", "next"]);
});

test("the rest of a run goes on hold when the computer sleeps during an upload", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  for (const [index, title] of ["one", "two", "three"].entries()) addPost(store, title, at(index - 10));
  adapter.respond = job => {
    if (job.title === "one") passTime(t, 480);
    return { status: "published", message: "Recorded." };
  };
  assert.equal((await worker.runDueJobs()).length, 1);
  assert.deepEqual(adapter.sent, ["one"]);
  assert.deepEqual(heldTitles(store), ["three", "two"]);
});

test("a post that changes while its file is checked does not go out", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  for (const [status, fileIsFine] of [["cancelled", true], ["held", true], ["cancelled", false]] as const) {
    const title = `${status} ${fileIsFine}`;
    const job = addPost(store, title, at(-1));
    const check = t.mock.method(store, "verifyMediaIntegrity", async () => {
      store.db.prepare("UPDATE jobs SET status = ? WHERE id = ?").run(status, job.id);
      return { ok: fileIsFine, reason: fileIsFine ? undefined : "Missing video file" };
    });
    await worker.runDueJobs();
    check.mock.restore();
    assert.equal(statusOf(store, title), status);
  }
  assert.deepEqual(adapter.sent, []);
});

test("a new time or text that comes while the file is checked counts", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  const moved = addPost(store, "moved", at(-1));
  addPost(store, "with a typo", at(-1));
  const check = t.mock.method(store, "verifyMediaIntegrity", async (job: PublishJob) => {
    passTime(t, 1);
    store.updateJob(job.id, job.id === moved.id ? { publishAt: at(600) } : { title: "corrected" });
    return { ok: true };
  });
  const results = await worker.runDueJobs();
  assert.deepEqual(adapter.sent, []);
  assert.match(results[0].result.message, /someone changed this post/);

  check.mock.restore();
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent, ["corrected"]);
  assert.equal(statusOf(store, "moved"), "queued");
});

test("a post goes on hold when the computer sleeps while its file is checked", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  addPost(store, "large file", at(-1));
  t.mock.method(store, "verifyMediaIntegrity", async () => {
    passTime(t, 480);
    return { ok: true };
  });
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent, []);
  assert.deepEqual(heldTitles(store), ["large file"]);
});

test("a post whose upload breaks off waits for someone to look, and the next one goes out", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  const broken = addPost(store, "breaks off", at(-2));
  addPost(store, "next", at(-1));
  const publish = adapter.respond;
  adapter.respond = job => {
    if (job.id === broken.id) throw new Error("net::ERR_CONNECTION_RESET");
    return publish(job);
  };
  await worker.runDueJobs();
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent, ["breaks off", "next"]);
  const stopped = store.getJob(broken.id)!;
  assert.equal(stopped.status, "needs_human_action");
  assert.match(stopped.lastError ?? "", /^Check on the platform whether this post is public.*ERR_CONNECTION_RESET/);

  adapter.respond = publish;
  assert.equal((await worker.runSingleJob(stopped)).status, "published");
});

test("a dry run that breaks off says so and changes nothing", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  const { id } = addPost(store, "only checked", at(-1));
  const before = store.getJob(id)!;
  adapter.execute = async () => {
    throw new Error("Browser closed");
  };
  await assert.rejects(worker.runSingleJob(before, { dryRun: true }), /Browser closed/);
  assert.deepEqual(store.getJob(id), before);
});

test("a limit does not count posts that just went on hold", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, adapter, worker } = boot(t, dir);
  addPost(store, "wanted now", at(120));
  passTime(t, 1);
  store.bulkRescheduleJobs([store.listJobs().find(job => job.title === "wanted now")!.id], "2026-06-01", at(121));
  await worker.runDueJobs({ limit: 1 });
  assert.deepEqual(adapter.sent, ["wanted now"]);
  assert.deepEqual(heldTitles(store), ["missed"]);
});

test("two runs at the same moment publish a post once", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  const job = addPost(store, "only once", at(-1));
  await Promise.all([worker.runDueJobs(), worker.runDueJobs()]);
  assert.deepEqual(adapter.sent, ["only once"]);

  const publish = adapter.respond;
  adapter.respond = async job => {
    adapter.respond = publish;
    // Someone presses the button a second time while the upload is still running.
    assert.equal((await worker.runSingleJob(store.getJob(job.id)!)).status, "running");
    return publish(job);
  };
  await worker.runSingleJob(store.getJob(job.id)!);
  assert.deepEqual(adapter.sent, ["only once", "only once"]);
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

test("a failed upload does not bring back a post that was cancelled in the meantime", async t => {
  useClock(t);
  const { store, adapter, scheduler } = boot(t, tempDir(t));
  addChannel(store);
  const ends: Record<string, ExecutionResult> = {
    "times out": { status: "failed", message: "Request timed out" },
    "is signed out": { status: "needs_login", message: "Logged out" },
    "is deleted": { status: "failed", message: "Request timed out" },
    "goes out": { status: "published", message: "Recorded." },
  };
  for (const title of Object.keys(ends)) addPost(store, title, at(1));
  adapter.respond = job => {
    if (job.title === "is deleted") store.deleteJob(job.id);
    else store.updateJob(job.id, { status: "cancelled" });
    return ends[job.title];
  };
  store.setSetting("auto_scheduler_enabled", "true");
  scheduler.start();
  await runFor(t, 5);
  // Signing in puts posts back in the queue that wait for it.
  store.saveSessionCheck({
    channelId: "studio",
    platform: "discord",
    status: "signed_in",
    expectedHandle: "studio",
    checkedAt: new Date().toISOString(),
  });
  await runFor(t, 60);
  assert.deepEqual(adapter.sent, Object.keys(ends));
  assert.equal(statusOf(store, "times out"), "cancelled");
  assert.equal(statusOf(store, "is signed out"), "cancelled");
  assert.equal(statusOf(store, "is deleted"), undefined);
  // What is public is public, whatever someone wanted.
  assert.equal(statusOf(store, "goes out"), "published");
  const timedOut = store.listJobs().find(job => job.title === "times out")!;
  assert.deepEqual(store.listAttempts(timedOut.id).map(attempt => attempt.outcome), ["failed"]);
});

test("a post that is saved during its upload does not go out a second time", async t => {
  useClock(t);
  const { store, adapter, scheduler } = boot(t, tempDir(t));
  addChannel(store);
  const ends: Record<string, () => ExecutionResult> = {
    "is not sure": () => ({ status: "needs_human_action", message: "Nobody confirmed it." }),
    "is refused": () => ({ status: "failed", message: "Daily upload limit reached." }),
    "breaks off": () => {
      throw new Error("socket hang up");
    },
  };
  for (const title of Object.keys(ends)) addPost(store, title, at(1));
  adapter.respond = job => {
    // Whoever saves a post can send the status along that it had before the upload.
    store.updateJob(job.id, { status: "queued" });
    return ends[job.title]();
  };
  store.setSetting("auto_scheduler_enabled", "true");
  scheduler.start();
  await runFor(t, 60);
  assert.deepEqual(adapter.sent, Object.keys(ends));
  assert.equal(statusOf(store, "is not sure"), "needs_human_action");
  assert.equal(statusOf(store, "is refused"), "failed");
  assert.equal(statusOf(store, "breaks off"), "needs_human_action");
});

test("a post that is moved and corrected during its upload stays that way unless it went out", async t => {
  useClock(t);
  const { store, adapter, scheduler } = boot(t, tempDir(t));
  addChannel(store);
  const ends: Record<string, ExecutionResult> = {
    "times out": { status: "failed", message: "Timeout 30000ms exceeded." },
    "is logged out": { status: "needs_login", message: "Logged out." },
    "goes out": { status: "published", message: "Recorded." },
  };
  for (const title of Object.keys(ends)) addPost(store, title, at(1), { payload: { postText: "old" } });
  const sent: string[] = [];
  adapter.respond = job => {
    sent.push(`${job.title}, ${job.payload.postText}`);
    if (job.payload.postText === "new") return { status: "published", message: "Recorded." };
    store.updateJob(job.id, { publishAt: at(60), payload: { postText: "new" } });
    return ends[job.title];
  };
  store.setSetting("auto_scheduler_enabled", "true");
  scheduler.start();
  await runFor(t, 30);
  // Signing in again puts posts back in the queue, but not before their time.
  store.saveSessionCheck({
    channelId: "studio",
    platform: "discord",
    status: "signed_in",
    expectedHandle: "studio",
    checkedAt: at(30),
  });
  await runFor(t, 29);
  assert.deepEqual(sent, ["times out, old", "is logged out, old", "goes out, old"]);
  await runFor(t, 3);
  assert.deepEqual(sent.slice(3), ["times out, new", "is logged out, new"]);
  // This one shows what is public, not what someone would have liked to change.
  const out = store.listJobs().find(job => job.title === "goes out");
  assert.equal(out?.payload.postText, "old");
  assert.equal(out?.publishAt, at(1));
});

test("whoever cancels a post during its upload hears that it may be public", async t => {
  useClock(t);
  const { store, adapter, worker } = boot(t, tempDir(t));
  addChannel(store);
  const alerts = collectAlerts(t, store, "job.needs_human_action");
  const unsure = addPost(store, "cancelled, not sure", at(-3));
  addPost(store, "deleted, not sure", at(-2));
  const refused = addPost(store, "cancelled, refused", at(-1));
  adapter.respond = job => {
    if (job.title.startsWith("deleted")) store.deleteJob(job.id);
    else store.updateJob(job.id, { status: "cancelled" });
    return job.id === refused.id
      ? { status: "failed", message: "Daily upload limit reached." }
      : { status: "needs_human_action", message: "Nobody confirmed it." };
  };
  await worker.runDueJobs();
  assert.deepEqual(alerts.map(alert => alert.title), ["cancelled, not sure", "deleted, not sure"]);
  assert.equal(store.getJob(unsure.id)?.status, "cancelled");
  assert.equal(store.getJob(unsure.id)?.lastError, "Nobody confirmed it.");
  // This one is surely not public, so there is nothing to look at.
  assert.equal(store.getJob(refused.id)?.status, "cancelled");
  assert.equal(store.getJob(refused.id)?.lastError, undefined);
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

test("a dry run that finds a missing file keeps the post on hold", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, worker, scheduler } = boot(t, dir);
  scheduler.start();
  const [job] = store.listJobs({ status: "held" });
  store.saveJob({ ...job, videoPath: join(dir, "missing.mp4") });
  assert.equal((await worker.runSingleJob(store.getJob(job.id)!, { dryRun: true })).status, "failed");
  assert.equal(statusOf(store, "missed"), "held");
  assert.match(store.getJob(job.id)?.lastError ?? "", /Missing video file/);
});

test("a clock that was ahead for a while does not put new posts on hold", async t => {
  useClock(t);
  const { store, adapter, scheduler } = boot(t, tempDir(t));
  addChannel(store);
  store.setSetting("last_break_ended_at", at(3 * 24 * 60));
  store.setSetting("auto_scheduler_enabled", "true");
  scheduler.start();
  assert.equal(store.getLastBreak()?.endedAt, at(0));
  addPost(store, "due", at(5));
  await runFor(t, 10);
  assert.deepEqual(adapter.sent, ["due"]);
});

test("an import after a long break holds what was due before it", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, scheduler } = boot(t, dir);
  const alerts = collectAlerts(t, store);
  scheduler.start();
  await runFor(t, 1);
  assert.deepEqual(alerts.map(alert => alert.count), [1]);
  const deliverable = (title: string, publishAt: string): PublishingManifest["deliverables"][number] => ({
    channelId: "studio",
    videoId: title,
    currentVersionId: "v1",
    episode: title,
    title,
    targetDate: publishAt.slice(0, 10),
    publishAtToronto: publishAt,
    files: { videoPath: "", videoSha256: "", videoBytes: 0 },
    platforms: { discord: {} },
  });
  const manifest = {
    deliverables: [
      deliverable("due before", at(90)),
      deliverable("known as public", at(91)),
      deliverable("due later", at(500)),
    ],
  };
  const receipt = { channelId: "studio", videoId: "known as public", platform: "discord", targetDate: at(91).slice(0, 10) };
  const summary = store.importManifest(manifest, [{ ...receipt, status: "published" }]);
  assert.equal(summary.created, 3);
  assert.equal(summary.held, 1);
  assert.deepEqual(heldTitles(store), ["due before", "missed"]);
  assert.equal(statusOf(store, "known as public"), "published");
  assert.equal(statusOf(store, "due later"), "queued");
  await runFor(t, 5);
  assert.deepEqual(alerts.map(alert => alert.count), [1, 2]);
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
  store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: ["job.held"], enabled: true });
  let feedXml = "";
  let feedStatus = 503;
  let alerts = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/feed.xml")) return new Response(feedXml, { status: feedStatus });
    alerts += 1;
    return new Response("ok");
  });
  const sync = () => syncRssFeed(store, store.listRssFeeds()[0]);
  assert.match((await sync()).error ?? "", /503/);
  feedStatus = 200;
  feedXml = "<html><body>Back soon</body></html>";
  assert.equal((await sync()).itemsSeen, 0);

  feedXml = "<rss><item><guid>a</guid><title>Item A</title></item></rss>";
  assert.deepEqual(await sync(), { feedId: store.listRssFeeds()[0].id, queued: 0, held: 1, itemsSeen: 1 });
  assert.equal(statusOf(store, "Item A"), "held");
  assert.equal(alerts, 1);
  // Feed posts do not go out late by themselves. Whoever releases one wants exactly that.
  const [itemA] = store.listJobs({ status: "held" });
  assert.equal(itemA.publishNowIfPastSlot, false);
  changeHeldPosts(store, "release", { jobIds: [itemA.id] });
  assert.equal(store.getJob(itemA.id)?.publishNowIfPastSlot, true);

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

test("an alert goes out once for all held posts, also while Auto-Post is paused", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, scheduler } = boot(t, dir);
  scheduler.setEnabled(false);
  addPost(store, "second", at(90));
  store.db.prepare("UPDATE jobs SET created_at = ?").run(at(0));
  const alerts = collectAlerts(t, store);
  scheduler.start();
  await runFor(t, 10);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].count, 2);
  assert.match(alerts[0].message, /2 posts are on hold.*did not go out by themselves/);
});

test("posts that go on hold while an alert is on its way get their own", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, scheduler } = boot(t, dir);
  store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: ["job.held"], enabled: true });
  const counts: number[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string }) => {
    counts.push((JSON.parse(init.body) as { data: { count: number } }).data.count);
    if (counts.length === 1) {
      addPost(store, "second", at(90), { status: "held" });
      store.requestHeldAlert();
    }
    return new Response("ok");
  });
  scheduler.start();
  await runFor(t, 10);
  assert.deepEqual(counts, [1, 2]);
});

test("an alert that nobody accepted goes out again, also after a restart", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const first = boot(t, dir);
  first.store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: ["job.held"], enabled: true });
  const tries: string[] = [];
  let network: "down" | "broken" | "up" = "down";
  t.mock.method(globalThis, "fetch", async () => {
    tries.push(network);
    if (network === "down") throw new Error("getaddrinfo EAI_AGAIN");
    return new Response("", { status: network === "up" ? 200 : 502 });
  });
  first.scheduler.start();
  await runFor(t, 5);
  assert.deepEqual(tries, ["down", "down", "down"]);
  network = "broken";
  await runFor(t, 5);
  first.shutDown();

  network = "up";
  passTime(t, 15);
  const second = boot(t, dir);
  second.scheduler.start();
  await runFor(t, 60);
  assert.deepEqual(tries, ["down", "down", "down", "broken", "up"]);
});

test("an alert that never arrives stops after a while", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, scheduler } = boot(t, dir);
  store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: ["job.held"], enabled: true });
  const send = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  scheduler.start();
  for (let hour = 0; hour < 48; hour++) {
    await announceHeldPosts(store);
    passTime(t, 60);
  }
  assert.equal(send.mock.callCount(), 10);
});

test("a run without the server sends the alert after its last post", async t => {
  const dir = tempDir(t);
  missOnePost(t, dir);
  const { store, adapter, worker } = boot(t, dir);
  store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: ["job.held"], enabled: true });
  addPost(store, "waiting for login", at(60), { status: "needs_login" });
  store.db.prepare("UPDATE jobs SET created_at = ?").run(at(0));
  const send = t.mock.method(globalThis, "fetch", async () => {
    // A sign-in that finishes right now puts another missed post back in the queue.
    store.saveSessionCheck({
      channelId: "studio",
      platform: "discord",
      status: "signed_in",
      expectedHandle: "studio",
      checkedAt: new Date().toISOString(),
    });
    return new Response("ok");
  });
  assert.deepEqual(await worker.runDueJobs(), []);
  assert.equal(send.mock.callCount(), 1);
  await worker.runDueJobs();
  assert.deepEqual(adapter.sent, []);
  assert.deepEqual(heldTitles(store), ["missed", "waiting for login"]);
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

test("an old page cannot publish or queue a post that went out in the meantime", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, adapter, worker, call } = await serve(t, tempDir(t));
  addChannel(store);
  const { id } = addPost(store, "went out", at(0));
  await worker.runDueJobs();

  const run = await call("POST", `/api/jobs/${id}/run`, { dryRun: false, expectedStatus: "queued" });
  assert.equal(run.status, 409);
  assert.match(String(run.body.error), /this post is 'published' now/);
  assert.equal((await call("PATCH", `/api/jobs/${id}`, { status: "queued", expectedStatus: "failed" })).status, 409);
  assert.equal(statusOf(store, "went out"), "published");
  // A dry run publishes nothing, and a correction of the text changes no status.
  assert.equal((await call("POST", `/api/jobs/${id}/run`, { dryRun: true, expectedStatus: "queued" })).status, 200);
  assert.equal((await call("PATCH", `/api/jobs/${id}`, { title: "went out", expectedStatus: "queued" })).status, 200);
  assert.deepEqual(adapter.sent, ["went out"]);

  // A cancellation always counts, unless the post is out by now.
  const old = { status: "cancelled", expectedStatus: "queued" };
  assert.equal((await call("PATCH", `/api/jobs/${id}`, old)).status, 409);
  assert.equal(statusOf(store, "went out"), "published");
  const started = addPost(store, "started", at(60), { status: "running" });
  assert.equal((await call("PATCH", `/api/jobs/${started.id}`, old)).status, 200);
  assert.equal(statusOf(store, "started"), "cancelled");

  // Whoever sees the right status can still do both.
  const waits = addPost(store, "waits", at(60));
  assert.equal((await call("PATCH", `/api/jobs/${waits.id}`, { status: "draft", expectedStatus: "queued" })).status, 200);
  assert.equal((await call("POST", `/api/jobs/${waits.id}/run`, { dryRun: false, expectedStatus: "draft" })).status, 200);
  assert.deepEqual(adapter.sent, ["went out", "waits"]);
});

test("REST lists, releases and cancels held posts and blocks the ways around", async t => {
  const dir = tempDir(t);
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const before = boot(t, dir);
  addChannel(before.store);
  for (const title of ["one", "two", "three"]) addPost(before.store, title, at(60));
  addPost(before.store, "failed", at(60), { status: "failed" });
  addPost(before.store, "draft", at(60), { status: "draft" });
  addPost(before.store, "moved", at(600));
  addPost(before.store, "moved with others", at(600));
  before.shutDown();
  passTime(t, 120);

  const { store, adapter, call } = await serve(t, dir);
  const list = await call("GET", "/api/held-posts");
  assert.equal(list.body.count, 3);
  assert.equal(list.body.holdAfterOfflineMinutes, 30);
  const ids = new Map((list.body.jobs as PublishJob[]).map(job => [job.title, job.id]));

  assert.equal((await call("POST", `/api/jobs/${ids.get("one")}/run`, {})).status, 409);
  for (const status of ["queued", "running", ["queued"]]) {
    assert.equal((await call("PATCH", `/api/jobs/${ids.get("one")}`, { status })).status, 409);
  }
  assert.equal((await call("POST", `/api/jobs/${ids.get("one")}/run`, { dryRun: true })).status, 200);
  assert.equal((await call("PATCH", `/api/jobs/${ids.get("one")}`, { title: "one", publishAt: at(61) })).status, 200);
  const retry = await call("POST", "/api/jobs/bulk", { action: "retry", jobIds: [...ids.values()] });
  assert.deepEqual([retry.body.affected, retry.body.onHold], [0, 3]);
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(heldTitles(store), ["one", "three", "two"]);
  assert.deepEqual(adapter.sent, []);

  for (const body of [{}, null, { jobIds: "all" }]) {
    assert.equal((await call("POST", "/api/held-posts/release", body)).status, 400);
  }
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
  const [moved, movedWithOthers] = ["moved", "moved with others"].map(title => store.listJobs().find(job => job.title === title)!.id);
  const slot = { targetDate: at(119).slice(0, 10), publishAt: at(119) };
  await call("PATCH", `/api/jobs/${moved}`, slot);
  await call("POST", "/api/jobs/bulk", { action: "reschedule", jobIds: [movedWithOthers], ...slot });
  await call("POST", "/api/scheduler", { runNow: true });
  assert.deepEqual(adapter.sent.splice(2).sort(), ["moved", "moved with others"]);

  // Nobody can put a post on hold by hand, and no request brings back everything that was cancelled.
  const [failed] = store.listJobs({ status: "failed" });
  assert.equal((await call("PATCH", `/api/jobs/${failed.id}`, { status: "held" })).status, 400);
  const byHand = { channelId: "studio", platforms: ["discord"], title: "by hand", status: "held" };
  assert.equal((await call("POST", "/api/jobs", byHand)).status, 400);
  for (const body of [{ action: "retry" }, { action: "retry", jobIds: [] }, { action: "retry", channelId: "studio" }]) {
    assert.equal((await call("POST", "/api/jobs/bulk", body)).status, 400);
  }
  assert.equal(statusOf(store, "two"), "cancelled");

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

  const [nothing, dryRun] = await Promise.all([cli(dir, "release-held"), cli(dir, "release-held", "--all", "--dry-run")]);
  assert.equal(nothing.code, 1);
  assert.match(nothing.stderr, /either their ids or all of them/);
  assert.equal(dryRun.code, 1);
  assert.match(dryRun.stderr, /Unknown option --dry-run. Nothing was changed/);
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

test("only a server that really starts holds the missed posts", async t => {
  const dir = tempDir(t);
  const past = new Date(Date.now() - 7_200_000).toISOString();
  const { store, shutDown } = boot(t, dir);
  addChannel(store);
  addPost(store, "missed", new Date(Date.now() - 3_600_000).toISOString());
  addPost(store, "in another process", past, { status: "running" });
  store.setSetting("last_alive_at", past);
  store.db.prepare("UPDATE jobs SET created_at = ?").run(past);
  shutDown();

  const portInUse = createServer();
  await new Promise<void>(resolve => portInUse.listen(0, "127.0.0.1", () => resolve()));
  const { port } = portInUse.address() as AddressInfo;
  const failedStart = startCli(dir, ["serve"], { VESPERA_PORT: String(port) });
  onEnd(t, () => failedStart.kill());
  assert.notEqual(await new Promise(resolve => failedStart.once("exit", resolve)), 0);
  await new Promise(resolve => portInUse.close(resolve));
  const untouched = boot(t, dir);
  assert.equal(untouched.store.getSetting("last_alive_at"), past);
  assert.equal(statusOf(untouched.store, "in another process"), "running");
  untouched.shutDown();

  const server = startCli(dir, ["serve"], { VESPERA_PORT: String(port) });
  onEnd(t, () => server.kill());
  let output = "";
  await new Promise<void>((resolve, reject) => {
    server.once("exit", code => reject(new Error(`Vespera stopped with code ${code}: ${output}`)));
    for (const stream of [server.stdout, server.stderr]) {
      stream.on("data", chunk => {
        output += chunk;
        if (/Scheduler: .*\n/.test(output)) resolve();
      });
    }
  });
  assert.match(output, /Scheduler: PAUSED \(0 due, 0 overdue, 1 on hold\)/);
  server.removeAllListeners("exit");
  const stopped = new Promise(resolve => server.once("exit", resolve));
  server.kill();
  await stopped;
  const after = boot(t, dir);
  assert.deepEqual(heldTitles(after.store), ["missed"]);
  assert.equal(statusOf(after.store, "in another process"), "needs_human_action");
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

/** Starts the real CLI on the database in `dir`, and never on the one of whoever runs the tests. */
function startCli(dir: string, args: string[], extraEnv: Record<string, string> = {}) {
  const { VESPERA_HOST: _host, VESPERA_PORT: _port, ...env } = process.env;
  return spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...args],
    { cwd: dir, env: { ...env, VESPERA_DATA_DIR: dir, VESPERA_CHANNELS_FILE: join(dir, "channels.json"), ...extraEnv } },
  );
}

/** Runs one CLI command to its end. */
async function cli(dir: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = startCli(dir, args);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => (stdout += chunk));
  child.stderr.on("data", chunk => (stderr += chunk));
  const code = await new Promise<number | null>(resolve => child.once("close", resolve));
  return { code: code ?? 1, stdout, stderr };
}

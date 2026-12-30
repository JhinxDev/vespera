import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { createSchedulerManager } from "../src/server.js";
import { addChannel, addPost, at, boot, serve, START, tempDir } from "./helpers.js";

const pause = (ms: number) => new Promise(resolve => setImmediate(() => setTimeout(resolve, ms)));
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await pause(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("every background step reports its own failure and clears it again", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, edge, scheduler } = await serve(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  const add = (platform: string) =>
    store.upsertConnection({ channelId: "studio", platform, handle: "studio", adapter: "webhook" });
  const x = add("x");
  store.upsertRssFeed({
    name: "News",
    feedUrl: "https://example.invalid/feed",
    channelId: "studio",
    platforms: ["x"],
    autoPublish: false,
    defaultTime: "10:00",
    enabled: true,
  });
  store.updateAutomationSettings({
    rssAutoSyncEnabled: false,
    rssAutoSyncMinutes: 15,
    sessionWatchdogEnabled: true,
    sessionWatchdogHours: 1,
    analyticsAutoSyncEnabled: false,
    analyticsAutoSyncHours: 1,
    commentsAutoSyncEnabled: false,
    commentsAutoSyncMinutes: 15,
  });

  // Nothing here may open a browser or reach the network.
  const launches = t.mock.method(chromium, "launchPersistentContext", async () => {
    throw new Error("no browser in tests");
  });
  let broken = true;
  t.mock.method(globalThis, "fetch", async () => new Response("<rss></rss>", { status: broken ? 500 : 200 }));
  t.mock.method(store, "getOAuthToken", () => {
    if (broken) throw new Error("token store broke\nsecond line");
    return undefined;
  });
  t.mock.method(edge, "checkSessions", async () => {
    throw new Error("no browser here");
  });
  const settings = () => store.getAutomationSettings();
  const tickAt = async (minutes: number, done: () => boolean) => {
    t.mock.timers.setTime(START + minutes * 60_000);
    await scheduler.tick();
    await until(done, `the run at minute ${minutes}`);
    await pause(10);
  };

  await tickAt(5, () => Boolean(settings().sessionWatchdogLastError));
  assert.match(settings().sessionWatchdogLastError!, /no browser here/);

  // From here on only an account that the collectors read without a browser.
  store.updateConnectionFields("studio", x.id, { enabled: false });
  add("instagram");
  const db = (store as unknown as { db: DatabaseSync }).db;
  db.prepare("UPDATE channel_connections SET session_status = 'challenge' WHERE platform = 'instagram'").run();
  store.updateAutomationSettings({
    rssAutoSyncEnabled: true,
    analyticsAutoSyncEnabled: true,
    commentsAutoSyncEnabled: true,
  });
  await tickAt(6, () => Boolean(settings().commentsAutoSyncLastError));
  assert.match(settings().rssAutoSyncLastError!, /News: RSS fetch failed: HTTP 500/);
  assert.match(settings().analyticsAutoSyncLastError!, /token store broke/);
  assert.equal(settings().commentsAutoSyncLastError, "token store broke");
  const attempted = settings().commentsAutoSyncLastAt;
  assert.equal(attempted, new Date().toISOString());

  // A failed step waits its usual pause, it does not run again the next minute.
  await tickAt(7, () => true);
  assert.equal(settings().commentsAutoSyncLastAt, attempted);

  broken = false;
  await tickAt(90, () => !settings().commentsAutoSyncLastError && !settings().sessionWatchdogLastError);
  assert.deepEqual(
    [settings().rssAutoSyncLastError, settings().analyticsAutoSyncLastError],
    [undefined, undefined],
  );
  assert.equal(launches.mock.callCount(), 0);
});

test("a step that hangs is given up on after 45 minutes and cannot undo the newer run", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, scheduler } = await serve(t, tempDir(t));
  addChannel(store);
  store.upsertRssFeed({
    name: "News",
    feedUrl: "https://example.invalid/feed",
    channelId: "studio",
    platforms: ["discord"],
    autoPublish: false,
    defaultTime: "10:00",
    enabled: true,
  });
  store.updateAutomationSettings({
    rssAutoSyncEnabled: true,
    rssAutoSyncMinutes: 60,
    sessionWatchdogEnabled: false,
    analyticsAutoSyncEnabled: false,
    commentsAutoSyncEnabled: false,
  });
  const waiting: Array<(response: Response) => void> = [];
  t.mock.method(globalThis, "fetch", () => new Promise<Response>(resolve => waiting.push(resolve)));
  const tickAt = async (minutes: number) => {
    t.mock.timers.setTime(START + minutes * 60_000);
    await scheduler.tick();
    await pause(10);
  };

  await tickAt(5);
  assert.equal(waiting.length, 1);
  await tickAt(40);
  assert.equal(waiting.length, 1);
  await tickAt(51);
  assert.equal(store.getAutomationSettings().rssAutoSyncLastError, "Did not finish within 45 minutes.");
  waiting[0](new Response("<rss></rss>"));
  await pause(30);
  assert.equal(store.getAutomationSettings().rssAutoSyncLastError, "Did not finish within 45 minutes.");
});

test("an abandoned run that ends late leaves the newer one marked as running", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, worker } = boot(t, tempDir(t));
  const runs: Array<() => void> = [];
  const scheduler = createSchedulerManager(store, worker, {
    onIdleMaintenance: () => new Promise<void>(resolve => runs.push(resolve)),
  });
  const tickAt = async (minutes: number) => {
    t.mock.timers.setTime(START + minutes * 60_000);
    await scheduler.tick();
    await pause(5);
    return runs.length;
  };

  assert.equal(await tickAt(1), 0);
  assert.equal(await tickAt(3), 1);
  assert.equal(await tickAt(47), 1);
  assert.equal(await tickAt(49), 2);
  runs[0]();
  await pause(5);
  assert.equal(await tickAt(50), 2);
  runs[1]();
  await pause(5);
  assert.equal(await tickAt(51), 3);
});

test("the direct queries agree with reading every post", t => {
  const { store } = boot(t, tempDir(t));
  addChannel(store);
  store.upsertChannel({ id: "second", name: "Second" });
  store.upsertConnection({ channelId: "second", platform: "discord", handle: "b-second", adapter: "webhook" });
  store.upsertConnection({ channelId: "second", platform: "discord", handle: "a-first", adapter: "webhook", enabled: false });
  store.upsertConnection({ channelId: "second", platform: "telegram", handle: "t", adapter: "webhook" });

  const statuses = ["queued", "queued", "queued", "held", "draft", "published", "failed"] as const;
  const times = [at(-600), at(-5), at(-0.5), at(1), at(900), "2026-06-01T06:00:00", "not a time"];
  const db = (store as unknown as { db: DatabaseSync }).db;
  for (let n = 0; n < 147; n++) {
    const job = addPost(store, `p${n}`, times[n % times.length], {
      status: statuses[Math.floor(n / 7) % statuses.length],
      channelId: n % 3 === 0 ? "second" : "studio",
      platform: n % 4 === 0 ? "telegram" : n % 11 === 0 ? "gone" : "discord",
    });
    if (n % 13 === 0) db.prepare("UPDATE jobs SET uploading_since = ? WHERE id = ?").run(at(0), job.id);
    if (n % 5 === 0) db.prepare("UPDATE jobs SET next_retry_at = ? WHERE id = ?").run(n % 2 ? at(500) : at(-500), job.id);
  }

  const now = at(0);
  const nowMs = Date.parse(now);
  const on = (job: { channelId: string; platform: string }) =>
    Boolean(store.listChannels().find(c => c.id === job.channelId)?.connections.find(c => c.platform === job.platform)?.enabled);
  const runnable = (filter: { channelId?: string; platform?: string } = {}) =>
    store
      .listJobs({ ...filter, status: "queued" })
      .filter(
        job =>
          !job.uploadingSince &&
          on(job) &&
          !(job.nextRetryAt && Date.parse(job.nextRetryAt) > nowMs) &&
          Date.parse(job.publishAt) <= nowMs,
      );
  const ids = (jobs: Array<{ id: string }>) => jobs.map(job => job.id);
  assert.ok(runnable().length > 5);
  for (const filter of [{}, { channelId: "second" }, { platform: "telegram" }]) {
    assert.deepEqual(store.listRunnableJobs(now, filter), runnable(filter));
  }
  const one = runnable()[0];
  assert.deepEqual(ids(store.listRunnableJobs(now, { jobId: one.id })), [one.id]);
  assert.equal(store.countDueQueuedJobs(now), runnable().length);
  assert.equal(store.countOverdueQueuedJobs(now), runnable().filter(job => Date.parse(job.publishAt) < nowMs - 60_000).length);
  assert.equal(
    store.countPausedJobs(),
    store.listJobs().filter(job => (job.status === "queued" || job.status === "held") && !on(job)).length,
  );

  store.setSetting("last_alive_at", at(-300));
  const missed = store
    .listJobs({ status: "queued" })
    .filter(job => !job.uploadingSince && Date.parse(job.confirmedAt ?? job.createdAt) < nowMs && Date.parse(job.publishAt) <= nowMs);
  assert.deepEqual(store.findMissedJobs(now).jobs, missed);

  const summary = store.statusSummary();
  const jobs = store.listJobs();
  assert.equal(summary.totalJobs, jobs.length);
  for (const [status, count] of Object.entries(summary.jobsByStatus)) {
    assert.equal(count, jobs.filter(job => job.status === status).length, status);
  }
  const connections = store.listChannels().flatMap(c => c.connections.filter(x => x.enabled));
  assert.deepEqual(
    [summary.channels, summary.connections, summary.signedInConnections],
    [2, connections.length, connections.filter(c => c.sessionStatus === "signed_in").length],
  );
  for (const channel of store.listChannels()) assert.deepEqual(store.getChannel(channel.id), channel);
  assert.equal(store.getChannel("nobody"), undefined);
});

test("no sync starts shortly before a post is due, but it is never put off for long", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, scheduler } = boot(t, tempDir(t));
  addChannel(store);
  addPost(store, "soon", at(200));
  let runs = 0;
  let mayGoOn = () => true;
  scheduler.setIdleMaintenance(async (_isCurrent, go) => {
    runs++;
    mayGoOn = go;
  });
  const tickAt = async (minutes: number) => {
    t.mock.timers.setTime(START + minutes * 60_000);
    await scheduler.tick();
    await pause(5);
  };
  store.setSetting("auto_scheduler_enabled", "true");
  await tickAt(150);
  assert.deepEqual([runs, mayGoOn()], [1, true]);
  await tickAt(175);
  assert.equal(runs, 1);
  // A run that is still going starts no further step now.
  assert.equal(mayGoOn(), false);
  // Nothing goes out by itself while Auto-Post is off.
  store.setSetting("auto_scheduler_enabled", "false");
  await tickAt(176);
  assert.equal(runs, 2);
  // Posts all day long: after three hours it runs all the same.
  store.setSetting("auto_scheduler_enabled", "true");
  for (const minutes of [380, 390]) addPost(store, `later ${minutes}`, at(minutes));
  store.updateJob(store.listJobs().find(job => job.title === "soon")!.id, { status: "cancelled" });
  await tickAt(355);
  assert.equal(runs, 2);
  await tickAt(357);
  assert.equal(runs, 3);
});

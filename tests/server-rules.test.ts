import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { newSlot, zonedIso } from "../src/http/post-rules.js";
import { handleMcpRequest } from "../src/mcp.js";
import { addChannel, addPost, at, cli, serve, tempDir } from "./helpers.js";
import type { VesperaStore } from "../src/db.js";
import type { PublishWorker } from "../src/worker.js";

const NOTHING = "Nothing was changed.";

async function mcp(store: VesperaStore, name: string, args: object, worker?: PublishWorker) {
  const reply = (await handleMcpRequest(
    store,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    worker,
  )) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  const texts = reply.result.content.map(item => item.text);
  return { failed: Boolean(reply.result.isError), text: texts[0], texts };
}

function zoneChannel(store: VesperaStore, timezone = "America/Toronto"): void {
  addChannel(store);
  store.updateChannelFields("studio", { timezone, defaultPostTime: "10:00" });
}

test("a day and a time stay what they are across clock changes", () => {
  const zone = "America/Toronto";
  assert.equal(zonedIso("2026-03-07", "10:00", zone), "2026-03-07T10:00:00-05:00");
  assert.equal(zonedIso("2026-03-09", "10:00:30", zone), "2026-03-09T10:00:30-04:00");
  // 02:30 does not exist on 8 March, 01:30 happens twice on 1 November.
  assert.equal(zonedIso("2026-03-08", "02:30", zone), "2026-03-08T03:30:00-04:00");
  assert.equal(zonedIso("2026-11-01", "01:30", zone), "2026-11-01T01:30:00-04:00");
  assert.equal(zonedIso("2026-11-02", "01:30", zone), "2026-11-02T01:30:00-05:00");
  assert.equal(zonedIso("2026-06-01", "09:00", "Asia/Kolkata"), "2026-06-01T09:00:00+05:30");
  assert.equal(zonedIso("2026-06-01", "09:00", "Not/AZone"), "2026-06-01T09:00:00+00:00");

  const channel = { timezone: "Asia/Tokyo", defaultPostTime: "nonsense" };
  assert.deepEqual(newSlot({ publishAt: "2026-06-01T20:00:00Z" }, channel), {
    targetDate: "2026-06-02",
    publishAt: "2026-06-01T20:00:00Z",
  });
  assert.equal(newSlot({ targetDate: "2026-06-01" }, channel).publishAt, "2026-06-01T10:00:00+09:00");
  for (const bad of ["2026-06-01", "2026-02-30T10:00:00Z", "tomorrow", "2026-06-01T25:00", 5]) {
    assert.throws(() => newSlot({ publishAt: bad }, channel), /publishAt must be/, String(bad));
  }
  assert.throws(() => newSlot({ targetDate: "2026-02-30" }, channel), /targetDate must be/);
});

test("REST keeps targetDate and publishAt in step", async t => {
  const { store, call } = await serve(t, tempDir(t));
  zoneChannel(store);
  const create = (extra: object) =>
    call("POST", "/api/jobs", { channelId: "studio", platforms: ["discord"], title: "dates", ...extra });
  const made = async (extra: object) => {
    const reply = await create(extra);
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    const [job] = reply.body.jobs as Array<{ id: string; targetDate: string; publishAt: string }>;
    return job;
  };

  // 02:00 UTC is still the evening before in Toronto.
  assert.equal((await made({ publishAt: "2027-01-10T02:00:00Z" })).targetDate, "2027-01-09");
  assert.equal((await made({ targetDate: "2027-01-12" })).publishAt, "2027-01-12T10:00:00-05:00");
  const job = await made({ targetDate: "2027-03-13", publishAt: "2027-03-13T18:45:00-05:00" });
  const count = store.listJobs().length;
  for (const extra of [
    { publishAt: "soon" },
    { publishAt: "2027-02-30T10:00:00Z" },
    { targetDate: "2027-13-01" },
    { targetDate: "2027-01-05", publishAt: "2027-01-07T10:00:00-05:00" },
  ]) {
    const reply = await create(extra);
    assert.equal(reply.status, 400, JSON.stringify(extra));
    assert.match(String(reply.body.error), new RegExp(NOTHING));
  }
  assert.equal(store.listJobs().length, count);
  assert.equal((await call("POST", "/api/jobs", { channelId: "none", platforms: ["discord"], title: "x" })).status, 404);

  const patch = (body: object) => call("PATCH", `/api/jobs/${job.id}`, body);
  const slot = () => {
    const current = store.getJob(job.id)!;
    return [current.targetDate, current.publishAt];
  };
  const before = slot();
  for (const body of [
    { publishAt: "later", title: "changed" },
    { targetDate: "2027-02-30", title: "changed" },
    { targetDate: "2027-04-01", publishAt: "2027-04-02T10:00:00-04:00", title: "changed" },
  ]) {
    assert.equal((await patch(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(store.getJob(job.id)?.title, "dates");
  assert.deepEqual(slot(), before);

  // Only the day moves: the time of day stays, with the offset of the new day.
  assert.equal((await patch({ targetDate: "2027-03-20", publishAt: before[1] })).status, 200);
  assert.deepEqual(slot(), ["2027-03-20", "2027-03-20T18:45:00-04:00"]);
  assert.equal((await patch({ publishAt: "2027-04-05T01:00:00Z", targetDate: "2027-03-20" })).status, 200);
  assert.deepEqual(slot(), ["2027-04-04", "2027-04-05T01:00:00Z"]);
  // The web app sends both with every save. Unchanged ones move nothing.
  assert.equal((await patch({ title: "new", targetDate: "2027-04-04", publishAt: "2027-04-05T01:00:00Z" })).status, 200);
  assert.deepEqual(slot(), ["2027-04-04", "2027-04-05T01:00:00Z"]);

  const bulk = (body: object) => call("POST", "/api/jobs/bulk", { action: "reschedule", jobIds: [job.id], ...body });
  for (const body of [
    { targetDate: "2027-05-01", publishAt: "nonsense" },
    { targetDate: "2027-05-01", publishAt: "2027-05-03T10:00:00-04:00" },
    { targetDate: "2027-05-01" },
  ]) {
    assert.equal((await bulk(body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(slot(), ["2027-04-04", "2027-04-05T01:00:00Z"]);
  assert.equal((await bulk({ targetDate: "2027-05-01", publishAt: "2027-05-01T10:00:00-04:00" })).status, 200);
  assert.deepEqual(slot(), ["2027-05-01", "2027-05-01T10:00:00-04:00"]);
});

test("MCP schedules with the same rules", async t => {
  const { store } = await serve(t, tempDir(t));
  zoneChannel(store);
  const base = { channelId: "studio", platforms: ["discord"], title: "from an agent" };

  for (const args of [
    { ...base },
    { ...base, publishAt: "never" },
    { ...base, targetDate: "2027-01-05", publishAt: "2027-01-07T10:00:00-05:00" },
    { ...base, channelId: "none", targetDate: "2027-01-05" },
    { ...base, platforms: [], targetDate: "2027-01-05" },
    { ...base, platforms: ["discord", "youtube"], targetDate: "2027-01-05" },
    { ...base, targetDate: "2027-01-05", coverPath: "cover.txt" },
  ]) {
    const reply = await mcp(store, "vespera_schedule_post", args);
    assert.ok(reply.failed, JSON.stringify(args));
    assert.match(reply.text, new RegExp(NOTHING.slice(0, -1)));
  }
  assert.equal(store.listJobs().length, 0);

  const made = await mcp(store, "vespera_schedule_post", { ...base, targetDate: "2027-01-05" });
  assert.equal(made.failed, false, made.text);
  const [job] = store.listJobs();
  assert.deepEqual([job.targetDate, job.publishAt], ["2027-01-05", "2027-01-05T10:00:00-05:00"]);
});

test("YouTube, TikTok and Instagram need a video unless the post is a draft", async t => {
  const { store, call } = await serve(t, tempDir(t));
  addChannel(store);
  const create = (platform: string, extra: object = {}) =>
    call("POST", "/api/jobs", { channelId: "studio", platforms: [platform], title: `${platform} ${JSON.stringify(extra)}`, ...extra });

  for (const platform of ["youtube", "tiktok", "instagram"]) {
    for (const extra of [{}, { status: "scheduled" }, { videoPath: "" }]) {
      const reply = await create(platform, extra);
      assert.equal(reply.status, 400, platform);
      assert.match(String(reply.body.error), /needs a videoPath/);
    }
    assert.equal((await create(platform, { status: "draft" })).status, 201);
    assert.equal((await create(platform, { videoPath: "clip.mp4" })).status, 201);
  }
  for (const platform of ["x", "facebook", "reddit", "threads"]) assert.equal((await create(platform)).status, 201);

  const draft = store.listJobs({ status: "draft" }).find(job => job.platform === "youtube")!;
  for (const status of ["queued", "scheduled"]) {
    assert.equal((await call("PATCH", `/api/jobs/${draft.id}`, { status })).status, 400, status);
  }
  assert.equal(store.getJob(draft.id)?.status, "draft");
  assert.equal((await call("PATCH", `/api/jobs/${draft.id}`, { title: "still a draft" })).status, 200);
});

test("an empty value clears category, language and subreddit", async t => {
  const { store, call } = await serve(t, tempDir(t));
  addChannel(store);
  const job = addPost(store, "clear", at(0), {
    status: "draft",
    payload: { title: "clear", category: "Gaming", videoLanguage: "English", subreddit: "r/x", caption: "keep" },
  });
  assert.equal((await call("PATCH", `/api/jobs/${job.id}`, { payload: { category: "Music" } })).status, 200);
  assert.equal(store.getJob(job.id)?.payload.subreddit, "r/x");
  const reply = await call("PATCH", `/api/jobs/${job.id}`, { payload: { category: "", videoLanguage: "", subreddit: "" } });
  assert.equal(reply.status, 200);
  const payload = store.getJob(job.id)!.payload;
  for (const key of ["category", "videoLanguage", "subreddit"]) assert.ok(!(key in payload), key);
  assert.equal(payload.caption, "keep");
});

test("hashtags sent as text are saved as a list", async t => {
  const { store, call } = await serve(t, tempDir(t));
  addChannel(store);
  const job = addPost(store, "tags", at(0), { status: "draft" });
  assert.equal((await call("PATCH", `/api/jobs/${job.id}`, { payload: { hashtags: "#one #two, #three" } })).status, 200);
  assert.deepEqual(store.getJob(job.id)!.payload.hashtags, ["#one", "#two", "#three"]);
  assert.equal((await call("PATCH", `/api/jobs/${job.id}`, { payload: { hashtags: ["#four"] } })).status, 200);
  assert.deepEqual(store.getJob(job.id)!.payload.hashtags, ["#four"]);
  assert.equal((await call("POST", "/api/jobs", { channelId: "studio", platforms: ["x"], title: "new", hashtags: "#five #six" })).status, 201);
  assert.deepEqual(store.listJobs().find(item => item.title === "new")!.payload.hashtags, ["#five", "#six"]);
});

test("a post that never went out goes back to draft, and out again only with publishAgain", async t => {
  const { store, adapter, scheduler, call } = await serve(t, tempDir(t));
  addChannel(store);
  const post = (title: string) => addPost(store, title, at(0), { publishNowIfPastSlot: true });
  const rest = post("by rest");
  const agent = post("by agent");
  const queued = post("still queued");
  for (const job of [rest, agent]) store.updateJob(job.id, { status: "published", remoteUrl: "https://example.invalid/p" });
  const patch = (body: object) => call("PATCH", `/api/jobs/${rest.id}`, body);

  assert.equal((await patch({ status: "draft", expectedStatus: "scheduled" })).status, 409);
  const reply = await patch({ status: "draft", expectedStatus: "published", note: "TikTok never got it." });
  assert.equal(reply.status, 200);
  const marked = store.getJob(rest.id)!;
  assert.deepEqual([marked.status, marked.executedAt, marked.remoteUrl], ["draft", undefined, "https://example.invalid/p"]);
  assert.match(String(marked.lastError), /publish/i);
  assert.match(store.listAttempts(rest.id).at(-1)!.message, /from 'published' to 'draft' by hand\. Note: TikTok never got it\./);

  const tool = (args: object) => mcp(store, "vespera_mark_not_published", args);
  assert.ok((await tool({ jobId: agent.id })).failed);
  assert.ok((await tool({ jobId: agent.id, expectedStatus: "scheduled" })).failed);
  assert.ok((await tool({ jobId: queued.id, expectedStatus: "published" })).failed);
  assert.ok((await tool({ jobId: "none", expectedStatus: "published" })).failed);
  assert.equal(store.getJob(queued.id)?.status, "queued");
  const done = await tool({ jobId: agent.id, expectedStatus: "published", note: "Checked the profile." });
  assert.equal(done.failed, false, done.text);
  assert.equal(store.getJob(agent.id)?.status, "draft");
  assert.match(store.listAttempts(agent.id).at(-1)!.message, /Checked the profile/);
  assert.ok((await tool({ jobId: agent.id, expectedStatus: "published" })).failed);

  // Marking published nothing, and a draft never goes out by itself.
  store.updateJob(queued.id, { status: "cancelled" });
  await scheduler.tick({ forceRun: true });
  assert.deepEqual(adapter.sent, []);

  assert.equal((await patch({ status: "queued", expectedStatus: "draft" })).status, 409);
  assert.equal(store.getJob(rest.id)?.status, "draft");
  assert.equal((await patch({ status: "queued", expectedStatus: "draft", publishAgain: true })).status, 200);
  assert.equal(store.getJob(rest.id)?.status, "queued");
});

test("comment counts cover every comment, per channel, and reading does not answer", async t => {
  const dir = tempDir(t);
  const { store, call } = await serve(t, dir);
  addChannel(store);
  store.upsertChannel({ id: "other", name: "Other" });
  const add = (channelId: string, n: number, platform = "youtube") =>
    store.upsertChannelComment({
      channelId,
      platform,
      remoteCommentId: `${channelId}-${n}`,
      authorName: "Viewer",
      text: `comment ${n}`,
      publishedAt: at(n),
    }).comment;
  const studio = Array.from({ length: 100 }, (_, n) => add("studio", n, n < 10 ? "tiktok" : "youtube"));
  const other = [add("other", 1), add("other", 2)];
  store.markCommentRead(studio[0].id, true);
  store.markCommentRead(other[0].id, true);
  store.markCommentHandled(studio[1].id, true);
  store.dismissComment(studio[2].id);

  const boot = (await call("GET", "/api/bootstrap")).body.comments as Record<string, any>;
  assert.equal(boot.items.length, 80);
  assert.deepEqual(boot.summary.byChannel.studio, {
    totalCount: 99,
    unreadCount: 97,
    needsReplyCount: 98,
    repliedCount: 0,
    handledCount: 1,
    dismissedCount: 1,
  });
  assert.deepEqual(boot.summary.byChannel.other, {
    totalCount: 2,
    unreadCount: 1,
    needsReplyCount: 2,
    repliedCount: 0,
    handledCount: 0,
    dismissedCount: 0,
  });
  assert.equal(boot.summary.needsReplyCount, 100);

  const list = async (query: string) => {
    const reply = await call("GET", `/api/comments?${query}`);
    assert.equal(reply.status, 200, query);
    return reply.body as { comments: Array<{ id: string }>; total: number; offset: number; limit: number };
  };
  const all = await list("");
  assert.deepEqual([all.total, all.comments.length, all.limit], [101, 100, 100]);
  const page = await list("channelId=studio&state=needs_reply&limit=40&offset=80");
  assert.deepEqual([page.total, page.comments.length, page.offset, page.limit], [98, 18, 80, 40]);
  assert.equal((await list("platform=tiktok")).total, 9);
  assert.equal((await list("state=unread&channelId=other")).total, 1);
  assert.equal((await list("state=handled")).total, 1);
  assert.equal((await list("state=dismissed")).total, 1);
  assert.equal((await list("state=all")).total, 101);
  assert.equal((await list("includeDismissed=true")).total, 102);
  assert.equal((await call("GET", "/api/comments?state=bogus")).status, 400);

  // "Mark All Read" leaves the open ones open.
  store.markAllCommentsRead();
  assert.equal(store.commentSummary().needsReplyCount, 100);
  assert.equal(store.commentSummary().unreadNeedsReplyCount, 0);
});

test("CLI and MCP say how many posts wait on a switched off account", async t => {
  const dir = tempDir(t);
  const { store, call, scheduler } = await serve(t, dir);
  addChannel(store);
  addPost(store, "waits", at(0), { status: "held" });
  addPost(store, "also waits", at(1), { platform: "telegram" });
  addPost(store, "fine", "2099-01-01T10:00:00Z", { platform: "discord" });
  const sentence = async () => (await mcp(store, "vespera_status", {})).texts[1];
  assert.equal(await sentence(), undefined);
  assert.equal(scheduler.status().pausedCount, 0);

  for (const connection of store.getChannel("studio")!.connections) {
    if (connection.platform === "telegram") store.updateConnectionFields("studio", connection.id, { enabled: false });
  }
  assert.equal(await sentence(), "1 post waits on an account that is switched off.");
  assert.equal(scheduler.status().pausedCount, 1);
  assert.equal(scheduler.status().nextPublishAt, "2099-01-01T10:00:00.000Z");

  for (const connection of store.getChannel("studio")!.connections) {
    store.updateConnectionFields("studio", connection.id, { enabled: false });
  }
  assert.equal(await sentence(), "3 posts wait on an account that is switched off.");
  assert.equal(scheduler.status().nextPublishAt, undefined);
  const status = (await call("GET", "/api/bootstrap")).body as Record<string, any>;
  assert.equal(status.summary.pausedJobs, 3);
  assert.equal(status.summary.jobsByStatus.held, 1);
  assert.equal((await call("GET", "/api/held-posts")).body.pausedCount, 1);
  const held = await mcp(store, "vespera_list_held_posts", {});
  assert.equal(JSON.parse(held.text).pausedCount, 1);
  assert.equal(held.texts[1], "1 of these posts waits on an account that is switched off.");

  writeFileSync(join(dir, "channels.json"), "[]");
  const json = JSON.parse((await cli(dir, "status")).stdout);
  assert.equal(json.note, "3 posts wait on an account that is switched off.");
  assert.equal(JSON.parse((await cli(dir, "held", "--json")).stdout).pausedCount, 1);
  assert.match((await cli(dir, "held")).stdout, /1 of these posts waits on an account/);
});

test("the CLI opens only web addresses in the browser", async t => {
  const dir = tempDir(t);
  const { store } = await serve(t, dir);
  addChannel(store);
  writeFileSync(join(dir, "channels.json"), "[]");
  const result = await cli(dir, "connect", "studio", "--url", "file:///etc/passwd");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /must be a web address/);
  assert.doesNotMatch(result.stdout, /Opening persistent profile/);
});

test("switching an account on puts its overdue posts on hold instead of publishing them", async t => {
  const { store, adapter, scheduler, edge, call } = await serve(t, tempDir(t));
  addChannel(store);
  store.setSetting("last_alive_at", new Date().toISOString());
  store.setSetting("auto_scheduler_enabled", "true");
  const account = () => store.getChannel("studio")!.connections.find(c => c.platform === "discord")!;
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const path = () => `/api/channels/studio/connections/${encodeURIComponent(account().id)}`;
  const states = () => Object.fromEntries(store.listJobs().map(job => [job.title, job.status]));

  await call("PATCH", path(), { enabled: false });
  addPost(store, "overdue", past);
  addPost(store, "later", "2099-01-01T10:00:00Z");
  addPost(store, "of another account", past, { platform: "telegram", status: "draft" });

  // A check only looks, and a sign-in that has not happened yet changes nothing either.
  t.mock.method(edge, "checkSessions", async () => [
    { channelId: "studio", platform: "discord", status: "signed_in", expectedHandle: "studio", checkedAt: past, url: "" },
  ]);
  const check = await call("POST", "/api/channels/studio/check", { platform: "discord" });
  assert.deepEqual((check.body.results as Array<{ switchedOff: boolean }>).map(r => r.switchedOff), [true]);
  assert.equal(account().enabled, false);

  const on = await call("PATCH", path(), { enabled: true });
  assert.equal(on.body.putOnHold, 1);
  assert.equal(account().enabled, true);
  await scheduler.tick();
  assert.deepEqual(adapter.sent, []);
  assert.deepEqual(states(), { overdue: "held", later: "queued", "of another account": "draft" });

  // An account that is already on changes nothing: this post is just due.
  addPost(store, "just due", past);
  await call("PATCH", path(), { enabled: true, handle: "studio2" });
  assert.equal(states()["just due"], "queued");

  // Removing the account and adding it again is the same as off and on.
  store.deleteConnection("studio", account().id);
  await call("POST", "/api/channels/studio/connections", { platform: "discord", handle: "studio", adapter: "webhook" });
  assert.equal(states()["just due"], "held");

  // Whoever releases one says that it may go out.
  const overdue = store.listJobs().find(job => job.title === "overdue")!;
  await call("POST", "/api/held-posts/release", { jobIds: [overdue.id] });
  await scheduler.tick();
  assert.deepEqual(adapter.sent, ["overdue"]);
});

test("removing a switched-off account does not publish its overdue posts through another one", async t => {
  const { store, adapter, scheduler, call } = await serve(t, tempDir(t));
  store.setSetting("last_alive_at", new Date().toISOString());
  store.setSetting("auto_scheduler_enabled", "true");
  store.upsertChannel({ id: "studio", name: "Studio" });
  const add = (handle: string, enabled: boolean) =>
    store.upsertConnection({ channelId: "studio", platform: "discord", handle, adapter: "webhook", enabled });
  const old = add("a", false);
  addPost(store, "overdue", new Date(Date.now() - 86_400_000).toISOString());
  add("b", true);
  await scheduler.tick();
  assert.deepEqual(adapter.sent, []);

  assert.equal((await call("DELETE", `/api/channels/studio/connections/${encodeURIComponent(old.id)}`)).status, 200);
  await scheduler.tick();
  assert.deepEqual(adapter.sent, []);
  assert.deepEqual(store.listJobs().map(job => job.status), ["held"]);
});

test("removing an account holds its posts that wait for a sign-in", async t => {
  const { store, adapter, scheduler, call } = await serve(t, tempDir(t));
  store.setSetting("last_alive_at", new Date().toISOString());
  store.setSetting("auto_scheduler_enabled", "true");
  store.upsertChannel({ id: "studio", name: "Studio" });
  const [a] = ["a", "b"].map(handle =>
    store.upsertConnection({ channelId: "studio", platform: "discord", handle, adapter: "webhook", enabled: true }),
  );
  const past = new Date(Date.now() - 86_400_000).toISOString();
  addPost(store, "signed out", past, { status: "needs_login" });
  const broken = addPost(store, "broken session", past, { status: "failed" });
  store.updateJob(broken.id, { lastError: "The page says that you are logged out." });
  addPost(store, "other error", past, { status: "failed" });
  addPost(store, "later", "2099-01-01T10:00:00Z", { status: "needs_login" });

  await call("DELETE", `/api/channels/studio/connections/${encodeURIComponent(a.id)}`);
  store.requeueNeedsLoginJobs("studio", "discord");
  store.requeueSessionBrokenFailedJobs("studio", "discord");
  await scheduler.tick();
  assert.deepEqual(adapter.sent, []);
  assert.deepEqual(Object.fromEntries(store.listJobs().map(job => [job.title, job.status])), {
    "signed out": "held",
    "broken session": "held",
    "other error": "failed",
    later: "queued",
  });
});

test("a bulk retry or move leaves a post alone that is not what the page showed", async t => {
  const { store, call } = await serve(t, tempDir(t));
  addChannel(store);
  const [failed, cancelled] = ["failed", "cancelled"].map(status =>
    addPost(store, status, "2099-01-01T10:00:00Z", { status: status as "failed" | "cancelled" }),
  );
  const jobIds = [failed.id, cancelled.id];
  const expectedStatuses = { [failed.id]: "failed", [cancelled.id]: "failed" };
  const slot = { targetDate: "2099-02-01", publishAt: "2099-02-01T10:00:00Z" };
  const bulk = async (body: object) => {
    const { affected, changed } = (await call("POST", "/api/jobs/bulk", { expectedStatuses, ...body })).body;
    return { affected, changed };
  };
  const statuses = () => jobIds.map(id => store.getJob(id)!.status);

  // Nothing left to retry must not mean "everything".
  assert.deepEqual(await bulk({ action: "retry", jobIds: [cancelled.id] }), { affected: 0, changed: 1 });
  assert.deepEqual(statuses(), ["failed", "cancelled"]);
  assert.deepEqual(await bulk({ action: "retry", jobIds }), { affected: 1, changed: 1 });
  assert.deepEqual(statuses(), ["queued", "cancelled"]);
  store.updateJob(failed.id, { status: "failed" });
  assert.deepEqual(await bulk({ action: "reschedule", jobIds, ...slot }), { affected: 1, changed: 1 });
  assert.deepEqual(statuses(), ["queued", "cancelled"]);
  // Cancelling is always safe, whatever the page showed.
  assert.deepEqual(await bulk({ action: "cancel", jobIds }), { affected: 2, changed: 0 });
});

test("a sign-in that was only started leaves a switched off account off", async t => {
  const { store, call } = await serve(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform: "reddit", handle: "u/studio", enabled: false });
  for (const [key, value] of [["REDDIT_CLIENT_ID", "id"], ["REDDIT_CLIENT_SECRET", "secret"]]) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => (before === undefined ? delete process.env[key] : (process.env[key] = before)));
  }
  const reply = await call("POST", "/api/channels/studio/connect", { platform: "reddit" });
  assert.equal(reply.body.mode, "oauth");
  assert.equal(store.getChannel("studio")!.connections[0].enabled, false);
});

test("a new channel never replaces another one, and its clock has to be real", async t => {
  const { store, call } = await serve(t, tempDir(t));
  const create = (body: object) => call("POST", "/api/channels", body);
  assert.equal((await create({ name: "Studio One", timezone: "America/Toronto", defaultPostTime: "09:30" })).status, 201);
  const again = await create({ name: "studio one", timezone: "Asia/Tokyo" });
  assert.equal(again.status, 409);
  assert.match(String(again.body.error), /There is a channel 'studio-one' \(Studio One\) already/);
  for (const bad of [{ timezone: "Toronto" }, { defaultPostTime: "25:00" }, { defaultPostTime: "9:30" }]) {
    for (const reply of [await create({ name: "Other", ...bad }), await call("PATCH", "/api/channels/studio-one", bad)]) {
      assert.equal(reply.status, 400, JSON.stringify(bad));
      assert.ok(String(reply.body.error).endsWith(NOTHING));
    }
  }
  const [channel, ...others] = store.listChannels();
  assert.deepEqual([channel.name, channel.timezone, channel.defaultPostTime, others.length], ["Studio One", "America/Toronto", "09:30", 0]);
});

import assert from "node:assert/strict";
import test, { after, before, type TestContext } from "node:test";
import { chromium, type Browser } from "playwright";
import { collectKeepingOldValues, confirmTikTokPosts, filterOwnXPosts, parseYouTubeSubscriberText, xPostOwner } from "../src/analytics/collector.js";
import { isPageUnavailable } from "../src/analytics/page-load.js";
import {
  describeTikTokZeroViews,
  findPostsMissingOnPlatform,
  parseTikTokPostCount,
  parseTikTokPostListJson,
  parseTikTokStudioDate,
  parseTikTokStudioText,
  watchTikTokPostList,
} from "../src/analytics/tiktok-studio.js";
import { maybePublic } from "../src/publish-once.js";
import type { PublishJob } from "../src/types.js";
import { addChannel, addPost, boot, collectAlerts, tempDir } from "./helpers.js";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const DAY = 86_400_000;
const seconds = (daysAgo: number) => String(Math.round((NOW - daysAgo * DAY) / 1_000));

/** The shape of TikTok Studio's own list answer: numbers and times are text. */
function item(id: string, desc: string, daysAgo: number, extra: Record<string, unknown> = {}) {
  return {
    item_id: id,
    desc,
    create_time: seconds(daysAgo + 1),
    post_time: seconds(daysAgo),
    play_count: "85",
    like_count: "4",
    comment_count: "1",
    share_count: "2",
    favorite_count: "3",
    visibility: 1,
    status: 102,
    is_pinned: false,
    in_review: false,
    ...extra,
  };
}

const listAnswer = (items: unknown[], more = false) => ({
  status_code: 0,
  status_msg: "",
  has_more: more,
  is_limited: false,
  cursor: "0",
  item_list: items,
});

test("the TikTok list answer gives ids, captions, times, privacy and counts", () => {
  const { videos, hasMore } = parseTikTokPostListJson(
    JSON.stringify(listAnswer([
      item("7450000000000000001", "A quiet harbour at dawn #sea", 2),
      item("7450000000000000002", "Only for me", 3, { visibility: 2, status: 140 }),
      item("7450000000000000003", "Still checked", 0, { in_review: true }),
    ], true)),
    NOW,
  );
  assert.equal(hasMore, true);
  assert.deepEqual(videos[0], {
    id: "7450000000000000001",
    caption: "A quiet harbour at dawn #sea",
    createTime: new Date(NOW - 2 * DAY).toISOString(),
    privacy: "Everyone",
    views: 85,
    likes: 4,
    comments: 1,
    shares: 2,
    saves: 3,
    pinned: undefined,
    pending: undefined,
  });
  assert.equal(videos[1]?.privacy, "Only me");
  assert.equal(videos[2]?.pending, true);
  // Ids written as bare numbers keep all their digits.
  const bare = parseTikTokPostListJson('{"item_list":[{"item_id":7450000000000000009,"desc":"x","play_count":"1"}]}', NOW);
  assert.equal(bare.videos[0]?.id, "7450000000000000009");
  assert.equal(parseTikTokPostListJson(listAnswer([]), NOW).empty, true);
  assert.deepEqual(parseTikTokPostListJson("<html>", NOW).videos, []);
});

test("visible TikTok Studio rows are read when there is no list answer", () => {
  const text = [
    "Posts 29", "Drafts 0",
    "00:14", "A quiet harbour at d...", "Dec 25, 10:01 AM", "Everyone", "1.2K", "34", "5",
    "Night train", "Nov 2, 9:00 PM", "Only me", "0", "0", "0",
  ].join("\n");
  const rows = parseTikTokStudioText(text, NOW);
  assert.equal(parseTikTokPostCount(text), 29);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.caption, "A quiet harbour at d...");
  assert.deepEqual([rows[0]?.views, rows[0]?.likes, rows[0]?.comments], [1_200, 34, 5]);
  assert.equal(rows[1]?.privacy, "Only me");
  // A date without a year never lies in the future.
  assert.equal(new Date(parseTikTokStudioDate("Dec 31, 8:00 AM", NOW)!).getFullYear(), 2025);
});

function job(id: string, title: string, daysAgo: number, payload: PublishJob["payload"] = {}, status = "published"): PublishJob {
  const publishAt = new Date(NOW - daysAgo * DAY).toISOString();
  return { id, title, publishAt, executedAt: publishAt, status, payload } as PublishJob;
}

test("published posts that TikTok does not list are named", () => {
  const listed = parseTikTokPostListJson(listAnswer([
    item("7450000000000000001", "Lanterns over the old bridge. Watch until the end #night", 5),
    item("7450000000000000002", "The ferry that waited for one passenger\n\nA short story", 8),
    item("7450000000000000003", "An older upload", 40),
  ]), NOW).videos;
  const jobs = [
    // The caption on TikTok starts with the description of one post and with the title of the other.
    job("by-description", "Lanterns", 5, { description: "Lanterns over the old bridge. Watch until the end" }),
    job("by-title", "The ferry that waited for one passenger", 8, { description: "Something else entirely" }),
    job("missing", "A kite above the salt flats", 6, { caption: "A kite above the salt flats at noon" }),
    job("too-young", "Posted a moment ago", 10 / (24 * 60), {}),
    job("older-than-list", "From before the list", 45, {}),
    job("too-old", "Very old post", 70, {}),
    job("waiting", "Not published yet", 4, {}, "queued"),
  ];
  assert.deepEqual(findPostsMissingOnPlatform(jobs, listed, { now: NOW }).map(p => p.jobId), ["missing"]);
  // A list that could not be read says nothing. A list that is known to be empty does.
  assert.deepEqual(findPostsMissingOnPlatform(jobs, [], { now: NOW }), []);
  assert.ok(findPostsMissingOnPlatform(jobs, [], { now: NOW, complete: true }).some(p => p.jobId === "missing"));
});

test("new videos without any views get a factual note", () => {
  const video = (daysAgo: number, views: number, privacy = "Everyone") =>
    ({ caption: "c", views, privacy, createTime: new Date(NOW - daysAgo * DAY).toISOString() });
  assert.equal(
    describeTikTokZeroViews([video(3, 0), video(10, 0), video(45, 900), video(2, 50, "Only me")], NOW),
    "TikTok shows 0 views on all 2 videos since Dec 19. The account may be restricted.",
  );
  assert.equal(describeTikTokZeroViews([video(3, 0), video(10, 4), video(45, 900)], NOW), undefined);
  assert.equal(describeTikTokZeroViews([video(3, 0), video(10, 0)], NOW), undefined);
});

test("reposts on X and subscriber goals are not mistaken for the channel's numbers", () => {
  const posts = [
    { url: "https://x.com/studio/status/1" },
    { url: "https://x.com/somebody/status/2" },
    { url: "/Studio/status/3" },
  ];
  assert.deepEqual(filterOwnXPosts(posts, "@Studio").map(p => p.url), [posts[0]!.url, posts[2]!.url]);
  assert.equal(xPostOwner("https://x.com/studio/likes"), undefined);
  assert.equal(parseYouTubeSubscriberText("Current subscribers\n1,204"), 1_204);
  assert.equal(parseYouTubeSubscriberText("Reach 1,000 subscribers to join"), undefined);
});

test("a page that did not load is told apart from a real one", () => {
  assert.equal(isPageUnavailable("chrome-error://chromewebdata/", "anything at all here, long enough"), true);
  assert.equal(isPageUnavailable("https://www.tiktok.com/", "This site can't be reached\nERR_TIMED_OUT"), true);
  assert.equal(isPageUnavailable("https://www.tiktok.com/", "   "), true);
  assert.equal(isPageUnavailable("https://www.tiktok.com/", "Manage your posts, comments and analytics"), false);
});

test("a metric the API leaves out keeps the number that was there", async t => {
  const { store } = boot(t, tempDir(t));
  addChannel(store);
  store.upsertConnection({ channelId: "studio", platform: "instagram", handle: "studio", adapter: "instagram_graph_api" });
  store.recordChannelSnapshot({
    channelId: "studio", platform: "instagram", capturedAt: "2026-12-01T00:00:00.000Z", followers: 40, totalViews: 900,
  });
  store.upsertVideoMetric({
    channelId: "studio", platform: "instagram", remoteId: "m1", title: "One", views: 300, likes: 1, comments: 0,
    shares: 0, saves: 0, capturedAt: "2026-12-01T00:00:00.000Z",
  });

  await collectKeepingOldValues(store, "studio", "instagram", async () => {
    store.upsertVideoMetric({
      channelId: "studio", platform: "instagram", remoteId: "m1", title: "One", views: undefined as unknown as number,
      likes: 2, comments: 0, shares: 0, saves: 0, capturedAt: "2026-12-02T00:00:00.000Z",
    });
    const snapshot = store.recordChannelSnapshot({
      channelId: "studio", platform: "instagram", capturedAt: "2026-12-02T00:00:00.000Z", followers: 41,
      totalViews: undefined,
    });
    return { snapshot, videosUpserted: 1 };
  });

  const latest = store.listLatestChannelSnapshots("studio").find(s => s.platform === "instagram");
  assert.equal(latest?.followers, 41);
  assert.equal(latest?.totalViews, 900);
  assert.equal(store.listVideoMetrics({ channelId: "studio", platform: "instagram" })[0]?.views, 300);
});

let browser: Browser | undefined;

/** A test page. The loader these tests run with names functions, which the built server does not. */
async function testPage(t: TestContext) {
  const page = await browser!.newPage();
  t.after(() => page.close());
  await page.addInitScript("window.__name = fn => fn");
  return page;
}

before(async () => {
  // Every name fails to resolve, so nothing here can reach the real sites.
  browser = await chromium
    .launch({ channel: "chrome", args: ["--host-resolver-rules=MAP * ~NOTFOUND"] })
    .catch(err => {
      if (process.env.CI) throw err;
      return undefined;
    });
});
after(() => browser?.close());

test("the TikTok Studio list is read from the answer the page itself receives", async t => {
  if (!browser) return t.skip("Chrome is not installed here.");
  const now = Date.now();
  const recent = (id: string, desc: string) => ({ ...item(id, desc, 0), post_time: String(Math.round(now / 1_000) - 86_400) });
  const page = await testPage(t);
  await page.route("https://www.tiktok.com/**", route => {
    if (route.request().url().includes("item_list")) {
      return route.fulfill({
        json: listAnswer([recent("7450000000000000001", "First"), recent("7450000000000000002", "Second")]),
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: `<body><div>Posts 2</div><div>Drafts 0</div><div id="list"></div><script>
        setTimeout(() => fetch("/tiktok/creator/manage/item_list/v1/", { method: "POST" }), 300);
      </script></body>`,
    });
  });

  const watcher = watchTikTokPostList(page, "studio");
  await page.goto("https://www.tiktok.com/tiktokstudio/content");
  const read = await watcher.read({ waitMs: 8_000 });
  watcher.stop();
  assert.equal(read.source, "json");
  assert.equal(read.total, 2);
  assert.equal(read.complete, true);
  assert.deepEqual(read.videos.map(v => v.url), [
    "https://www.tiktok.com/@studio/video/7450000000000000001",
    "https://www.tiktok.com/@studio/video/7450000000000000002",
  ]);
});

test("the visible TikTok Studio rows are the fallback, and an unread list is not an empty one", async t => {
  if (!browser) return t.skip("Chrome is not installed here.");
  const page = await testPage(t);
  const row = (id: string, caption: string) =>
    `<div><a href="https://www.tiktok.com/@studio/video/${id}">${caption}</a><div>Dec 25, 10:01 AM</div>`
    + `<div>Everyone</div><div>85</div><div>4</div><div>1</div></div>`;
  let body = `<div>Posts 2</div><div>Drafts 0</div>${row("7450000000000000001", "First")}${row("7450000000000000002", "Second")}`;
  await page.route("https://www.tiktok.com/**", route =>
    route.fulfill({ contentType: "text/html", body: `<body>${body}</body>` }));

  let watcher = watchTikTokPostList(page, "studio");
  await page.goto("https://www.tiktok.com/tiktokstudio/content");
  const read = await watcher.read({ waitMs: 2_000 });
  watcher.stop();
  assert.equal(read.source, "page");
  assert.equal(read.videos.length, 2);
  assert.deepEqual([read.videos[0]?.caption, read.videos[0]?.views, read.videos[0]?.id], ["First", 85, "7450000000000000001"]);
  assert.deepEqual(read.owners, ["studio"]);

  body = "<div>Posts 29</div><div>Drafts 0</div><div>Loading</div>";
  watcher = watchTikTokPostList(page, "studio");
  await page.goto("https://www.tiktok.com/tiktokstudio/content");
  const unread = await watcher.read({ waitMs: 1_000 });
  watcher.stop();
  assert.deepEqual([unread.source, unread.total, unread.videos.length, unread.complete], ["none", 29, 0, false]);
});

test("TikTok's list settles posts that nobody could confirm after the upload", t => {
  const { store } = boot(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform: "tiktok", handle: "@studio", adapter: "edge_studio" });
  const posted = new Date(NOW - DAY).toISOString();
  const add = (title: string) =>
    addPost(store, title, posted, { platform: "tiktok", adapter: "edge_studio", videoPath: "clip.mp4" });
  const unsure = maybePublic("TikTok accepted the post, but it is not in the list yet.").message;

  const found = add("Lanterns over the old bridge");
  store.updateJob(found.id, { status: "needs_human_action", lastError: unsure });
  const absent = add("A kite above the salt flats");
  store.updateJob(absent.id, { status: "needs_human_action", lastError: unsure });
  const linked = add("The ferry that waited for one passenger");
  store.updateJob(linked.id, { status: "published" });
  // Stopped before anything was sent, so a video with the same caption is not this post.
  const blocked = add("Night train to the coast");
  store.updateJob(blocked.id, { status: "needs_human_action", lastError: "TikTok asked for a sign-in." });
  const old = add("The clockmaker's last secret");
  store.updateJob(old.id, { status: "needs_human_action", lastError: unsure });

  const video = (id: string, caption: string, hoursAfter: number) => ({
    id,
    caption,
    url: `https://www.tiktok.com/@studio/video/${id}`,
    createTime: new Date(Date.parse(posted) + hoursAfter * 3_600_000).toISOString(),
  });
  const alerts = collectAlerts(t, store, "job.published");
  confirmTikTokPosts(store, "studio", [
    video("7450000000000000001", "Lanterns over the old bridge", 0.1),
    video("7450000000000000002", "The ferry that waited for one passenger", 0.1),
    video("7450000000000000003", "Night train to the coast", 0.1),
    video("7450000000000000004", "The clockmaker's last secret", -240),
  ]);

  const now = store.getJob(found.id)!;
  assert.deepEqual([now.status, now.remoteId, now.lastError], ["published", "7450000000000000001", undefined]);
  assert.match(store.listAttempts(found.id)[0]!.message, /TikTok lists this post/);
  assert.deepEqual(alerts.map(alert => alert.title), [found.title]);
  assert.equal(store.getJob(linked.id)?.remoteUrl, "https://www.tiktok.com/@studio/video/7450000000000000002");
  assert.equal(store.listAttempts(linked.id).length, 0);
  for (const job of [absent, blocked, old]) {
    assert.deepEqual([store.getJob(job.id)?.status, store.getJob(job.id)?.remoteId], ["needs_human_action", undefined], job.title);
  }
});

test("a page that does not load leaves the sign-in as it was", t => {
  const { store } = boot(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform: "tiktok", handle: "@studio", adapter: "edge_studio" });
  const check = (status: "signed_in" | "unknown", checkedAt: string, note?: string) =>
    store.saveSessionCheck({ channelId: "studio", platform: "tiktok", status, expectedHandle: "@studio", checkedAt, note });
  check("signed_in", "2026-01-01T10:00:00.000Z");
  check("unknown", "2026-01-01T11:00:00.000Z", "tiktok did not load.");
  const [conn] = store.getChannel("studio")!.connections;
  assert.deepEqual(
    [conn.sessionStatus, conn.lastCheckedAt, conn.sessionNote],
    ["signed_in", "2026-01-01T10:00:00.000Z", "tiktok did not load."],
  );
});

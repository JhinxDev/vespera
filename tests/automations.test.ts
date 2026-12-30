/** Feed posts, repeats, follow-up comments and the numbers of the intelligence report. */
import assert from "node:assert/strict";
import test from "node:test";
import { buildVideoIntelligence } from "../src/analytics/intelligence.js";
import { applyPostPublishAutomations, parseFeed, parseRssOrAtomXml, pickNewFeedItems, syncRssFeed } from "../src/automations/engine.js";
import { nextRepeatSlot } from "../src/automations/slots.js";
import { addChannel, addPost, at, boot, START, tempDir, useClock } from "./helpers.js";

test("feed text is decoded for people, and ids stay as they were", () => {
  const [item] = parseRssOrAtomXml(
    "<rss><channel><item><guid>https://example.invalid/?p=1&amp;#8217</guid>"
    + "<title><![CDATA[It&#8217;s here &amp; new]]></title>"
    + "<description>&lt;p&gt;Ada&amp;#8217;s &amp;amp; Bea&amp;#x2019;s notes&lt;/p&gt;</description></item></channel></rss>",
  );
  assert.equal(item?.title, "It\u2019s here & new");
  assert.equal(item?.summary, "Ada\u2019s & Bea\u2019s notes");
  // Saved ids decide which items are new, so they are read the old way.
  assert.equal(item?.guid, "https://example.invalid/?p=1&#8217");
});

test("all new feed items are taken, oldest first, and the rest waits for the next check", () => {
  const items = Array.from({ length: 14 }, (_, i) => ({ guid: `g${14 - i}`, title: `T${14 - i}` }));
  const first = pickNewFeedItems(items, { lastGuid: "g2" });
  assert.deepEqual(first.take.map(i => i.guid), ["g3", "g4", "g5", "g6", "g7", "g8", "g9", "g10", "g11", "g12"]);
  assert.deepEqual([first.lastGuid, first.more], ["g12", true]);
  const rest = pickNewFeedItems(items, { lastGuid: first.lastGuid });
  assert.deepEqual(rest.take.map(i => i.guid), ["g13", "g14"]);
  assert.deepEqual([rest.lastGuid, rest.more], ["g14", false]);
  // A new feed does not post its whole history.
  assert.deepEqual(pickNewFeedItems(items, {}).take.map(i => i.guid), ["g12", "g13", "g14"]);
});

test("a feed that lists its oldest item first does not post its history after an update", () => {
  const day = (n: number) => new Date(Date.UTC(2026, 4, n)).toUTCString();
  const xml = (count: number) => `<rss>${Array.from({ length: count }, (_, i) =>
    `<item><guid>g${i + 1}</guid><title>T${i + 1}</title><pubDate>${day(i + 1)}</pubDate></item>`).join("")}</rss>`;
  const { items, turnedAround } = parseFeed(xml(20));
  assert.deepEqual([items[0]?.guid, turnedAround], ["g20", true]);
  // Version 1.13 saved the first item in the file as the last one seen. Here that is the oldest.
  const old = { lastGuid: "g1", lastCheckedAt: new Date(Date.UTC(2026, 4, 18, 12)).toISOString() };
  const picked = pickNewFeedItems(items, old, turnedAround);
  assert.deepEqual([picked.take.map(i => i.guid), picked.lastGuid], [["g19", "g20"], "g20"]);
  const next = parseFeed(xml(22));
  assert.deepEqual(pickNewFeedItems(next.items, { ...old, lastGuid: "g20" }, true).take.map(i => i.guid), ["g21", "g22"]);
});

test("a repeat of a post that is settled late still gets a slot in the future", async t => {
  const { store } = boot(t, tempDir(t));
  addChannel(store);
  const job = addPost(store, "daily", new Date(Date.now() - 50 * 3_600_000).toISOString(), {
    status: "published",
    payload: { title: "daily", repeatIntervalDays: 1 },
  });
  applyPostPublishAutomations(store, job);
  const next = store.listJobs().find(item => item.id !== job.id)!;
  assert.ok(Date.parse(next.publishAt) > Date.now(), next.publishAt);
  assert.equal(next.status, "queued");
});

test("several new feed items each get a day of their own", async t => {
  useClock(t);
  const { store } = boot(t, tempDir(t));
  addChannel(store);
  store.upsertChannel({ id: "studio", name: "Studio", timezone: "America/Toronto" });
  store.upsertRssFeed({
    name: "Blog", feedUrl: "https://example.invalid/feed.xml", channelId: "studio", platforms: ["discord", "telegram"],
    autoPublish: true, defaultTime: "18:00", enabled: true,
  });
  let count = 1;
  t.mock.method(globalThis, "fetch", async () =>
    new Response(`<rss>${Array.from({ length: count }, (_, i) =>
      `<item><guid>g${count - i}</guid><title>Item ${count - i}</title></item>`).join("")}</rss>`));
  const sync = () => syncRssFeed(store, store.listRssFeeds()[0]!);

  await sync();
  count = 5;
  assert.equal((await sync()).queued, 8);
  const slots = store.listJobs({ channelId: "studio" })
    .filter(job => job.platform === "discord")
    .sort((a, b) => a.publishAt.localeCompare(b.publishAt))
    .map(job => [job.title, job.publishAt]);
  assert.deepEqual(slots, [1, 2, 3, 4, 5].map(n => [`Item ${n}`, `2026-06-0${n}T18:00:00-04:00`]));
  assert.equal((await sync()).queued, 0);
});

test("a repeat keeps the channel's time of day, also when the clocks change", () => {
  assert.equal(
    nextRepeatSlot("2027-03-13T10:00:00-05:00", "America/Toronto", 1)?.publishAt,
    "2027-03-14T10:00:00-04:00",
  );
  // Written in UTC, but the channel lives in Berlin.
  assert.deepEqual(nextRepeatSlot("2027-01-01T23:30:00.000Z", "Europe/Berlin", 7), {
    targetDate: "2027-01-09", publishAt: "2027-01-09T00:30:00+01:00",
  });
  // Missed slots are skipped, keeping the rhythm.
  assert.equal(
    nextRepeatSlot("2027-01-01T10:00:00+01:00", "Europe/Berlin", 7, Date.parse("2027-02-01T00:00:00Z"))?.publishAt,
    "2027-02-05T10:00:00+01:00",
  );
});

test("a follow-up comment is noted, not counted as done", t => {
  useClock(t);
  const { store } = boot(t, tempDir(t));
  addChannel(store);
  const plug = store.upsertPlug({
    name: "Link", scope: "global", triggerType: "on_publish", actionType: "follow_up_comment",
    config: { comment: "More in the bio", delayMinutes: 5 }, enabled: true,
  });
  const published = (platform: string) =>
    ({ ...addPost(store, platform, at(-5), { platform }), status: "published" as const });

  const discord = applyPostPublishAutomations(store, published("discord"));
  assert.match(discord.notes.join(" "), /discord has no comments/);
  assert.deepEqual(store.listFollowUpComments(), []);
  const tiktok = applyPostPublishAutomations(store, published("tiktok"));
  assert.match(tiktok.notes.join(" "), /not posted automatically/);
  assert.equal(store.listFollowUpComments().length, 1);
  assert.equal(store.listPlugs().find(p => p.id === plug.id)?.runsCount, 0);
});

test("the report leaves out what never goes out and does not invent forecasts", t => {
  useClock(t);
  const { store } = boot(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio", timezone: "America/Toronto" });
  for (const platform of ["youtube", "tiktok", "x"]) {
    store.upsertConnection({ channelId: "studio", platform, handle: "studio", adapter: "edge_studio" });
  }
  store.upsertConnection({ channelId: "studio", platform: "instagram", handle: "studio", adapter: "edge_studio", enabled: false });
  const day = 24 * 60;
  addPost(store, "Goes out", at(2 * day), { platform: "youtube" });
  addPost(store, "Switched off", at(day), { platform: "instagram" });
  addPost(store, "Removed account", at(day), { platform: "reddit" });

  // One new subscriber in ten days is years away from a thousand.
  for (const [days, followers] of [[-10, 36], [0, 37]] as const) {
    store.recordChannelSnapshot({
      channelId: "studio", platform: "youtube", capturedAt: new Date(START + days * day * 60_000).toISOString(),
      followers, totalViews: 5_000,
    });
  }
  const metric = (platform: string, remoteId: string, views: number, url?: string) =>
    store.upsertVideoMetric({
      channelId: "studio", platform, remoteId, title: remoteId, url, views, likes: 5, comments: 0, shares: 0, saves: 0,
      capturedAt: at(0),
    });
  metric("youtube", "yt1", 100);
  metric("tiktok", "never-read", 0);
  metric("x", "own", 10, "https://x.com/studio/status/1");
  metric("x", "repost", 90_000, "https://x.com/somebody/status/2");

  const report = buildVideoIntelligence(store);
  const channel = report.channelBreakdown[0]!;
  assert.equal(channel.queuedJobs, 1);
  assert.equal(channel.queuedEpisodes, 1);
  assert.equal(channel.nextPublishAt, at(2 * day));
  assert.equal((channel as { pausedCount?: number }).pausedCount, 2);
  // 5 of 100 and 5 of 10. The TikTok video whose views were never read does not count as 0.
  assert.equal(report.summary.avgEngagementRate, 27.5);
  assert.equal(report.summary.trackedVideos, 3);

  const mon = report.monetization![0]! as NonNullable<typeof report.monetization>[number]
    & { estDaysTo1000SubsReason?: string; estDaysTo10MShortsReason?: string };
  assert.equal(mon.estDaysTo1000Subs, undefined);
  assert.match(mon.estDaysTo1000SubsReason ?? "", /two years/);
  assert.equal(mon.estDaysTo10MShorts, undefined);
  assert.ok(mon.estDaysTo10MShortsReason);
  // Lifetime views are not passed off as the last 90 days, and nothing was uploaded in them.
  assert.equal(mon.shortsViews90d, 0);
  assert.equal(mon.uploads90d, 0);
});

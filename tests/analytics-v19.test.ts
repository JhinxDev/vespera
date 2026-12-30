import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  decidePublishTiming,
  detectYouTubeUploadBlockage,
  EdgeStudioAdapter,
  resolveYouTubeVisibility,
  youtubeVisibilityRadioSelector,
} from "../src/adapters/edge-studio.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import {
  parseYouTubeEarnPageText,
  parseYouTubeRetentionRows,
  parseYouTubeShortsOverviewText,
} from "../src/analytics/collector.js";
import { buildVideoIntelligence } from "../src/analytics/intelligence.js";
import { buildAnalyticsTimeSeries } from "../src/analytics/timeseries.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { createVesperaServer } from "../src/server.js";
import type { ChannelAnalyticsSnapshot } from "../src/types.js";
import { PublishWorker } from "../src/worker.js";

test("parseYouTubeEarnPageText parses Studio Earn subscriber, Shorts, watch hours, uploads, and eligibility checks", () => {
  const earnText = `
    How to join
    Eligibility
    37 of 1,000 subscribers
    14.3K of 10M public Shorts views in the last 90 days
    128.5 of 4,000 public watch hours in the last 365 days
    3 of 3 valid public uploads in the last 90 days
    Complete the basics
    2-Step Verification: Turned on
    Community Guidelines: 0 active Community Guidelines strikes
  `;
  const parsed = parseYouTubeEarnPageText(earnText);
  assert.equal(parsed.subscribers, 37);
  assert.equal(parsed.shortsViews90d, 14_300);
  assert.equal(parsed.watchHours365d, 128.5);
  assert.equal(parsed.uploads90d, 3);
  assert.equal(parsed.twoStepEnabled, true);
  assert.equal(parsed.noActiveStrikes, true);

  const partial = parseYouTubeEarnPageText("512 / 1,000 subscribers\n2.4M of 10M public Shorts views");
  assert.equal(partial.subscribers, 512);
  assert.equal(partial.shortsViews90d, 2_400_000);
  assert.equal(partial.watchHours365d, undefined);

  const missingCountry = parseYouTubeEarnPageText(
    "Earn on YouTube\nUpdate your country of residence\nYou have not set a Country of Residence yet, and we are unable to determine your monetization eligibility.",
  );
  assert.equal(missingCountry.countryNotSet, true);
});

test("parseYouTubeShortsOverviewText extracts 90d Shorts views and Stayed to watch %", () => {
  const sample = `
    Shorts
    Key metrics
    7 days
    28 days
    90 days
    Views
    7.2K
    Sep 16, 2026
    Dec 14, 2026
    Engaged views
    2.7K
    How viewers engaged
    Last 28 days
    38.9%
    Stayed to watch
    61.1%
    Swiped away
  `;
  const parsed = parseYouTubeShortsOverviewText(sample);
  assert.equal(parsed.shortsViews90d, 7_200);
  assert.equal(parsed.engagedViews90d, 2_700);
  assert.equal(parsed.stayedToWatchPct, 38.9);
});

test("parseYouTubeRetentionRows extracts Viewed vs Swiped %, Avg % Viewed, and Avg Watch Duration cleanly", () => {
  const parsed = parseYouTubeRetentionRows([
    {
      id: "abc12345xyz",
      title: "Why Incognito Mode Does NOT Actually Hide You",
      cells: ["Why Incognito Mode Does NOT Actually Hide You", "1,260", "74.5%", "91.2%", "0:49"],
      text: "Why Incognito Mode Does NOT Actually Hide You 1,260 74.5% 91.2% 0:49",
    },
    {
      id: "def67890uvw",
      title: "Short Single Pct",
      cells: ["Short Single Pct", "400", "68.0%", "0:38"],
      text: "Short Single Pct 400 68.0% 0:38",
    },
  ]);

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.viewedVsSwipedPct, 74.5);
  assert.equal(parsed[0]?.retentionPct, 91.2);
  assert.equal(parsed[0]?.avgWatchSeconds, 49);

  assert.equal(parsed[1]?.viewedVsSwipedPct, undefined);
  assert.equal(parsed[1]?.retentionPct, 68);
  assert.equal(parsed[1]?.avgWatchSeconds, 38);
});

test("v1.9.0 store, HTTP PATCH /api/channels/:id, self-authored comment handling, monetization, and cohorts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-v19-"));
  const dbPath = join(dir, "vespera.sqlite");
  const profilesDir = join(dir, "profiles");
  const mediaDir = join(dir, "media");
  const store = new VesperaStore(dbPath, profilesDir);

  store.upsertChannel({
    id: "stewies-lab",
    name: "Stewie's Lab",
    timezone: "America/Toronto",
    defaultPostTime: "10:00",
    cadenceMode: "scheduled",
  });
  store.upsertConnection({
    channelId: "stewies-lab",
    platform: "youtube",
    handle: "@StewiesLabDev",
    enabled: true,
    adapter: "edge_studio",
  });

  store.upsertChannel({
    id: "jhinx-dev",
    name: "jhinx.dev",
    timezone: "America/Toronto",
    defaultPostTime: "12:00",
  });
  store.upsertConnection({
    channelId: "jhinx-dev",
    platform: "youtube",
    handle: "@jhinxdev",
    enabled: true,
    adapter: "edge_studio",
  });

  // 1. Self-authored comment is automatically handled & read; viewer comment clears unreadNeedsReplyCount when read
  store.upsertChannelComment({
    channelId: "stewies-lab",
    platform: "youtube",
    remoteCommentId: "cmt_self",
    authorName: "Stewie's Lab",
    authorHandle: "@StewiesLabDev",
    text: "Full repo linked below!",
  });
  const viewerRes = store.upsertChannelComment({
    channelId: "stewies-lab",
    platform: "youtube",
    remoteCommentId: "cmt_viewer",
    authorName: "Alice",
    authorHandle: "@alice_dev",
    text: "Great tip!",
  });

  // Cross-channel owned handle (@jhinxdev commenting on stewies-lab) is also auto-handled
  store.upsertChannelComment({
    channelId: "stewies-lab",
    platform: "youtube",
    remoteCommentId: "cmt_cross_self",
    authorName: "JhinxDev",
    authorHandle: "@jhinxdev",
    text: "Cross-channel self comment",
  });

  const beforeRead = store.commentSummary("stewies-lab");
  assert.equal(beforeRead.unreadCount, 1);
  assert.equal(beforeRead.unreadNeedsReplyCount, 1);
  assert.equal(beforeRead.needsReplyCount, 1);

  store.markCommentRead(viewerRes.comment.id, true);
  const afterRead = store.commentSummary("stewies-lab");
  assert.equal(afterRead.unreadCount, 0);
  assert.equal(afterRead.unreadNeedsReplyCount, 0);
  // Reading a comment does not answer it.
  assert.equal(afterRead.needsReplyCount, 1);
  assert.equal(store.listChannelComments({ channelId: "stewies-lab", needsReplyOnly: true }).length, 1);

  // 2. Monetization & Series Cohorts intelligence
  const t0 = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const t1 = new Date().toISOString();
  store.recordChannelSnapshot({
    channelId: "stewies-lab",
    platform: "youtube",
    capturedAt: t0,
    followers: 17,
    totalViews: 4_300,
    totalVideos: 10,
    rawJson: { syncOk: true },
  });
  store.recordChannelSnapshot({
    channelId: "stewies-lab",
    platform: "youtube",
    capturedAt: t1,
    followers: 37,
    totalViews: 14_300,
    totalVideos: 20,
    rawJson: {
      syncOk: true,
      monetization: {
        source: "youtube_studio_earn",
        subscribers: 37,
        watchHours365d: 185.5,
        shortsViews90d: 14_300,
        uploads90d: 20,
        twoStepEnabled: true,
        noActiveStrikes: true,
        scrapedAt: t1,
      },
    },
  });

  const recentDate1 = new Date(Date.now() - 8 * 86_400_000).toISOString().slice(0, 10);
  const recentDate2 = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  store.enqueueJob({
    channelId: "stewies-lab",
    episode: "V3-D01",
    title: "V3 Episode",
    platform: "youtube",
    targetDate: recentDate1,
    publishAt: `${recentDate1}T10:00:00-05:00`,
    status: "published",
  });
  store.enqueueJob({
    channelId: "stewies-lab",
    episode: "V4-D01",
    title: "V4 Episode",
    platform: "youtube",
    targetDate: recentDate2,
    publishAt: `${recentDate2}T10:00:00-05:00`,
    status: "published",
  });
  store.upsertVideoMetric({
    channelId: "stewies-lab",
    platform: "youtube",
    remoteId: "vid_v3_1",
    title: "V3 Episode",
    views: 500,
    likes: 10,
    comments: 1,
    viewedVsSwipedPct: 68.5,
    retentionPct: 82.0,
    capturedAt: t1,
  });
  store.upsertVideoMetric({
    channelId: "stewies-lab",
    platform: "youtube",
    remoteId: "vid_v4_1",
    title: "V4 Episode",
    views: 1200,
    likes: 24,
    comments: 2,
    viewedVsSwipedPct: 76.2,
    retentionPct: 90.4,
    capturedAt: t1,
  });

  // Add multi-platform published job for the same V4-D01 episode to verify publishedEpisodes counts unique videos
  store.enqueueJob({
    channelId: "stewies-lab",
    episode: "V4-D01",
    title: "V4 Episode",
    platform: "tiktok",
    targetDate: recentDate2,
    publishAt: `${recentDate2}T10:00:00-05:00`,
    status: "published",
  });

  const intel = buildVideoIntelligence(store, { channelId: "stewies-lab", range: "30d" });
  assert.equal(intel.channelBreakdown[0]?.publishedEpisodes, 2);
  assert.equal(intel.channelBreakdown[0]?.publishedJobs, 3);
  assert.equal(intel.monetization.length, 1);
  const mon = intel.monetization[0]!;
  assert.equal(mon.dataSource, "youtube_studio_earn");
  assert.equal(mon.subscribers, 37);
  assert.equal(mon.watchHours365d, 185.5);
  assert.equal(mon.shortsViews90d, 14_300);
  assert.equal(mon.subsRemainingForFull, 963);
  assert.equal(mon.tier2SubPct, 3.7);
  assert.equal(mon.twoStepEnabled, true);
  assert.equal(mon.noActiveStrikes, true);
  assert.ok(mon.subsPerDay >= 1.9);
  assert.ok(mon.estDaysTo1000Subs !== undefined && mon.estDaysTo1000Subs > 0);

  assert.equal(intel.cohorts.length, 2);
  assert.equal(intel.cohorts[0]?.cohort, "V3");
  assert.equal(intel.cohorts[0]?.avgViews, 500);
  assert.equal(intel.cohorts[1]?.cohort, "V4");
  assert.equal(intel.cohorts[1]?.avgViews, 1200);
  assert.equal(intel.cohorts[1]?.avgViewedVsSwipedPct, 76.2);

  // 3. HTTP PATCH /api/channels/:id toggles cadenceMode cleanly & POST /api/jobs supports unlisted YouTube visibility
  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const edge = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter());
  const server = createVesperaServer({ config, store, edgeAdapter: edge, worker });
  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", () => resolveListen()));
  const { port } = server.address() as AddressInfo;

  try {
    const patchRes = await fetch(`http://127.0.0.1:${port}/api/channels/jhinx-dev`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cadenceMode: "ad_hoc" }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as { ok: boolean; channel: { cadenceMode: string } };
    assert.equal(patchJson.ok, true);
    assert.equal(patchJson.channel.cadenceMode, "ad_hoc");

    const badRes = await fetch(`http://127.0.0.1:${port}/api/channels/jhinx-dev`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cadenceMode: "invalid" }),
    });
    assert.equal(badRes.status, 400);

    const postUnlisted = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channelId: "jhinx-dev",
        platforms: ["youtube"],
        title: "Unlisted Demo",
        videoPath: join(mediaDir, "clip.mp4"),
        targetDate: "2026-12-20",
        publishAt: "2026-12-20T12:00:00-05:00",
        visibility: "unlisted",
      }),
    });
    assert.equal(postUnlisted.status, 201);
    const postJson = (await postUnlisted.json()) as { ok: boolean; jobs: Array<{ payload: { visibility?: string } }> };
    assert.equal(postJson.ok, true);
    assert.equal(postJson.jobs[0]?.payload.visibility, "unlisted");
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(mediaDir, { recursive: true, force: true });
  }
});

test("YouTube unlisted/private visibility, timing, and upload blockage detection work safely", () => {
  assert.equal(resolveYouTubeVisibility(undefined), "public");
  assert.equal(resolveYouTubeVisibility({ visibility: "unlisted" }), "unlisted");
  assert.equal(resolveYouTubeVisibility({ visibility: "private" }), "private");
  assert.equal(youtubeVisibilityRadioSelector("unlisted"), 'tp-yt-paper-radio-button[name="UNLISTED"]');
  assert.equal(youtubeVisibilityRadioSelector("private"), 'tp-yt-paper-radio-button[name="PRIVATE"]');

  const nowMs = Date.parse("2026-12-15T12:00:00Z");
  const futureSlot = "2026-12-16T12:00:00Z";
  assert.equal(
    decidePublishTiming({ platform: "youtube", publishAt: futureSlot, publishNowIfPastSlot: true }, nowMs).mode,
    "schedule_future",
  );
  assert.equal(
    decidePublishTiming(
      { platform: "youtube", publishAt: futureSlot, publishNowIfPastSlot: true, payload: { visibility: "unlisted" } },
      nowMs,
    ).mode,
    "too_early",
  );
  assert.equal(
    decidePublishTiming(
      { platform: "youtube", publishAt: "2026-12-15T12:10:00Z", publishNowIfPastSlot: true, payload: { visibility: "unlisted" } },
      nowMs,
    ).mode,
    "publish_now",
  );

  assert.equal(detectYouTubeUploadBlockage("Daily upload limit reached. Try again in 24 hours.")?.kind, "daily_limit");
  assert.equal(detectYouTubeUploadBlockage("Verify your phone number to upload videos longer than 15 minutes.")?.kind, "verification_required");
  assert.equal(detectYouTubeUploadBlockage("Copyright claim: Video is blocked in all territories.")?.kind, "copyright_block");
  assert.equal(detectYouTubeUploadBlockage("Processing abandoned. This video is a duplicate upload.")?.kind, "processing_error");
  assert.equal(detectYouTubeUploadBlockage("Checks complete. No issues found."), null);
});

test("v1.9.2 timeseries re-baselines across 28d -> lifetime basis switch and snapshot history returns newest rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-ts192-"));
  const store = new VesperaStore(join(dir, "vespera.sqlite"), join(dir, "profiles"));
  try {
    store.upsertChannel({ id: "ch-1", name: "Channel One", timezone: "America/Toronto", defaultPostTime: "10:00" });
    store.upsertConnection({ channelId: "ch-1", platform: "youtube", handle: "@ch1", enabled: true, adapter: "edge_studio" });

    // Record > 205 snapshots to verify listChannelSnapshotHistory returns newest rows rather than truncating oldest 200 ASC
    for (let i = 0; i < 208; i += 1) {
      const dayOffset = Math.floor(i / 2);
      const dt = new Date(Date.UTC(2026, 6, 1 + dayOffset, (i % 2) * 12)).toISOString();
      store.recordChannelSnapshot({
        channelId: "ch-1",
        platform: "youtube",
        capturedAt: dt,
        followers: 10 + i,
        totalViews: 1000 + i * 10,
        rawJson: { syncOk: true, url: "https://studio.youtube.com/channel/UC123/monetization", viewsBasis: "lifetime" },
      });
    }
    const history = store.listChannelSnapshotHistory("ch-1");
    assert.equal(history.length, 208);
    assert.equal(history[history.length - 1]?.totalViews, 1000 + 207 * 10);

    const channels = store.listChannels();
    const snaps: ChannelAnalyticsSnapshot[] = [
      {
        id: "s1",
        channelId: "ch-1",
        platform: "youtube",
        capturedAt: "2026-12-14T19:00:00Z",
        followers: 28,
        totalViews: 2_600,
        rawJson: { url: "https://studio.youtube.com/channel/UC1/analytics/tab-content/period-default" },
      },
      {
        id: "s2",
        channelId: "ch-1",
        platform: "youtube",
        capturedAt: "2026-12-15T19:00:00Z",
        followers: 28,
        totalViews: 3_000,
        rawJson: { url: "https://studio.youtube.com/channel/UC1/analytics/tab-content/period-default" },
      },
      {
        id: "s3",
        channelId: "ch-1",
        platform: "youtube",
        capturedAt: "2026-12-16T01:00:00Z",
        followers: 28,
        totalViews: 14_017,
        rawJson: { url: "https://studio.youtube.com/channel/UC1/monetization" },
      },
      {
        id: "s4",
        channelId: "ch-1",
        platform: "youtube",
        capturedAt: "2026-12-17T01:00:00Z",
        followers: 30,
        totalViews: 14_250,
        rawJson: { url: "https://studio.youtube.com/channel/UC1/monetization", viewsBasis: "lifetime" },
      },
    ];

    const ts = buildAnalyticsTimeSeries(snaps, channels, { range: "7d", granularity: "daily" });
    assert.equal(ts.viewsGained, 400 + 0 + 233);
    assert.equal(ts.buckets.find(b => b.key === "2026-12-16")?.viewsGained, 0);
    assert.equal(ts.buckets.find(b => b.key === "2026-12-17")?.viewsGained, 233);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

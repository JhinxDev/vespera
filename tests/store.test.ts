import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildVideoIntelligence } from "../src/analytics/intelligence.js";
import { applyChannelSignature, applyPostPublishAutomations, parseRssOrAtomXml } from "../src/automations/engine.js";
import { VesperaStore } from "../src/db.js";

test("VesperaStore manages extensible platforms, channels, jobs, automations, and analytics", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-store-"));
  const store = new VesperaStore(join(dir, "test.sqlite"), join(dir, "profiles"));

  try {
    const custom = store.upsertCustomPlatform({
      id: "substack",
      name: "Substack Notes",
      loginUrl: "https://substack.com/sign-in",
      composeUrl: "https://substack.com/notes",
      accentHex: "#FF6719",
    });
    assert.equal(custom.id, "substack");
    assert.ok(store.listAllPlatforms().some(p => p.id === "facebook" && p.featuredOrder));
    assert.ok(store.listAllPlatforms().some(p => p.id === "substack" && !p.builtIn));

    const ch = store.upsertChannel({
      id: "acme-studio",
      name: "Acme Studio",
      groupId: "flagship",
      timezone: "America/New_York",
      defaultPostTime: "10:00",
    });
    assert.equal(ch.id, "acme-studio");

    store.upsertConnection({
      channelId: "acme-studio",
      platform: "youtube",
      handle: "@AcmeStudio",
      enabled: true,
    });
    store.upsertConnection({
      channelId: "acme-studio",
      platform: "reddit",
      handle: "u/acmestudio",
      enabled: false,
    });
    store.saveSessionCheck({
      channelId: "acme-studio",
      platform: "reddit",
      status: "signed_in",
      expectedHandle: "u/acmestudio",
      checkedAt: new Date().toISOString(),
      url: "https://www.reddit.com/submit",
    });
    assert.equal(store.getChannel("acme-studio")?.connections.find(c => c.platform === "reddit")?.sessionStatus, "signed_in");
    store.upsertConnection({
      channelId: "acme-studio",
      platform: "reddit",
      handle: "u/acmestudio",
      enabled: true,
    });

    const sig = store.upsertSignature({
      name: "Footer CTA",
      channelId: "acme-studio",
      body: "Subscribe for weekly breakdowns.",
      autoAppend: true,
    });
    assert.equal(sig.autoAppend, true);

    const jobRes = store.enqueueJob({
      channelId: "acme-studio",
      videoId: "vid-1",
      title: "Why Systems Break Under Load",
      platform: "youtube",
      targetDate: "2026-11-24",
      publishAt: "2026-11-24T10:00:00-05:00",
      payload: {
        description: "Full case study.",
      },
    });
    assert.equal(jobRes.created, true);

    const signedJob = applyChannelSignature(store, jobRes.job);
    assert.ok(signedJob.payload.description?.includes("Subscribe for weekly breakdowns."));

    store.recordChannelSnapshot({
      channelId: "acme-studio",
      platform: "youtube",
      capturedAt: new Date().toISOString(),
      followers: 1200,
      totalViews: 45000,
      totalVideos: 14,
    });
    store.upsertVideoMetric({
      channelId: "acme-studio",
      platform: "youtube",
      remoteId: "yt-101",
      title: "Why 3 Bridges Collapsed in 1907",
      views: 18500,
      likes: 910,
      comments: 64,
      shares: 45,
      saves: 120,
      capturedAt: new Date().toISOString(),
    });

    const intel = buildVideoIntelligence(store, { channelId: "acme-studio" });
    assert.equal(intel.hasLiveData, true);
    assert.equal(intel.summary.totalViews, 45000);
    assert.equal(intel.crossPlatformGaps.length, 1);
    assert.deepEqual(intel.crossPlatformGaps[0].missingOn, ["reddit"]);

    const rss = parseRssOrAtomXml(`<?xml version="1.0"?><rss><channel><item><guid>g1</guid><title>Release Notes</title><link>https://example.com/1</link></item></channel></rss>`);
    assert.equal(rss.length, 1);
    assert.equal(rss[0].guid, "g1");

    const chFile = join(dir, "channels.json");
    writeFileSync(
      chFile,
      JSON.stringify({
        groups: [{ id: "demo", name: "Demo", color: "#10B981" }],
        channels: [{ id: "demo-ch", name: "Demo Brand", groupId: "demo", connections: [{ platform: "threads", handle: "@demobrand" }] }],
      }),
    );
    const imp = store.importChannelsFile(chFile);
    assert.equal(imp.channels, 1);
    assert.equal(store.getChannel("demo-ch")?.connections[0].platform, "threads");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listRunnableJobs dispatches just-in-time across all platforms, recovers running jobs, and fires plugs", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-store-jit-"));
  const store = new VesperaStore(join(dir, "test.sqlite"), join(dir, "profiles"));

  try {
    store.upsertChannel({ id: "creator-a", name: "Creator A" });
    for (const plat of ["youtube", "tiktok", "x", "instagram", "facebook"]) {
      store.upsertConnection({
        channelId: "creator-a",
        platform: plat,
        handle: `@creator_${plat}`,
        enabled: plat !== "facebook",
      });
    }

    const dueAt = "2026-11-26T10:00:00-05:00";
    const futureAt = "2026-11-27T10:00:00-05:00";
    for (const plat of ["youtube", "tiktok", "x", "instagram", "facebook"]) {
      store.enqueueJob({
        channelId: "creator-a",
        videoId: "due-vid",
        title: "Due Episode",
        platform: plat,
        targetDate: "2026-11-26",
        publishAt: dueAt,
      });
      store.enqueueJob({
        channelId: "creator-a",
        videoId: "future-vid",
        title: "Future Episode",
        platform: plat,
        targetDate: "2026-11-27",
        publishAt: futureAt,
      });
    }

    // 5 minutes before slot: nothing runnable yet
    assert.equal(store.listRunnableJobs("2026-11-26T09:55:00-05:00").length, 0);

    // At slot: only the 4 enabled due jobs run (facebook disabled; future jobs wait)
    const dueNow = store.listRunnableJobs("2026-11-26T10:00:00-05:00");
    assert.equal(dueNow.length, 4);
    assert.ok(dueNow.every(j => j.videoId === "due-vid" && j.platform !== "facebook"));

    // Recover stale running job
    const runningTarget = dueNow.find(j => j.platform === "tiktok")!;
    store.saveJob({ ...runningTarget, status: "running" });
    const recovered = store.recoverStaleRunningJobs();
    assert.equal(recovered.length, 1);
    assert.equal(store.getJob(runningTarget.id)?.status, "needs_human_action");
    assert.equal(store.listAttempts(runningTarget.id)[0]?.outcome, "needs_human_action");

    // Automation plug triggers on published job
    const plug = store.upsertPlug({
      name: "TikTok Plug",
      scope: "internal",
      channelId: "creator-a",
      triggerType: "on_publish",
      actionType: "follow_up_comment",
      config: { platforms: ["tiktok"], comment: "Full breakdown on YouTube!", delayMinutes: 5 },
      enabled: true,
    });
    const ttJob = dueNow.find(j => j.platform === "tiktok")!;
    applyPostPublishAutomations(store, { ...ttJob, status: "published" });
    assert.equal(store.listFollowUpComments().length, 1);
    // Nothing posts this comment by itself, so it does not count as done.
    assert.equal(store.listPlugs().find(p => p.id === plug.id)?.runsCount, 0);

    // Verified signed_in check automatically re-queues needs_login jobs for that channel+platform only
    const ytJob = dueNow.find(j => j.platform === "youtube")!;
    const igJob = dueNow.find(j => j.platform === "instagram")!;
    store.updateJob(ytJob.id, { status: "needs_login", lastError: "Redirected to sign-in" });
    store.updateJob(igJob.id, { status: "needs_login", lastError: "Instagram login wall" });
    store.saveSessionCheck({
      channelId: "creator-a",
      platform: "youtube",
      status: "signed_in",
      expectedHandle: "@creator_youtube",
      checkedAt: new Date().toISOString(),
    });
    assert.equal(store.getJob(ytJob.id)?.status, "queued");
    assert.equal(store.getJob(ytJob.id)?.lastError, undefined);
    assert.equal(store.getJob(igJob.id)?.status, "needs_login");

    // The upload that broke off may be public, so a sign-in does not send it again
    store.updateJob(runningTarget.id, { status: "needs_login" });
    assert.equal(store.requeueNeedsLoginJobs("creator-a", "tiktok"), 0);

    // Broken-session failed jobs are also re-queued upon verified sign-in, while permanent failures stay failed
    const brokenFailed = dueNow.find(j => j.platform === "x")!;
    store.updateJob(brokenFailed.id, {
      status: "failed",
      lastError: "YouTube Studio reported 'Oops, something went wrong'",
      attemptsCount: 2,
    });
    store.saveSessionCheck({
      channelId: "creator-a",
      platform: "x",
      status: "signed_in",
      expectedHandle: "@creator_x",
      checkedAt: new Date().toISOString(),
    });
    assert.equal(store.getJob(brokenFailed.id)?.status, "queued");
    assert.equal(store.getJob(brokenFailed.id)?.attemptsCount, 0);

    // listRunnableJobs respects future nextRetryAt backoff
    store.updateJob(brokenFailed.id, {
      status: "queued",
      nextRetryAt: "2026-11-26T10:15:00-05:00",
    });
    assert.equal(
      store.listRunnableJobs("2026-11-26T10:05:00-05:00").some(j => j.id === brokenFailed.id),
      false,
    );
    assert.equal(
      store.listRunnableJobs("2026-11-26T10:16:00-05:00").some(j => j.id === brokenFailed.id),
      true,
    );

    // Automation settings & bulk job operations
    const settings = store.updateAutomationSettings({
      sessionWatchdogEnabled: false,
      sessionWatchdogHours: 6,
      analyticsAutoSyncHours: 12,
      rssAutoSyncMinutes: 30,
    });
    assert.equal(settings.sessionWatchdogEnabled, false);
    assert.equal(settings.sessionWatchdogHours, 6);
    assert.equal(settings.analyticsAutoSyncHours, 12);
    assert.equal(settings.rssAutoSyncMinutes, 30);

    store.updateJob(igJob.id, { status: "failed", lastError: "transient error" });
    assert.equal(store.bulkRetryJobs([igJob.id]), 1);
    assert.equal(store.getJob(igJob.id)?.status, "queued");
    assert.equal(store.bulkRescheduleJobs([igJob.id], "2026-11-28", "2026-11-28T10:00:00-05:00"), 1);
    assert.equal(store.getJob(igJob.id)?.targetDate, "2026-11-28");
    assert.equal(store.bulkCancelJobs([igJob.id]), 1);
    assert.equal(store.getJob(igJob.id)?.status, "cancelled");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildVideoIntelligence groups channels cleanly first, excludes paused platforms, and separates queued vs published", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-intel-"));
  const store = new VesperaStore(join(dir, "test.sqlite"), join(dir, "profiles"));

  try {
    store.upsertChannel({ id: "alpha", name: "Alpha Channel", timezone: "America/Toronto", defaultPostTime: "10:00" });
    store.upsertChannel({ id: "beta", name: "Beta Channel", timezone: "America/Toronto", defaultPostTime: "12:00" });

    store.upsertConnection({ channelId: "alpha", platform: "youtube", handle: "@alpha", enabled: true, adapter: "edge_studio" });
    store.upsertConnection({ channelId: "alpha", platform: "tiktok", handle: "@alpha_tt", enabled: false, adapter: "edge_studio" });
    store.upsertConnection({ channelId: "beta", platform: "youtube", handle: "@beta", enabled: true, adapter: "edge_studio" });

    store.recordChannelSnapshot({ channelId: "alpha", platform: "youtube", capturedAt: "2026-11-29T08:00:00Z", followers: 100, totalViews: 1500, totalLikes: 80, totalVideos: 5 });
    store.recordChannelSnapshot({ channelId: "alpha", platform: "tiktok", capturedAt: "2026-11-29T08:00:00Z", followers: 999, totalViews: 9999, totalVideos: 10 });
    store.recordChannelSnapshot({ channelId: "beta", platform: "youtube", capturedAt: "2026-11-29T08:00:00Z", followers: 25, totalViews: 300, totalVideos: 1 });

    // 1 published job on beta (nothing scheduled!)
    store.enqueueJob({
      channelId: "beta",
      videoId: "b1",
      episode: "B-01",
      title: "Old Beta Post",
      platform: "youtube",
      targetDate: "2026-11-25",
      publishAt: "2026-11-25T12:00:00-05:00",
      status: "published",
    });
    // 1 queued job on alpha
    store.enqueueJob({
      channelId: "alpha",
      videoId: "a1",
      episode: "A-01",
      title: "Queued Alpha Post",
      platform: "youtube",
      targetDate: "2026-11-29",
      publishAt: "2026-11-29T10:00:00-05:00",
      status: "queued",
    });

    const intel = buildVideoIntelligence(store);
    assert.equal(intel.summary.totalFollowers, 125);
    assert.equal(intel.summary.totalViews, 1800);
    assert.equal(intel.channelBreakdown.length, 2);

    const alphaGrp = intel.channelBreakdown.find(c => c.channelId === "alpha")!;
    assert.equal(alphaGrp.activePlatformCount, 1);
    assert.equal(alphaGrp.pausedPlatformCount, 1);
    assert.equal(alphaGrp.totalFollowers, 100);
    assert.equal(alphaGrp.queuedJobs, 1);
    assert.equal(alphaGrp.queuedEpisodes, 1);
    assert.equal(alphaGrp.publishedJobs, 0);

    const betaGrp = intel.channelBreakdown.find(c => c.channelId === "beta")!;
    assert.equal(betaGrp.queuedJobs, 0);
    assert.equal(betaGrp.publishedJobs, 1);

    // Channel Playbooks, Learnings, retention carry-forward, and enriched brief
    const savedPb = store.upsertChannelPlaybook({
      channelId: "alpha",
      targetDurationSec: "45-50s",
      hookFormula: "Open directly on the concrete failure at 0.0s.",
      winningLanes: ["Infra debugging", "Local AI"],
      avoidPatterns: ["Date-first intros"],
      visualRules: ["Animated diagram above captions"],
      packagingNotes: "Use crisp numbers in title.",
    });
    assert.equal(savedPb.targetDurationSec, "45-50s");

    const savedLearning = store.upsertChannelLearning({
      channelId: "alpha",
      category: "hook",
      confidence: "high",
      title: "Fresh scripts beat recycled takes",
      insight: "Original scripts averaged 6x views over recycled clips.",
      evidence: "1100 vs 180 views",
      actionRule: "Always write fresh pain-first openings.",
    });
    assert.equal(savedLearning.status, "active");

    store.upsertVideoMetric({
      channelId: "alpha",
      platform: "youtube",
      remoteId: "vid12345678",
      title: "Old Beta Post",
      views: 1000,
      likes: 25,
      comments: 2,
      shares: 0,
      saves: 0,
      avgWatchSeconds: 42,
      retentionPct: 86.5,
      viewedVsSwipedPct: 71.2,
      capturedAt: "2026-12-05T12:00:00Z",
    });
    // Subsequent partial upsert with likes=0 and undefined retention preserves prior likes & retention
    const mergedMetric = store.upsertVideoMetric({
      channelId: "alpha",
      platform: "youtube",
      remoteId: "vid12345678",
      title: "Old Beta Post",
      views: 1100,
      likes: 0,
      comments: 0,
      shares: 0,
      saves: 0,
      capturedAt: "2026-12-06T12:00:00Z",
    });
    assert.equal(mergedMetric.likes, 25);
    assert.equal(mergedMetric.retentionPct, 86.5);
    assert.equal(mergedMetric.viewedVsSwipedPct, 71.2);

    const alphaIntel = buildVideoIntelligence(store, { channelId: "alpha" });
    assert.equal(alphaIntel.playbooks.length, 1);
    assert.equal(alphaIntel.learnings.length, 1);
    assert.equal(alphaIntel.retentionSummary.measuredVideos, 1);
    assert.match(alphaIntel.markdownBrief, /Channel Creative Playbooks/);
    assert.match(alphaIntel.markdownBrief, /Fresh scripts beat recycled takes/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

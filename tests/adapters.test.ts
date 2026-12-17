import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildLinuxBrowserConnectArgs,
  buildNativeEdgeLoginArgs,
  clearProfileSessionRestore,
  decidePublishTiming,
  detectAuthOrChallengeSnapshot,
  detectYouTubeStudioBrokenState,
  extractTimeHHMM,
  extractYouTubeChannelIdFromUrl,
  formatFriendlyError,
  formatMonthDayYear,
  formatTime12h,
  isBlankDomSnapshot,
  isVerticalCropPreserved,
  normalizeYouTubeDescriptionForChapters,
  resolveYouTubeChannelIdFromHandle,
  truncateAtWordBoundary,
  verifyExpectedHandle,
  verifyNonYouTubeHandleIfObserved,
  verifyYouTubeChannelIdentity,
  X_COMPOSER_DIALOG_SELECTOR,
  X_EDITOR_SELECTOR,
  X_FILE_INPUT_SELECTOR,
  X_POST_BUTTON_DIALOG_SELECTOR,
  X_POST_BUTTON_INLINE_SELECTOR,
  YOUTUBE_CAPTIONS_DONE_SELECTOR,
  YOUTUBE_STRAY_MODAL_CLOSE_SELECTOR,
  YOUTUBE_SUBTITLES_BUTTON_SELECTOR,
} from "../src/adapters/edge-studio.js";
import {
  parseDurationToSeconds,
  parseInstagramProfileSummary,
  parsePercentageMetric,
  parseRedditAboutJson,
  parseTikTokRehydrationJson,
  parseXProfileMetrics,
  parseYouTubeLikesCell,
  parseYouTubePublicChannelHtml,
  parseYouTubeWatchPageStats,
} from "../src/analytics/collector.js";
import { parseCompactMetric } from "../src/analytics/collector.js";
import { buildWebhookRequestBody, isDiscordWebhookUrl } from "../src/automations/engine.js";
import { PRIORITY_PLATFORM_IDS } from "../src/platforms/registry.js";
import { isTransientRetryableError } from "../src/worker.js";

test("Edge args omit automation flags and handle/auth/time utilities behave safely", () => {
  const args = buildNativeEdgeLoginArgs("/tmp/profile-a", ["https://studio.youtube.com/"]);
  assert.ok(args.includes("--user-data-dir=/tmp/profile-a"));
  assert.ok(args.includes("--disable-extensions"));
  assert.ok(args.includes("--disable-sync"));
  assert.ok(args.includes("--disable-features=msImplicitSignIn,msAutoSignIn"));
  assert.ok(args.includes("--disable-session-crashed-bubble"));
  assert.ok(args.includes("--hide-crash-restore-bubble"));
  assert.ok(args.includes("--no-restore-last-session"));
  assert.equal(args.some(a => a.includes("enable-automation")), false);

  const linuxArgs = buildLinuxBrowserConnectArgs("/data/profiles/demo", ["https://example.com/"]);
  assert.ok(linuxArgs.includes("--user-data-dir=/data/profiles/demo"));
  assert.ok(linuxArgs.includes("--no-sandbox"));
  assert.ok(linuxArgs.includes("--disable-dev-shm-usage"));
  assert.ok(linuxArgs.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(linuxArgs.includes("https://example.com/"));
  assert.equal(linuxArgs.some(a => a.includes("enable-automation")), false);

  assert.equal(
    detectAuthOrChallengeSnapshot(
      "https://studio.youtube.com/channel/UC123",
      "Verify it's you. To continue, we need to confirm it's really you",
      "youtube",
    ).status,
    "challenge",
  );

  assert.equal(detectAuthOrChallengeSnapshot("https://accounts.google.com/v3/signin", "", "youtube").status, "logged_out");
  assert.equal(detectAuthOrChallengeSnapshot("https://www.tiktok.com/", "Verify you are human", "tiktok").status, "challenge");
  assert.equal(detectAuthOrChallengeSnapshot("https://www.reddit.com/submit", "Create post", "reddit").status, "signed_in");
  assert.equal(
    detectAuthOrChallengeSnapshot(
      "https://www.reddit.com/submit?js_challenge=1&jsc_token=abc",
      "",
      "reddit",
    ).status,
    "logged_out",
  );
  assert.equal(
    detectAuthOrChallengeSnapshot(
      "https://studio.youtube.com/",
      "Improve your experience. You are using an unsupported browser or an old browser version.",
      "youtube",
    ).status,
    "challenge",
  );
  assert.equal(
    detectAuthOrChallengeSnapshot(
      "https://www.reddit.com/",
      "You've been blocked by network security.",
      "reddit",
    ).status,
    "challenge",
  );
  assert.equal(
    detectAuthOrChallengeSnapshot(
      "https://www.reddit.com/login/",
      "Welcome back! You are already logged in and will be redirected back to Reddit shortly.",
      "reddit",
    ).status,
    "signed_in",
  );

  assert.equal(verifyExpectedHandle("@AcmeStudio", "acmestudio").ok, true);
  assert.equal(verifyExpectedHandle("@WrongAccount", "acmestudio").ok, false);

  assert.deepEqual(formatMonthDayYear("2026-11-24"), { monthName: "Nov", day: 24, year: 2026 });
  assert.equal(formatTime12h("10:00"), "10:00 AM");
  assert.equal(formatTime12h("14:30"), "2:30 PM");

  assert.equal(parseCompactMetric("1.5K"), 1500);
  assert.equal(parseCompactMetric("2.4M"), 2400000);
  assert.deepEqual([...PRIORITY_PLATFORM_IDS], ["facebook", "tiktok", "reddit", "instagram", "youtube", "x", "threads"]);

  assert.equal(truncateAtWordBoundary("alpha beta gamma delta", 14), "alpha beta");
  assert.equal(
    isVerticalCropPreserved({ videoWidth: 1080, videoHeight: 1920, frameWidth: 520, frameHeight: 520 }),
    false,
  );
  assert.equal(
    isVerticalCropPreserved({ videoWidth: 1080, videoHeight: 1920, frameWidth: 380, frameHeight: 675 }),
    true,
  );
});

test("clearProfileSessionRestore removes stale Edge tab-restore files while preserving auth storage", () => {
  const dir = mkdtempSync(join(tmpdir(), "vespera-edge-session-"));
  try {
    const defaultDir = join(dir, "Default");
    const sessionsDir = join(defaultDir, "Sessions");
    const networkDir = join(defaultDir, "Network");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(networkDir, { recursive: true });

    writeFileSync(join(sessionsDir, "Session_1"), "stale-session", "utf8");
    writeFileSync(join(sessionsDir, "Tabs_1"), "stale-tabs", "utf8");
    writeFileSync(join(defaultDir, "Last Session"), "legacy-session", "utf8");
    writeFileSync(
      join(defaultDir, "Preferences"),
      JSON.stringify({
        session: { restore_on_startup: 1 },
        profile: { exit_type: "Crashed" },
        signin: { allowed: true },
        sync: { requested: true },
      }),
      "utf8",
    );
    writeFileSync(join(networkDir, "Cookies"), "keep-me", "utf8");

    clearProfileSessionRestore(dir);

    assert.equal(existsSync(join(sessionsDir, "Session_1")), false);
    assert.equal(existsSync(join(sessionsDir, "Tabs_1")), false);
    assert.equal(existsSync(join(defaultDir, "Last Session")), false);

    const updatedPrefs = JSON.parse(readFileSync(join(defaultDir, "Preferences"), "utf8")) as {
      session?: { restore_on_startup?: number };
      profile?: { exit_type?: string; exited_cleanly?: boolean };
      signin?: { allowed?: boolean; allowed_on_next_startup?: boolean };
      sync?: { requested?: boolean };
    };
    assert.equal(updatedPrefs.session?.restore_on_startup, 5);
    assert.equal(updatedPrefs.profile?.exit_type, "Normal");
    assert.equal(updatedPrefs.profile?.exited_cleanly, true);
    assert.equal(updatedPrefs.signin?.allowed, false);
    assert.equal(updatedPrefs.signin?.allowed_on_next_startup, false);
    assert.equal(updatedPrefs.sync?.requested, false);

    assert.equal(existsSync(join(networkDir, "Cookies")), true);
    assert.equal(readFileSync(join(networkDir, "Cookies"), "utf8"), "keep-me");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeYouTubeDescriptionForChapters places valid chapters before links and validates constraints", () => {
  const withLinksFirst = [
    "Intro text.",
    "",
    "Links\nDocs: https://omakase-plus.jhinx.dev\nRepo: https://github.com/JhinxDev/omakase-plus",
    "",
    "Chapters\n0:00\u00a0Why I built it\n0:20 Overview\n1:14 Architecture",
    "",
    "Outro text.",
  ].join("\n");

  const fixed = normalizeYouTubeDescriptionForChapters(withLinksFirst);
  assert.equal(fixed.reordered, true);
  assert.equal(fixed.chapterCount, 3);
  assert.deepEqual(fixed.warnings, []);
  assert.ok(fixed.text.indexOf("0:00 Why I built it") < fixed.text.indexOf("https://omakase-plus.jhinx.dev"));

  const alreadyGood = normalizeYouTubeDescriptionForChapters(fixed.text);
  assert.equal(alreadyGood.reordered, false);
  assert.equal(alreadyGood.chapterCount, 3);
  assert.deepEqual(alreadyGood.warnings, []);

  const tooShortGap = normalizeYouTubeDescriptionForChapters(
    "Chapters\n0:00 Intro\n0:06 Too fast\n1:00 End",
  );
  assert.equal(tooShortGap.warnings.length, 1);
  assert.match(tooShortGap.warnings[0], /10 seconds/i);

  const missingZero = normalizeYouTubeDescriptionForChapters(
    "Chapters\n0:15 Start late\n1:00 Middle\n2:00 End",
  );
  assert.equal(missingZero.warnings.length, 1);
  assert.match(missingZero.warnings[0], /0:00/);
});

test("extractTimeHHMM and decidePublishTiming enforce just-in-time and past-slot guards", () => {
  assert.equal(extractTimeHHMM("2026-11-26T14:45:00-05:00", "10:00"), "14:45");
  assert.equal(extractTimeHHMM("2026-11-26", "10:00"), "10:00");

  const now = Date.parse("2026-11-26T12:00:00-05:00");
  assert.equal(
    decidePublishTiming({ platform: "youtube", publishAt: "2026-11-26T10:00:00-05:00", publishNowIfPastSlot: true }, now).mode,
    "publish_now",
  );
  assert.equal(
    decidePublishTiming({ platform: "youtube", publishAt: "2026-11-26T10:00:00-05:00", publishNowIfPastSlot: false }, now).mode,
    "past_slot_blocked",
  );
  assert.equal(
    decidePublishTiming({ platform: "tiktok", publishAt: "2026-11-26T11:50:00-05:00", publishNowIfPastSlot: false }, now).mode,
    "publish_now",
  );
  assert.equal(
    decidePublishTiming({ platform: "youtube", publishAt: "2026-11-27T10:00:00-05:00", publishNowIfPastSlot: false }, now).mode,
    "schedule_future",
  );
  assert.equal(
    decidePublishTiming({ platform: "youtube", publishAt: "2026-11-26T12:10:00-05:00", publishNowIfPastSlot: false }, now).mode,
    "too_early",
  );
  assert.equal(
    decidePublishTiming({ platform: "tiktok", publishAt: "2026-11-27T10:00:00-05:00", publishNowIfPastSlot: true }, now).mode,
    "too_early",
  );
});

test("YouTube broken-state detection, friendly error formatting, retry classification, and Discord webhooks", () => {
  assert.equal(detectYouTubeStudioBrokenState("Channel dashboard\nOops, something went wrong.\nRetry"), true);
  assert.equal(detectYouTubeStudioBrokenState("We have encountered unexpected problems"), true);
  assert.equal(detectYouTubeStudioBrokenState("Channel dashboard\nCreate\nUpload videos"), false);

  assert.match(formatFriendlyError("Redirected to youtube sign-in URL (https://accounts.google.com/v3/signin)"), /expired/i);
  assert.match(formatFriendlyError("locator.waitFor: Timeout 10000ms exceeded. waiting for locator('#textbox')"), /upload dialog stayed blank/i);

  assert.equal(isTransientRetryableError("YouTube Studio reported 'Oops, something went wrong'"), true);
  assert.equal(isTransientRetryableError("locator.waitFor: Timeout 10000ms exceeded"), true);
  assert.equal(isTransientRetryableError("Missing video file: /data/media/missing.mp4"), false);
  assert.equal(isTransientRetryableError("Video SHA-256 mismatch"), false);

  assert.equal(isDiscordWebhookUrl("https://discord.com/api/webhooks/12345/abcdef"), true);
  assert.equal(isDiscordWebhookUrl("https://example.invalid/webhook"), false);

  const discordBody = JSON.parse(
    buildWebhookRequestBody("https://discord.com/api/webhooks/12345/abcdef", "session.expired", {
      channelId: "past-patterns",
      platform: "youtube",
      message: "Session expired",
    }),
  ) as { username: string; embeds: Array<{ title: string; color: number; fields: Array<{ name: string; value: string }> }> };
  assert.equal(discordBody.username, "Vespera");
  assert.equal(discordBody.embeds.length, 1);
  assert.equal(discordBody.embeds[0].color, 0xf43f5e);
  assert.ok(discordBody.embeds[0].fields.some(f => f.name === "Workspace" && f.value === "past-patterns"));

  const genericBody = JSON.parse(
    buildWebhookRequestBody("https://example.invalid/webhook", "job.published", { jobId: "1" }),
  ) as { event: string; data: { jobId: string } };
  assert.equal(genericBody.event, "job.published");
  assert.equal(genericBody.data.jobId, "1");
});

test("Fail-closed YouTube channel ID lock and wrong_account guards reject mismatched Brand Accounts", async () => {
  assert.equal(
    extractYouTubeChannelIdFromUrl("https://studio.youtube.com/channel/UCNLqv1r7rXSSFPFjMHO-Okw/videos/upload"),
    "UCNLqv1r7rXSSFPFjMHO-Okw",
  );
  assert.equal(extractYouTubeChannelIdFromUrl("https://studio.youtube.com/"), undefined);

  // Exact locked UC ID match passes even if Studio display title ('Jhinx') differs from workspace name ('jhinx.dev')
  const jhinxMatch = verifyYouTubeChannelIdentity({
    expectedHandle: "@JhinxDev",
    expectedChannelName: "jhinx.dev",
    expectedChannelId: "UC2nLZUCaR9dGO_0AsGskZjg",
    observedHandle: "Jhinx",
    observedChannelId: "UC2nLZUCaR9dGO_0AsGskZjg",
  });
  assert.equal(jhinxMatch.ok, true);

  // Mismatched UC channel ID fails closed (the exact Past Patterns -> Jhinx regression case)
  const wrongBrandAccount = verifyYouTubeChannelIdentity({
    expectedHandle: "@PastPatternsArchive",
    expectedChannelName: "Past Patterns",
    expectedChannelId: "UCNLqv1r7rXSSFPFjMHO-Okw",
    observedHandle: "Jhinx",
    observedChannelId: "UC2nLZUCaR9dGO_0AsGskZjg",
  });
  assert.equal(wrongBrandAccount.ok, false);
  assert.match(wrongBrandAccount.reason ?? "", /Wrong YouTube channel active/i);

  // Missing observed channel ID when locked fails closed
  const missingObservedId = verifyYouTubeChannelIdentity({
    expectedHandle: "@PastPatternsArchive",
    expectedChannelId: "UCNLqv1r7rXSSFPFjMHO-Okw",
    observedHandle: "Past Patterns",
  });
  assert.equal(missingObservedId.ok, false);

  // Offline fallback without locked UC ID fails closed when handle/name mismatch
  const offlineWrong = verifyYouTubeChannelIdentity({
    expectedHandle: "@PastPatternsArchive",
    expectedChannelName: "Past Patterns",
    observedHandle: "Jhinx",
  });
  assert.equal(offlineWrong.ok, false);

  // Offline resolution via handle HTML mock
  const resolvedId = await resolveYouTubeChannelIdFromHandle("@SampleBrandHandle", (async () => ({
    ok: true,
    text: async () => '{"externalId":"UC1234567890abcdefghij"}',
  })) as unknown as typeof fetch);
  assert.equal(resolvedId, "UC1234567890abcdefghij");

  // Non-YouTube profile-header handle check
  assert.equal(verifyNonYouTubeHandleIfObserved("@stewieslab", undefined, "tiktok").ok, true);
  assert.equal(verifyNonYouTubeHandleIfObserved("@stewieslab", "@stewieslab", "tiktok").ok, true);
  assert.equal(verifyNonYouTubeHandleIfObserved("@stewieslab", "@otheraccount", "tiktok").ok, false);

  // Wrong-account errors must never auto-retry
  assert.equal(isTransientRetryableError("Wrong YouTube channel active: saw 'Jhinx'"), false);
  assert.equal(isTransientRetryableError("wrong_account detected"), false);

  // Discord alert meta for session.wrong_account
  const wrongDiscord = JSON.parse(
    buildWebhookRequestBody("https://discord.com/api/webhooks/12345/abcdef", "session.wrong_account", {
      channelId: "past-patterns",
      platform: "youtube",
      message: "Wrong YouTube channel active",
    }),
  ) as { embeds: Array<{ title: string; color: number }> };
  assert.match(wrongDiscord.embeds[0].title, /Wrong Channel/i);
  assert.equal(wrongDiscord.embeds[0].color, 0xf43f5e);
});

test("multi-platform analytics collector parsers extract followers, likes, views, and videos cleanly", () => {
  assert.equal(parseYouTubeLikesCell("100.0%\n12 likes"), 12);
  assert.equal(parseYouTubeLikesCell("94.1% (16)"), 16);
  assert.equal(parseYouTubeLikesCell("98.0%"), 0);

  const ytHtml = `
    {"subscriberCountText":{"simpleText":"1.24K subscribers"},
     "videosCountText":{"runs":[{"text":"42 videos"}]},
     "viewCountText":"19,450 views"}
  `;
  const ytParsed = parseYouTubePublicChannelHtml(ytHtml);
  assert.equal(ytParsed.followers, 1240);
  assert.equal(ytParsed.totalVideos, 42);
  assert.equal(ytParsed.totalViews, 19450);

  const ttHtml = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">${JSON.stringify({
    __DEFAULT_SCOPE__: {
      "webapp.user-detail": {
        userInfo: { stats: { followerCount: 312, heartCount: 4890, videoCount: 27 } },
      },
    },
  })}</script>`;
  const ttParsed = parseTikTokRehydrationJson(ttHtml);
  assert.equal(ttParsed.followers, 312);
  assert.equal(ttParsed.totalLikes, 4890);
  assert.equal(ttParsed.totalVideos, 27);

  const igHtml = `<meta name="description" content="15 Followers, 2 Following, 24 Posts - See Instagram photos">`;
  const igParsed = parseInstagramProfileSummary(igHtml, "");
  assert.equal(igParsed.followers, 15);
  assert.equal(igParsed.totalVideos, 24);

  const xParsed = parseXProfileMetrics("38 posts\n112 Following\n245 Followers");
  assert.equal(xParsed.followers, 245);
  assert.equal(xParsed.totalVideos, 38);

  const rdParsed = parseRedditAboutJson(
    { data: { total_karma: 184, subreddit: { subscribers: 19 } } },
    {
      data: {
        children: [
          { data: { id: "abc123", title: "Vespera Showcase", permalink: "/r/selfhosted/comments/abc123/vespera/", ups: 45, num_comments: 9 } },
        ],
      },
    },
  );
  assert.equal(rdParsed.followers, 19);
  assert.equal(rdParsed.karma, 184);
  assert.equal(rdParsed.totalVideos, 1);
  assert.equal(rdParsed.posts[0].likes, 45);
  assert.equal(rdParsed.posts[0].comments, 9);

  assert.equal(parseDurationToSeconds("0:48"), 48);
  assert.equal(parseDurationToSeconds("1:05"), 65);
  assert.equal(parsePercentageMetric("74.2%"), 74.2);

  const watchStats = parseYouTubeWatchPageStats(
    '{"viewCount":"1357","lengthSeconds":"55"} aria-label="like this video along with 21 other people"',
  );
  assert.equal(watchStats.views, 1357);
  assert.equal(watchStats.likes, 21);
  assert.equal(watchStats.durationSeconds, 55);
});

test("YouTube subtitles selector excludes Shorts related-video Add button and formats pointer interception", () => {
  assert.match(YOUTUBE_SUBTITLES_BUTTON_SELECTOR, /#subtitles-button/);
  assert.doesNotMatch(YOUTUBE_SUBTITLES_BUTTON_SELECTOR, /ytcp-uploads-video-elements\s+(?:button|ytcp-button)/i);
  assert.doesNotMatch(YOUTUBE_SUBTITLES_BUTTON_SELECTOR, /shorts-content-links/i);
  assert.match(YOUTUBE_CAPTIONS_DONE_SELECTOR, /ytve-captions-editor-modal/);
  assert.match(YOUTUBE_STRAY_MODAL_CLOSE_SELECTOR, /ytve-captions-editor-modal.*:visible/);
  assert.match(YOUTUBE_STRAY_MODAL_CLOSE_SELECTOR, /ytcp-video-pick-dialog.*:visible/);
  assert.match(
    formatFriendlyError("<div class=\"footer\"></div> from <ytcp-video-pick-dialog> subtree intercepts pointer events"),
    /popup blocked the upload button/i,
  );
  assert.equal(isBlankDomSnapshot(""), true);
  assert.equal(isBlankDomSnapshot("   \n\t  "), true);
  assert.equal(isBlankDomSnapshot("Sign in to X"), true); // 10 non-whitespace chars < 20
  assert.equal(isBlankDomSnapshot("Home Explore Notifications Messages Profile Post"), false);
  assert.match(
    formatFriendlyError("locator.waitFor: Timeout 20000ms exceeded.\nCall log:\n  - waiting for locator('input[type=\"file\"][data-testid=\"fileInput\"], input[type=\"file\"]').first()"),
    /X composer did not render its upload input/i,
  );
  assert.equal(X_COMPOSER_DIALOG_SELECTOR, 'div[role="dialog"]');
  assert.match(X_FILE_INPUT_SELECTOR, /fileInput/);
  assert.match(X_EDITOR_SELECTOR, /tweetTextarea_0/);
  assert.match(X_EDITOR_SELECTOR, /role="textbox"/);
  assert.match(X_EDITOR_SELECTOR, /textarea/i);
  assert.match(X_POST_BUTTON_DIALOG_SELECTOR, /^div\[role="dialog"\]/);
  assert.match(X_POST_BUTTON_INLINE_SELECTOR, /tweetButtonInline/);
});

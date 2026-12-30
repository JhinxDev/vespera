import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import {
  normalizeYouTubeBenchmarkHandle,
  parseYouTubeBenchmarkAbout,
  parseYouTubeBenchmarkVideos,
  syncChannelBenchmarks,
} from "../src/analytics/benchmarks.js";
import { buildAnalyticsTimeSeries } from "../src/analytics/timeseries.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createVesperaServer } from "../src/server.js";
import type { ChannelAnalyticsSnapshot, ChannelConfig } from "../src/types.js";
import { boot, tempDir } from "./helpers.js";
import { PublishWorker } from "../src/worker.js";

function makeTestChannels(): ChannelConfig[] {
  const ts = "2026-12-01T00:00:00Z";
  return [
    {
      id: "ch-alpha",
      name: "Channel Alpha",
      timezone: "America/New_York",
      defaultPostTime: "10:00",
      cadenceMode: "scheduled",
      profileDir: "alpha",
      connections: [
        {
          id: "c1",
          channelId: "ch-alpha",
          platform: "youtube",
          handle: "@alpha",
          adapter: "edge_studio",
          enabled: true,
          sessionStatus: "signed_in",
          createdAt: ts,
          updatedAt: ts,
        },
        {
          id: "c2",
          channelId: "ch-alpha",
          platform: "tiktok",
          handle: "@alpha",
          adapter: "edge_studio",
          enabled: false,
          sessionStatus: "unknown",
          createdAt: ts,
          updatedAt: ts,
        },
      ],
      createdAt: ts,
      updatedAt: ts,
    },
  ];
}

test("buildAnalyticsTimeSeries computes daily/weekly/monthly deltas with carry-forward & baseline safety", () => {
  const channels = makeTestChannels();
  const snapshots: ChannelAnalyticsSnapshot[] = [
    // Disabled tiktok should be excluded
    { id: "s0", channelId: "ch-alpha", platform: "tiktok", capturedAt: "2026-11-28T10:00:00Z", totalViews: 9999, followers: 500, rawJson: {} },
    // Baseline Nov 28 = 100 views (0 gain since first observation)
    { id: "s1", channelId: "ch-alpha", platform: "youtube", capturedAt: "2026-11-28T10:00:00Z", totalViews: 100, followers: 10, rawJson: {} },
    // Nov 30 = +200
    { id: "s2", channelId: "ch-alpha", platform: "youtube", capturedAt: "2026-11-30T10:00:00Z", totalViews: 300, followers: 12, rawJson: {} },
    // Partial sync Dec 01 with missing totalViews -> carries forward 300, +0 gain
    { id: "s3", channelId: "ch-alpha", platform: "youtube", capturedAt: "2026-12-01T10:00:00Z", totalViews: undefined, followers: 13, rawJson: {} },
    // Minor compact rounding dip Dec 02 (298 < 300) -> clamped to 0 gain
    { id: "s4", channelId: "ch-alpha", platform: "youtube", capturedAt: "2026-12-02T10:00:00Z", totalViews: 298, followers: 13, rawJson: {} },
    // Dec 05 -> +202 (from carried/updated 298 to 500)
    { id: "s5", channelId: "ch-alpha", platform: "youtube", capturedAt: "2026-12-05T10:00:00Z", totalViews: 500, followers: 20, rawJson: {} },
    // Dec 06 -> +300
    { id: "s6", channelId: "ch-alpha", platform: "youtube", capturedAt: "2026-12-06T10:00:00Z", totalViews: 800, followers: 25, rawJson: {} },
  ];

  const allDaily = buildAnalyticsTimeSeries(snapshots, channels, { range: "all", granularity: "daily" });
  assert.equal(allDaily.elapsedDays, 8); // Nov 28 -> Dec 06
  assert.equal(allDaily.viewsGained, 702); // +200 + 0 + 0 + 202 + 300
  assert.equal(allDaily.followersGained, 15);
  assert.equal(allDaily.viewsPerDay, Math.round(702 / 8));
  assert.equal(allDaily.viewsPerWeek, Math.round((702 / 8) * 7));
  assert.equal(allDaily.channelDeltas["ch-alpha"]?.viewsGained, 702);
  assert.equal(allDaily.buckets.length, 6);
  assert.equal(allDaily.buckets[2]?.totalViews, 300); // null sync preserved 300

  const weekly = buildAnalyticsTimeSeries(snapshots, channels, { range: "all", granularity: "weekly" });
  assert.equal(weekly.buckets.length, 2); // week of Nov 23 (Nov 28) & week of Nov 30 (Nov 30..Dec 06)
  assert.equal(weekly.buckets[1]?.viewsGained, 702);

  const monthly = buildAnalyticsTimeSeries(snapshots, channels, { range: "all", granularity: "monthly" });
  assert.equal(monthly.buckets.length, 2); // 2026-11 & 2026-12
  assert.equal(monthly.buckets[0]?.key, "2026-11");
  assert.equal(monthly.buckets[1]?.key, "2026-12");

  const sevenDay = buildAnalyticsTimeSeries(snapshots, channels, { range: "7d", granularity: "daily" });
  assert.equal(sevenDay.startDate, "2026-11-30");
  assert.equal(sevenDay.endDate, "2026-12-06");
  assert.equal(sevenDay.elapsedDays, 8); // anchor prior day 2026-11-28 -> 2026-12-06
});

test("YouTube benchmark parsers normalize handles and extract about/shorts metadata", () => {
  assert.deepEqual(normalizeYouTubeBenchmarkHandle("https://www.youtube.com/@ExamplePeer/shorts"), {
    handle: "@ExamplePeer",
    channelUrl: "https://www.youtube.com/@ExamplePeer",
  });
  assert.deepEqual(normalizeYouTubeBenchmarkHandle("ExamplePeer"), {
    handle: "@ExamplePeer",
    channelUrl: "https://www.youtube.com/@ExamplePeer",
  });

  const aboutHtml = `
    <html>
      <meta property="og:title" content="Example Peer Lab">
      <script>var ytInitialData = {"metadata":{"aboutChannelViewModel":{"subscriberCountText":"1.25M subscribers","viewCountText":"48,500,000 views","videoCountText":"412 videos","canonicalChannelUrl":"http://www.youtube.com/@ExamplePeer"}}};</script>
    </html>
  `;
  const about = parseYouTubeBenchmarkAbout(aboutHtml);
  assert.equal(about.displayName, "Example Peer Lab");
  assert.equal(about.subscribers, 1_250_000);
  assert.equal(about.totalViews, 48_500_000);
  assert.equal(about.totalVideos, 412);
  assert.equal(about.channelUrl, "https://www.youtube.com/@ExamplePeer");

  const shortsHtml = `
    <script>var ytInitialData = {"contents":[
      {"shortsLockupViewModel":{"overlayMetadata":{"primaryText":{"content":"Why DNS Fails in 40 Seconds"},"secondaryText":{"content":"820K views"}},"onTap":{"innertubeCommand":{"reelWatchEndpoint":{"videoId":"abc123XYZ"}}}}},
      {"shortsLockupViewModel":{"overlayMetadata":{"primaryText":{"content":"5 Linux Flags That Save Time"},"secondaryText":{"content":"1.4M views"}},"onTap":{"innertubeCommand":{"reelWatchEndpoint":{"videoId":"def456UVW"}}}}},
      {"shortsLockupViewModel":{"overlayMetadata":{"primaryText":{"content":"How TCP Retries Work?"},"secondaryText":{"content":"210K views"}},"onTap":{"innertubeCommand":{"reelWatchEndpoint":{"videoId":"ghi789RST"}}}}}
    ]};</script>
  `;
  const parsed = parseYouTubeBenchmarkVideos(shortsHtml, true);
  assert.equal(parsed.videos.length, 3);
  assert.equal(parsed.videos[0]?.id, "def456UVW");
  assert.equal(parsed.videos[0]?.views, 1_400_000);
  assert.equal(parsed.videos[0]?.hookStyle, "Number / Stat");
  assert.equal(parsed.avgRecentViews, 820_000);
});

test("a similar channel that cannot be read is named and keeps its numbers", async t => {
  const { store } = boot(t, tempDir(t));
  store.upsertChannel({ id: "host", name: "Host" });
  for (const name of ["Good", "Blocked"]) {
    store.upsertChannelBenchmark({
      channelId: "host", platform: "youtube", handle: `@${name}`, displayName: name,
      channelUrl: `https://www.youtube.com/@${name}`, subscribers: 5,
    });
  }
  const page = `<script>var ytInitialData = {"metadata":{"aboutChannelViewModel":{"subscriberCountText":"9 subscribers"}}};</script>`;
  t.mock.method(globalThis, "fetch", async (url: string | URL) =>
    String(url).includes("@Good") ? new Response(page) : new Response("", { status: 429 }));
  const { benchmarks, errors } = await syncChannelBenchmarks(store, "host");
  assert.deepEqual(errors.map(error => error.handle), ["@Blocked"]);
  assert.deepEqual(Object.fromEntries(benchmarks.map(b => [b.handle, b.subscribers])), { "@Good": 9, "@Blocked": 5 });
});

test("Benchmark REST API and MCP tools manage peer benchmarks cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-bench-"));
  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const store = new VesperaStore(config.dbPath, config.profilesDir);
  const edge = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter());
  const server = createVesperaServer({ config, store, edgeAdapter: edge, worker });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    store.upsertChannel({ id: "peer-host", name: "Peer Host" });

    const createRes = await fetch(`${base}/api/channels/peer-host/benchmarks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        handle: "@ExamplePeer",
        displayName: "Example Peer",
        nicheNote: "Strong numeric titles",
        takeaways: ["Lead with failure consequence in first 2 seconds"],
        skipSync: true,
      }),
    }).then(r => r.json() as Promise<{ ok: boolean; benchmark: { id: string; handle: string } }>);

    assert.equal(createRes.ok, true);
    assert.equal(createRes.benchmark.handle, "@ExamplePeer");

    const intelRes = await fetch(`${base}/api/analytics/intelligence?channelId=peer-host&range=30d&granularity=weekly`).then(
      r => r.json() as Promise<{ ok: boolean; report: { timeSeries: { range: string; granularity: string }; benchmarks: unknown[]; markdownBrief: string } }>,
    );
    assert.equal(intelRes.ok, true);
    assert.equal(intelRes.report.timeSeries.range, "30d");
    assert.equal(intelRes.report.timeSeries.granularity, "weekly");
    assert.equal(intelRes.report.benchmarks.length, 1);
    assert.match(intelRes.report.markdownBrief, /## Niche Reference Benchmarks/);

    const mcpList = (await handleMcpRequest(store, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "vespera_list_benchmarks", arguments: { channelId: "peer-host" } },
    })) as { result: { content: Array<{ text: string }> } };
    const parsedMcp = JSON.parse(mcpList.result.content[0].text) as { benchmarks: Array<{ handle: string }> };
    assert.equal(parsedMcp.benchmarks[0]?.handle, "@ExamplePeer");

    const delRes = await fetch(`${base}/api/benchmarks/${encodeURIComponent(createRes.benchmark.id)}`, {
      method: "DELETE",
    }).then(r => r.json() as Promise<{ ok: boolean }>);
    assert.equal(delRes.ok, true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildAnalyticsTimeSeries preserves intra-day growth across YouTube viewsBasis switch (28d -> lifetime)", () => {
  const channels = makeTestChannels();
  const snapshots: ChannelAnalyticsSnapshot[] = [
    {
      id: "b1",
      channelId: "ch-alpha",
      platform: "youtube",
      capturedAt: "2026-12-15T19:36:00Z",
      totalViews: 14300,
      followers: 37,
      rawJson: { viewsBasis: "legacy_28d" },
    },
    {
      id: "b2",
      channelId: "ch-alpha",
      platform: "youtube",
      capturedAt: "2026-12-16T00:46:00Z",
      totalViews: 16818,
      followers: 37,
      rawJson: { viewsBasis: "lifetime" },
    },
    {
      id: "b3",
      channelId: "ch-alpha",
      platform: "youtube",
      capturedAt: "2026-12-16T19:38:00Z",
      totalViews: 17398,
      followers: 37,
      rawJson: { viewsBasis: "lifetime" },
    },
    {
      id: "b4",
      channelId: "ch-alpha",
      platform: "youtube",
      capturedAt: "2026-12-17T19:42:00Z",
      totalViews: 18663,
      followers: 38,
      rawJson: { viewsBasis: "lifetime" },
    },
  ];

  const series = buildAnalyticsTimeSeries(snapshots, channels, { range: "7d", granularity: "daily" });
  const dec16 = series.buckets.find(b => b.key === "2026-12-16");
  const dec17 = series.buckets.find(b => b.key === "2026-12-17");
  assert.equal(dec16?.viewsGained, 580);
  assert.equal(dec17?.viewsGained, 1265);
  assert.equal(series.viewsGained, 1845);
});

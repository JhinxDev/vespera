import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildYouTubeVideoEditUrl,
  EdgeStudioAdapter,
  extractYouTubeVideoId,
  isYouTubeVideoAlreadyMissingSnapshot,
  YOUTUBE_DELETE_FOREVER_CONFIRM_BUTTON_SELECTOR,
  YOUTUBE_DELETE_FOREVER_CONFIRM_CHECKBOX_SELECTOR,
  YOUTUBE_DELETE_FOREVER_MENU_ITEM_SELECTOR,
  YOUTUBE_VIDEO_OPTIONS_BUTTON_SELECTOR,
} from "../src/adapters/edge-studio.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createVesperaServer } from "../src/server.js";
import type { ExecutionResult, RemoteDeleteResult } from "../src/types.js";
import { PublishWorker } from "../src/worker.js";

test("YouTube video ID, edit URL, missing snapshot helpers, and selector constants", () => {
  assert.equal(extractYouTubeVideoId("fcFlOWo8Kqg"), "fcFlOWo8Kqg");
  assert.equal(extractYouTubeVideoId("https://youtu.be/fcFlOWo8Kqg"), "fcFlOWo8Kqg");
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/watch?v=fcFlOWo8Kqg&t=12s"), "fcFlOWo8Kqg");
  assert.equal(extractYouTubeVideoId("https://youtube.com/shorts/fX3Eg_Ootjw?feature=share"), "fX3Eg_Ootjw");
  assert.equal(extractYouTubeVideoId("https://studio.youtube.com/video/fX3Eg_Ootjw/edit"), "fX3Eg_Ootjw");
  assert.equal(extractYouTubeVideoId("not-a-valid-id"), null);
  assert.equal(extractYouTubeVideoId("https://example.com/watch?v=fcFlOWo8Kqg"), null);
  assert.equal(extractYouTubeVideoId(""), null);

  assert.equal(buildYouTubeVideoEditUrl("fcFlOWo8Kqg"), "https://studio.youtube.com/video/fcFlOWo8Kqg/edit");

  assert.equal(
    isYouTubeVideoAlreadyMissingSnapshot(
      "https://studio.youtube.com/video/abc12345678/edit",
      "Oops, something went wrong. Video not found.",
      "abc12345678",
    ),
    true,
  );
  assert.equal(
    isYouTubeVideoAlreadyMissingSnapshot(
      "https://studio.youtube.com/channel/UC12345678901234567890/videos/upload",
      "Channel content",
      "abc12345678",
    ),
    true,
  );
  assert.equal(
    isYouTubeVideoAlreadyMissingSnapshot(
      "https://studio.youtube.com/video/abc12345678/edit",
      "Video details Title Description",
      "abc12345678",
    ),
    false,
  );

  assert.match(YOUTUBE_VIDEO_OPTIONS_BUTTON_SELECTOR, /Options/i);
  assert.match(YOUTUBE_DELETE_FOREVER_MENU_ITEM_SELECTOR, /Delete forever/i);
  assert.ok(YOUTUBE_DELETE_FOREVER_MENU_ITEM_SELECTOR.includes(':text-is("Delete")'));
  assert.match(YOUTUBE_DELETE_FOREVER_CONFIRM_CHECKBOX_SELECTOR, /confirm-checkbox/i);
  assert.ok(YOUTUBE_DELETE_FOREVER_CONFIRM_CHECKBOX_SELECTOR.includes('[role="checkbox"]'));
  assert.match(YOUTUBE_DELETE_FOREVER_CONFIRM_BUTTON_SELECTOR, /confirm-button/i);
});

test("REST and MCP enforce confirm guards, safe upload-first replace, and rich schedule metadata", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-yt-v111-"));
  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const store = new VesperaStore(config.dbPath, config.profilesDir);

  let nextExecuteResult: ExecutionResult = {
    status: "published",
    remoteId: "NEWVID12345",
    remoteUrl: "https://youtu.be/NEWVID12345",
    message: "Published replacement video.",
  };
  let nextDeleteResult: RemoteDeleteResult = {
    ok: true,
    status: "deleted",
    channelId: "demo-ch",
    platform: "youtube",
    remoteId: "OLDVID12345",
    screenshotFile: "demo-youtube-delete-done.png",
    message: "Permanently deleted OLDVID12345.",
  };
  const deleteCalls: Array<{ remoteId: string; dryRun?: boolean }> = [];

  class StubEdgeAdapter extends EdgeStudioAdapter {
    override async execute(): Promise<ExecutionResult> {
      return nextExecuteResult;
    }

    override async deleteYouTubeVideo(params: {
      channel: unknown;
      connection: unknown;
      remoteId: string;
      dryRun?: boolean;
    }): Promise<RemoteDeleteResult> {
      deleteCalls.push({ remoteId: params.remoteId, dryRun: params.dryRun });
      return {
        ...nextDeleteResult,
        remoteId: params.remoteId,
        status: params.dryRun ? "dry_run_ok" : nextDeleteResult.status,
        dryRun: params.dryRun,
      };
    }
  }

  const edge = new StubEdgeAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter());
  const server = createVesperaServer({ config, store, edgeAdapter: edge, worker });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const ch = store.upsertChannel({ id: "demo-ch", name: "Demo Channel" });
    store.upsertConnection({
      channelId: ch.id,
      platform: "youtube",
      handle: "@DemoChannel",
      adapter: "edge_studio",
      enabled: true,
    });

    const v1 = join(dir, "old.mp4");
    const v2 = join(dir, "new.mp4");
    writeFileSync(v1, Buffer.from("old-video-bytes-012345"));
    writeFileSync(v2, Buffer.from("new-video-bytes-6789ab"));

    const oldJob = store.enqueueJob({
      channelId: ch.id,
      videoId: "ep-1",
      episode: "2026-12-19",
      title: "Original Cut",
      platform: "youtube",
      targetDate: "2026-12-19",
      publishAt: "2026-12-19T12:00:00",
      videoPath: v1,
      status: "published",
      payload: {
        title: "Original Cut",
        description: "Original description",
        tags: ["anime", "trailer"],
        category: "Film & Animation",
        videoLanguage: "English",
        visibility: "public",
        aiDisclosure: true,
      },
    }).job;
    store.saveJob({ ...oldJob, remoteId: "OLDVID12345", remoteUrl: "https://youtu.be/OLDVID12345" });

    // 1. REST delete-remote safety guard rejects live call without confirm: true
    const rejectRes = await fetch(`${base}/api/jobs/${oldJob.id}/delete-remote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(rejectRes.status, 400);
    assert.equal(deleteCalls.length, 0);

    // 2. REST delete-remote dryRun succeeds without mutating job
    const dryRes = await fetch(`${base}/api/jobs/${oldJob.id}/delete-remote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    }).then(r => r.json() as Promise<{ ok: boolean; result: RemoteDeleteResult; job: { status: string } }>);
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.result.status, "dry_run_ok");
    assert.equal(dryRes.job.status, "published");
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].dryRun, true);

    // 3. REST channel-level delete-video safety guard
    const chReject = await fetch(`${base}/api/channels/${ch.id}/youtube/delete-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ remoteId: "OLDVID12345" }),
    });
    assert.equal(chReject.status, 400);

    // 4. Safe upload-first replace: when new upload FAILS, original video MUST be preserved!
    deleteCalls.length = 0;
    nextExecuteResult = {
      status: "needs_human_action",
      message: "Google asked to verify it's you.",
    };
    const failReplace = await fetch(`${base}/api/jobs/${oldJob.id}/replace-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoPath: v2, deleteOld: true }),
    }).then(r => r.json() as Promise<{ ok: boolean; result: { status: string; oldVideoPreserved: boolean } }>);
    assert.equal(failReplace.ok, false);
    assert.equal(failReplace.result.status, "needs_human_action");
    assert.equal(failReplace.result.oldVideoPreserved, true);
    assert.equal(deleteCalls.length, 0, "Original YouTube video must NEVER be deleted if replacement fails");
    assert.equal(store.getJob(oldJob.id)?.status, "published");

    // 5. Safe upload-first replace: when deleteOld=false, publishes new and keeps old
    nextExecuteResult = {
      status: "published",
      remoteId: "KEEPOLD6789",
      remoteUrl: "https://youtu.be/KEEPOLD6789",
      message: "Published replacement (keep old).",
    };
    // A video can be replaced only once, so this is another one.
    const keptJob = store.enqueueJob({ ...oldJob, videoId: "ep-0", idempotencyKey: "ep-0" }).job;
    store.saveJob({ ...keptJob, remoteId: "OLDVID00000", remoteUrl: "https://youtu.be/OLDVID00000" });
    const keepOldRes = await fetch(`${base}/api/jobs/${keptJob.id}/replace-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoPath: v2, deleteOld: false }),
    }).then(r => r.json() as Promise<{ ok: boolean; result: { status: string; oldVideoPreserved: boolean; newRemoteId: string } }>);
    assert.equal(keepOldRes.ok, true);
    assert.equal(keepOldRes.result.oldVideoPreserved, true);
    assert.equal(keepOldRes.result.newRemoteId, "KEEPOLD6789");
    assert.equal(deleteCalls.length, 0);

    // 6. Safe upload-first replace: full success publishes replacement THEN deletes old video
    nextExecuteResult = {
      status: "published",
      remoteId: "NEWVID12345",
      remoteUrl: "https://youtu.be/NEWVID12345",
      message: "Published replacement video.",
    };
    const okReplace = await fetch(`${base}/api/jobs/${oldJob.id}/replace-video`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ videoPath: v2, title: "Updated Cut", deleteOld: true }),
    }).then(r =>
      r.json() as Promise<{
        ok: boolean;
        result: { status: string; oldVideoPreserved: boolean; newRemoteId: string };
        oldJob: { status: string; payload: { remoteDeletedAt?: string; replacedByRemoteId?: string } };
        newJob: { payload: { replacesJobId?: string; replacesRemoteId?: string; tags?: string[]; category?: string } };
      }>,
    );
    assert.equal(okReplace.ok, true);
    assert.equal(okReplace.result.status, "replaced");
    assert.equal(okReplace.result.oldVideoPreserved, false);
    assert.equal(okReplace.result.newRemoteId, "NEWVID12345");
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0].remoteId, "OLDVID12345");
    assert.equal(okReplace.oldJob.status, "cancelled");
    assert.ok(okReplace.oldJob.payload.remoteDeletedAt);
    assert.equal(okReplace.oldJob.payload.replacedByRemoteId, "NEWVID12345");
    assert.equal(okReplace.newJob.payload.replacesJobId, oldJob.id);
    assert.equal(okReplace.newJob.payload.replacesRemoteId, "OLDVID12345");
    assert.deepEqual(okReplace.newJob.payload.tags, ["anime", "trailer"]);
    assert.equal(okReplace.newJob.payload.category, "Film & Animation");

    // 7. MCP tools/list exposes new tools and enforces confirm guard + rich schedule_post metadata
    const listResp = (await handleMcpRequest(store, { jsonrpc: "2.0", id: 10, method: "tools/list" }, worker)) as {
      result: { tools: Array<{ name: string }> };
    };
    const toolNames = listResp.result.tools.map(t => t.name);
    assert.ok(toolNames.includes("vespera_delete_youtube_video"));
    assert.ok(toolNames.includes("vespera_replace_youtube_video"));

    const mcpReject = (await handleMcpRequest(
      store,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "vespera_delete_youtube_video", arguments: { jobId: oldJob.id } },
      },
      worker,
    )) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.equal(mcpReject.result.isError, true);
    assert.match(mcpReject.result.content[0].text, /confirm: true/i);

    const mcpSchedule = (await handleMcpRequest(
      store,
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "vespera_schedule_post",
          arguments: {
            channelId: ch.id,
            platforms: ["youtube"],
            title: "MCP Rich Metadata",
            description: "Full metadata check",
            tags: ["monster", "kling 4.5"],
            category: "Film & Animation",
            videoLanguage: "English",
            aiDisclosure: true,
            visibility: "public",
            videoPath: join(dir, "new.mp4"),
            targetDate: "2026-12-20",
            publishAt: "2026-12-20T12:00:00",
          },
        },
      },
      worker,
    )) as { result: { content: Array<{ text: string }> } };
    const createdData = JSON.parse(mcpSchedule.result.content[0].text) as {
      created: Array<{ payload: { tags?: string[]; category?: string; videoLanguage?: string; aiDisclosure?: boolean } }>;
    };
    assert.deepEqual(createdData.created[0].payload.tags, ["monster", "kling 4.5"]);
    assert.equal(createdData.created[0].payload.category, "Film & Animation");
    assert.equal(createdData.created[0].payload.videoLanguage, "English");
    assert.equal(createdData.created[0].payload.aiDisclosure, true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createVesperaServer } from "../src/server.js";
import { PublishWorker } from "../src/worker.js";

test("HTTP server and MCP tools manage platforms, jobs, range media streaming, and API keys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-srv-"));
  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const store = new VesperaStore(config.dbPath, config.profilesDir);
  const edge = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter());
  const server = createVesperaServer({ config, store, edgeAdapter: edge, worker });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const ch = store.upsertChannel({ id: "studio-one", name: "Studio One" });
    store.upsertConnection({
      channelId: ch.id,
      platform: "discord",
      handle: "studio-one",
      adapter: "webhook",
      webhookUrl: "https://example.invalid/webhook",
    });
    const fakeMp4 = join(dir, "clip.mp4");
    writeFileSync(fakeMp4, Buffer.from("0123456789abcdef"));

    const jobRes = store.enqueueJob({
      channelId: ch.id,
      title: "Sample Short",
      platform: "discord",
      adapter: "webhook",
      targetDate: "2026-11-24",
      publishAt: "2026-11-24T10:00:00",
      videoPath: fakeMp4,
      videoBytes: 16,
    });

    const healthHead = await fetch(`${base}/api/health`, { method: "HEAD" });
    assert.equal(healthHead.status, 200);

    const health = await fetch(`${base}/api/health`).then(r => r.json() as Promise<{ ok: boolean; name: string; mcpEnabled?: boolean }>);
    assert.equal(health.ok, true);
    assert.equal(health.name, "Vespera");
    assert.equal(health.mcpEnabled, true);

    const mcpGet = await fetch(`${base}/mcp`);
    assert.equal(mcpGet.status, 405);
    const mcpDel = await fetch(`${base}/mcp`, { method: "DELETE" });
    assert.equal(mcpDel.status, 204);
    const mcpInit = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }),
    }).then(r => r.json() as Promise<{ result: { protocolVersion: string; serverInfo: { name: string } } }>);
    assert.equal(mcpInit.result.protocolVersion, "2025-03-26");
    assert.equal(mcpInit.result.serverInfo.name, "vespera");
    const mcpPing = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(mcpPing.status, 200);
    const mcpNotif = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(mcpNotif.status, 202);

    const badJson = await fetch(`${base}/api/scheduler`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    assert.equal(badJson.status, 400);

    const rangeRes = await fetch(`${base}/api/media/video/${jobRes.job.id}`, {
      headers: { Range: "bytes=0-3" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(await rangeRes.text(), "0123");

    const customPlatRes = await fetch(`${base}/api/platforms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Kick", loginUrl: "https://kick.com/" }),
    });
    assert.equal(customPlatRes.status, 201);

    const apiKeyRes = await fetch(`${base}/api/api-keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "CI Bot" }),
    }).then(r => r.json() as Promise<{ rawKey: string }>);
    assert.ok(apiKeyRes.rawKey.startsWith("vsp_live_"));

    const unauth = await fetch(`${base}/api/health`, {
      headers: { Authorization: "Bearer invalid_key" },
    });
    assert.equal(unauth.status, 401);

    const authed = await fetch(`${base}/api/health`, {
      headers: { Authorization: `Bearer ${apiKeyRes.rawKey}` },
    });
    assert.equal(authed.status, 200);

    const oauthCfg = await fetch(`${base}/api/oauth/config`).then(
      r => r.json() as Promise<{ ok: boolean; youtubeConfigured: boolean; redditConfigured: boolean }>,
    );
    assert.equal(oauthCfg.ok, true);
    assert.equal(typeof oauthCfg.youtubeConfigured, "boolean");
    assert.equal(typeof oauthCfg.redditConfigured, "boolean");

    const unauthSessionSync = await fetch(`${base}/api/channels/${ch.id}/session-state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cookies: [] }),
    });
    assert.equal(unauthSessionSync.status, 401);

    const upRes = await fetch(`${base}/api/media/upload?kind=cover&filename=test-thumb.jpg`, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: Buffer.from("fake-jpeg-bytes"),
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as { ok: boolean; bytes: number; sha256: string; path: string };
    assert.equal(upJson.ok, true);
    assert.equal(upJson.bytes, 15);
    assert.ok(upJson.sha256.length === 64);

    const srtRes = await fetch(`${base}/api/media/upload?kind=captions&filename=subs.srt`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: Buffer.from("1\n00:00:00,000 --> 00:00:02,000\nHello\n"),
    });
    assert.equal(srtRes.status, 201);
    const srtJson = (await srtRes.json()) as { ok: boolean; bytes: number; sha256: string; filename: string };
    assert.equal(srtJson.ok, true);
    assert.ok(srtJson.bytes > 0);
    assert.ok(srtJson.filename.endsWith("subs.srt"));

    const lbStatus = await fetch(`${base}/api/live-browser`).then(
      r => r.json() as Promise<{ ok: boolean; available: boolean; session: unknown }>,
    );
    assert.equal(lbStatus.ok, true);
    assert.equal(typeof lbStatus.available, "boolean");

    const schedBefore = await fetch(`${base}/api/scheduler`).then(
      r => r.json() as Promise<{ ok: boolean; scheduler: { enabled: boolean; dueCount: number; overdueCount: number } }>,
    );
    assert.equal(schedBefore.scheduler.enabled, false);
    assert.equal(schedBefore.scheduler.dueCount, 1);
    assert.equal(schedBefore.scheduler.overdueCount, 1);
    const schedAfter = await fetch(`${base}/api/scheduler`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, runNow: true, dryRun: true }),
    }).then(r => r.json() as Promise<{ ok: boolean; scheduler: { enabled: boolean }; ran: number }>);
    assert.equal(schedAfter.scheduler.enabled, true);
    assert.equal(schedAfter.ran, 1);

    const missingCheck = await fetch(`${base}/api/channels/${ch.id}/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ platform: "nonexistent" }),
    });
    assert.equal(missingCheck.status, 400);

    const mcpTools = (await handleMcpRequest(store, { jsonrpc: "2.0", id: 1, method: "tools/list" }, worker)) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.ok(mcpTools.result.tools.some(t => t.name === "vespera_video_intelligence"));

    // Verify new v1.2.0 endpoints: automation-settings, bulk jobs, and truthful worker failure sync
    const autoSettings = await fetch(`${base}/api/automation-settings`).then(
      r => r.json() as Promise<{ ok: boolean; settings: { sessionWatchdogEnabled: boolean; sessionWatchdogHours: number } }>,
    );
    assert.equal(autoSettings.ok, true);
    assert.equal(autoSettings.settings.sessionWatchdogEnabled, true);

    const updatedSettings = await fetch(`${base}/api/automation-settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionWatchdogHours: 8, rssAutoSyncMinutes: 45 }),
    }).then(r => r.json() as Promise<{ ok: boolean; settings: { sessionWatchdogHours: number; rssAutoSyncMinutes: number } }>);
    assert.equal(updatedSettings.settings.sessionWatchdogHours, 8);
    assert.equal(updatedSettings.settings.rssAutoSyncMinutes, 45);

    store.updateJob(jobRes.job.id, { status: "failed", lastError: "transient test error" });
    const bulkRes = await fetch(`${base}/api/jobs/bulk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "retry", jobIds: [jobRes.job.id] }),
    }).then(r => r.json() as Promise<{ ok: boolean; affected: number }>);
    assert.equal(bulkRes.ok, true);
    assert.equal(bulkRes.affected, 1);
    assert.equal(store.getJob(jobRes.job.id)?.status, "queued");

    // Verify worker truthful session demotion & auto-retry scheduling
    store.saveSessionCheck({
      channelId: ch.id,
      platform: "discord",
      status: "signed_in",
      expectedHandle: "studio-one",
      checkedAt: new Date().toISOString(),
    });
    const fakeEdge = {
      execute: async () => ({ status: "needs_login" as const, message: "Redirected to youtube sign-in URL" }),
    } as unknown as EdgeStudioAdapter;
    const retryWorker = new PublishWorker(store, fakeEdge, new YouTubeApiAdapter(), new WebhookAdapter());
    const ytConn = store.upsertConnection({ channelId: ch.id, platform: "youtube", handle: "@studio", enabled: true });
    store.saveSessionCheck({
      channelId: ch.id,
      platform: "youtube",
      status: "signed_in",
      expectedHandle: "@studio",
      checkedAt: new Date().toISOString(),
    });
    const ytJob = store.enqueueJob({
      channelId: ch.id,
      title: "Test YT Auth Sync",
      platform: "youtube",
      targetDate: "2026-11-24",
      publishAt: "2026-11-24T10:00:00",
    }).job;
    await retryWorker.runSingleJob(ytJob);
    assert.equal(store.getJob(ytJob.id)?.status, "needs_login");
    assert.equal(
      store.getChannel(ch.id)?.connections.find(c => c.id === ytConn.id)?.sessionStatus,
      "logged_out",
    );

    const transientEdge = {
      execute: async () => ({ status: "failed" as const, message: "locator.waitFor: Timeout 10000ms exceeded" }),
    } as unknown as EdgeStudioAdapter;
    const transientWorker = new PublishWorker(store, transientEdge, new YouTubeApiAdapter(), new WebhookAdapter());
    const retryJob = store.enqueueJob({
      channelId: ch.id,
      title: "Test Auto Retry",
      platform: "youtube",
      targetDate: "2026-11-25",
      publishAt: "2026-11-25T10:00:00",
    }).job;
    await transientWorker.runSingleJob(retryJob);
    const afterRetry = store.getJob(retryJob.id)!;
    assert.equal(afterRetry.status, "queued");
    assert.equal(afterRetry.attemptsCount, 1);
    assert.ok(afterRetry.nextRetryAt && Date.parse(afterRetry.nextRetryAt) > Date.now());

    // Verify v1.2.1 YouTube channel ID lock persistence, wrong_account demotion (no retry), and PATCH remoteId/remoteUrl null clearing
    store.saveSessionCheck({
      channelId: ch.id,
      platform: "youtube",
      status: "signed_in",
      expectedHandle: "@studio",
      observedHandle: "@studio",
      observedChannelId: "UCNLqv1r7rXSSFPFjMHO-Okw",
      checkedAt: new Date().toISOString(),
    });
    const lockedConn = store.getChannel(ch.id)?.connections.find(c => c.id === ytConn.id);
    assert.equal(lockedConn?.metadata.youtubeChannelId, "UCNLqv1r7rXSSFPFjMHO-Okw");

    const wrongAccountEdge = {
      execute: async () => ({
        status: "needs_human_action" as const,
        wrongAccount: true,
        observedHandle: "Jhinx",
        observedChannelId: "UC2nLZUCaR9dGO_0AsGskZjg",
        message: "Wrong YouTube channel active: saw 'Jhinx' (UC2nLZUCaR9dGO_0AsGskZjg), expected '@studio' (UCNLqv1r7rXSSFPFjMHO-Okw).",
      }),
    } as unknown as EdgeStudioAdapter;
    const wrongWorker = new PublishWorker(store, wrongAccountEdge, new YouTubeApiAdapter(), new WebhookAdapter());
    const wrongJob = store.enqueueJob({
      channelId: ch.id,
      title: "Test Wrong Channel Block",
      platform: "youtube",
      targetDate: "2026-11-26",
      publishAt: "2026-11-26T10:00:00",
    }).job;
    await wrongWorker.runSingleJob(wrongJob);
    assert.equal(store.getJob(wrongJob.id)?.status, "needs_human_action");
    assert.equal(store.getJob(wrongJob.id)?.nextRetryAt, undefined);
    assert.equal(
      store.getChannel(ch.id)?.connections.find(c => c.id === ytConn.id)?.sessionStatus,
      "wrong_account",
    );

    store.updateJob(wrongJob.id, {
      status: "published",
      remoteId: "MlUUh5dtwe4",
      remoteUrl: "https://youtube.com/shorts/MlUUh5dtwe4",
    });
    const resetPatch = await fetch(`${base}/api/jobs/${wrongJob.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedStatus: "published",
        publishAgain: true,
        status: "queued",
        remoteId: null,
        remoteUrl: null,
        lastError: null,
        nextRetryAt: null,
        attemptsCount: 0,
      }),
    }).then(r => r.json() as Promise<{ ok: boolean; job: { status: string; remoteId?: string; remoteUrl?: string } }>);
    assert.equal(resetPatch.ok, true);
    assert.equal(resetPatch.job.status, "queued");
    assert.equal(resetPatch.job.remoteId, undefined);
    assert.equal(resetPatch.job.remoteUrl, undefined);

    // Verify v1.4.0 Playbooks & Learnings REST + MCP endpoints
    const pbRes = await fetch(`${base}/api/channels/${ch.id}/playbook`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetDurationSec: "44-49s",
        hookFormula: "Lead with concrete anomaly.",
        winningLanes: ["Engineering mysteries"],
        avoidPatterns: ["Slow intros"],
      }),
    }).then(r => r.json() as Promise<{ ok: boolean; playbook: { channelId: string; targetDurationSec: string } }>);
    assert.equal(pbRes.ok, true);
    assert.equal(pbRes.playbook.targetDurationSec, "44-49s");

    const learnRes = await fetch(`${base}/api/channels/${ch.id}/learnings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        category: "hook",
        confidence: "high",
        title: "Avoid calendar intros",
        insight: "Opening on the failure lifts first-3s hold.",
        actionRule: "Start with the stakes at 0.0s.",
      }),
    }).then(r => r.json() as Promise<{ ok: boolean; learning: { id: string; title: string } }>);
    assert.equal(learnRes.ok, true);
    assert.equal(learnRes.learning.title, "Avoid calendar intros");

    const mcpPb = (await handleMcpRequest(store, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "vespera_get_playbook", arguments: { channelId: ch.id } },
    })) as { result: { content: Array<{ text: string }> } };
    assert.match(mcpPb.result.content[0].text, /Avoid calendar intros/);

    const delLearn = await fetch(`${base}/api/learnings/${learnRes.learning.id}`, { method: "DELETE" });
    assert.equal(delLearn.status, 200);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

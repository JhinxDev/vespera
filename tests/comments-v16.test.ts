import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import { buildWebhookRequestBody } from "../src/automations/engine.js";
import {
  buildStableCommentId,
  parseRedditPostCommentsJson,
  parseYouTubeCommentIdFromHref,
  supportsDirectCommentActions,
} from "../src/comments/collector.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createVesperaServer } from "../src/server.js";
import { PublishWorker } from "../src/worker.js";

test("Comment helper parsers and platform capability detection work reliably", () => {
  const idA = buildStableCommentId("vid123", "@ViewerOne", "Great breakdown!");
  const idB = buildStableCommentId("vid123", "@viewerone", "Great breakdown!");
  assert.equal(idA, idB);
  assert.match(idA, /^cmt_[a-f0-9]{16}$/);

  assert.equal(parseYouTubeCommentIdFromHref("/watch?v=abc&lc=UgxExampleComment123"), "UgxExampleComment123");
  assert.equal(parseYouTubeCommentIdFromHref("/watch?v=abc"), undefined);

  assert.deepEqual(supportsDirectCommentActions("youtube"), { canReply: true, canLike: true, canHeart: true });
  assert.deepEqual(supportsDirectCommentActions("tiktok"), { canReply: true, canLike: true, canHeart: false });
  assert.deepEqual(supportsDirectCommentActions("reddit"), { canReply: true, canLike: false, canHeart: false });
  assert.deepEqual(supportsDirectCommentActions("instagram"), { canReply: true, canLike: false, canHeart: false });
  assert.deepEqual(supportsDirectCommentActions("threads"), { canReply: true, canLike: false, canHeart: false });
  assert.deepEqual(supportsDirectCommentActions("x"), { canReply: false, canLike: false, canHeart: false });

  const redditListing = [
    {},
    {
      data: {
        children: [
          {
            kind: "t1",
            data: {
              id: "r_owner",
              author: "example_owner",
              body: "Self note",
              ups: 2,
              permalink: "/r/selfhosted/comments/p1/test/r_owner/",
            },
          },
          {
            kind: "t1",
            data: {
              id: "r_viewer",
              author: "curious_user",
              body: "Does this support Docker Compose?",
              ups: 5,
              created_utc: 1733500000,
              permalink: "/r/selfhosted/comments/p1/test/r_viewer/",
              replies: {
                data: {
                  children: [
                    { kind: "t1", data: { id: "r_rep", author: "example_owner", body: "Yes it does!" } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  ];
  const parsed = parseRedditPostCommentsJson(
    { id: "p1", title: "Media Hub Release", url: "https://www.reddit.com/r/selfhosted/comments/p1/test/" },
    redditListing,
    "u/example_owner",
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.remoteCommentId, "r_viewer");
  assert.equal(parsed[0]?.repliedByOwner, true);
});

test("VesperaStore, REST API, webhooks, and MCP manage comments inbox state cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-cmt-"));
  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const store = new VesperaStore(config.dbPath, config.profilesDir);
  const edge = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter());
  const server = createVesperaServer({ config, store, edgeAdapter: edge, worker });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    store.upsertChannel({ id: "studio-cmt", name: "Studio Cmt" });
    const up1 = store.upsertChannelComment({
      channelId: "studio-cmt",
      platform: "youtube",
      remoteCommentId: "yt_c1",
      videoRemoteId: "vid_c1",
      videoTitle: "How DNS TTL Works",
      authorName: "Alex Viewer",
      text: "This cleared up why propagation took hours!",
      likeCount: 3,
    });
    assert.equal(up1.created, true);

    store.markCommentRead(up1.comment.id, true);
    store.recordCommentReaction(up1.comment.id, { likedByOwner: true, heartedByOwner: true, likeCount: 4 });
    store.recordCommentReply(up1.comment.id, "Glad it helped!");

    // Re-upserting from a resync must preserve read state, reply text, and owner reactions
    const upAgain = store.upsertChannelComment({
      channelId: "studio-cmt",
      platform: "youtube",
      remoteCommentId: "yt_c1",
      authorName: "Alex Viewer",
      text: "This cleared up why propagation took hours!",
      likeCount: 4,
      likedByOwner: false,
      heartedByOwner: false,
      repliedByOwner: false,
    });
    assert.equal(upAgain.created, false);
    assert.equal(upAgain.comment.isRead, true);
    assert.equal(upAgain.comment.likedByOwner, true);
    assert.equal(upAgain.comment.heartedByOwner, true);
    assert.equal(upAgain.comment.ownerReplyText, "Glad it helped!");

    const up2 = store.upsertChannelComment({
      channelId: "studio-cmt",
      platform: "tiktok",
      remoteCommentId: "tt_c2",
      authorName: "Sam Dev",
      text: "Can you cover reverse proxies next?",
      likeCount: 1,
    });

    const boot = await fetch(`${base}/api/bootstrap`).then(
      r => r.json() as Promise<{ comments: { items: unknown[]; summary: { unreadCount: number; needsReplyCount: number } } }>,
    );
    assert.equal(boot.comments.items.length, 2);
    assert.equal(boot.comments.summary.unreadCount, 1);
    assert.equal(boot.comments.summary.needsReplyCount, 1);

    const badReply = await fetch(`${base}/api/comments/${up2.comment.id}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });
    assert.equal(badReply.status, 400);

    const badReact = await fetch(`${base}/api/comments/${up2.comment.id}/react`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "pin" }),
    });
    assert.equal(badReact.status, 400);

    const mcpBeforeRead = (await handleMcpRequest(store, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "vespera_list_comments", arguments: { channelId: "studio-cmt", needsReplyOnly: true } },
    })) as { result: { content: Array<{ text: string }> } };
    const mcpBeforeData = JSON.parse(mcpBeforeRead.result.content[0].text) as { comments: Array<{ id: string }> };
    assert.equal(mcpBeforeData.comments.length, 1);
    assert.equal(mcpBeforeData.comments[0]?.id, up2.comment.id);

    const readRes = await fetch(`${base}/api/comments/${up2.comment.id}/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isRead: true }),
    }).then(r => r.json() as Promise<{ ok: boolean; summary: { unreadCount: number; needsReplyCount: number } }>);
    assert.equal(readRes.ok, true);
    assert.equal(readRes.summary.unreadCount, 0);
    // Reading a comment does not answer it.
    assert.equal(readRes.summary.needsReplyCount, 1);

    const mcpRes = (await handleMcpRequest(store, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "vespera_list_comments", arguments: { channelId: "studio-cmt", needsReplyOnly: true } },
    })) as { result: { content: Array<{ text: string }> } };
    const mcpData = JSON.parse(mcpRes.result.content[0].text) as { comments: Array<{ id: string }> };
    assert.equal(mcpData.comments.length, 1);

    // Marking it as done is what takes it off the list.
    const doneRes = await fetch(`${base}/api/comments/${up2.comment.id}/handle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isHandled: true }),
    }).then(r => r.json() as Promise<{ summary: { needsReplyCount: number } }>);
    assert.equal(doneRes.summary.needsReplyCount, 0);

    const dismissRes = await fetch(`${base}/api/comments/${up2.comment.id}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).then(r => r.json() as Promise<{ ok: boolean; summary: { totalCount: number } }>);
    assert.equal(dismissRes.ok, true);
    assert.equal(dismissRes.summary.totalCount, 1);

    const discordBody = JSON.parse(
      buildWebhookRequestBody("https://discord.com/api/webhooks/123/abc", "comment.received", {
        channelId: "studio-cmt",
        platform: "youtube",
        author: "Alex Viewer",
        title: "How DNS TTL Works",
        message: "Alex Viewer: Great video!",
      }),
    ) as { embeds: Array<{ title: string }> };
    assert.equal(discordBody.embeds[0]?.title, "New Viewer Comment");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

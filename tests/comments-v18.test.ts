import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import { buildCommentReplyPrompt } from "../src/comments/ai-replies.js";
import {
  interpretYouTubeHeartState,
  interpretYouTubeLikeState,
  isAuthorMatchingChannelOwner,
  isYouTubeAttestationUrl,
  isYouTubeCommentMutationUrl,
  parseRedditPostCommentsJson,
  shouldContinueWaitingForYouTubeSettle,
} from "../src/comments/collector.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { createVesperaServer } from "../src/server.js";
import { PublishWorker } from "../src/worker.js";

test("isAuthorMatchingChannelOwner distinguishes channel owner from community viewers", () => {
  assert.equal(
    isAuthorMatchingChannelOwner({
      authorName: "HelpfulViewer",
      authorHandle: "@HelpfulViewer",
      expectedHandle: "@StewiesLab",
      expectedChannelName: "Stewie's Lab",
      hasCreatorBadge: false,
    }),
    false,
  );
  assert.equal(
    isAuthorMatchingChannelOwner({
      authorName: "StewiesLab",
      authorHandle: "@StewiesLab",
      expectedHandle: "@StewiesLab",
      expectedChannelName: "Stewie's Lab",
    }),
    true,
  );
  assert.equal(
    isAuthorMatchingChannelOwner({
      authorName: "Stewie's Lab",
      expectedHandle: "@StewiesLab",
      expectedChannelName: "Stewie's Lab",
    }),
    true,
  );
  assert.equal(
    isAuthorMatchingChannelOwner({
      authorName: "AnyAlias",
      expectedHandle: "@StewiesLab",
      hasCreatorBadge: true,
    }),
    true,
  );
});

test("parseRedditPostCommentsJson extracts threaded replies and avoids false repliedByOwner on community replies", () => {
  const redditListing = [
    {},
    {
      data: {
        children: [
          {
            kind: "t1",
            data: {
              id: "r_q1",
              author: "curious_viewer",
              body: "Does AirTag use everyone's iPhone?",
              ups: 4,
              created_utc: 1733600000,
              permalink: "/r/tech/comments/p1/airtags/r_q1/",
              replies: {
                data: {
                  children: [
                    {
                      kind: "t1",
                      data: {
                        id: "r_comm_ans",
                        author: "kind_stranger",
                        body: "Yes, via encrypted anonymous BLE beacons in the Find My network.",
                        ups: 7,
                        created_utc: 1733600500,
                        permalink: "/r/tech/comments/p1/airtags/r_comm_ans/",
                      },
                    },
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
    { id: "p1", title: "How AirTags Work", url: "https://www.reddit.com/r/tech/comments/p1/airtags/" },
    redditListing,
    "u/stewies_lab",
  );
  const top = parsed.find(c => c.remoteCommentId === "r_q1");
  assert.ok(top);
  assert.equal(top.repliedByOwner, false);
  assert.equal(top.authoritativeReplyState, true);
  assert.equal(top.replies.length, 1);
  assert.equal(top.replies[0]?.authorName, "u/kind_stranger");
  assert.equal(top.replies[0]?.isOwnerReply, false);
});

test("VesperaStore & HTTP routes handle threaded replies, false-positive cleanup, handled state, and restore", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-cmt18-"));
  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const store = new VesperaStore(config.dbPath, config.profilesDir);
  const edge = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter());
  const server = createVesperaServer({ config, store, edgeAdapter: edge, worker });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const ch = store.upsertChannel({ id: "stewies-lab", name: "Stewie's Lab" });

    // Seed a comment that previously got marked repliedByOwner=true falsely (no ownerReplyText)
    const seeded = store.upsertChannelComment({
      channelId: ch.id,
      platform: "youtube",
      remoteCommentId: "UgxCommunityAnswered",
      videoRemoteId: "vid_airtags",
      videoTitle: "How AirTags Find Your Lost Keys",
      authorName: "ImigrentfromMars",
      authorHandle: "@ImigrentfromMars",
      text: "So in other words it's taking and using everyone's personal phones around it without permission.",
      repliedByOwner: true,
    });
    assert.equal(seeded.comment.repliedByOwner, true);

    // Authoritative resync with community-only reply must clear false repliedByOwner and store the reply
    const resynced = store.upsertChannelComment({
      channelId: ch.id,
      platform: "youtube",
      remoteCommentId: "UgxCommunityAnswered",
      videoRemoteId: "vid_airtags",
      videoTitle: "How AirTags Find Your Lost Keys",
      authorName: "ImigrentfromMars",
      authorHandle: "@ImigrentfromMars",
      text: "So in other words it's taking and using everyone's personal phones around it without permission.",
      repliedByOwner: false,
      authoritativeReplyState: true,
      replies: [
        {
          id: "UgxCommunityAnswered.Reply1",
          authorName: "HelpfulResponder",
          authorHandle: "@HelpfulResponder",
          authorAvatarUrl: "",
          text: "It only relays an encrypted tiny ping anonymously, and you can opt out in Find My settings.",
          publishedLabel: "2 hours ago",
          likeCount: 3,
          likedByOwner: false,
          heartedByOwner: false,
          isOwnerReply: false,
        },
      ],
    });
    assert.equal(resynced.comment.repliedByOwner, false);
    assert.equal(resynced.comment.replies.length, 1);

    // AI prompt must include the community reply context
    const prompt = buildCommentReplyPrompt({
      comment: resynced.comment,
      channel: ch,
    });
    assert.match(prompt.user, /Existing replies in thread:/);
    assert.match(prompt.user, /Community \(HelpfulResponder\): It only relays/);

    // Reply reaction persistence on store
    const heartedReply = store.recordCommentReplyReaction(
      resynced.comment.id,
      "UgxCommunityAnswered.Reply1",
      { heartedByOwner: true, likedByOwner: true, likeCount: 4 },
    );
    assert.ok(heartedReply);
    assert.equal(heartedReply.replies[0]?.heartedByOwner, true);
    assert.equal(heartedReply.replies[0]?.likedByOwner, true);
    assert.equal(heartedReply.replies[0]?.likeCount, 4);

    // Invalid replyId on /react returns 404 before launching any browser
    const badReplyReact = await fetch(`${base}/api/comments/${resynced.comment.id}/react`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "heart", replyId: "nonexistent-reply" }),
    });
    assert.equal(badReplyReact.status, 404);

    // Handle / unhandle flow clears Needs Reply without writing a reply
    const handleRes = await fetch(`${base}/api/comments/${resynced.comment.id}/handle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isHandled: true }),
    }).then(r => r.json() as Promise<{ ok: boolean; comment: { isHandled: boolean }; summary: { needsReplyCount: number; handledCount: number } }>);
    assert.equal(handleRes.ok, true);
    assert.equal(handleRes.comment.isHandled, true);
    assert.equal(handleRes.summary.needsReplyCount, 0);
    assert.equal(handleRes.summary.handledCount, 1);

    // Dismiss & restore flow
    await fetch(`${base}/api/comments/${resynced.comment.id}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const dismissedList = await fetch(`${base}/api/comments?dismissedOnly=true`).then(
      r => r.json() as Promise<{ ok: boolean; comments: Array<{ id: string }>; summary: { dismissedCount: number } }>,
    );
    assert.equal(dismissedList.comments.length, 1);
    assert.equal(dismissedList.summary.dismissedCount, 1);

    const restoreRes = await fetch(`${base}/api/comments/${resynced.comment.id}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).then(r => r.json() as Promise<{ ok: boolean; comment: { isDismissed: boolean }; summary: { dismissedCount: number; totalCount: number } }>);
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.comment.isDismissed, false);
    assert.equal(restoreRes.summary.dismissedCount, 0);
    assert.equal(restoreRes.summary.totalCount, 1);

    // Authoritative resync heals stale heartedByOwner / likedByOwner back to false
    const healed = store.upsertChannelComment({
      channelId: ch.id,
      platform: "youtube",
      remoteCommentId: "UgxCommunityAnswered",
      authorName: "ImigrentfromMars",
      text: "So in other words it's taking and using everyone's personal phones around it without permission.",
      likedByOwner: false,
      heartedByOwner: false,
      repliedByOwner: false,
      authoritativeReplyState: true,
      replies: [
        {
          id: "UgxCommunityAnswered.Reply1",
          authorName: "HelpfulResponder",
          authorHandle: "@HelpfulResponder",
          authorAvatarUrl: "",
          text: "It only relays an encrypted tiny ping anonymously, and you can opt out in Find My settings.",
          publishedLabel: "2 hours ago",
          likeCount: 3,
          likedByOwner: false,
          heartedByOwner: false,
          isOwnerReply: false,
        },
      ],
    });
    assert.equal(healed.comment.heartedByOwner, false);
    assert.equal(healed.comment.likedByOwner, false);
    assert.equal(healed.comment.replies[0]?.heartedByOwner, false);
    assert.equal(healed.comment.replies[0]?.likedByOwner, false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interpretYouTubeHeartState and interpretYouTubeLikeState detect active and inactive Studio buttons accurately", () => {
  assert.equal(interpretYouTubeHeartState({ ariaLabel: "Heart", ariaPressed: null, hasHeartedAttr: false, heartedThumbVisible: false }), false);
  assert.equal(interpretYouTubeHeartState({ ariaLabel: "Remove heart", ariaPressed: null }), true);
  assert.equal(interpretYouTubeHeartState({ ariaLabel: "Heart", hasHeartedAttr: true }), true);
  assert.equal(interpretYouTubeHeartState({ ariaLabel: "Heart", heartedThumbVisible: true }), true);
  assert.equal(interpretYouTubeHeartState({ ariaPressed: "true" }), true);

  assert.equal(interpretYouTubeLikeState({ ariaLabel: "Like", ariaPressed: null, hasLikedAttr: false }), false);
  assert.equal(interpretYouTubeLikeState({ ariaLabel: "Remove like", ariaPressed: null }), true);
  assert.equal(interpretYouTubeLikeState({ ariaLabel: "Unlike", ariaPressed: null }), true);
  assert.equal(interpretYouTubeLikeState({ ariaLabel: "Like", hasLikedAttr: true }), true);
  assert.equal(interpretYouTubeLikeState({ ariaPressed: "true" }), true);
});

test("isYouTubeAttestationUrl and isYouTubeCommentMutationUrl classify Studio RPCs", () => {
  assert.equal(isYouTubeAttestationUrl("https://studio.youtube.com/youtubei/v1/att/get?alt=json"), true);
  assert.equal(isYouTubeAttestationUrl("https://studio.youtube.com/youtubei/v1/att/esr"), true);
  assert.equal(isYouTubeAttestationUrl("https://studio.youtube.com/youtubei/v1/security/get_web_reauth_url"), true);
  assert.equal(isYouTubeAttestationUrl("https://studio.youtube.com/youtubei/v1/ars/grst"), true);
  assert.equal(isYouTubeAttestationUrl("https://studio.youtube.com/youtubei/v1/log_event"), false);
  assert.equal(isYouTubeAttestationUrl("https://studio.youtube.com/youtubei/v1/comment/get_comments"), false);

  assert.equal(
    isYouTubeCommentMutationUrl("https://studio.youtube.com/youtubei/v1/comment/perform_comment_action?alt=json", "react"),
    true,
  );
  assert.equal(
    isYouTubeCommentMutationUrl("https://studio.youtube.com/youtubei/v1/comment/get_comments", "react"),
    false,
  );
  assert.equal(
    isYouTubeCommentMutationUrl("https://studio.youtube.com/youtubei/v1/comment/create_comment_reply", "reply"),
    true,
  );
  assert.equal(
    isYouTubeCommentMutationUrl("https://studio.youtube.com/youtubei/v1/comment/create_comment", "reply"),
    true,
  );
  assert.equal(
    isYouTubeCommentMutationUrl("https://studio.youtube.com/youtubei/v1/comment/perform_comment_action", "reply"),
    false,
  );
});

test("shouldContinueWaitingForYouTubeSettle waits for attestation and second attested RPC", () => {
  const t0 = 1_000_000;

  // At +3500ms after first perform_comment_action with no attestation seen yet, keep waiting (prevents v1.8.1 premature close).
  assert.equal(
    shouldContinueWaitingForYouTubeSettle({
      nowMs: t0 + 3500,
      startedAtMs: t0,
      lastActivityAtMs: t0 + 500,
      inFlightCount: 0,
      mutationSuccessCount: 1,
      attestationSeen: false,
      lastMutationAtMs: t0 + 500,
    }),
    true,
  );

  // When attestation started and completed but 2nd mutation POST has not arrived yet, keep waiting until 4500ms quiet.
  assert.equal(
    shouldContinueWaitingForYouTubeSettle({
      nowMs: t0 + 4800,
      startedAtMs: t0,
      lastActivityAtMs: t0 + 4200,
      inFlightCount: 0,
      mutationSuccessCount: 1,
      attestationSeen: true,
      lastMutationAtMs: t0 + 400,
    }),
    true,
  );

  // Keep waiting while in-flight requests remain below maxWaitMs.
  assert.equal(
    shouldContinueWaitingForYouTubeSettle({
      nowMs: t0 + 8000,
      startedAtMs: t0,
      lastActivityAtMs: t0 + 8000,
      inFlightCount: 1,
      mutationSuccessCount: 1,
      attestationSeen: true,
      lastMutationAtMs: t0 + 400,
    }),
    true,
  );

  // Settle cleanly once attestation ran, 2nd attested mutation succeeded, and 1500ms quiet elapsed.
  assert.equal(
    shouldContinueWaitingForYouTubeSettle({
      nowMs: t0 + 6700,
      startedAtMs: t0,
      lastActivityAtMs: t0 + 5100,
      inFlightCount: 0,
      mutationSuccessCount: 2,
      attestationSeen: true,
      lastMutationAtMs: t0 + 5100,
    }),
    false,
  );

  // Settle cleanly if no attestation fired once elapsed >= 4500ms and quietFor >= 2000ms.
  assert.equal(
    shouldContinueWaitingForYouTubeSettle({
      nowMs: t0 + 4600,
      startedAtMs: t0,
      lastActivityAtMs: t0 + 2500,
      inFlightCount: 0,
      mutationSuccessCount: 1,
      attestationSeen: false,
      lastMutationAtMs: t0 + 400,
    }),
    false,
  );

  // Fallback settle if attestation ran without a 2nd RPC after 4500ms quiet.
  assert.equal(
    shouldContinueWaitingForYouTubeSettle({
      nowMs: t0 + 9000,
      startedAtMs: t0,
      lastActivityAtMs: t0 + 4200,
      inFlightCount: 0,
      mutationSuccessCount: 1,
      attestationSeen: true,
      lastMutationAtMs: t0 + 400,
    }),
    false,
  );

  // Hard cap at maxWaitMs even if activity is still in flight.
  assert.equal(
    shouldContinueWaitingForYouTubeSettle({
      nowMs: t0 + 16_000,
      startedAtMs: t0,
      lastActivityAtMs: t0 + 16_000,
      inFlightCount: 1,
      mutationSuccessCount: 1,
      attestationSeen: true,
      lastMutationAtMs: t0 + 400,
    }),
    false,
  );
});

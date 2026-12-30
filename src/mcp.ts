import { createInterface } from "node:readline";
import { normalizeYouTubeBenchmarkHandle, syncChannelBenchmark } from "./analytics/benchmarks.js";
import { collectChannelAnalytics } from "./analytics/collector.js";
import { buildVideoIntelligence } from "./analytics/intelligence.js";
import { generateCommentReplySuggestions } from "./comments/ai-replies.js";
import {
  reactToChannelComment,
  replyToChannelComment,
  syncChannelComments,
} from "./comments/collector.js";
import { changeHeldPosts, getHeldPosts, getHeldPostsHint } from "./held-posts.js";
import { checkHasVideo, checkMediaPath, describePausedPosts, newSlot } from "./http/post-rules.js";
import { getOAuthProviderStatus } from "./oauth.js";
import type { VesperaStore } from "./db.js";
import { isOut } from "./publish-once.js";
import type {
  JobStatus,
  LearningCategory,
  LearningConfidence,
  LearningStatus,
} from "./types.js";
import type { PublishWorker } from "./worker.js";
import { VESPERA_VERSION } from "./version.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "vespera_status",
    description: "Summarize channels, active platform connections, and queue status counts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "vespera_list_channels",
    description: "List workspaces and their connected platforms, handles, and verified session states.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "vespera_list_jobs",
    description: "List publishing jobs with optional channelId, platform, and status filters.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platform: { type: "string" },
        status: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_schedule_post",
    description:
      "Enqueue or schedule a cross-platform social post across one or more target platforms. Give publishAt, targetDate or both; the other one follows in the channel's time zone. YouTube, TikTok and Instagram need a videoPath.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platforms: { type: "array", items: { type: "string" } },
        title: { type: "string" },
        caption: { type: "string" },
        description: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        category: { type: "string" },
        videoLanguage: { type: "string" },
        aiDisclosure: { type: "boolean" },
        targetDate: { type: "string" },
        publishAt: { type: "string" },
        visibility: { type: "string", enum: ["public", "unlisted", "private"] },
        videoPath: { type: "string" },
        coverPath: { type: "string" },
      },
      required: ["channelId", "platforms", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_mark_not_published",
    description:
      "Move a post that Vespera lists as published or scheduled, but that never went out, back to draft, after you checked the platform. Nothing is published or deleted. The history keeps a note, and publishing it again needs publishAgain.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        expectedStatus: { type: "string", enum: ["published", "scheduled"] },
        note: { type: "string" },
      },
      required: ["jobId", "expectedStatus"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_get_analytics",
    description: "Retrieve stored channel snapshots and per-video analytics metrics from SQLite.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platform: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_video_intelligence",
    description: "Generate data-backed Video Intelligence takeaways and Markdown brief from real synced metrics.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platform: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_sync_analytics",
    description: "Collect live channel and per-video analytics across signed-in browser sessions.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platform: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_run_due_jobs",
    description:
      "Run due publishing jobs cleanly with optional dryRun mode and limit. Posts on hold are skipped, see vespera_list_held_posts.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platform: { type: "string" },
        dryRun: { type: "boolean" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_list_held_posts",
    description:
      "List posts on hold. They were overdue when Vespera came back after a break, so they did not go out by themselves. After a restored backup some of them may be public already.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "vespera_release_held_posts",
    description:
      "Put posts on hold back in the queue, by jobIds or all: true. With Auto-Post on, this publishes them in public within minutes. Use it only for posts the owner approved after checking that they are not public yet, and pass confirm: true.",
    inputSchema: {
      type: "object",
      properties: {
        jobIds: { type: "array", items: { type: "string" } },
        all: { type: "boolean" },
        confirm: { type: "boolean" },
      },
      required: ["confirm"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_cancel_held_posts",
    description:
      "Cancel posts on hold, by jobIds or all: true, for example because they are public already. They stay in the list as cancelled.",
    inputSchema: {
      type: "object",
      properties: {
        jobIds: { type: "array", items: { type: "string" } },
        all: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_get_playbook",
    description: "Read channel creative playbooks and recorded analytics learnings.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        status: { type: "string", enum: ["active", "testing", "retired"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_update_playbook",
    description: "Create or update a channel's creative playbook derived from analytics.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        targetDurationSec: { type: "string" },
        hookFormula: { type: "string" },
        winningLanes: { type: "array", items: { type: "string" } },
        avoidPatterns: { type: "array", items: { type: "string" } },
        visualRules: { type: "array", items: { type: "string" } },
        packagingNotes: { type: "string" },
      },
      required: ["channelId"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_save_learning",
    description: "Record or update an analytics-backed learning rule for a channel.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        channelId: { type: "string" },
        category: { type: "string", enum: ["hook", "topic", "pacing", "visual", "packaging", "distribution", "experiment"] },
        status: { type: "string", enum: ["active", "testing", "retired"] },
        title: { type: "string" },
        insight: { type: "string" },
        evidence: { type: "string" },
        actionRule: { type: "string" },
        confidence: { type: "string", enum: ["high", "medium", "low"] },
        sourcePeriod: { type: "string" },
      },
      required: ["channelId", "category", "title", "insight"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_list_benchmarks",
    description: "List niche reference benchmark channels and their top synced Shorts/videos and takeaways.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_save_benchmark",
    description: "Track or update a niche benchmark YouTube channel and what patterns to adapt from it.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        channelId: { type: "string" },
        handle: { type: "string" },
        displayName: { type: "string" },
        nicheNote: { type: "string" },
        takeaways: { type: "array", items: { type: "string" } },
        skipSync: { type: "boolean" },
      },
      required: ["channelId", "handle"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_sync_benchmark",
    description: "Sync live public stats and top Shorts/videos for one benchmark or all benchmarks for a channel.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        channelId: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_list_comments",
    description: "List synced viewer comments across channels and videos with unread and reply-needed summary counts.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platform: { type: "string" },
        unreadOnly: { type: "boolean" },
        needsReplyOnly: { type: "boolean" },
        limit: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_sync_comments",
    description: "Sync latest viewer comments from YouTube Studio, TikTok Studio, and Reddit across active channels.",
    inputSchema: {
      type: "object",
      properties: {
        channelId: { type: "string" },
        platform: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_reply_comment",
    description: "Post a live reply to a synced viewer comment from Vespera.",
    inputSchema: {
      type: "object",
      properties: {
        commentId: { type: "string" },
        text: { type: "string" },
      },
      required: ["commentId", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_react_comment",
    description: "Like or Creator-Heart a synced viewer comment or child reply live on the source platform.",
    inputSchema: {
      type: "object",
      properties: {
        commentId: { type: "string" },
        replyId: { type: "string" },
        action: { type: "string", enum: ["like", "heart"] },
      },
      required: ["commentId", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_suggest_comment_replies",
    description: "Generate 3 editable creator reply suggestions for a synced viewer comment using configured AI provider settings.",
    inputSchema: {
      type: "object",
      properties: {
        commentId: { type: "string" },
        hint: { type: "string" },
      },
      required: ["commentId"],
      additionalProperties: false,
    },
  },
  {
    name: "vespera_delete_youtube_video",
    description: "Permanently delete a YouTube video from YouTube Studio (requires confirm: true unless dryRun: true). Provide either jobId or both channelId and remoteId.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        channelId: { type: "string" },
        remoteId: { type: "string" },
        dryRun: { type: "boolean" },
        confirm: { type: "boolean" },
        markJobCancelled: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "vespera_replace_youtube_video",
    description: "Safely replace a published YouTube video using upload-first semantics: publishes the new video first, preserves the original if upload fails, and optionally deletes the old video after success.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
        videoPath: { type: "string" },
        coverPath: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        visibility: { type: "string", enum: ["public", "unlisted", "private"] },
        deleteOld: { type: "boolean" },
        dryRun: { type: "boolean" },
      },
      required: ["jobId", "videoPath"],
      additionalProperties: false,
    },
  },
];

/**
 * The schemas above promise that nothing else is accepted. Without this check, a typo like `dry_run`
 * or `visability` would be ignored, and the post would go out for real or in public.
 */
function checkArguments(name: string, args: Record<string, unknown>): void {
  const tool = TOOLS.find(entry => entry.name === name);
  if (!tool) return;
  const known = tool.inputSchema.properties as Record<string, { enum?: string[] } | undefined>;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(known, key)) {
      const allowed = Object.keys(known).join(", ") || "no arguments";
      throw new Error(`Unknown argument '${key}'. Nothing was changed. ${name} takes: ${allowed}.`);
    }
    const choices = known[key]?.enum;
    if (choices && value !== undefined && !choices.includes(String(value))) {
      throw new Error(`'${key}' has to be one of: ${choices.join(", ")}. Nothing was changed.`);
    }
  }
}

export async function handleMcpRequest(
  store: VesperaStore,
  req: JsonRpcRequest,
  worker?: PublishWorker,
): Promise<unknown | null> {
  if (req.id === undefined) return null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: req.id, error: { code, message } });

  if (req.method === "initialize") {
    const requestedVersion =
      typeof req.params?.protocolVersion === "string" && req.params.protocolVersion.trim()
        ? req.params.protocolVersion.trim()
        : "2025-03-26";
    return reply({
      protocolVersion: requestedVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "vespera", version: VESPERA_VERSION },
    });
  }
  if (req.method === "ping") {
    return reply({});
  }
  if (req.method === "tools/list") {
    return reply({ tools: TOOLS });
  }
  if (req.method === "tools/call") {
    const name = String(req.params?.name ?? "");
    const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
    try {
      checkArguments(name, args);
      let data: unknown;
      let hint: string | undefined;
      let note: string | undefined;
      if (name === "vespera_status") {
        const summary = store.statusSummary();
        data = {
          summary,
          platforms: store.listAllPlatforms().length,
          oauth: getOAuthProviderStatus(),
        };
        note = describePausedPosts(summary.pausedJobs);
      } else if (name === "vespera_list_channels") {
        data = store.listChannels();
      } else if (name === "vespera_list_jobs") {
        data = store.listJobs({
          channelId: args.channelId ? String(args.channelId) : undefined,
          platform: args.platform ? String(args.platform) : undefined,
          status: args.status ? (String(args.status) as JobStatus) : undefined,
        });
      } else if (name === "vespera_schedule_post") {
        // Everything is checked before the first post is saved, so that a refusal saves none.
        const platforms = Array.isArray(args.platforms) ? args.platforms.map(String) : [];
        if (!args.channelId || !args.title || platforms.length === 0) {
          throw new Error("channelId, platforms and title are needed. Nothing was changed.");
        }
        if (args.targetDate === undefined && args.publishAt === undefined) {
          throw new Error("Say when: publishAt, targetDate or both. Nothing was changed.");
        }
        const channel = store.getChannel(String(args.channelId));
        if (!channel) throw new Error(`Unknown channel '${String(args.channelId)}'. Nothing was changed.`);
        checkMediaPath("videoPath", args.videoPath, "video");
        checkMediaPath("coverPath", args.coverPath, "image");
        checkHasVideo(platforms, "queued", args.videoPath);
        const { targetDate, publishAt } = newSlot(args, channel);
        const created = platforms.map(platform =>
          store.enqueueJob({
            channelId: channel.id,
            platform,
            title: String(args.title),
            targetDate,
            publishAt,
            videoPath: args.videoPath ? String(args.videoPath) : undefined,
            coverPath: args.coverPath ? String(args.coverPath) : undefined,
            payload: {
              title: String(args.title),
              caption: args.caption ? String(args.caption) : undefined,
              description: args.description ? String(args.description) : undefined,
              tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
              category: args.category ? String(args.category) : undefined,
              videoLanguage: args.videoLanguage ? String(args.videoLanguage) : undefined,
              aiDisclosure: args.aiDisclosure !== undefined ? Boolean(args.aiDisclosure) : true,
              visibility:
                args.visibility === "unlisted" || args.visibility === "private" || args.visibility === "public"
                  ? args.visibility
                  : undefined,
            },
          }).job,
        );
        data = { created };
      } else if (name === "vespera_mark_not_published") {
        const job = store.getJob(String(args.jobId));
        if (!job) throw new Error(`Unknown job '${String(args.jobId)}'. Nothing was changed.`);
        if (!isOut(job) || job.status !== args.expectedStatus) {
          const ask = isOut(job) ? " Pass that as expectedStatus." : "";
          throw new Error(`This post is '${job.status}' now.${ask} Nothing was changed.`);
        }
        data = store.updateJob(job.id, { status: "draft", note: args.note ? String(args.note).slice(0, 500) : undefined });
      } else if (name === "vespera_get_analytics") {
        const channelId = args.channelId ? String(args.channelId) : undefined;
        const platform = args.platform ? String(args.platform) : undefined;
        const report = buildVideoIntelligence(store, { channelId, platform });
        data = {
          snapshots: store.listLatestChannelSnapshots(channelId),
          videos: store.listVideoMetrics({ channelId, platform }),
          monetization: report.monetization,
          cohorts: report.cohorts,
        };
      } else if (name === "vespera_video_intelligence") {
        data = buildVideoIntelligence(store, {
          channelId: args.channelId ? String(args.channelId) : undefined,
          platform: args.platform ? String(args.platform) : undefined,
        });
      } else if (name === "vespera_sync_analytics") {
        data = await collectChannelAnalytics(store, {
          channelId: args.channelId ? String(args.channelId) : undefined,
          platform: args.platform ? String(args.platform) : undefined,
        });
      } else if (name === "vespera_run_due_jobs") {
        if (!worker) throw new Error("PublishWorker unavailable in this MCP host.");
        data = await worker.runDueJobs({
          channelId: args.channelId ? String(args.channelId) : undefined,
          platform: args.platform ? String(args.platform) : undefined,
          dryRun: Boolean(args.dryRun),
          limit: args.limit === undefined ? undefined : Number(args.limit),
        });
        hint = getHeldPostsHint(store);
      } else if (name === "vespera_list_held_posts") {
        const report = getHeldPosts(store);
        const pausedCount = store.countPausedJobs(["held"]);
        data = { ...report, pausedCount };
        note = describePausedPosts(pausedCount, "these posts");
      } else if (name === "vespera_release_held_posts") {
        if (args.confirm !== true) {
          throw new Error("Pass confirm: true to release posts. They are published in public when Auto-Post is on.");
        }
        data = changeHeldPosts(store, "release", args);
      } else if (name === "vespera_cancel_held_posts") {
        data = changeHeldPosts(store, "cancel", args);
      } else if (name === "vespera_get_playbook") {
        const channelId = args.channelId ? String(args.channelId) : undefined;
        const status = args.status ? (String(args.status) as LearningStatus) : undefined;
        data = {
          playbooks: store.listChannelPlaybooks(channelId),
          learnings: store.listChannelLearnings({ channelId, status }),
        };
      } else if (name === "vespera_update_playbook") {
        const channelId = String(args.channelId);
        if (!store.getChannel(channelId)) throw new Error(`Unknown channel '${channelId}'.`);
        data = store.upsertChannelPlaybook({
          channelId,
          targetDurationSec: args.targetDurationSec !== undefined ? String(args.targetDurationSec) : undefined,
          hookFormula: args.hookFormula !== undefined ? String(args.hookFormula) : undefined,
          winningLanes: Array.isArray(args.winningLanes) ? args.winningLanes.map(String) : undefined,
          avoidPatterns: Array.isArray(args.avoidPatterns) ? args.avoidPatterns.map(String) : undefined,
          visualRules: Array.isArray(args.visualRules) ? args.visualRules.map(String) : undefined,
          packagingNotes: args.packagingNotes !== undefined ? String(args.packagingNotes) : undefined,
        });
      } else if (name === "vespera_save_learning") {
        const channelId = String(args.channelId);
        if (!store.getChannel(channelId)) throw new Error(`Unknown channel '${channelId}'.`);
        data = store.upsertChannelLearning({
          id: args.id ? String(args.id) : undefined,
          channelId,
          category: String(args.category ?? "topic") as LearningCategory,
          status: args.status ? (String(args.status) as LearningStatus) : undefined,
          title: String(args.title),
          insight: String(args.insight),
          evidence: args.evidence !== undefined ? String(args.evidence) : undefined,
          actionRule: args.actionRule !== undefined ? String(args.actionRule) : undefined,
          confidence: args.confidence ? (String(args.confidence) as LearningConfidence) : undefined,
          sourcePeriod: args.sourcePeriod !== undefined ? String(args.sourcePeriod) : undefined,
        });
      } else if (name === "vespera_list_benchmarks") {
        data = { benchmarks: store.listChannelBenchmarks(args.channelId ? String(args.channelId) : undefined) };
      } else if (name === "vespera_save_benchmark") {
        const channelId = String(args.channelId);
        if (!store.getChannel(channelId)) throw new Error(`Unknown channel '${channelId}'.`);
        const normalized = normalizeYouTubeBenchmarkHandle(String(args.handle));
        const created = store.upsertChannelBenchmark({
          id: args.id ? String(args.id) : undefined,
          channelId,
          platform: "youtube",
          handle: normalized.handle,
          displayName: args.displayName !== undefined ? String(args.displayName) : undefined,
          channelUrl: normalized.channelUrl,
          nicheNote: args.nicheNote !== undefined ? String(args.nicheNote) : undefined,
          takeaways: Array.isArray(args.takeaways) ? args.takeaways.map(String) : undefined,
        });
        if (args.skipSync !== true) {
          try {
            data = await syncChannelBenchmark(store, created.id);
          } catch {
            data = created;
          }
        } else {
          data = created;
        }
      } else if (name === "vespera_sync_benchmark") {
        if (args.id) {
          data = await syncChannelBenchmark(store, String(args.id));
        } else {
          const list = store.listChannelBenchmarks(args.channelId ? String(args.channelId) : undefined);
          const synced = [];
          for (const b of list) {
            try {
              synced.push(await syncChannelBenchmark(store, b.id));
            } catch {
              synced.push(b);
            }
          }
          data = { benchmarks: synced };
        }
      } else if (name === "vespera_list_comments") {
        const channelId = args.channelId ? String(args.channelId) : undefined;
        data = {
          comments: store.listChannelComments({
            channelId,
            platform: args.platform ? String(args.platform) : undefined,
            unreadOnly: Boolean(args.unreadOnly),
            needsReplyOnly: Boolean(args.needsReplyOnly),
            limit: typeof args.limit === "number" ? args.limit : undefined,
          }),
          summary: store.commentSummary(channelId),
        };
      } else if (name === "vespera_sync_comments") {
        data = await syncChannelComments(store, {
          channelId: args.channelId ? String(args.channelId) : undefined,
          platform: args.platform ? String(args.platform) : undefined,
        });
      } else if (name === "vespera_reply_comment") {
        data = await replyToChannelComment(store, String(args.commentId), String(args.text));
      } else if (name === "vespera_react_comment") {
        const action = args.action === "heart" ? "heart" : "like";
        const replyId = args.replyId ? String(args.replyId) : undefined;
        data = await reactToChannelComment(store, String(args.commentId), action, replyId);
      } else if (name === "vespera_suggest_comment_replies") {
        data = await generateCommentReplySuggestions(store, String(args.commentId), {
          hint: args.hint ? String(args.hint) : undefined,
        });
      } else if (name === "vespera_delete_youtube_video") {
        if (!worker) throw new Error("PublishWorker unavailable in this MCP host.");
        const isDry = Boolean(args.dryRun);
        if (!isDry && args.confirm !== true) {
          throw new Error("Pass confirm: true (or dryRun: true) to delete a published video from YouTube.");
        }
        const jobId = args.jobId ? String(args.jobId) : undefined;
        const channelId = args.channelId ? String(args.channelId) : undefined;
        const remoteId = args.remoteId ? String(args.remoteId) : undefined;
        if (!jobId && (!channelId || !remoteId)) {
          throw new Error("Provide either jobId or both channelId and remoteId.");
        }
        data = await worker.deleteRemoteVideo({
          jobId,
          channelId,
          remoteId,
          dryRun: isDry,
          markJobCancelled: typeof args.markJobCancelled === "boolean" ? args.markJobCancelled : undefined,
        });
      } else if (name === "vespera_replace_youtube_video") {
        if (!worker) throw new Error("PublishWorker unavailable in this MCP host.");
        checkMediaPath("videoPath", args.videoPath, "video");
        checkMediaPath("coverPath", args.coverPath, "image");
        const vis =
          args.visibility === "unlisted" || args.visibility === "private" || args.visibility === "public"
            ? args.visibility
            : undefined;
        data = await worker.replaceYouTubeVideo({
          jobId: String(args.jobId),
          videoPath: String(args.videoPath),
          coverPath: args.coverPath ? String(args.coverPath) : undefined,
          title: args.title !== undefined ? String(args.title) : undefined,
          description: args.description !== undefined ? String(args.description) : undefined,
          visibility: vis,
          deleteOld: typeof args.deleteOld === "boolean" ? args.deleteOld : undefined,
          dryRun: Boolean(args.dryRun),
        });
      } else {
        return fail(-32601, `Unknown MCP tool: ${name}`);
      }

      const content = [{ type: "text", text: JSON.stringify(data, null, 2) }];
      if (hint) content.push({ type: "text", text: `${hint} See vespera_list_held_posts.` });
      if (note) content.push({ type: "text", text: note });
      return reply({ content });
    } catch (error) {
      return reply({
        isError: true,
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      });
    }
  }

  return fail(-32601, `Unsupported MCP method: ${req.method}`);
}

export function startMcpStdioServer(store: VesperaStore, worker?: PublishWorker): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const response = await handleMcpRequest(store, req, worker);
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      } catch (error) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: String(error) } })}\n`,
        );
      }
    })();
  });
}

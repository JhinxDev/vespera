import { signWebhookPayload } from "../adapters/webhook.js";
import type { VesperaStore } from "../db.js";
import { describeHeldPosts } from "../held-posts.js";
import type { PublishJob, RssFeedRecord } from "../types.js";

export interface ParsedFeedItem {
  guid: string;
  title: string;
  link?: string;
  summary?: string;
  publishedAt?: string;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block: string, tag: string): string | undefined {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = regex.exec(block);
  return m ? decodeXmlEntities(m[1]) : undefined;
}

export function parseRssOrAtomXml(xml: string): ParsedFeedItem[] {
  const items: ParsedFeedItem[] = [];
  const rssMatches = Array.from(xml.matchAll(/<item\b[\s\S]*?<\/item>/gi));
  for (const m of rssMatches) {
    const block = m[0];
    const title = extractTag(block, "title") ?? "Untitled RSS Item";
    const link = extractTag(block, "link");
    const guid = extractTag(block, "guid") ?? link ?? title;
    const summary = extractTag(block, "description") ?? extractTag(block, "content:encoded");
    const publishedAt = extractTag(block, "pubDate");
    items.push({ guid, title, link, summary, publishedAt });
  }
  if (items.length > 0) return items;

  const atomMatches = Array.from(xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi));
  for (const m of atomMatches) {
    const block = m[0];
    const title = extractTag(block, "title") ?? "Untitled Entry";
    const linkAttr = /<link[^>]+href=["']([^"']+)["']/i.exec(block)?.[1];
    const link = linkAttr ?? extractTag(block, "link");
    const guid = extractTag(block, "id") ?? link ?? title;
    const summary = extractTag(block, "summary") ?? extractTag(block, "content");
    const publishedAt = extractTag(block, "updated") ?? extractTag(block, "published");
    items.push({ guid, title, link, summary, publishedAt });
  }
  return items;
}

export async function syncRssFeed(
  store: VesperaStore,
  feed: RssFeedRecord,
): Promise<{ feedId: string; queued: number; held: number; itemsSeen: number; error?: string }> {
  const now = new Date().toISOString();
  try {
    const res = await fetch(feed.feedUrl, { headers: { "User-Agent": "Vespera/1.0" } });
    if (!res.ok) {
      const err = `RSS fetch failed: HTTP ${res.status}`;
      store.updateRssFeedSync(feed.id, { lastCheckedAt: now, lastError: err });
      return { feedId: feed.id, queued: 0, held: 0, itemsSeen: 0, error: err };
    }
    const xml = await res.text();
    const items = parseRssOrAtomXml(xml);
    let queued = 0;
    let held = 0;
    const targetDate = now.slice(0, 10);
    // After a long break an older database may not know that these items went out already.
    const newItemStatus = !feed.autoPublish ? "draft" : feed.holdNextItems ? "held" : "queued";

    for (const item of items.slice(0, 3)) {
      if (item.guid === feed.lastGuid) break;
      for (const platform of feed.platforms) {
        const key = `rss:${feed.id}:${item.guid}:${platform}`;
        const copy = [item.title, item.summary?.slice(0, 180), item.link].filter(Boolean).join("\n\n");
        const created = store.enqueueJob({
          idempotencyKey: key,
          channelId: feed.channelId,
          videoId: `rss-${Buffer.from(item.guid).toString("hex").slice(0, 12)}`,
          title: item.title.slice(0, 100),
          platform,
          targetDate,
          publishAt: `${targetDate}T${feed.defaultTime}:00`,
          publishNowIfPastSlot: false,
          status: newItemStatus,
          payload: {
            title: item.title.slice(0, 100),
            description: copy,
            caption: copy,
            postText: copy.slice(0, 280),
          },
        });
        if (!created.created) continue;
        if (created.job.status === "held") held += 1;
        else queued += 1;
      }
    }

    store.updateRssFeedSync(feed.id, {
      lastCheckedAt: now,
      lastGuid: items[0]?.guid ?? feed.lastGuid,
      lastError: null,
      // An answer without items, such as a maintenance page, says nothing about what is out already.
      holdNextItems: items.length > 0 ? false : undefined,
    });
    if (held > 0) {
      store.requestHeldAlert();
      await announceHeldPosts(store);
    }
    return { feedId: feed.id, queued, held, itemsSeen: items.length };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.updateRssFeedSync(feed.id, { lastCheckedAt: now, lastError: msg });
    return { feedId: feed.id, queued: 0, held: 0, itemsSeen: 0, error: msg };
  }
}

export function isDiscordWebhookUrl(url: string): boolean {
  return /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\//i.test(url.trim());
}

function getDiscordEmbedMeta(event: string): { title: string; color: number } {
  switch (event) {
    case "job.failed":
      return { title: "Publish Job Failed", color: 0xf43f5e };
    case "job.needs_login":
    case "session.expired":
      return { title: "Session Expired — Re-login Required", color: 0xf43f5e };
    case "job.needs_human_action":
    case "session.challenge":
      return { title: "Verification / Action Required", color: 0xf59e0b };
    case "session.wrong_account":
      return { title: "Wrong Channel / Account Active", color: 0xf43f5e };
    case "job.retrying":
      return { title: "Publish Auto-Retry Scheduled", color: 0xf59e0b };
    case "job.held":
      return { title: "Posts On Hold", color: 0x7c3aed };
    case "job.published":
      return { title: "Post Published Live", color: 0x10b981 };
    case "job.scheduled":
      return { title: "Post Scheduled", color: 0x38bdf8 };
    case "comment.received":
      return { title: "New Viewer Comment", color: 0x3b82f6 };
    case "webhook.test":
      return { title: "Vespera Webhook Test", color: 0x7c3aed };
    default:
      return { title: `Vespera Event: ${event}`, color: 0x3b82f6 };
  }
}

export function buildWebhookRequestBody(
  targetUrl: string,
  event: string,
  payload: Record<string, unknown>,
  timestamp = new Date().toISOString(),
): string {
  if (!isDiscordWebhookUrl(targetUrl)) {
    return JSON.stringify({ event, timestamp, data: payload });
  }
  const meta = getDiscordEmbedMeta(event);
  const fields: Array<{ name: string; value: string; inline?: boolean }> = [];
  if (payload.channelId) fields.push({ name: "Workspace", value: String(payload.channelId), inline: true });
  if (payload.platform) fields.push({ name: "Platform", value: String(payload.platform), inline: true });
  if (payload.handle) fields.push({ name: "Account", value: String(payload.handle), inline: true });
  if (payload.title) fields.push({ name: "Title", value: String(payload.title).slice(0, 256), inline: false });
  if (payload.attempt && payload.maxAttempts) {
    fields.push({ name: "Attempt", value: `${payload.attempt}/${payload.maxAttempts}`, inline: true });
  }
  if (payload.nextRetryAt) fields.push({ name: "Next Retry", value: String(payload.nextRetryAt), inline: true });
  if (payload.remoteUrl) fields.push({ name: "Live URL", value: String(payload.remoteUrl), inline: false });

  const description = payload.message ? String(payload.message).slice(0, 1500) : `Event \`${event}\` triggered.`;
  return JSON.stringify({
    username: "Vespera",
    embeds: [
      {
        title: meta.title,
        description,
        color: meta.color,
        fields,
        timestamp,
        footer: { text: "Vespera Creator Publishing" },
      },
    ],
  });
}

/** Returns how many receivers accepted the event. */
export async function dispatchWebhookEvent(
  store: VesperaStore,
  event: string,
  payload: Record<string, unknown>,
): Promise<number> {
  const hooks = store
    .listWebhooks()
    .filter(w => w.enabled && (w.events.includes(event) || w.events.includes("*")));
  let sent = 0;

  for (const hook of hooks) {
    const deliveredAt = new Date().toISOString();
    const body = buildWebhookRequestBody(hook.targetUrl, event, payload, deliveredAt);
    const sig = signWebhookPayload(hook.secret, body);
    try {
      const res = await fetch(hook.targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Vespera-Event": event,
          "X-Vespera-Signature": sig,
        },
        body,
      });
      const text = (await res.text().catch(() => "")).slice(0, 240);
      store.recordWebhookDelivery({
        webhookId: hook.id,
        event,
        payloadJson: body,
        responseStatus: res.status,
        responseBody: text,
        deliveredAt,
      });
      if (res.ok) sent += 1;
    } catch (err) {
      store.recordWebhookDelivery({
        webhookId: hook.id,
        event,
        payloadJson: body,
        responseStatus: 0,
        responseBody: err instanceof Error ? err.message : String(err),
        deliveredAt,
      });
    }
  }
  return sent;
}

const HELD_ALERT_TRIES = 10;
const alertOnItsWay = new WeakSet<VesperaStore>();

/**
 * Tells the owner that posts are on hold, if store.requestHeldAlert() asked for it. After a power cut
 * the network often comes back later than Vespera, so an alert that nobody accepted goes out again
 * after 1, 2, 4 and more minutes. Never throws: an alert must not stop the scheduler.
 */
export async function announceHeldPosts(store: VesperaStore): Promise<void> {
  if (alertOnItsWay.has(store)) return;
  alertOnItsWay.add(store);
  try {
    const nowMs = Date.now();
    const dueMs = Date.parse(store.getSetting("held_alert_due_at") ?? "");
    if (!(dueMs <= nowMs)) return;
    const held = store.listJobs({ status: "held" });
    const tries = Number(store.getSetting("held_alert_tries") ?? 0) + 1;
    const tryAgain = held.length > 0 && tries < HELD_ALERT_TRIES;
    // Counted before sending, so that it also ends if Vespera stops each time during a try.
    store.setSetting("held_alert_tries", String(tries));
    store.setSetting("held_alert_due_at", tryAgain ? new Date(nowMs + 2 ** (tries - 1) * 60_000).toISOString() : "");
    if (held.length === 0) return;

    const shown = held.slice(0, 10).map(job => `• ${job.title} (${job.platform})`);
    if (held.length > shown.length) shown.push(`and ${held.length - shown.length} more`);
    const accepted = await dispatchWebhookEvent(store, "job.held", {
      count: held.length,
      jobIds: held.map(job => job.id),
      message: [
        `${describeHeldPosts(held.length)} Open Vespera to release or cancel ${held.length === 1 ? "it" : "them"}.`,
        ...shown,
      ].join("\n"),
    });
    // Back at zero means that more posts went on hold while this one was on its way. They get their own.
    if (accepted > 0 && store.getSetting("held_alert_tries") !== "0") store.setSetting("held_alert_due_at", "");
  } catch (err) {
    console.error(`[hold] alert error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    alertOnItsWay.delete(store);
  }
}

export async function sendTestWebhook(
  store: VesperaStore,
  webhookId: string,
): Promise<{ ok: boolean; status: number; body: string }> {
  const hook = store.listWebhooks().find(w => w.id === webhookId);
  if (!hook) {
    throw new Error(`Webhook '${webhookId}' not found.`);
  }
  const deliveredAt = new Date().toISOString();
  const body = buildWebhookRequestBody(
    hook.targetUrl,
    "webhook.test",
    {
      channelId: "vespera",
      platform: "system",
      title: `Test alert for ${hook.name}`,
      message: "Vespera test notification succeeded. Session expiration and failure alerts are active.",
    },
    deliveredAt,
  );
  const sig = signWebhookPayload(hook.secret, body);
  try {
    const res = await fetch(hook.targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Vespera-Event": "webhook.test",
        "X-Vespera-Signature": sig,
      },
      body,
    });
    const text = (await res.text().catch(() => "")).slice(0, 240);
    store.recordWebhookDelivery({
      webhookId: hook.id,
      event: "webhook.test",
      payloadJson: body,
      responseStatus: res.status,
      responseBody: text,
      deliveredAt,
    });
    return { ok: res.ok, status: res.status, body: text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    store.recordWebhookDelivery({
      webhookId: hook.id,
      event: "webhook.test",
      payloadJson: body,
      responseStatus: 0,
      responseBody: msg,
      deliveredAt,
    });
    return { ok: false, status: 0, body: msg };
  }
}

export function applyChannelSignature(store: VesperaStore, job: PublishJob): PublishJob {
  const signatures = store.listSignatures();
  const explicitSig = job.payload.signatureId
    ? signatures.find(s => s.id === job.payload.signatureId)
    : undefined;
  const autoSig =
    explicitSig
    ?? signatures.find(
      s =>
        s.autoAppend
        && (!s.channelId || s.channelId === job.channelId)
        && (!s.platform || s.platform === job.platform),
    );
  if (!autoSig) return job;

  const marker = autoSig.body.trim();
  if (!marker) return job;
  const baseDesc = job.payload.description ?? job.payload.caption ?? job.title;
  if (baseDesc.includes(marker)) return job;

  return {
    ...job,
    payload: {
      ...job.payload,
      description: job.payload.description ? `${job.payload.description}\n\n${marker}` : `${baseDesc}\n\n${marker}`,
      caption: job.payload.caption ? `${job.payload.caption}\n\n${marker}` : undefined,
      postText: job.payload.postText
        ? `${job.payload.postText}\n\n${marker}`.slice(0, 280)
        : undefined,
    },
  };
}

export function applyPostPublishAutomations(store: VesperaStore, job: PublishJob): void {
  if (job.status !== "published" && job.status !== "scheduled") return;

  // Schedule delayed first comment if requested directly on the job payload.
  if (job.payload.followUpComment && (job.payload.delayCommentMinutes ?? 0) > 0) {
    const dueMs = Date.now() + (job.payload.delayCommentMinutes ?? 5) * 60_000;
    store.enqueueFollowUpComment({
      jobId: job.id,
      channelId: job.channelId,
      platform: job.platform,
      commentText: job.payload.followUpComment,
      dueAt: new Date(dueMs).toISOString(),
    });
  }

  // Evaluate enabled on_publish automation plugs matching this channel (or global scope).
  const matchingPlugs = store
    .listPlugs()
    .filter(
      p =>
        p.enabled &&
        p.triggerType === "on_publish" &&
        (p.scope === "global" || !p.channelId || p.channelId === job.channelId),
    );
  for (const plug of matchingPlugs) {
    const allowedPlatforms = Array.isArray(plug.config?.platforms)
      ? plug.config.platforms.map(String)
      : undefined;
    if (allowedPlatforms && allowedPlatforms.length > 0 && !allowedPlatforms.includes(job.platform)) {
      continue;
    }

    if (plug.actionType === "follow_up_comment") {
      const comment = typeof plug.config?.comment === "string" ? plug.config.comment.trim() : "";
      if (comment) {
        const delayMinutes =
          typeof plug.config?.delayMinutes === "number" && Number.isFinite(plug.config.delayMinutes)
            ? Math.max(0, plug.config.delayMinutes)
            : 5;
        store.enqueueFollowUpComment({
          jobId: job.id,
          channelId: job.channelId,
          platform: job.platform,
          commentText: comment,
          dueAt: new Date(Date.now() + delayMinutes * 60_000).toISOString(),
        });
        store.incrementPlugRun(plug.id);
      }
    } else if (plug.actionType === "webhook_notify") {
      store.incrementPlugRun(plug.id);
      void dispatchWebhookEvent(store, "plug.triggered", {
        plugId: plug.id,
        plugName: plug.name,
        jobId: job.id,
        channelId: job.channelId,
        platform: job.platform,
        title: job.title,
        remoteUrl: job.remoteUrl,
      }).catch(() => {});
    }
  }

  // Clone next evergreen repeat slot if configured.
  const repeatDays = job.payload.repeatIntervalDays ?? 0;
  const count = job.payload.repeatCount ?? 0;
  const maxRepeats = job.payload.repeatMax ?? 0;
  if (repeatDays > 0 && (maxRepeats === 0 || count < maxRepeats)) {
    const dueMs = Date.parse(job.publishAt);
    const repeatMs = repeatDays * 86_400_000;
    // A post that waited on hold continues with its next slot from now on. The slots it missed are
    // skipped, otherwise releasing one post would set off a row of late repeats.
    const wasMissed = dueMs <= Date.parse(store.getLastBreak()?.endedAt ?? "");
    const steps = wasMissed ? Math.max(1, Math.floor((Date.now() - dueMs) / repeatMs) + 1) : 1;
    const nextDate = new Date(dueMs + steps * repeatMs);
    if (Number.isFinite(nextDate.getTime())) {
      const targetDate = nextDate.toISOString().slice(0, 10);
      store.enqueueJob({
        idempotencyKey: `${job.idempotencyKey}:repeat:${count + 1}`,
        channelId: job.channelId,
        videoId: job.videoId,
        currentVersionId: job.currentVersionId,
        episode: job.episode,
        title: job.title,
        platform: job.platform,
        handle: job.handle,
        adapter: job.adapter,
        targetDate,
        publishAt: nextDate.toISOString(),
        publishNowIfPastSlot: false,
        videoPath: job.videoPath,
        videoSha256: job.videoSha256,
        videoBytes: job.videoBytes,
        coverPath: job.coverPath,
        coverSha256: job.coverSha256,
        payload: {
          ...job.payload,
          repeatCount: count + 1,
        },
      });
    }
  }
}

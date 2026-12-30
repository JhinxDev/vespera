import { createHash } from "node:crypto";
import { signWebhookPayload } from "../adapters/webhook.js";
import type { VesperaStore } from "../db.js";
import { describeHeldPosts } from "../held-posts.js";
import type { PublishJob, RssFeedRecord } from "../types.js";
import { nextFreeSlot, nextRepeatSlot, slotMinute } from "./slots.js";

const WEBHOOK_TIMEOUT_MS = 10_000;
/** More new feed items than this wait for the next check. */
const MAX_NEW_ITEMS = 10;

export interface ParsedFeedItem {
  guid: string;
  title: string;
  link?: string;
  summary?: string;
  publishedAt?: string;
}

/**
 * How ids were read in earlier versions. The saved "last item" and the keys of queued posts are made
 * from them, so they must not change.
 */
function decodeId(raw: string): string {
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

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "\u2026", mdash: "\u2014", ndash: "\u2013",
  lsquo: "\u2018", rsquo: "\u2019", sbquo: "\u201a", ldquo: "\u201c", rdquo: "\u201d", bdquo: "\u201e", laquo: "\u00ab",
  raquo: "\u00bb", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", deg: "\u00b0", middot: "\u00b7", bull: "\u2022",
  euro: "\u20ac", pound: "\u00a3", cent: "\u00a2", times: "\u00d7", frac12: "\u00bd", eacute: "\u00e9", egrave: "\u00e8",
  agrave: "\u00e0", ccedil: "\u00e7", uuml: "\u00fc", ouml: "\u00f6", auml: "\u00e4", ntilde: "\u00f1", szlig: "\u00df",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name] ?? ENTITIES[name.toLowerCase()] ?? whole;
    const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : whole;
  });
}

/** Text as a reader should see it. Feeds often encode twice: once for the HTML, once more for the XML. */
function decodeText(raw: string): string {
  const html = decodeEntities(raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"));
  return decodeEntities(html.replace(/<\/?[a-zA-Z!][^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function extractTag(block: string, tag: string, decode = decodeText): string | undefined {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = regex.exec(block);
  return m ? decode(m[1]) : undefined;
}

/** Newest first, as most feeds are. A feed that lists its oldest item first is turned around. */
function newestFirst(items: ParsedFeedItem[]): { items: ParsedFeedItem[]; turnedAround: boolean } {
  const times = items.map(item => Date.parse(item.publishedAt ?? ""));
  const turnedAround = times.every(Number.isFinite) && times.length > 1 && times[0]! < times[times.length - 1]!;
  return { items: turnedAround ? [...items].reverse() : items, turnedAround };
}

export function parseRssOrAtomXml(xml: string): ParsedFeedItem[] {
  return parseFeed(xml).items;
}

export function parseFeed(xml: string): { items: ParsedFeedItem[]; turnedAround: boolean } {
  const items: ParsedFeedItem[] = [];
  const rssMatches = Array.from(xml.matchAll(/<item\b[\s\S]*?<\/item>/gi));
  for (const m of rssMatches) {
    const block = m[0];
    const title = extractTag(block, "title") ?? "Untitled RSS Item";
    const link = extractTag(block, "link");
    const guid = extractTag(block, "guid", decodeId)
      ?? extractTag(block, "link", decodeId)
      ?? extractTag(block, "title", decodeId)
      ?? "Untitled RSS Item";
    const summary = extractTag(block, "description") ?? extractTag(block, "content:encoded");
    const publishedAt = extractTag(block, "pubDate");
    items.push({ guid, title, link, summary, publishedAt });
  }
  if (items.length > 0) return newestFirst(items);

  const atomMatches = Array.from(xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi));
  for (const m of atomMatches) {
    const block = m[0];
    const title = extractTag(block, "title") ?? "Untitled Entry";
    const linkAttr = /<link[^>]+href=["']([^"']+)["']/i.exec(block)?.[1];
    const link = linkAttr ? decodeEntities(linkAttr) : extractTag(block, "link");
    const guid = extractTag(block, "id", decodeId)
      ?? linkAttr
      ?? extractTag(block, "link", decodeId)
      ?? extractTag(block, "title", decodeId)
      ?? "Untitled Entry";
    const summary = extractTag(block, "summary") ?? extractTag(block, "content");
    const publishedAt = extractTag(block, "published") ?? extractTag(block, "updated");
    items.push({ guid, title, link, summary, publishedAt });
  }
  return newestFirst(items);
}

/**
 * Which items are new, oldest first, and the id the next check continues from. `items` is newest first.
 * The saved id only moves as far as items were handled, so none are lost when there are many.
 */
export function pickNewFeedItems(
  items: ParsedFeedItem[],
  feed: { lastGuid?: string; lastCheckedAt?: string },
  turnedAround = false,
): { take: ParsedFeedItem[]; lastGuid?: string; more: boolean } {
  const newest = items[0]?.guid;
  // A feed that is new here starts with its latest three, not with its whole history.
  if (!feed.lastGuid) return { take: items.slice(0, 3).reverse(), lastGuid: newest, more: false };
  const known = items.findIndex(item => item.guid === feed.lastGuid);
  let fresh = known >= 0 ? items.slice(0, known) : items;
  // Up to 1.13 the first item in the feed was saved as the last one seen. In a feed that lists its oldest
  // item first, that is the oldest one, and the whole history would count as new.
  const savedOldest = turnedAround && known === items.length - 1;
  if (known < 0 || savedOldest) {
    // The saved item says nothing here. Only what is newer than the last check counts.
    const since = Date.parse(feed.lastCheckedAt ?? "");
    const dated = items.filter(item => Number.isFinite(Date.parse(item.publishedAt ?? "")));
    fresh = dated.length > 0 && Number.isFinite(since)
      ? dated.filter(item => Date.parse(item.publishedAt!) > since)
      : savedOldest ? [] : items.slice(0, 3);
  }
  const waiting = [...fresh].reverse();
  const take = waiting.slice(0, MAX_NEW_ITEMS);
  const more = waiting.length > take.length;
  return { take, lastGuid: more ? take[take.length - 1]!.guid : newest ?? feed.lastGuid, more };
}

export async function syncRssFeed(
  store: VesperaStore,
  feed: RssFeedRecord,
): Promise<{ feedId: string; queued: number; held: number; itemsSeen: number; error?: string }> {
  const now = new Date().toISOString();
  try {
    const res = await fetch(feed.feedUrl, {
      headers: { "User-Agent": "Vespera/1.0" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const err = `RSS fetch failed: HTTP ${res.status}`;
      store.updateRssFeedSync(feed.id, { lastCheckedAt: now, lastError: err });
      return { feedId: feed.id, queued: 0, held: 0, itemsSeen: 0, error: err };
    }
    const xml = await res.text();
    const { items, turnedAround } = parseFeed(xml);
    let queued = 0;
    let held = 0;
    // After a long break an older database may not know that these items went out already.
    const newItemStatus = !feed.autoPublish ? "draft" : feed.holdNextItems ? "held" : "queued";
    const picked = pickNewFeedItems(items, feed, turnedAround);

    const channel = store.getChannel(feed.channelId);
    const zone = channel?.timezone ?? "UTC";
    const switchedOff = new Set(channel?.connections.filter(c => !c.enabled).map(c => c.platform));
    const taken = new Set(
      store
        .listJobs({ channelId: feed.channelId })
        .filter(job => job.status !== "cancelled" && !switchedOff.has(job.platform))
        .flatMap(job => slotMinute(job.publishAt, zone) ?? []),
    );

    for (const item of picked.take) {
      const keyOf = (platform: string) => `rss:${feed.id}:${item.guid}:${platform}`;
      const platforms = feed.platforms.filter(platform => !store.getJobByIdempotencyKey(keyOf(platform)));
      if (platforms.length === 0) continue;
      // Each item gets a slot of its own, so that several new ones do not go out at once.
      const slot = nextFreeSlot(feed.defaultTime, zone, taken);
      taken.add(slotMinute(slot.publishAt, zone)!);
      const copy = [item.title, item.summary?.slice(0, 180), item.link].filter(Boolean).join("\n\n");
      for (const platform of platforms) {
        const created = store.enqueueJob({
          idempotencyKey: keyOf(platform),
          channelId: feed.channelId,
          videoId: `rss-${createHash("sha256").update(item.guid).digest("hex").slice(0, 12)}`,
          title: item.title.slice(0, 100),
          platform,
          targetDate: slot.targetDate,
          publishAt: slot.publishAt,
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
      lastGuid: picked.lastGuid ?? feed.lastGuid,
      lastError: null,
      // An answer without items, such as a maintenance page, says nothing about what is out already.
      // Items still waiting for the next check are held like the ones handled now.
      holdNextItems: items.length > 0 && !picked.more ? false : undefined,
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
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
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
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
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

/** Platforms that have comments under a post. */
const COMMENT_PLATFORMS = new Set(["youtube", "tiktok", "reddit", "instagram", "threads"]);
const NOT_POSTED = "The follow-up comment is not posted automatically. Post it yourself.";

export function applyPostPublishAutomations(store: VesperaStore, job: PublishJob): { notes: string[] } {
  const notes = new Set<string>();
  if (job.status !== "published" && job.status !== "scheduled") return { notes: [] };

  // The Instagram API posts the first comment of a post itself, together with the post.
  const postedByInstagram = job.platform === "instagram"
    && (job.adapter === "instagram_graph_api" || Boolean(store.getOAuthToken(job.channelId, "instagram")));
  /** Kept on record with its time. Nothing sends it. */
  const note = (commentText: string, delayMinutes: number) => {
    if (!COMMENT_PLATFORMS.has(job.platform)) {
      notes.add(`${job.platform} has no comments, so the follow-up comment is not posted.`);
      return;
    }
    notes.add(NOT_POSTED);
    store.enqueueFollowUpComment({
      jobId: job.id,
      channelId: job.channelId,
      platform: job.platform,
      commentText,
      dueAt: new Date(Date.now() + delayMinutes * 60_000).toISOString(),
    });
  };

  if (job.payload.followUpComment) {
    const delay = job.payload.delayCommentMinutes ?? 0;
    if (postedByInstagram) {
      if (delay > 0) notes.add("Instagram posts the first comment together with the post, without the delay.");
    } else if (delay > 0) {
      note(job.payload.followUpComment, delay);
    } else {
      notes.add(NOT_POSTED);
    }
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
        // Not counted as a run, because nothing is posted.
        note(comment, delayMinutes);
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
    // A post that waited on hold continues with its next slot from now on. The slots it missed are
    // skipped, otherwise releasing one post would set off a row of late repeats.
    const wasMissed = Date.parse(job.publishAt) <= Date.parse(store.getLastBreak()?.endedAt ?? "");
    const zone = store.getChannel(job.channelId)?.timezone ?? "UTC";
    let slot = nextRepeatSlot(job.publishAt, zone, repeatDays, wasMissed ? Date.now() : undefined);
    // The proof that a post is out can come after its next slot. A slot in the past would end the row.
    if (slot && Date.parse(slot.publishAt) < Date.now()) slot = nextRepeatSlot(job.publishAt, zone, repeatDays, Date.now());
    if (slot) {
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
        targetDate: slot.targetDate,
        publishAt: slot.publishAt,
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

  for (const message of notes) console.warn(`[automations] ${job.channelId}/${job.platform}: ${message}`);
  return { notes: Array.from(notes) };
}

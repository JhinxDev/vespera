import assert from "node:assert/strict";
import test from "node:test";
import { addChannel, addPost, at, boot, tempDir } from "./helpers.js";

test("posts that a platform does not list stay visible until someone corrects them", t => {
  const { store } = boot(t, tempDir(t));
  addChannel(store);
  const [gone, corrected] = ["gone", "corrected"].map(title => {
    const job = addPost(store, title, at(0));
    store.updateJob(job.id, { status: "published" });
    return { jobId: job.id, title, publishAt: job.publishAt };
  });
  const snapshot = (minutes: number, rawJson: Record<string, unknown>, platform = "discord") =>
    store.recordChannelSnapshot({ channelId: "studio", platform, capturedAt: at(minutes), syncOk: true, rawJson });

  assert.deepEqual(store.listAccountChecks(), []);
  snapshot(10, { missingOnPlatform: [gone, corrected], zeroViewsNote: "0 views on all 8 videos." });
  // This sync could not read the list, so it says nothing about the posts.
  snapshot(20, { status: "unavailable" });
  // An account where everything is fine is not worth a line.
  snapshot(20, { missingOnPlatform: [] }, "telegram");
  store.updateJob(corrected.jobId, { status: "draft" });

  assert.deepEqual(store.listAccountChecks(), [
    { channelId: "studio", platform: "discord", checkedAt: at(10), missing: [gone], note: "0 views on all 8 videos." },
  ]);

  snapshot(30, { missingOnPlatform: [] });
  assert.deepEqual(store.listAccountChecks(), []);
});

test("the log of sent webhooks keeps the newest 500", t => {
  const { store } = boot(t, tempDir(t));
  const hook = store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/a", events: ["job.held"], enabled: true });
  for (let i = 0; i < 503; i++) {
    store.recordWebhookDelivery({ webhookId: hook.id, event: "job.held", payloadJson: String(i), deliveredAt: at(i) });
  }
  const kept = store.db.prepare("SELECT payload_json FROM webhook_deliveries ORDER BY delivered_at").all().map(row => Number(row.payload_json));
  assert.deepEqual([kept.length, kept[0], kept.at(-1)], [500, 3, 502]);
});

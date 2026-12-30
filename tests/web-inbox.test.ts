import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { plainDates, shownReport, reportKey, forecast, uploadsText } from "../web/src/components/analytics/report.ts";
import { AI_DEFAULTS, aiForm, switchProvider } from "../web/src/components/automations/ai.ts";
import { checksForm, checksPatch } from "../web/src/components/automations/checks.ts";
import { hasEdits, shownValues, withEdit, withoutSent } from "../web/src/components/automations/edits.ts";
import { accountGroup, accountState, waitingPosts } from "../web/src/components/channels/accounts.ts";
import { readOauthReturn, withoutOauthReturn } from "../web/src/components/channels/oauthReturn.ts";
import {
  appendIds,
  countsFor,
  draftOf,
  EMPTY_INBOX,
  inboxReducer,
  matchesScope,
  openComment,
  sendProblem,
  type InboxState,
  type InboxAction,
} from "../web/src/components/comments/inbox.ts";
import type { ChannelComment, ChannelConnection, PublishJob, VideoIntelligenceReport } from "../web/src/types.ts";

const comment = (id: string, patch: Partial<ChannelComment> = {}) =>
  ({
    id,
    channelId: "one",
    platform: "youtube",
    authorName: `Viewer ${id}`,
    text: "Hello",
    isRead: false,
    isDismissed: false,
    isHandled: false,
    repliedByOwner: false,
    ...patch,
  }) as ChannelComment;

const run = (actions: InboxAction[], from: InboxState = EMPTY_INBOX) => actions.reduce(inboxReducer, from);

describe("comment inbox", () => {
  it("keeps every draft with its own comment when the list changes under it", () => {
    let state = run([
      { type: "seen", comments: [comment("a"), comment("b")] },
      { type: "open", id: "a" },
      { type: "draft", id: "a", draft: { text: "For viewer a" } },
      { type: "draft", id: "b", draft: { text: "For viewer b" } },
    ]);
    // A refresh brings another order, a new comment on top, and no longer the open one.
    state = run([{ type: "seen", comments: [comment("c"), comment("b", { isRead: true })] }], state);

    assert.equal(openComment(state)?.id, "a");
    assert.equal(draftOf(state, "a").text, "For viewer a");
    assert.equal(draftOf(state, "b").text, "For viewer b");
    assert.equal(draftOf(state, "c").text, "");
  });

  it("opens the comment of a notification once, not again on each refresh", () => {
    const state = run([
      { type: "seen", comments: [comment("a"), comment("b")] },
      { type: "focus", id: "a" },
      { type: "open", id: "b" },
      { type: "focus", id: "a" },
    ]);
    assert.equal(state.openId, "b");
    assert.equal(run([{ type: "focus", id: null }, { type: "focus", id: "a" }], state).openId, "a");
  });

  it("does not move the open thread when a wide screen picks a first one", () => {
    assert.equal(run([{ type: "openFirst", id: "a" }, { type: "openFirst", id: "b" }]).openId, "a");
  });

  it("clears a sent reply but keeps what was typed while it was on its way", () => {
    const typed = run([{ type: "draft", id: "a", draft: { text: "Thanks", sending: true } }]);
    const sent = run([{ type: "sent", id: "a", text: "Thanks" }], typed);
    assert.deepEqual([draftOf(sent, "a").text, draftOf(sent, "a").sending], ["", false]);

    const more = run([{ type: "draft", id: "a", draft: { text: "Thanks, and one more thing" } }], typed);
    assert.equal(draftOf(run([{ type: "sent", id: "a", text: "Thanks" }], more), "a").text, "Thanks, and one more thing");
  });

  it("calls a reply refused only when nothing can have gone out", () => {
    assert.equal(sendProblem(new Error("A Live Browser is currently open for this channel")).kind, "refused");
    assert.equal(sendProblem(new Error("This preview only reads. Nothing was sent.")).kind, "refused");
    assert.equal(sendProblem(new Error("Timeout 30000ms exceeded")).kind, "unconfirmed");
    assert.equal(sendProblem(new TypeError("Failed to fetch")).kind, "unconfirmed");
  });

  it("keeps a read comment in Needs reply until it is answered or done", () => {
    const scope = { state: "needs_reply", channelId: "all", platform: "all" } as const;
    assert.equal(matchesScope(comment("a", { isRead: true }), scope), true);
    assert.equal(matchesScope(comment("a", { repliedByOwner: true }), scope), false);
    assert.equal(matchesScope(comment("a", { isHandled: true }), scope), false);
    assert.equal(matchesScope(comment("a", { isDismissed: true }), scope), false);
  });

  it("counts from the server, per channel or for all", () => {
    const row = { totalCount: 90, unreadCount: 4, needsReplyCount: 12, repliedCount: 7, handledCount: 3, dismissedCount: 1 };
    const summary = { byChannel: { one: row, two: row } } as never;
    assert.equal(countsFor(summary, "one").needs_reply, 12);
    assert.equal(countsFor(summary, "all").needs_reply, 24);
    assert.equal(countsFor(summary, "three").all, 0);
  });

  it("lists a comment once when it moves between pages", () => {
    assert.deepEqual(appendIds(["a", "b"], [comment("b"), comment("c")]), ["a", "b", "c"]);
  });
});

describe("unsaved settings", () => {
  const saved = checksForm({ sessionWatchdogHours: 12, rssAutoSyncMinutes: 60 });

  it("keeps what was typed when the server data is read again", () => {
    const edits = withEdit({}, saved, "sessionWatchdogHours", "6");
    const refreshed = checksForm({ sessionWatchdogHours: 12, rssAutoSyncMinutes: 90 });
    assert.equal(shownValues(refreshed, edits).sessionWatchdogHours, "6");
    assert.equal(shownValues(refreshed, edits).rssAutoSyncMinutes, "90");
  });

  it("sends only what changed, and forgets a value typed back", () => {
    let edits = withEdit({}, saved, "rssAutoSyncEnabled", false);
    edits = withEdit(edits, saved, "sessionWatchdogHours", "6");
    assert.deepEqual(checksPatch(edits), { patch: { rssAutoSyncEnabled: false, sessionWatchdogHours: 6 }, errors: {} });
    assert.equal(hasEdits(withEdit(withEdit({}, saved, "sessionWatchdogHours", "6"), saved, "sessionWatchdogHours", "12")), false);
  });

  it("names a number that is out of range instead of sending it", () => {
    const { patch, errors } = checksPatch({ sessionWatchdogHours: "0", rssAutoSyncMinutes: "" });
    assert.deepEqual(patch, {});
    assert.match(errors.sessionWatchdogHours ?? "", /from 1 to 168/);
    assert.match(errors.rssAutoSyncMinutes ?? "", /from 5 to 1,440/);
  });

  it("keeps a value that was changed while the save was on its way", () => {
    const sent = { sessionWatchdogHours: "6", rssAutoSyncMinutes: "30" };
    assert.deepEqual(withoutSent({ ...sent, rssAutoSyncMinutes: "45" }, sent), { rssAutoSyncMinutes: "45" });
  });

  it("moves default model and address with the provider and takes that back", () => {
    const form = aiForm(undefined);
    const edits = switchProvider({}, form, "openai_compatible");
    assert.equal(edits.model, AI_DEFAULTS.openai_compatible.model);
    assert.equal(edits.baseUrl, AI_DEFAULTS.openai_compatible.baseUrl);
    assert.deepEqual(switchProvider(edits, form, "gemini"), {});
  });
});

describe("analytics report", () => {
  const start = { generatedAt: "start" } as VideoIntelligenceReport;
  const other = { generatedAt: "other" } as VideoIntelligenceReport;
  const scope = { channelId: "one", range: "30d", granularity: "daily" } as const;

  it("never shows the numbers of another channel or range", () => {
    assert.equal(shownReport(scope, start, null), null);
    assert.equal(shownReport(scope, start, { key: reportKey({ ...scope, range: "7d" }), report: other }), null);
    assert.equal(shownReport(scope, start, { key: reportKey(scope), report: other }), other);
    assert.equal(shownReport({ channelId: "all", range: "7d", granularity: "daily" }, start, null), start);
  });

  it("writes dates, forecasts and uploads in words", () => {
    assert.doesNotMatch(plainDates("0 views since 2026-11-10."), /\d{4}-\d{2}-\d{2}/);
    assert.equal(forecast(undefined, 0.1, "More than two years away at this pace."), "More than two years away at this pace.");
    assert.equal(forecast(40, 3, undefined), "About 40 days at 3 a day");
    assert.equal(uploadsText(60, 3), "60 uploads, needs 3");
  });
});

describe("accounts", () => {
  const account = (patch: Partial<ChannelConnection>) =>
    ({ channelId: "one", platform: "instagram", handle: "@me", enabled: true, sessionStatus: "signed_in", ...patch }) as ChannelConnection;

  it("tells accounts that are on from switched off and never connected ones", () => {
    const jobs = [
      { channelId: "one", platform: "instagram", status: "queued" },
      { channelId: "one", platform: "instagram", status: "held" },
      { channelId: "one", platform: "instagram", status: "published" },
      { channelId: "two", platform: "instagram", status: "queued" },
    ] as PublishJob[];
    const off = account({ enabled: false, sessionStatus: "unconnected" });
    assert.equal(waitingPosts(jobs, off), 2);
    assert.equal(accountGroup(off, 2), "off");
    assert.equal(accountGroup(off, 0), "new");
    assert.equal(accountGroup(account({}), 0), "on");
  });

  it("says that a platform shows an account as suspended", () => {
    const state = accountState(
      account({ sessionStatus: "logged_out", sessionNote: "Redirected to https://www.instagram.com/accounts/suspended/?next=x" }),
      "Instagram",
    );
    assert.equal(state.text, "Instagram shows this account as suspended");
  });

  it("reads how an official sign-in ended and removes it from the address", () => {
    assert.deepEqual(readOauthReturn("?oauth=error&reason=%3Cb%3Eno%3C%2Fb%3E"), { ok: false, reason: "<b>no</b>", channelId: "" });
    assert.equal(readOauthReturn("?oauth=ok&workspace=one")?.channelId, "one");
    assert.equal(readOauthReturn("?workspace=one"), null);
    assert.equal(withoutOauthReturn("/channels", "?workspace=one&oauth=ok"), "/channels?workspace=one");
    assert.equal(withoutOauthReturn("/channels", "?oauth=error&reason=x"), "/channels");
  });
});

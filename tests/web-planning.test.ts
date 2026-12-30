/** The logic behind Overview, Queue and Calendar: what is shown, and which posts an action may touch. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { groupJobsByVideo, listActiveAccounts } from "../web/src/jobGroups.js";
import type { BootstrapPayload, ChannelConfig, JobStatus, PublishJob } from "../web/src/types.js";
import { addDays, clockLabel, mondayOf, monthOf, todayFor, videosByDate } from "../web/src/components/calendar/days.js";
import { attentionItems } from "../web/src/components/overview/attention.js";
import {
  channelRunway,
  groupByDay,
  listLatest,
  listUpcoming,
  runsOutSoon,
} from "../web/src/components/overview/planning.js";
import {
  cancelTargets,
  failedPosts,
  groupByZone,
  isPastSlot,
  matchesFilter,
  matchesSearch,
  nextDayFor,
  pruneSelection,
  retryTargets,
  selectedPosts,
  splitRows,
} from "../web/src/components/queue/rows.js";
import { describeRun } from "../web/src/components/queue/runResult.js";

const ZONE = "America/Toronto";
const NOW = Date.parse("2026-12-30T12:00:00Z");
const TODAY = "2026-12-30";

const channel: ChannelConfig = {
  id: "lab",
  name: "Lab",
  timezone: ZONE,
  defaultPostTime: "10:00",
  cadenceMode: "scheduled",
  connections: ["youtube", "tiktok", "instagram"].map(platform => ({
    id: platform,
    channelId: "lab",
    platform,
    handle: "@lab",
    enabled: platform !== "instagram",
    sessionStatus: "signed_in",
  })),
} as ChannelConfig;

const active = listActiveAccounts([channel]);
const zoneOf = () => ZONE;

function post(title: string, platform: string, status: JobStatus, date: string, extra: Partial<PublishJob> = {}): PublishJob {
  return {
    id: `${title}-${platform}`,
    channelId: "lab",
    platform,
    handle: "@lab",
    status,
    targetDate: date,
    publishAt: `${date}T15:00:00.000Z`,
    episode: title,
    title,
    payload: {},
    attemptsCount: 0,
    ...extra,
  } as PublishJob;
}

const jobs = [
  post("next", "youtube", "queued", "2026-12-31"),
  post("next", "instagram", "queued", "2026-12-31"),
  post("today", "youtube", "queued", TODAY, { publishAt: `${TODAY}T23:00:00.000Z` }),
  post("late", "tiktok", "queued", "2026-12-29"),
  post("waiting on instagram", "instagram", "queued", "2026-12-20"),
  post("out", "youtube", "published", "2026-12-28"),
  post("out but one draft", "youtube", "published", "2026-12-27"),
  post("out but one draft", "tiktok", "draft", "2026-12-27"),
  post("broke", "youtube", "failed", "2026-12-28"),
  post("broke", "tiktok", "published", "2026-12-28"),
  post("unsure", "tiktok", "failed", "2026-12-28", { remoteId: "abc" }),
  post("dropped", "youtube", "cancelled", "2026-12-28"),
];
const groups = groupJobsByVideo(jobs, active, NOW);
const row = (title: string) => {
  const found = groups.find(group => group.title === title);
  assert.ok(found, title);
  return found;
};
const titles = (rows: Array<{ title: string }>) => rows.map(item => item.title).sort();

describe("queue rows", () => {
  it("keeps paused videos apart from what goes out, and counts a leftover draft as out", () => {
    const parts = splitRows(groups.filter(group => matchesFilter(group, "all", new Set())));
    assert.deepEqual(titles(parts.upcoming), ["broke", "late", "next", "today", "unsure"]);
    assert.deepEqual(titles(parts.paused), ["waiting on instagram"]);
    assert.deepEqual(titles(parts.published), ["out", "out but one draft"]);
  });

  it("finds posts that their platform does not list, and searches channel and platform", () => {
    const missing = new Set(["broke-tiktok"]);
    assert.deepEqual(titles(groups.filter(group => matchesFilter(group, "missing", missing))), ["broke"]);
    assert.equal(matchesSearch(row("next"), "instagram", "Lab"), true);
    assert.equal(matchesSearch(row("next"), "lab", "Lab"), true);
    assert.equal(matchesSearch(row("next"), "nothing like it", "Lab"), false);
  });

  it("drops a selection that is not on screen", () => {
    const selected = [row("next").key, row("broke").key];
    const same = pruneSelection(selected, new Set(selected));
    assert.equal(same, selected);
    assert.deepEqual(pruneSelection(selected, new Set([row("next").key])), [row("next").key]);
  });

  it("acts only on the posts of selected videos that are on screen", () => {
    const visible = [row("next"), row("out")];
    const posts = selectedPosts(visible, [row("next").key, row("broke").key], "all");
    assert.deepEqual(posts.map(item => item.id).sort(), ["next-instagram", "next-youtube"]);
  });

  it("retries stopped posts only, never drafts, queued ones or what may be public", () => {
    assert.deepEqual(retryTargets(jobs, "all").map(item => item.id), ["broke-youtube"]);
    assert.deepEqual(retryTargets(jobs, "cancelled").map(item => item.id), ["broke-youtube", "dropped-youtube"]);
    assert.deepEqual(failedPosts([row("next"), row("broke"), row("unsure")]).map(item => item.id), ["broke-youtube"]);
    assert.deepEqual(failedPosts([row("next")]), []);
  });

  it("cancels only what is not public or cancelled already", () => {
    const ids = cancelTargets(jobs).map(item => item.id);
    assert.equal(ids.includes("out-youtube"), false);
    assert.equal(ids.includes("dropped-youtube"), false);
    assert.equal(ids.includes("next-youtube"), true);
  });

  it("makes one reschedule request per time zone", () => {
    const posts = [post("a", "youtube", "queued", TODAY), { ...post("b", "youtube", "queued", TODAY), channelId: "tokyo" }];
    assert.deepEqual(groupByZone(posts, id => (id === "tokyo" ? "Asia/Tokyo" : ZONE)), [
      { zone: ZONE, jobIds: ["a-youtube"] },
      { zone: "Asia/Tokyo", jobIds: ["b-youtube"] },
    ]);
  });

  it("offers a day on which the chosen time is still to come, in every time zone", () => {
    // It is 7:00 AM in Toronto and 9:00 PM in Tokyo.
    assert.equal(nextDayFor("10:00", [ZONE], NOW), "2026-12-30");
    assert.equal(nextDayFor("07:00", [ZONE], NOW), "2026-12-31");
    assert.equal(nextDayFor("10:00", [ZONE, "Asia/Tokyo"], NOW), "2026-12-31");
    assert.equal(isPastSlot("2026-12-30", "10:00", [ZONE], NOW), false);
    assert.equal(isPastSlot("2026-12-30", "10:00", [ZONE, "Asia/Tokyo"], NOW), true);
  });

  it("says what a run of due posts did, and never calls a failure a success", () => {
    const result = (status: string, message = "") => ({ result: { status, message } });
    assert.deepEqual(describeRun({ ran: 1, results: [result("published")] }), { tone: "success", text: "Ran 1 due post." });
    assert.deepEqual(describeRun({ ran: 4, results: Array(4).fill(result("published")), scheduler: { dueCount: 3 } }), {
      tone: "success",
      text: "Ran 4 due posts. 3 more are due.",
    });
    assert.deepEqual(describeRun({ ran: 2, results: [result("published"), result("needs_login", "Signed out.")] }), {
      tone: "warning",
      text: "1 of 2 due posts did not go out: Signed out.",
    });
    assert.equal(describeRun({ ran: 0, scheduler: { running: true, lastError: "old" } }).tone, "info");
    assert.equal(describeRun({ ran: 0, scheduler: { lastError: "Disk full." } }).text, "Nothing went out: Disk full.");
    assert.equal(describeRun({ ran: 0 }).text, "No post was due.");
    assert.match(describeRun({ ran: 0, scheduler: { dueCount: 2 } }).text, /^2 due posts wait, because a browser/);
  });
});

describe("overview planning", () => {
  it("lists only videos that still go out, grouped by day with late ones first", () => {
    const upcoming = listUpcoming(groups, zoneOf, NOW);
    assert.deepEqual(upcoming.map(item => item.group.title), ["late", "today", "next"]);
    assert.deepEqual(groupByDay(upcoming).map(item => item.day), ["late", TODAY, "2026-12-31"]);
    assert.equal(upcoming.at(-1)?.job.platform, "youtube");
  });

  it("lists the newest published videos that wait for nothing", () => {
    assert.deepEqual(listLatest(groups, 10).map(item => item.group.title).sort(), ["broke", "out", "out but one draft"]);
    assert.equal(listLatest(groups, 10).at(-1)?.group.title, "out but one draft");
    assert.equal(listLatest(groups, 2).length, 2);
  });

  it("measures the planned time without posts of switched-off accounts", () => {
    const only = [post("soon", "youtube", "queued", "2027-01-01"), post("far", "instagram", "queued", "2027-02-01")];
    const runway = channelRunway(only, channel, active, TODAY);
    assert.equal(runway.lastDate, "2027-01-01");
    assert.equal(runway.daysAhead, 2);
    assert.equal(runway.next?.id, "soon-youtube");
    assert.equal(runsOutSoon(channel, runway), true);
    assert.equal(runsOutSoon({ ...channel, cadenceMode: "ad_hoc" }, runway), false);
    assert.equal(runsOutSoon(channel, { lastDate: "2027-01-20", daysAhead: 21 }), false);
    assert.equal(channelRunway([], channel, active, TODAY).lastDate, undefined);
  });
});

describe("overview attention", () => {
  const data = (extra: Partial<BootstrapPayload>, list: PublishJob[]) =>
    ({
      channels: [channel],
      jobs: list,
      platforms: [],
      webhooks: [{ enabled: true }],
      analytics: {},
      ...extra,
    }) as unknown as BootstrapPayload;
  const items = (payload: BootstrapPayload) =>
    attentionItems({
      data: payload,
      groups: groupJobsByVideo(payload.jobs, active, NOW),
      channelId: "all",
      active,
      today: TODAY,
    });
  const planned = post("later", "youtube", "queued", "2027-01-20");

  it("says nothing when all is well", () => {
    assert.deepEqual(items(data({}, [planned])), []);
  });

  it("puts a failed post first, then missing posts, and keeps paused posts and alerts quiet", () => {
    const list = [planned, post("broke", "youtube", "failed", TODAY), post("paused", "instagram", "queued", TODAY)];
    const found = items(
      data(
        {
          webhooks: [],
          analytics: {
            accountChecks: [
              {
                channelId: "lab",
                platform: "tiktok",
                checkedAt: `${TODAY}T00:00:00Z`,
                missing: [{ jobId: "x", title: "x", publishAt: `${TODAY}T00:00:00Z` }],
              },
            ],
          },
        } as unknown as Partial<BootstrapPayload>,
        list,
      ),
    );
    assert.deepEqual(found.map(item => item.tone), ["danger", "warning", "quiet", "quiet"]);
    const { action } = found[0];
    assert.ok(action?.type === "retry");
    assert.deepEqual(action.posts.map(item => item.id), ["broke-youtube"]);
    assert.equal(found[1].text, "1 Lab post never appeared on tiktok.");
    assert.equal(found[2].text, "1 post waits on accounts that are switched off.");
  });

  it("passes over an account check with nothing left to report", () => {
    const check = { channelId: "lab", platform: "tiktok", checkedAt: `${TODAY}T00:00:00Z`, missing: [] };
    const payload = data({ analytics: { accountChecks: [check] } } as unknown as Partial<BootstrapPayload>, [planned]);
    assert.deepEqual(items(payload), []);
  });

  it("sends a post that may be public to a look, not to a retry", () => {
    const [first] = items(data({}, [planned, post("unsure", "tiktok", "failed", TODAY, { remoteId: "abc" })]));
    assert.equal(first.action?.type, "open");
  });
});

describe("calendar days", () => {
  it("builds weeks and months from plain dates", () => {
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(mondayOf(TODAY), "2026-12-28");
    const january = monthOf(TODAY, 1);
    assert.equal(january.title, "January 2027");
    assert.equal(january.leadingBlanks, 4);
    assert.equal(january.dates.length, 31);
  });

  it("takes today from the channels' time zone", () => {
    assert.equal(todayFor([{ timezone: "Asia/Tokyo" }], Date.parse("2026-12-30T20:00:00Z")), "2026-12-31");
  });

  it("shows a time even when the channel's time zone is no time zone", () => {
    assert.equal(clockLabel("2026-12-30T10:00:00-05:00", "Toronto").length > 0, true);
    assert.match(clockLabel("2026-12-30T10:00:00+09:00", "Asia/Tokyo"), /^10:00 AM/);
  });

  it("puts the videos of a day in the order in which they go out, paused ones last", () => {
    const days = videosByDate(
      groupJobsByVideo(
        [
          post("paused", "instagram", "queued", TODAY, { publishAt: `${TODAY}T09:00:00.000Z` }),
          post("second", "youtube", "queued", TODAY, { publishAt: `${TODAY}T18:00:00.000Z` }),
          post("first", "youtube", "queued", TODAY),
        ],
        active,
        NOW,
      ),
      zoneOf,
    );
    assert.deepEqual(days.get(TODAY)?.map(group => group.title), ["first", "second", "paused"]);
  });
});

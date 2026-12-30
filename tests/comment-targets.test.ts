/** Which comment gets the reply or the like. Everything here is invented and stays on this computer. */
import assert from "node:assert/strict";
import test, { after, before, type TestContext } from "node:test";
import { chromium, type Browser } from "playwright";
import {
  buildStableCommentId,
  locateYouTubeReplyIndex,
  locateYouTubeThreadIndex,
  openYouTubeCommentList,
  pickVideosForCommentSync,
  postTikTokReply,
  replyToChannelComment,
  scrapeYouTubeCommentsFromPage,
  setTikTokLike,
} from "../src/comments/collector.js";
import { matchTikTokCommentRow, readTikTokCommentRows, type TikTokCommentRow } from "../src/comments/tiktok-comments.js";
import type { ChannelComment } from "../src/types.js";
import { boot, tempDir } from "./helpers.js";

function row(index: number, author: string, text: string, extra: Partial<TikTokCommentRow> = {}): TikTokCommentRow {
  return {
    index, author, text, timeLabel: "2h", videoTitle: "Video", videoHref: "", replyButtons: 1, likeButtons: 1,
    contains: [], ...extra,
  };
}

test("a TikTok comment is only found by its author and its whole text", () => {
  const comment = { authorName: "bea", text: "Where was this filmed? I have to go there one day" };
  const rows = [
    // Same first words, another person and another text.
    row(0, "ada", "Where was this filmed? I have to go there one day"),
    row(1, "bea", "Where was this filmed? I have to go there one day, with friends"),
    row(2, "bea", "Where was this filmed? I have to go there one day"),
  ];
  const found = matchTikTokCommentRow(rows, comment, "reply");
  assert.equal("row" in found && found.row.index, 2);
  assert.match((matchTikTokCommentRow(rows.slice(0, 2), comment, "reply") as { reason: string }).reason, /Could not find/);
  assert.match(
    (matchTikTokCommentRow([...rows, row(3, "@bea", comment.text)], comment, "reply") as { reason: string }).reason,
    /look the same/,
  );
  // A list around the rows also matches. The innermost one counts.
  const wrapped = matchTikTokCommentRow(
    [row(0, "bea", comment.text, { contains: [1], replyButtons: 2 }), row(1, "bea", comment.text)], comment, "reply",
  );
  assert.equal("row" in wrapped && wrapped.row.index, 1);
});

test("only videos whose comment count changed are opened again", () => {
  const videos = [
    { remoteId: "video-aaaa1", comments: 3 },
    { remoteId: "video-bbbb2", comments: 7 },
    { remoteId: "video-cccc3", comments: 0 },
  ];
  const before = { "video-aaaa1": 3, "video-bbbb2": 5 };
  assert.deepEqual(pickVideosForCommentSync(videos, before, false).map(v => v.remoteId), ["video-bbbb2"]);
  assert.equal(pickVideosForCommentSync(videos, before, true).length, 2);
});

test("a reply Reddit refuses is not recorded as sent", async t => {
  const { store } = boot(t, tempDir(t));
  store.upsertChannel({ id: "studio", name: "Studio" });
  store.upsertConnection({ channelId: "studio", platform: "reddit", handle: "studio_user", adapter: "reddit_api" });
  store.saveOAuthToken({ channelId: "studio", platform: "reddit", accessToken: "test-token" });
  const { comment } = store.upsertChannelComment({
    channelId: "studio", platform: "reddit", remoteCommentId: "abc123", authorName: "bea", text: "Nice",
  });

  let answer: unknown = { json: { errors: [["RATELIMIT", "you are doing that too much", "ratelimit"]] } };
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    calls.push(String(url));
    return String(url).endsWith("/api/comment") ? Response.json(answer) : Response.json({ name: "studio_user" });
  });

  await assert.rejects(replyToChannelComment(store, comment.id, "Thank you"), /doing that too much/);
  assert.equal(store.getChannelComment(comment.id)?.repliedByOwner, false);
  assert.ok(calls[0]?.endsWith("/api/v1/me"), "the token is checked before anything is sent");

  answer = { json: { errors: [] } };
  // A second click while the first reply is still on its way.
  const reply = replyToChannelComment(store, comment.id, "Thank you");
  await assert.rejects(replyToChannelComment(store, comment.id, "Thank you"), { statusCode: 409 });
  assert.equal((await reply).repliedByOwner, true);
});

let browser: Browser | undefined;
before(async () => {
  browser = await chromium
    .launch({ channel: "chrome", args: ["--host-resolver-rules=MAP * ~NOTFOUND"] })
    .catch(err => {
      if (process.env.CI) throw err;
      return undefined;
    });
});
after(() => browser?.close());

async function testPage(t: TestContext, html: string) {
  const page = await browser!.newPage();
  t.after(() => page.close());
  await page.setContent(html);
  // The loader these tests run with names functions, which the built server does not.
  await page.evaluate("window.__name = fn => fn");
  return page;
}

/** A stand-in for TikTok Studio's comment list. `shows` says whether a sent reply appears. */
const tiktokComments = (shows: boolean) => `
<div class="comment-item"><div>ada</div><div>Lovely colours in this one</div>
  <div><button aria-label="Like" aria-pressed="false">h</button></div><div><button>Reply</button></div></div>
<div class="comment-item" id="bea"><div>bea</div><div>Lovely colours in this one</div>
  <div><button aria-label="Like" aria-pressed="true" onclick="window.clicks = (window.clicks || 0) + 1;
    this.setAttribute('aria-pressed', this.getAttribute('aria-pressed') !== 'true')">h</button></div>
  <div><button onclick="open_(this)">Reply</button></div></div>
<script>
  function open_(button) {
    const box = button.closest('.comment-item');
    if (box.querySelector('textarea')) return;
    const post = Object.assign(document.createElement('button'), { textContent: 'Post' });
    post.onclick = () => send(post);
    box.append(document.createElement('textarea'), post);
  }
  function send(button) {
    const box = button.closest('.comment-item');
    window.sentUnder = box.id;
    const value = box.querySelector('textarea').value;
    box.querySelector('textarea').value = '';
    const shown = document.createElement('div');
    shown.append(Object.assign(document.createElement('span'), { textContent: value }));
    if (${shows}) box.after(shown);
  }
</script>`;

const bea = { authorName: "bea", text: "Lovely colours in this one", videoRemoteId: "" } as ChannelComment;

async function findBea(page: Awaited<ReturnType<typeof testPage>>, action: "reply" | "like") {
  const found = matchTikTokCommentRow(await readTikTokCommentRows(page), bea, action);
  assert.ok("row" in found);
  await readTikTokCommentRows(page, { index: found.row.index, action });
  return found.row;
}

test("the TikTok reply goes under the right person and has to show up", async t => {
  if (!browser) return t.skip("Chrome is not installed here.");
  const page = await testPage(t, tiktokComments(true));
  await postTikTokReply(page, await findBea(page, "reply"), "Thank you so much");
  assert.equal(await page.evaluate("window.sentUnder"), "bea");

  const silent = await testPage(t, tiktokComments(false));
  await assert.rejects(
    postTikTokReply(silent, await findBea(silent, "reply"), "Thank you so much"),
    /may or may not be live/,
  );
});

test("a TikTok like that is already there is not taken away", async t => {
  if (!browser) return t.skip("Chrome is not installed here.");
  const page = await testPage(t, tiktokComments(true));
  const liked = await findBea(page, "like");
  assert.equal(liked.liked, true);
  assert.equal(await setTikTokLike(page, bea, liked, true), false);
  assert.equal(await page.evaluate("window.clicks || 0"), 0);
  assert.equal(await setTikTokLike(page, bea, liked, false), true);
  assert.equal(await page.evaluate("window.clicks"), 1);
});

const youtubeComment = (author: string, text: string, id: string) =>
  `<ytcp-comment><span id="author-text">${author}</span><div id="content-text">${text}</div>`
  + `<a href="https://www.youtube.com/watch?v=video000001&lc=${id}">2 hours ago</a></ytcp-comment>`;

test("YouTube comments are found by their id, and by text only when there is no id", async t => {
  if (!browser) return t.skip("Chrome is not installed here.");
  const page = await testPage(t, [
    `<ytcp-comment-thread>${youtubeComment("@ada", "First!", "UgzAda")}`,
    `<div id="replies">${youtubeComment("@bea", "Great video", "UgzAda.reply1")}</div></ytcp-comment-thread>`,
    `<ytcp-comment-thread>${youtubeComment("@bea", "Great video", "UgzBea")}</ytcp-comment-thread>`,
    `<ytcp-comment-thread>${youtubeComment("@cy", "Twice", "UgzCy1")}</ytcp-comment-thread>`,
    `<ytcp-comment-thread>${youtubeComment("@cy", "Twice", "UgzCy2")}</ytcp-comment-thread>`,
  ].join(""));
  const thread = (remoteCommentId: string, authorName: string, text: string) =>
    locateYouTubeThreadIndex(page, { remoteCommentId, authorName, text });

  assert.equal(await thread("UgzBea", "@bea", "Great video"), 1);
  // A real id that is gone is not replaced by a look-alike.
  assert.equal(await thread("UgzGone", "@bea", "Great video"), -1);
  assert.equal(await thread("cmt_123", "@bea", "Great video"), 1);
  assert.equal(await thread("cmt_456", "@cy", "Twice"), -2);
  assert.equal(await thread("cmt_789", "@bea", "Great"), -1);

  const reply = (id: string) =>
    locateYouTubeReplyIndex(page, 0, { id, authorName: "bea", authorHandle: "@bea", text: "Great video" });
  assert.equal(await reply("UgzAda.reply1"), 0);
  assert.equal(await reply("local_1"), 0);
  assert.equal(await reply("UgzAda.gone"), -1);
});

test("YouTube emojis are read, and saved comments keep their id", async t => {
  if (!browser) return t.skip("Chrome is not installed here.");
  const comment = (author: string, html: string) =>
    `<ytcp-comment><img src="" alt="${author}"><span id="author-text">${author}</span><div id="content-text">${html}</div></ytcp-comment>`;
  const smile = '<img class="emoji" src="" alt="😭">';
  const page = await testPage(t, [
    `<ytcp-comment-thread>${comment("@ada", smile)}</ytcp-comment-thread>`,
    `<ytcp-comment-thread>${comment("@bea", `So good ${smile}`)}<div id="replies">${comment("@studio", `Thanks ${smile}`)}</div></ytcp-comment-thread>`,
  ].join(""));

  const [ada, bea] = await scrapeYouTubeCommentsFromPage(page, "studio", { id: "video000001", title: "Video" });
  assert.equal(ada?.text, "😭");
  assert.equal(bea?.text, "So good 😭");
  assert.equal(bea?.replies[0]?.text, "Thanks 😭");
  assert.equal(bea?.remoteCommentId, buildStableCommentId("studio", "bea", "So good"));

  // Also when the comment was saved without its emoji.
  for (const text of ["So good 😭", "So good"]) {
    assert.equal(await locateYouTubeThreadIndex(page, { remoteCommentId: "cmt_1", authorName: "bea", text }), 1);
  }
  assert.equal(await locateYouTubeThreadIndex(page, { remoteCommentId: "cmt_1", authorName: "ada", text: "😭" }), 0);
  assert.equal(
    await locateYouTubeReplyIndex(page, 1, { id: "local_1", authorName: "studio", authorHandle: "@studio", text: "Thanks 😭" }), 0,
  );
});

test("an empty YouTube comment list is not an error, and an error is not an empty list", async t => {
  if (!browser) return t.skip("Chrome is not installed here.");
  const page = await testPage(t, "");
  const show = (body: string) => openYouTubeCommentList(
    page, `data:text/html,${encodeURIComponent(`<h1>Video comments of this channel</h1><ytcp-comments-section>${body}</ytcp-comments-section>`)}`, 300,
  );
  const message = (text: string) => show(`<div id="comments-section-message">${text}</div>`);
  await message("No comments found. Try searching for something else or removing filters.");
  await assert.rejects(message("Oops, something went wrong."), /could not show the comment list/);
  await assert.rejects(show(""), /did not appear/);
});

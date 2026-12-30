import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { EdgeStudioAdapter, setYouTubeSchedule } from "../src/adapters/edge-studio.js";
import {
  discardUnsavedTikTokDraft,
  findInTikTokList,
  findNewXPost,
  findRecentTikTokTwin,
  findTikTokItem,
  findTikTokQuestion,
  judgeFacebookPost,
  judgeInstagramPost,
  judgeRedditPost,
  judgeThreadsPost,
  judgeYouTubePublish,
  ownXStatusIds,
  parseTikTokItemList,
  readPostPageState,
  waitForPost,
  watchTikTok,
  type PostPageState,
} from "../src/adapters/post-proof.js";
import { MAYBE_PUBLIC_MESSAGE } from "../src/publish-once.js";
import { addPost, boot, onEnd, tempDir } from "./helpers.js";

/** Playwright's own Chromium, or an installed Chrome. Never Edge. */
async function testBrowser(t: TestContext): Promise<Browser | undefined> {
  const browser = await chromium
    .launch()
    .catch(() => chromium.launch({ channel: "chrome" }))
    .catch(error => {
      if (process.env.CI) throw error;
      return undefined;
    });
  if (!browser) t.skip("No test browser is installed here.");
  else onEnd(t, () => browser.close());
  return browser;
}

interface Item {
  item_id: string;
  desc: string;
  create_time: string;
  visibility?: number;
}

const item = (id: string, desc: string, secondsAgo = 0): Item => ({
  item_id: id,
  desc,
  create_time: String(Math.floor(Date.now() / 1000) - secondsAgo),
});

const CAPTION = "Day 12: the door nobody opens";

const BANNER = `<div id="banner">A video you were editing wasn't saved. Continue editing?
  <button onclick="note('discard'); this.parentElement.remove()">Discard</button>
  <button onclick="note('continue-editing')">Continue</button></div>`;

const DIALOG = `<h2>Continue to post?</h2>
  <p>We're still checking your video for potential issues. Do you want to continue posting before the check is complete?</p>
  <button>Cancel</button><button id="now">Post now</button>`;

/** A stand-in for TikTok Studio's upload page. `afterPost` is what the Post button does. */
const uploadPage = (afterPost: string) => `<!doctype html><meta charset="utf-8"><body><main>
  <a data-e2e="profile-icon" href="/@studio">Profile</a>
  <h1>Upload video</h1><p>Signed in as @studio. Choose a video to upload to your channel.</p>
  ${BANNER}
  <input type="file">
  <div contenteditable="true" style="min-height:24px">video.mp4</div>
  <button id="post">Post</button>
  <p id="after"></p>
</main><script>
  const note = what => fetch('/note/' + what);
  const send = () => fetch('/tiktok/web/project/post/v1/', { method: 'POST' });
  const ask = onYes => setTimeout(() => {
    const box = document.createElement('div');
    box.setAttribute('role', 'dialog');
    box.innerHTML = ${JSON.stringify(DIALOG)};
    document.body.append(box);
    // In this order, so that the test sees which came first.
    box.querySelector('#now').onclick = async () => { await note('post-now'); onYes(); };
  }, 300);
  const goToList = async () => { await send(); location.href = '/tiktokstudio/content'; };
  document.querySelector('#post').onclick = () => { ${afterPost} };
</script></body>`;

const CONTENT_PAGE = `<!doctype html><meta charset="utf-8"><body><main><h1>Posts</h1><div id="rows">Loading</div></main><script>
  fetch('/tiktok/creator/manage/item_list/v1/', { method: 'POST', body: '{}' })
    .then(res => res.json())
    .then(data => { document.querySelector('#rows').textContent = data.item_list.map(i => i.desc).join(' | '); });
</script></body>`;

/** Routes a browser context to local pages. `lists` is one answer per load of the post list, the last one repeats. */
async function tikTokSite(context: BrowserContext, upload: string, lists: Item[][], notes: string[]): Promise<void> {
  let loads = 0;
  await context.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname;
    const html = (body: string) => route.fulfill({ contentType: "text/html; charset=utf-8", body });
    if (path === "/tiktokstudio/upload") return html(upload);
    if (path === "/tiktokstudio/content") return html(CONTENT_PAGE);
    if (path.includes("/item_list/")) {
      const list = lists[Math.min(loads++, lists.length - 1)] ?? [];
      return route.fulfill({ json: { item_list: list, has_more: false, status_code: 0 } });
    }
    if (path.startsWith("/note/")) notes.push(path.slice("/note/".length));
    if (path === "/tiktok/web/project/post/v1/") notes.push("post-request");
    return route.fulfill({ status: 200, body: "ok" });
  });
}

test("TikTok counts as published only with the new post in its own list", async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const dir = tempDir(t);
  const { store } = boot(t, dir);
  const videoPath = join(dir, "video.mp4");
  writeFileSync(videoPath, "video");
  const adapter = new EdgeStudioAdapter(join(dir, "evidence"), id => store.getPlatformDefinition(id), 50);
  const sites = new Map<string, BrowserContext>();
  t.mock.method(chromium, "launchPersistentContext", async (profileDir: string) => sites.get(profileDir)!);

  async function upload(id: string, afterPost: string, lists: Item[][] = [[]], savedRemoteIds?: string[]) {
    store.upsertChannel({ id, name: "Studio" });
    store.upsertConnection({ channelId: id, platform: "tiktok", handle: "@studio", adapter: "edge_studio" });
    const job = addPost(store, `${CAPTION} (${id})`, new Date(Date.now() - 60_000).toISOString(), {
      channelId: id,
      platform: "tiktok",
      adapter: "edge_studio",
      videoPath,
    });
    const channel = store.getChannel(id)!;
    const context = await browser!.newContext();
    const notes: string[] = [];
    await tikTokSite(context, uploadPage(afterPost), lists, notes);
    sites.set(channel.profileDir, context);
    const result = await adapter.execute(job, channel, channel.connections[0]!, { headless: true, savedRemoteIds: () => savedRemoteIds ?? [] });
    return { result, notes };
  }

  const caption = (id: string) => `${CAPTION} (${id})`;
  const partOne = item("7400000000000000005", `${CAPTION} (part1)`, 5);
  const [published, nothing, unanswered, notListed, failed, sentButStuck, partTwo, onlyPartOne] = await Promise.all([
    // The question appears late, "Post now" leads to the list, and the new post shows up on the second load.
    upload("asks", "ask(goToList)", [
      [item("7400000000000000001", "An older video", 3_600)],
      // TikTok shows a new video to nobody else until it has checked it.
      [{ ...item("7400000000000000002", caption("asks")), visibility: 2 }, item("7400000000000000001", "An older video", 3_600)],
    ]),
    upload("silent", ""),
    upload("stuck", "ask(() => {})"),
    // Neither another caption nor yesterday's post with the same one is this post.
    upload("unlisted", "goToList()", [
      [item("7400000000000000003", "Something else entirely"), item("7400000000000000004", caption("unlisted"), 90_000)],
    ]),
    upload("error", "document.querySelector('#after').textContent = 'Something went wrong. Please try again later.'"),
    // The request left, but the question stayed: nobody can tell whether it is public.
    upload("sent", "ask(send)"),
    // The part before this one went out a moment ago and starts with the same words.
    upload("part2", "ask(goToList)", [[partOne], [item("7400000000000000006", caption("part2")), partOne]], [partOne.item_id]),
    upload("part3", "ask(goToList)", [[partOne]], [partOne.item_id]),
  ]);

  assert.deepEqual([partTwo.result.status, partTwo.result.remoteId], ["published", "7400000000000000006"], partTwo.result.message);
  assert.deepEqual(partTwo.notes, ["discard", "post-now", "post-request"]);
  assert.deepEqual([onlyPartOne.result.status, onlyPartOne.result.remoteId], ["needs_human_action", undefined]);

  assert.equal(published.result.status, "published", published.result.message);
  assert.equal(published.result.remoteId, "7400000000000000002");
  assert.match(published.result.message, /only you can see it for now/);
  assert.equal(partTwo.result.message, "Published on TikTok.");
  assert.equal(published.result.remoteUrl, "https://www.tiktok.com/@studio/video/7400000000000000002");
  assert.deepEqual(published.notes, ["discard", "post-now", "post-request"]);

  for (const { result } of [nothing, notListed, failed, sentButStuck]) {
    assert.equal(result.status, "needs_human_action", result.message);
    assert.ok(result.message.startsWith(MAYBE_PUBLIC_MESSAGE), result.message);
    assert.equal(result.remoteId, undefined);
  }
  assert.match(notListed.result.message, /accepted the post, but it is not in the list yet/);
  assert.match(failed.result.message, /Something went wrong/);

  // The answer to the question was tried once, nothing was sent and the question is still open.
  assert.equal(unanswered.result.status, "needs_human_action");
  assert.ok(!unanswered.result.message.startsWith(MAYBE_PUBLIC_MESSAGE), unanswered.result.message);
  assert.match(unanswered.result.message, /nothing was published/);
  assert.deepEqual(unanswered.notes, ["discard", "post-now"]);
});

async function localPage(t: TestContext, html: string, url = "https://studio.youtube.com/"): Promise<Page | undefined> {
  const browser = await testBrowser(t);
  if (!browser) return undefined;
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
  await page.goto(url);
  return page;
}

test("the question before posting is found, and the banner about an old video never counts as one", async t => {
  const page = await localPage(t, `<body><div id="banner">A video you were editing wasn't saved. Continue editing?
    <button onclick="this.parentElement.remove()">Discard</button><button>Continue</button></div><button>Post</button></body>`);
  if (!page) return;
  assert.equal(await findTikTokQuestion(page), undefined);
  assert.equal(await discardUnsavedTikTokDraft(page), true);
  assert.equal(await page.locator("#banner").count(), 0);
  assert.equal(await discardUnsavedTikTokDraft(page, 100), false);

  await page.setContent(`<div role="dialog">${DIALOG}</div>`);
  assert.match((await findTikTokQuestion(page)) ?? "", /Continue to post\?/);
  assert.equal(await page.locator("[data-vespera-confirm]").innerText(), "Post now");
});

test("a list that fills slowly is loaded again, at most three times", async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const older = item("7400000000000000001", "An older video", 3_600);
  const load = async (lists: Item[][]) => {
    const context = await browser.newContext();
    let loads = 0;
    await context.route("**/*", route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.includes("/item_list/")) return route.fulfill({ contentType: "text/html", body: CONTENT_PAGE });
      return route.fulfill({ json: { item_list: lists[Math.min(loads++, lists.length - 1)] } });
    });
    const page = await context.newPage();
    const watch = watchTikTok(page);
    watch.noteClick();
    await page.goto("https://www.tiktok.com/tiktokstudio/content");
    const found = await findInTikTokList(page, watch, CAPTION, { polls: 10, pollMs: 100 });
    return { found, loads };
  };

  const third = await load([[older], [older], [item("7400000000000000009", `${CAPTION} #series`), older]]);
  assert.deepEqual([third.found?.id, third.loads], ["7400000000000000009", 3]);
  const never = await load([[older]]);
  assert.deepEqual([never.found, never.loads], [undefined, 4]);
});

test("a post that was in the list before the click is never the new one", async t => {
  const page = await localPage(t, "<p>Upload</p>", "https://www.tiktok.com/tiktokstudio/upload");
  if (!page) return;
  let list = [item("7400000000000000001", `${CAPTION} (part 1)`, 5)];
  await page.route("**/item_list/**", route => route.fulfill({ json: { item_list: list } }));
  const read = () => page.evaluate(() => fetch("/creator/manage/item_list/v1/").then(res => res.json()));
  const watch = watchTikTok(page);
  const seen = async (count: number) => {
    while (watch.items().length < count) await page.waitForTimeout(10);
  };
  // Asked for before the click, answered around it.
  await read();
  watch.noteClick();
  await seen(1);
  assert.equal(watch.findNew(`${CAPTION} (part 2)`), undefined);
  // Someone started part 1 by hand a moment before. It was saved only while this one was waiting.
  const saved: string[] = [];
  const other = watchTikTok(page, () => saved);
  saved.push("7400000000000000001");
  other.noteClick();
  await read();
  await seen(1);
  while (other.items().length < 1) await page.waitForTimeout(10);
  assert.equal(other.findNew(`${CAPTION} (part 2)`), undefined);
  // Of two that fit, the one with the whole caption counts.
  list = [item("7400000000000000003", `${CAPTION} (part 3)`), item("7400000000000000002", `${CAPTION} (part 2)`, 2), ...list];
  await read();
  await seen(3);
  assert.equal(watch.findNew(`${CAPTION} (part 2)`)?.id, "7400000000000000002");
});

test("TikTok list entries are matched by caption and time", () => {
  const list = parseTikTokItemList({
    item_list: [
      { item_id: "1111111111111111111", desc: CAPTION, create_time: "0", post_time: "2000000000", visibility: 2 },
      { item_id: "2222222222222222222", desc: CAPTION, create_time: "1000000000" },
      { item_id: "no", desc: CAPTION, create_time: "2000000000" },
    ],
  });
  assert.deepEqual(list.map(entry => [entry.id, entry.onlyMe]), [["1111111111111111111", true], ["2222222222222222222", false]]);
  assert.equal(findTikTokItem(list, `  ${CAPTION.toUpperCase()}  `, 2_000_000_030_000)?.id, "1111111111111111111");
  assert.equal(findTikTokItem(list, "Another caption", 2_000_000_000_000), undefined);
  assert.equal(findTikTokItem(list, CAPTION, 2_000_000_100_000), undefined);
  assert.equal(findTikTokItem(list, "", 2_000_000_000_000), undefined);
  assert.equal(findRecentTikTokTwin(list, CAPTION, 2_000_000_000_000 + 3_600_000)?.id, "1111111111111111111");
  assert.equal(findRecentTikTokTwin(list, CAPTION, 2_000_000_000_000 + 90_000_000), undefined);
});

const state = (extra: Partial<PostPageState> = {}): PostPageState => ({
  url: "https://example.com/compose",
  bodyText: "Create a post",
  dialogText: "",
  composerOpen: false,
  noticeLinks: [],
  ...extra,
});

test("the other platforms need a sign that was not there before the click", () => {
  const before = state();
  const shared = state({ bodyText: "Your reel has been shared." });
  assert.equal(judgeInstagramPost(before, before).kind, "waiting");
  assert.equal(judgeInstagramPost(shared, before).kind, "posted");
  // A caption or an older notice with the same words proves nothing.
  assert.equal(judgeInstagramPost(shared, shared).kind, "waiting");
  assert.equal(judgeInstagramPost(state({ bodyText: "Your post couldn't be shared." }), before).kind, "problem");

  const published = "Your post has been published.";
  assert.equal(judgeFacebookPost(state({ bodyText: published }), before).kind, "posted");
  assert.equal(judgeFacebookPost(state({ bodyText: published, composerOpen: true }), before).kind, "waiting");

  assert.equal(judgeThreadsPost(state({ bodyText: "Feed\nI posted something" }), before, "@studio").kind, "waiting");
  const threads = judgeThreadsPost(
    state({ bodyText: "Feed\nPosted", noticeLinks: ["/@other/post/1", "/@studio/post/2"] }),
    before,
    "@studio",
  );
  assert.deepEqual(threads, { kind: "posted", url: "https://www.threads.net/@studio/post/2" });

  const reddit = state({ url: "https://www.reddit.com/submit" });
  assert.equal(judgeRedditPost(reddit, reddit).kind, "waiting");
  assert.equal(judgeRedditPost(state({ url: "https://www.reddit.com/r/demo/comments/1abc/title/" }), reddit).kind, "posted");
  assert.equal(judgeRedditPost(state({ url: "https://www.reddit.com/user/studio/" }), reddit).kind, "waiting");
});

test("X: only a new link of the channel's own handle counts", () => {
  const links = [
    { href: "/someone/status/900", inNotice: false, postText: "My new post" },
    { href: "/studio/status/100", inNotice: false, postText: "An older post" },
  ];
  const known = ownXStatusIds(links, "@studio");
  assert.equal(findNewXPost(links, "@studio", known, "My new post"), undefined);
  const newer = [...links, { href: "https://x.com/Studio/status/101", inNotice: false, postText: "Studio\nMy new post" }];
  assert.deepEqual(findNewXPost(newer, "@studio", known, "My new post"), { id: "101", url: "https://x.com/studio/status/101" });
  const toast = [...links, { href: "/studio/status/102", inNotice: true, postText: "" }];
  assert.equal(findNewXPost(toast, "@studio", known, "My new post")?.id, "102");
});

test("a question is answered once, however long it stays", async t => {
  const page = await localPage(t, "<body>Question</body>");
  if (!page) return;
  let answers = 0;
  const verdict = await waitForPost(page, {
    read: () => readPostPageState(page),
    judge: () => ({ kind: "question", question: "Continue?" }),
    answer: async () => void answers++,
    polls: 5,
    pollMs: 1,
  });
  assert.deepEqual([verdict.kind, answers], ["question", 1]);
});

test("YouTube needs the dialog or the words after the last click, and waits while it still uploads", () => {
  const before = { url: "https://studio.youtube.com/", bodyText: "Publish", doneDialog: false, stillOpen: true };
  assert.equal(judgeYouTubePublish(before, before, "public").kind, "waiting");
  assert.equal(judgeYouTubePublish({ ...before, stillOpen: false }, before, "public").kind, "waiting");
  assert.equal(judgeYouTubePublish({ ...before, doneDialog: true }, before, "public").kind, "posted");
  assert.equal(judgeYouTubePublish({ ...before, bodyText: "Video scheduled" }, before, "public").kind, "posted");
  assert.equal(judgeYouTubePublish({ ...before, doneDialog: true, bodyText: "Uploading 40% ..." }, before, "public").kind, "waiting");
  assert.equal(judgeYouTubePublish({ ...before, stillOpen: false }, before, "private").kind, "posted");
});

test("a scheduled YouTube video gets its date and time, or no video at all", async t => {
  const date = { monthName: "Dec", day: 29, year: 2026 };
  const fields = (timeAttributes: string) => `<body>
    <div id="datepicker-trigger" onclick="document.querySelector('#picker').style.display='block'">Jun 1, 2026</div>
    <div id="picker" style="display:none"><input aria-label="Enter date"></div>
    <div id="time-of-day-container"><input value="12:00 PM" ${timeAttributes}></div>
    <script>document.querySelector('#picker input').addEventListener('keydown', e => {
      if (e.key === 'Enter') document.querySelector('#datepicker-trigger').textContent = e.target.value;
    });</script></body>`;
  const page = await localPage(t, fields(""));
  if (!page) return;
  // Long enough that a busy test machine does not turn a slow click into a missing field.
  const schedule = () => setYouTubeSchedule(page, date, "3:30 PM", 3_000);
  assert.equal(await schedule(), undefined);
  await page.setContent(fields("readonly"));
  assert.match((await schedule()) ?? "", /did not take the time/);
  await page.setContent(fields('style="display:none"'));
  assert.match((await schedule()) ?? "", /time field .* did not appear/);
  await page.setContent("<body>No fields</body>");
  assert.match((await schedule()) ?? "", /date field .* did not appear/);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { build } from "vite";
import type { VesperaStore } from "../src/db.js";
import { addChannel, addPost as enqueue, onEnd, serve, statusOf, tempDir } from "./helpers.js";

const MAYBE_PUBLIC = "This post may be public already. Check it on the platform before you publish it again.";
const soon = new Date(Date.now() + 60 * 60_000).toISOString();
const overdue = new Date(Date.now() - 60_000).toISOString();

/** Posts with the same episode share one row in the queue, so each one gets its own. */
const addPost: typeof enqueue = (store, title, publishAt, extra) =>
  enqueue(store, title, publishAt, { episode: title, ...extra });

const webRoot = mkdtempSync(join(tmpdir(), "vsp-web-"));
let browser: Browser | undefined;

before(async () => {
  browser = await chromium.launch({ channel: "chrome" }).catch(err => {
    if (process.env.CI) throw err;
    return undefined;
  });
  if (!browser) return;
  await build({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    logLevel: "error",
    build: { outDir: join(webRoot, "dist", "web") },
  });
});

after(async () => {
  await browser?.close();
  rmSync(webRoot, { recursive: true, force: true });
});

/** Opens the queue in Chrome, with a server and a database of its own. */
async function openQueue(
  t: TestContext,
  browser: Browser,
  addPosts: (store: VesperaStore) => void,
  prepare?: (page: Page) => Promise<void>,
) {
  const vespera = await serve(t, tempDir(t), webRoot);
  addChannel(vespera.store);
  addPosts(vespera.store);
  const page = await browser.newPage();
  onEnd(t, () => page.close());
  page.setDefaultTimeout(5_000);
  await page.route(url => url.origin !== vespera.base, route => route.abort());
  await prepare?.(page);
  // The time on the page stands still until a test moves it, so a slow computer cannot change a result.
  await page.clock.install();
  await page.goto(`${vespera.base}/queue`);
  // Far enough ahead that a slow computer gets there in time, and before the page asks for data again.
  await page.clock.pauseAt(Date.now() + 10_000);

  const drawer = page.getByRole("dialog");
  const openPost = async (title: string) => {
    if (await drawer.isVisible()) await page.keyboard.press("Escape");
    await page.getByText(title, { exact: true }).last().click();
    await drawer.waitFor();
  };
  /** Taps like someone who has read what the page shows. */
  const tap = async (button: Locator) => {
    await page.clock.runFor(1_300);
    await button.click();
  };
  return { ...vespera, page, drawer, openPost, tap };
}

/**
 * Counts in `window.renders` how often React put a change on the screen, by standing in for React's
 * developer tools. It is a string, because tsx adds a helper to functions that the page does not have.
 */
async function countRenders(page: Page): Promise<void> {
  await page.addInitScript(`
    window.renders = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      inject() { return 1; },
      onCommitFiberRoot() { window.renders += 1; },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      checkDCE() {},
    };
  `);
}

const rendersOf = (page: Page) => page.evaluate(() => (window as unknown as { renders: number }).renders);

/** Lets the next poll happen and returns the server's answer to it. */
async function poll(page: Page) {
  const answer = page.waitForResponse(res => res.url().includes("/api/bootstrap"));
  await page.clock.runFor(31_000);
  return answer;
}

const addressOf = (page: Page, key: string) => new URL(page.url()).searchParams.get(key);

function webTest(name: string, run: (t: TestContext, browser: Browser) => Promise<void>): void {
  it(name, async t => {
    if (browser) await run(t, browser);
    else t.skip("Chrome is not installed here.");
  });
}

// Every test has its own page, server and database, so they can run at the same time.
describe("web app", { concurrency: true }, () => {
  webTest("a page that is out of date does not publish a post or bring it back", async (t, browser) => {
    const { store, adapter, drawer, openPost } = await openQueue(t, browser, store => {
      for (const title of ["to publish", "to queue", "to rename"]) addPost(store, title, soon, { status: "draft" });
    });
    /** Someone changes the post elsewhere, and this page does not know it yet. */
    const change = (title: string, status: "cancelled" | "published") =>
      store.updateJob(store.listJobs().find(job => job.title === title)!.id, { status });
    /** After a refusal, the page asks for the current state by itself. */
    const knowsBetter = drawer.locator("span").getByText("cancelled", { exact: true });

    await openPost("to publish");
    change("to publish", "cancelled");
    await drawer.getByRole("button", { name: "Publish / Schedule" }).click();
    await drawer.getByText("Not started: this post is 'cancelled' now.").waitFor();
    await knowsBetter.waitFor();
    assert.deepEqual(adapter.sent, []);

    await openPost("to queue");
    await drawer.getByRole("combobox").filter({ hasText: "queued" }).selectOption("queued");
    change("to queue", "cancelled");
    await drawer.getByRole("button", { name: "Save" }).click();
    await drawer.getByText("this post is 'cancelled' now.").waitFor();
    await knowsBetter.waitFor();
    assert.equal(statusOf(store, "to queue"), "cancelled");

    await openPost("to rename");
    change("to rename", "published");
    await drawer.getByRole("textbox").first().fill("renamed");
    await drawer.getByRole("button", { name: "Save" }).click();
    await drawer.getByText("Saved changes to job.").waitFor();
    assert.equal(statusOf(store, "renamed"), "published");
  });

  webTest("a post with unsaved text is not published, and what is typed survives a change elsewhere", async (t, browser) => {
    const { store, adapter, page, drawer, openPost, tap } = await openQueue(t, browser, store => {
      addPost(store, "old text", soon, { status: "draft" });
    });
    await openPost("old text");
    const title = drawer.getByRole("textbox").first();
    await title.fill("new text");
    await drawer.getByRole("button", { name: "Publish / Schedule" }).click();
    await drawer.getByText("Save your changes first. Vespera would publish the saved version.").waitFor();
    await drawer.getByRole("button", { name: "Dry-Run" }).click();
    await drawer.getByText("Save your changes first. A dry run uses the saved version.").waitFor();
    assert.deepEqual(adapter.sent, []);

    const [job] = store.listJobs();
    store.updateJob(job.id, { payload: { caption: "from elsewhere" } });
    await poll(page);
    await drawer.getByText("from elsewhere").first().waitFor();
    assert.equal(await title.inputValue(), "new text");

    await tap(drawer.getByRole("button", { name: "Save", exact: true }));
    await drawer.getByText("Saved changes to job.").waitFor();
    await tap(drawer.getByRole("button", { name: "Publish / Schedule" }));
    await t.waitFor(() => assert.deepEqual(adapter.sent, ["new text"]));
  });

  webTest("text typed while a question is open stops the answer from publishing the old one", async (t, browser) => {
    const { store, adapter, drawer, openPost, tap } = await openQueue(t, browser, store => {
      const post = addPost(store, "unsure", overdue, { status: "needs_human_action" });
      store.updateJob(post.id, { lastError: `${MAYBE_PUBLIC}\nTimeout 30000ms exceeded.` });
    });
    await openPost("unsure");
    await tap(drawer.getByRole("button", { name: "Publish / Schedule" }));
    await drawer.getByText("Publish this post again?").waitFor();
    await drawer.getByRole("textbox").first().fill("new text");
    await tap(drawer.getByRole("button", { name: "Publish again" }));
    await drawer.getByText("Save your changes first. Vespera would publish the saved version.").waitFor();
    assert.deepEqual(adapter.sent, []);
  });

  webTest("Retry failed leaves out a post that someone cancelled in the meantime", async (t, browser) => {
    const { store, page, tap } = await openQueue(t, browser, store => {
      for (const title of ["one", "two"]) addPost(store, title, soon, { status: "failed" });
    });
    await page.goto(new URL("/calendar", page.url()).href);
    const retry = page.getByRole("button", { name: "Retry failed (2)" });
    await retry.waitFor();
    store.updateJob(store.listJobs().find(job => job.title === "two")!.id, { status: "cancelled" });
    await tap(retry);
    await page.getByText("1 post was changed elsewhere, so nothing happened to it.").waitFor();
    assert.deepEqual(["one", "two"].map(title => statusOf(store, title)), ["queued", "cancelled"]);
  });

  webTest("the top bar and the queue count the same published videos", async (t, browser) => {
    const { page } = await openQueue(t, browser, store => {
      for (const [platform, status] of [["discord", "published"], ["telegram", "draft"]] as const) {
        addPost(store, "half out", soon, { platform, status });
      }
    });
    await page.getByText("0 queued · 1 published").waitFor();
    await page.getByRole("button", { name: /^Published 1/ }).waitFor();
  });

  webTest("only a post that can go out has a button to publish it", async (t, browser) => {
    const { store, adapter, worker, page, drawer, openPost } = await openQueue(t, browser, store => {
      for (const status of ["queued", "draft", "failed", "held", "scheduled", "published"] as const) {
        addPost(store, `is ${status}`, soon, { status });
      }
      addPost(store, "is uploading", soon);
    });
    // Someone changes this one during its upload, so its status does not show the upload any more.
    adapter.respond = () => new Promise(() => {});
    const uploading = store.listJobs().find(job => job.title === "is uploading")!;
    void worker.runSingleJob(uploading);
    await t.waitFor(() => assert.equal(adapter.sent.length, 1));
    store.updateJob(uploading.id, { status: "queued" });
    await page.reload();

    const shown: string[] = [];
    for (const state of ["queued", "draft", "failed", "held", "scheduled", "published", "uploading"]) {
      await openPost(`is ${state}`);
      if (await drawer.getByRole("button", { name: "Publish / Schedule" }).isVisible()) shown.push(state);
    }
    assert.deepEqual(shown, ["queued", "draft", "failed"]);
  });

  webTest("the second tap of a double tap does nothing", async (t, browser) => {
    const { store, adapter, page, tap } = await openQueue(t, browser, store => {
      addPost(store, "missed", overdue, { status: "held" });
    });
    const notice = page.locator("#held-posts");
    const release = notice.getByRole("button", { name: "Release post" });
    await tap(notice.getByRole("button", { name: "Review" }));
    // The list has just pushed the page down, so give the next tap the time a person would take.
    await page.clock.runFor(1_300);
    await notice.getByRole("checkbox", { name: "Select all" }).check();
    await release.click();
    // The question has a button with the same name, and this tap was not meant for it.
    await release.click();
    await notice.getByText("Release this post?").waitFor();
    await page.waitForTimeout(300);
    assert.equal(statusOf(store, "missed"), "held");

    await tap(release);
    await notice.waitFor({ state: "detached" });
    // Everything below the notice has just moved up, so this tap was not meant for the button either.
    const runDue = page.getByRole("button", { name: "Run Due" });
    await runDue.click();
    await page.waitForTimeout(300);
    assert.equal(statusOf(store, "missed"), "queued");
    assert.deepEqual(adapter.sent, []);

    await tap(runDue);
    await page.getByText("Ran 1 due post.").waitFor();
    assert.deepEqual(adapter.sent, ["missed"]);
  });

  webTest("the trash button asks before it deletes a post", async (t, browser) => {
    const { store, page, drawer, openPost, tap } = await openQueue(t, browser, store => {
      addPost(store, "mine", soon);
    });
    await openPost("mine");
    const trash = drawer.locator("button:has(.lucide-trash-2)");
    await trash.dblclick();
    await page.waitForTimeout(300);
    assert.equal(statusOf(store, "mine"), "queued");
    await drawer.getByText("Delete this post?").waitFor();
    await tap(drawer.getByRole("button", { name: "Keep post" }));
    await trash.waitFor();
    assert.equal(statusOf(store, "mine"), "queued");

    await tap(trash);
    await tap(drawer.getByRole("button", { name: "Delete post" }));
    await drawer.waitFor({ state: "detached" });
    assert.equal(statusOf(store, "mine"), undefined);
  });

  for (const [action, done, result] of [["Cancel", "cancelled", "cancelled"], ["Delete", "deleted", undefined]] as const) {
    webTest(`${action} asks before it changes several posts`, async (t, browser) => {
      const titles = ["one", "two", "three"];
      const { store, page, tap } = await openQueue(t, browser, store => {
        for (const title of titles) addPost(store, title, soon);
      });
      const statuses = () => titles.map(title => statusOf(store, title));
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      for (const title of ["one", "two"]) await page.getByRole("checkbox", { name: `Select ${title}` }).check();

      await button(action).click();
      await page.waitForTimeout(300);
      assert.deepEqual(statuses(), ["queued", "queued", "queued"]);
      await page.getByText(`${action} 2 posts?`).waitFor();
      await tap(button("Keep posts"));
      await tap(button(action));
      assert.deepEqual(statuses(), ["queued", "queued", "queued"]);
      await tap(button(`${action} 2 posts`));
      await page.getByText(`2 posts ${done}.`).waitFor();
      assert.deepEqual(statuses(), [result, result, "queued"]);
    });
  }

  webTest("a post that may be public already is not published again without a question", async (t, browser) => {
    const { store, adapter, page, drawer, openPost, tap } = await openQueue(t, browser, store => {
      const post = addPost(store, "unsure", overdue, { status: "needs_human_action" });
      store.updateJob(post.id, { lastError: `${MAYBE_PUBLIC}\nTimeout 30000ms exceeded.` });
    });
    await openPost("unsure");
    const publish = drawer.getByRole("button", { name: "Publish / Schedule" });
    await publish.dblclick();
    await drawer.getByText("Publish this post again?").waitFor();
    await tap(drawer.getByRole("button", { name: "Do not publish" }));
    await tap(publish);
    await page.waitForTimeout(300);
    assert.deepEqual(adapter.sent, []);

    await tap(drawer.getByRole("button", { name: "Publish again" }));
    await drawer.getByText("Recorded.").first().waitFor();
    assert.deepEqual(adapter.sent, ["unsure"]);
  });

  webTest("a post that is out goes back in the queue only after a question", async (t, browser) => {
    const { store, page, drawer, openPost, tap } = await openQueue(t, browser, store => {
      addPost(store, "is out", soon, { status: "published" });
    });
    const { id } = store.listJobs()[0];
    await openPost("is out");
    const save = drawer.getByRole("button", { name: "Save" });
    const question = drawer.getByText("Put this post back in the queue?");
    await drawer.getByRole("combobox").filter({ hasText: "queued" }).selectOption("queued");
    await save.dblclick();
    await question.waitFor();
    await drawer.getByText("It is public already, so it goes out twice.").waitFor();
    await tap(drawer.getByRole("button", { name: "Do not publish" }));
    await page.waitForTimeout(300);
    assert.equal(statusOf(store, "is out"), "published");

    // The answer counts only for the post as it was when the question came up.
    await tap(save);
    await question.waitFor();
    store.updateJob(id, { title: "is out" });
    await page.clock.runFor(31_000);
    await question.waitFor({ state: "detached" });
    assert.equal(statusOf(store, "is out"), "published");

    await drawer.getByRole("combobox").filter({ hasText: "queued" }).selectOption("queued");
    await tap(save);
    await tap(drawer.getByRole("button", { name: "Put in queue" }));
    await drawer.getByText("Saved changes to job.").waitFor();
    assert.equal(statusOf(store, "is out"), "queued");
  });

  webTest("a poll that finds nothing new renders nothing", async (t, browser) => {
    const { store, page } = await openQueue(t, browser, store => addPost(store, "waiting", soon), countRenders);
    await page.getByText("waiting", { exact: true }).first().waitFor();
    await poll(page);
    await page.waitForTimeout(300);
    const before = await rendersOf(page);
    assert.ok(before > 0);
    assert.equal((await poll(page)).status(), 304);
    await page.waitForTimeout(300);
    assert.equal(await rendersOf(page), before);

    store.updateJob(store.listJobs()[0].id, { title: "renamed" });
    assert.equal((await poll(page)).status(), 200);
    await page.getByText("renamed", { exact: true }).first().waitFor();
  });

  webTest("New Post keeps what was typed when new data arrives", async (t, browser) => {
    const { store, page, drawer } = await openQueue(t, browser, store => addPost(store, "waiting", soon));
    await page.getByRole("button", { name: "New Post" }).first().click();
    const title = drawer.getByRole("textbox", { name: "Title / Hook" });
    await title.fill("half written");
    store.upsertChannel({ id: "studio", name: "Studio renamed" });
    await poll(page);
    await drawer.getByRole("option", { name: "Studio renamed" }).waitFor({ state: "attached" });
    assert.equal(await title.inputValue(), "half written");
    // Closing asks first, and keeping the form keeps the text.
    await page.keyboard.press("Escape");
    await drawer.getByText("What you entered is not saved.").waitFor();
    assert.equal(await title.inputValue(), "half written");
  });

  webTest("New Post cannot be saved while a file is still uploading", async (t, browser) => {
    const { page, drawer } = await openQueue(t, browser, store => addPost(store, "waiting", soon));
    let finish = () => {};
    const held = new Promise<void>(resolve => (finish = resolve));
    await page.route("**/api/media/upload*", async route => {
      await held;
      await route.fulfill({ json: { ok: true, path: "media/clip.mp4", bytes: 4 } });
    });
    await page.getByRole("button", { name: "New Post" }).first().click();
    await drawer
      .getByLabel("Choose video")
      .setInputFiles({ name: "clip.mp4", mimeType: "video/mp4", buffer: Buffer.from("clip") });
    const waiting = drawer.getByRole("button", { name: "Waiting for upload..." });
    await waiting.waitFor();
    assert.equal(await waiting.isDisabled(), true);
    finish();
    await drawer.getByText("Uploaded (", { exact: false }).waitFor();
    assert.equal(await drawer.getByRole("button", { name: "Add to Queue" }).isEnabled(), true);
  });

  webTest("a new date in the drawer moves the publish time with it", async (t, browser) => {
    const { store, drawer, openPost } = await openQueue(t, browser, store => addPost(store, "move me", soon));
    await openPost("move me");
    await drawer.getByLabel("Date", { exact: true }).fill("2027-03-05");
    await drawer.getByLabel("Time", { exact: true }).fill("14:30");
    await drawer.getByRole("button", { name: "Save" }).click();
    await drawer.getByText("Saved changes to job.").waitFor();
    const job = store.listJobs()[0];
    assert.equal(job.targetDate, "2027-03-05");
    const zone = store.listChannels()[0].timezone;
    const local = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" });
    assert.equal(local.format(new Date(job.publishAt!)), "2027-03-05 14:30");
  });

  webTest("?post= opens that post, stays over a reload, and Back closes it", async (t, browser) => {
    const { store, base, page, drawer, openPost, tap } = await openQueue(t, browser, store => addPost(store, "linked", soon));
    const { id } = store.listJobs()[0];
    await openPost("linked");
    assert.equal(addressOf(page, "post"), id);
    await page.reload();
    await drawer.waitFor();

    // Back does not throw unsaved text away.
    await drawer.getByRole("textbox").first().fill("changed");
    await page.evaluate(() => history.back());
    await drawer.getByText("Discard your changes?").waitFor();
    assert.equal(addressOf(page, "post"), id);
    await tap(drawer.getByRole("button", { name: "Discard changes" }));
    await drawer.waitFor({ state: "detached" });
    assert.equal(addressOf(page, "post"), null);

    await page.goto(`${base}/queue?post=nope`);
    await page.getByText("That post does not exist any more.").waitFor();
    assert.equal(addressOf(page, "post"), null);
    assert.equal(await drawer.count(), 0);
  });

  webTest("a page that does not load offers a reload, and the others keep working", async (t, browser) => {
    const { page, tap } = await openQueue(t, browser, store => addPost(store, "waiting", soon));
    await page.route("**/assets/AnalyticsView-*.js", route => route.abort());
    const menu = page.getByRole("navigation", { name: "Pages" });
    await menu.getByRole("button", { name: "Analytics" }).click();
    await page.getByText("Vespera was updated.", { exact: false }).waitFor();
    assert.equal(await page.getByRole("alert").getByRole("button", { name: "Reload" }).isVisible(), true);
    // The banner pushed the page down, so this takes a tap like any after that.
    await tap(menu.getByRole("button", { name: "Queue" }));
    await page.getByText("waiting", { exact: true }).first().waitFor();
  });

  webTest("posts for a switched-off account are not counted as waiting or late", async (t, browser) => {
    const { page } = await openQueue(t, browser, store => {
      store.upsertConnection({ channelId: "studio", platform: "telegram", handle: "studio", enabled: false });
      addPost(store, "waiting", soon);
      addPost(store, "late but off", overdue, { platform: "telegram" });
      addPost(store, "held but off", overdue, { platform: "telegram", status: "held" });
    });
    await page.getByText("1 queued", { exact: false }).waitFor();
    assert.equal(await page.locator("#held-posts").count(), 0);
    assert.equal(await page.getByText("Auto-Post is paused", { exact: false }).count(), 0);
  });
});

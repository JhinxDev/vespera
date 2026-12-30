import type { Page } from "playwright";

/**
 * A click on "Post" proves nothing. A platform can ask another question, show an error or do nothing at
 * all, and the video never goes out. Only what the page shows afterwards counts, and only what was not
 * there before the click: captions, menus and older posts can use the same words.
 *
 * Code inside `page.evaluate` here has no named helper functions on purpose. The TypeScript runner used
 * in development adds a helper call to them that does not exist inside the page.
 */

export interface PostPageState {
  url: string;
  bodyText: string;
  /** Text of the open dialogs. */
  dialogText: string;
  /** A text box still holds the post, so the composer did not close. */
  composerOpen: boolean;
  /** Links to posts that toasts and other notices show. */
  noticeLinks: string[];
  /** A dialog that still has to be answered before the post goes out. */
  question?: string;
}

export type PostVerdict =
  | { kind: "posted"; url?: string }
  | { kind: "question"; question: string }
  | { kind: "problem"; reason: string }
  | { kind: "waiting" };

export async function readPostPageState(page: Page, postText = ""): Promise<PostPageState> {
  const bodyText = String((await page.locator("body").innerText().catch(() => "")) ?? "");
  const extra = await page
    .evaluate(snippet => {
      let dialogText = "";
      for (const box of Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'))) {
        if (box.getClientRects().length > 0) dialogText += `${box.innerText}\n`;
      }
      let composerOpen = false;
      for (const box of Array.from(document.querySelectorAll<HTMLElement>('[contenteditable="true"], textarea'))) {
        const value = box instanceof HTMLTextAreaElement ? box.value : box.innerText;
        if (snippet && box.getClientRects().length > 0 && value.replace(/\s+/g, " ").includes(snippet)) composerOpen = true;
      }
      const noticeLinks = Array.from(
        document.querySelectorAll('[role="alert"] a[href], [role="status"] a[href], [aria-live] a[href], [data-testid*="toast" i] a[href], [class*="toast" i] a[href]'),
      ).map(link => link.getAttribute("href") ?? "");
      return { dialogText, composerOpen, noticeLinks };
    }, postText.replace(/\s+/g, " ").trim().slice(0, 30))
    // A page that cannot be read right now may still show the composer.
    .catch(() => "unreadable" as const);
  const read = extra === "unreadable" ? undefined : extra;
  return {
    url: page.url(),
    bodyText,
    dialogText: read?.dialogText ?? "",
    composerOpen: extra === "unreadable" || Boolean(read?.composerOpen),
    noticeLinks: read?.noticeLinks ?? [],
  };
}

/** Whether the page shows these words more often than before the click. */
export function isNewText(pattern: RegExp, now: string, before: string): boolean {
  const all = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  return (now.match(all)?.length ?? 0) > (before.match(all)?.length ?? 0);
}

/** The words of a new problem on the page, if there is one. */
function newProblem(pattern: RegExp, state: PostPageState, before: PostPageState): PostVerdict {
  if (!isNewText(pattern, state.bodyText, before.bodyText)) return { kind: "waiting" };
  const line = state.bodyText.split("\n").find(text => pattern.test(text))?.trim().slice(0, 140);
  return { kind: "problem", reason: `The page shows: ${line ?? "an error"}` };
}

export interface WaitForPostOptions<State> {
  read: () => Promise<State>;
  judge: (state: State) => PostVerdict;
  /** Answers the question once. Without it a question stays open. */
  answer?: () => Promise<void>;
  polls: number;
  pollMs: number;
  /** While this is true the wait goes on, up to `maxPolls`. */
  stillBusy?: (state: State) => boolean;
  maxPolls?: number;
}

/** Looks at the page again and again until it shows that the post went out, or the time is up. */
export async function waitForPost<State>(
  page: Page,
  { read, judge, answer, polls, pollMs, stillBusy, maxPolls }: WaitForPostOptions<State>,
): Promise<PostVerdict> {
  let answered = false;
  let problem: PostVerdict | undefined;
  let afterProblem = 0;
  let last: PostVerdict = { kind: "waiting" };
  let end = polls;
  for (let poll = 0; poll < end; poll++) {
    await page.waitForTimeout(pollMs);
    const state = await read();
    const verdict = judge(state);
    if (verdict.kind === "posted") return verdict;
    // An upload that is still running gets more time, up to the limit.
    if (stillBusy?.(state)) end = Math.min(maxPolls ?? polls, Math.max(end, poll + 1 + polls));
    last = verdict;
    if (verdict.kind === "question" && !answered && answer) {
      // Set before the click: whatever happens to it, the button is never pressed a second time.
      answered = true;
      await answer();
      // The answer needs time to take effect, also when the question came late.
      end = Math.max(end, poll + 1 + 30);
    }
    if (verdict.kind === "problem") problem = verdict;
    // A short while longer, because a success sign can still follow a stray error message.
    if (problem && ++afterProblem >= 10) break;
  }
  return problem ?? last;
}

// ---------------- TikTok ----------------

const TIKTOK_POSTED_TEXT = /your video (?:has been |was )?(?:uploaded|published|posted)|manage your posts|upload another video/i;
const TIKTOK_PROBLEM_TEXT =
  /something went wrong|couldn['’]t (?:post|upload|publish)|(?:post|upload|publishing) failed|(?:failed|unable) to (?:post|upload|publish)|posting too (?:fast|frequently|much)/i;

/**
 * Looks for a question such as "Continue to post?" and marks its button. The banner that offers to go on
 * editing an old video has a "Continue" button too, and is never meant here.
 */
export async function findTikTokQuestion(page: Page): Promise<string | undefined> {
  const question = await page
    .evaluate(() => {
      for (const old of Array.from(document.querySelectorAll("[data-vespera-confirm]"))) {
        old.removeAttribute("data-vespera-confirm");
      }
      for (const button of Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'))) {
        if (!/^\s*(post now|post anyway|continue)\s*$/i.test(button.innerText ?? "")) continue;
        if (button.getClientRects().length === 0 || getComputedStyle(button).visibility === "hidden") continue;
        for (let box = button.parentElement; box && box !== document.body; box = box.parentElement) {
          const text = box.innerText ?? "";
          if (text.length > 700 || /wasn['’]t saved|continue editing/i.test(text)) break;
          if (/continue (to )?post|continue posting|post anyway|post now\?|before the check is complete/i.test(text)) {
            button.setAttribute("data-vespera-confirm", "1");
            return text.replace(/\s+/g, " ").trim().slice(0, 80);
          }
        }
      }
      return null;
    })
    .catch(() => null);
  return question ?? undefined;
}

export async function readTikTokPostState(page: Page): Promise<PostPageState> {
  const state = await readPostPageState(page);
  return { ...state, question: await findTikTokQuestion(page) };
}

export async function answerTikTokQuestion(page: Page): Promise<void> {
  await page
    .locator('[data-vespera-confirm="1"]')
    .first()
    .click({ timeout: 10_000 })
    // The question stays open then, and the upload ends as unconfirmed.
    .catch(() => {});
}

/** The list of posts, or the channel's own profile. TikTok goes there once it has taken the video. */
export function isTikTokPostedUrl(url: string, handle: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!/(^|\.)tiktok\.com$/i.test(parsed.hostname)) return false;
  if (/^\/tiktokstudio\/(content|posts)\b/i.test(parsed.pathname)) return true;
  const own = handle.trim().replace(/^@+/, "").toLowerCase();
  return Boolean(own) && parsed.pathname.toLowerCase().replace(/\/+$/, "") === `/@${own}`;
}

export function judgeTikTokPost(state: PostPageState, before: PostPageState, handle: string): PostVerdict {
  if (state.question) return { kind: "question", question: state.question };
  if (state.url !== before.url && isTikTokPostedUrl(state.url, handle)) return { kind: "posted" };
  if (isNewText(TIKTOK_POSTED_TEXT, state.bodyText, before.bodyText)) return { kind: "posted" };
  return newProblem(TIKTOK_PROBLEM_TEXT, state, before);
}

/** "A video you were editing wasn't saved. Continue editing?" would end up in the way of the new video. */
export async function discardUnsavedTikTokDraft(page: Page, waitMs = 2_000): Promise<boolean> {
  const banner = page.getByText(/video you were editing wasn['’]t saved/i).first();
  const isThere = await banner
    .waitFor({ state: "visible", timeout: waitMs })
    .then(() => true)
    .catch(() => false);
  if (!isThere) return false;
  await page.getByRole("button", { name: /^discard$/i }).first().click({ timeout: 10_000 });
  await page.waitForTimeout(800);
  // TikTok asks once more in a dialog.
  const again = page.locator('[role="dialog"]').getByRole("button", { name: /^discard$/i }).first();
  if (await again.isVisible().catch(() => false)) await again.click({ timeout: 10_000 });
  return true;
}

/*
 * Leaving the upload page is not proof either: most posts that once counted as published never showed up.
 * Only the post in TikTok Studio's own list counts. The list page loads it as JSON, and that is read here.
 */

export const TIKTOK_CONTENT_URL = "https://www.tiktok.com/tiktokstudio/content";
const TIKTOK_LIST_PATH = /\/creator\/manage\/item_list\//;
/** A request that could be the one that posts. Broad on purpose: any doubt means "may be public". */
const TIKTOK_POST_PATH = /(?:^|[/_])(?:post|publish|create|submit)(?:[/_]|$)/i;

export interface TikTokListItem {
  id: string;
  caption: string;
  /** Milliseconds. */
  createdAt: number;
  onlyMe: boolean;
  inReview: boolean;
}

export function parseTikTokItemList(body: unknown): TikTokListItem[] {
  const list = (body as { item_list?: unknown } | null)?.item_list;
  if (!Array.isArray(list)) return [];
  const items: TikTokListItem[] = [];
  for (const raw of list as Array<Record<string, unknown>>) {
    const id = typeof raw?.item_id === "string" ? raw.item_id : "";
    // TikTok writes "0" for no time.
    const seconds = Number(raw?.create_time) || Number(raw?.post_time);
    if (!/^\d+$/.test(id) || !(seconds > 0)) continue;
    items.push({
      id,
      caption: String(raw.desc ?? ""),
      createdAt: seconds * 1000,
      onlyMe: String(raw.visibility) === "2",
      inReview: raw.in_review === true || raw.in_review === "true" || String(raw.in_review) === "1",
    });
  }
  return items;
}

function squash(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * The post that was just sent: made after the click, and its caption starts like this one. `known` are the
 * posts that are certainly others, such as the part before this one with nearly the same caption.
 */
export function findTikTokItem(
  items: TikTokListItem[],
  caption: string,
  clickedAt: number,
  known: ReadonlySet<string> = new Set(),
): TikTokListItem | undefined {
  const whole = squash(caption);
  const start = whole.slice(0, 28);
  if (!start) return undefined;
  const isSame = (item: TikTokListItem) => Number(squash(item.caption) === whole);
  return items
    // A minute of slack, because TikTok's clock and this one are not the same.
    .filter(item => !known.has(item.id) && item.createdAt >= clickedAt - 60_000 && squash(item.caption).startsWith(start))
    .sort((a, b) => isSame(b) - isSame(a) || b.createdAt - a.createdAt)[0];
}

/** A post with exactly this caption from the last day. Posting it again would most likely double it. */
export function findRecentTikTokTwin(items: TikTokListItem[], caption: string, now = Date.now()): TikTokListItem | undefined {
  const wanted = squash(caption);
  return wanted ? items.find(item => now - item.createdAt < 86_400_000 && squash(item.caption) === wanted) : undefined;
}

export function tikTokPostUrl(handle: string, id: string): string | undefined {
  const own = handle.trim().replace(/^@+/, "");
  return own ? `https://www.tiktok.com/@${own}/video/${id}` : undefined;
}

export interface TikTokWatch {
  /** Every post any list answer has named so far. */
  items: () => TikTokListItem[];
  /** The post with this caption that is new since the click. */
  findNew: (caption: string) => TikTokListItem | undefined;
  /** Call right before the click. */
  noteClick: () => void;
  clickedAt: () => number;
  /** Whether a request that could post the video has left the page since the click. */
  postRequested: () => boolean;
}

/**
 * Listens to the page from now on. Start it early: the list may load before the click. `savedIds` gives the
 * posts of this account that Vespera already has.
 */
export function watchTikTok(page: Page, savedIds: () => string[] = () => []): TikTokWatch {
  const items = new Map<string, TikTokListItem>();
  const known = new Set<string>();
  /** Lists asked for before the click. Their answer can come after it, and names only older posts. */
  const early = new WeakSet<object>();
  let clickedAt = Number.POSITIVE_INFINITY;
  let postRequested = false;
  page.on("response", response => {
    if (!TIKTOK_LIST_PATH.test(response.url())) return;
    void response
      .json()
      .then(body => {
        for (const item of parseTikTokItemList(body)) {
          items.set(item.id, item);
          if (early.has(response.request())) known.add(item.id);
        }
      })
      .catch(() => {});
  });
  page.on("request", request => {
    if (!Number.isFinite(clickedAt) && TIKTOK_LIST_PATH.test(request.url())) early.add(request);
    if (!Number.isFinite(clickedAt) || ["GET", "HEAD", "OPTIONS"].includes(request.method())) return;
    let path = "";
    try {
      path = new URL(request.url()).pathname;
    } catch {
      return;
    }
    if (TIKTOK_POST_PATH.test(path)) postRequested = true;
  });
  return {
    items: () => [...items.values()],
    findNew: caption => findTikTokItem([...items.values()], caption, clickedAt, known),
    noteClick: () => {
      for (const id of savedIds()) known.add(id);
      clickedAt = Date.now();
      postRequested = false;
    },
    clickedAt: () => clickedAt,
    postRequested: () => postRequested,
  };
}

/**
 * Waits for the post to show up in the list. A new post can take a while, so the list is loaded again up
 * to three times, about a minute in all.
 */
export async function findInTikTokList(
  page: Page,
  watch: TikTokWatch,
  caption: string,
  { polls, pollMs }: { polls: number; pollMs: number },
): Promise<TikTokListItem | undefined> {
  for (let load = 0; load <= 3; load++) {
    const listed = watch.findNew(caption);
    if (listed) return listed;
    if (load > 0 || !/\/tiktokstudio\/content/i.test(page.url())) {
      // A page that does not load is tried again, and ends as "not found".
      await page.goto(TIKTOK_CONTENT_URL, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    }
    for (let poll = 0; poll < polls; poll++) {
      const item = watch.findNew(caption);
      if (item) return item;
      await page.waitForTimeout(pollMs);
    }
  }
  return watch.findNew(caption);
}

// ---------------- Instagram, Facebook, Reddit, Threads ----------------

export function judgeInstagramPost(state: PostPageState, before: PostPageState): PostVerdict {
  if (
    isNewText(/your (?:reel|post|video) has been shared/i, state.bodyText, before.bodyText)
    || isNewText(/\b(?:reel|post) shared\b/i, state.dialogText, before.dialogText)
  ) {
    return { kind: "posted" };
  }
  return newProblem(/couldn['’]t be shared|could not be shared|something went wrong|try again later/i, state, before);
}

export function judgeFacebookPost(state: PostPageState, before: PostPageState): PostVerdict {
  const published =
    /your (?:post|reel|video) (?:has been |was |is now |is )(?:published|posted|shared|live|scheduled|being processed|processing)|\b(?:post|reel) (?:published|shared)\b|published successfully/i;
  if (!state.composerOpen && isNewText(published, state.bodyText, before.bodyText)) return { kind: "posted" };
  return newProblem(/something went wrong|couldn['’]t (?:publish|post|share)|failed to (?:publish|post)|try again later/i, state, before);
}

export function judgeThreadsPost(state: PostPageState, before: PostPageState, handle: string): PostVerdict {
  // "Posted" alone on a line is the toast. In the feed the word only comes with more around it.
  const posted = /^\s*posted\s*$|your (?:thread|post) (?:was|has been) (?:posted|shared)/im;
  if (!state.composerOpen && isNewText(posted, state.bodyText, before.bodyText)) {
    const own = `/@${handle.trim().replace(/^@+/, "")}/post/`.toLowerCase();
    const link = state.noticeLinks.find(href => href.toLowerCase().includes(own) && !before.noticeLinks.includes(href));
    return { kind: "posted", url: link ? new URL(link, "https://www.threads.net").toString() : undefined };
  }
  return newProblem(/something went wrong|couldn['’]t (?:post|upload)|failed to (?:post|upload)|try again later/i, state, before);
}

export function judgeRedditPost(state: PostPageState, before: PostPageState): PostVerdict {
  if (state.url !== before.url && /reddit\.com\/(?:(?:r|user|u)\/[^/?#]+\/comments\/[a-z0-9]+|.*[?&]created=t3_[a-z0-9]+)/i.test(state.url)) {
    return { kind: "posted", url: state.url };
  }
  return newProblem(/something went wrong|you['’]?(?: a)?re doing that too much|failed to (?:post|submit)|doesn['’]t allow|not allowed to post/i, state, before);
}

// ---------------- X ----------------

export interface XStatusLink {
  href: string;
  /** In a toast, so it is about what just happened. */
  inNotice: boolean;
  /** Text of the post the link belongs to. */
  postText: string;
}

export async function readXStatusLinks(page: Page): Promise<XStatusLink[]> {
  const links = await page
    .evaluate(() =>
      Array.from(document.querySelectorAll('a[href*="/status/"]')).map(link => ({
        href: link.getAttribute("href") ?? "",
        inNotice: Boolean(link.closest('[role="alert"], [data-testid="toast"]')),
        postText: (link.closest("article") as HTMLElement | null)?.innerText ?? "",
      })),
    )
    .catch(() => null);
  return links ?? [];
}

function ownStatusId(href: string, handle: string): string | undefined {
  const own = handle.trim().replace(/^@+/, "").toLowerCase();
  if (!own) return undefined;
  const match = /^(?:https?:\/\/(?:www\.)?(?:x|twitter)\.com)?\/([a-z0-9_]+)\/status\/(\d+)/i.exec(href);
  return match && match[1].toLowerCase() === own ? match[2] : undefined;
}

export function ownXStatusIds(links: XStatusLink[], handle: string): Set<string> {
  return new Set(links.map(link => ownStatusId(link.href, handle)).filter((id): id is string => Boolean(id)));
}

/**
 * The link of the post that was just sent. Only the channel's own handle counts, only a link that was not
 * there before, and on the timeline only one whose post says what was just typed.
 */
export function findNewXPost(
  links: XStatusLink[],
  handle: string,
  known: Set<string>,
  text: string,
): { id: string; url: string } | undefined {
  const start = squash(text).slice(0, 30).trim();
  const fresh = links.filter(link => {
    const id = ownStatusId(link.href, handle);
    return id !== undefined && !known.has(id);
  });
  const hit = fresh.find(link => link.inNotice) ?? (start ? fresh.find(link => squash(link.postText).includes(start)) : undefined);
  if (!hit) return undefined;
  const id = ownStatusId(hit.href, handle)!;
  return { id, url: `https://x.com/${handle.trim().replace(/^@+/, "")}/status/${id}` };
}

// ---------------- YouTube ----------------

export interface YouTubePublishState {
  url: string;
  bodyText: string;
  /** The dialog Studio opens once it has taken the video. */
  doneDialog: boolean;
  /** The upload dialog still waits for its last button. */
  stillOpen: boolean;
}

export async function readYouTubePublishState(page: Page): Promise<YouTubePublishState> {
  return {
    url: page.url(),
    bodyText: String((await page.locator("body").innerText().catch(() => "")) ?? ""),
    doneDialog: await page
      .locator("ytcp-video-share-dialog tp-yt-paper-dialog:visible, ytcp-video-share-dialog:visible, ytcp-uploads-still-processing-dialog tp-yt-paper-dialog:visible, ytcp-uploads-still-processing-dialog:visible")
      .first()
      .isVisible()
      .catch(() => false),
    // A page that cannot be read may still show the button.
    stillOpen: await page.locator("#done-button").first().isVisible().catch(() => true),
  };
}

/** Closing the browser now would stop the upload, whatever the dialog says. */
export function isYouTubeStillUploading(bodyText: string): boolean {
  return /\buploading\s+\d{1,3}\s?%|\bupload(?:ing)? in progress\b|\bstill uploading\b|keep this (?:browser )?(?:tab|page|window) open/i.test(bodyText);
}

export function judgeYouTubePublish(state: YouTubePublishState, before: YouTubePublishState, visibility: string): PostVerdict {
  if (isYouTubeStillUploading(state.bodyText)) return { kind: "waiting" };
  if (state.doneDialog || isNewText(/\bvideo (?:published|scheduled|saved)\b/i, state.bodyText, before.bodyText)) {
    return { kind: "posted" };
  }
  // A private video is only saved: Studio closes the dialog and shows nothing else.
  if (visibility === "private" && !state.stillOpen && state.bodyText.trim() && state.url.startsWith("https://studio.youtube.com/")) {
    return { kind: "posted" };
  }
  return { kind: "waiting" };
}

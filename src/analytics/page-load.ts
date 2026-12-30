import type { Page } from "playwright";
import { isPageUnavailable } from "../adapters/edge-studio.js";

export { isPageUnavailable };

export interface PageLoad {
  ok: boolean;
  bodyText: string;
  /** Why the page cannot be used. */
  reason?: string;
}

/**
 * Opens a page and says whether something usable arrived. A network error must never look like an
 * empty account or a signed-out one, so callers keep what they know when `ok` is false.
 */
export async function openPage(
  page: Page,
  url: string,
  options: { timeout?: number; ready?: string; readyTimeout?: number; maxChars?: number } = {},
): Promise<PageLoad> {
  const readyTimeout = options.readyTimeout ?? 10_000;
  let failure: string | undefined;
  const response = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: options.timeout ?? 40_000 })
    .catch(err => {
      const message = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0] ?? "";
      // A redirect by the page's own script cancels the first navigation. The page that follows counts.
      if (!/interrupted by another navigation|ERR_ABORTED/i.test(message)) failure = message.slice(0, 160);
      return null;
    });
  const status = response?.status() ?? 0;
  if (!failure && (status === 429 || status >= 500)) failure = `HTTP ${status}`;

  if (!failure) {
    if (options.ready) {
      await page.locator(options.ready).first().waitFor({ state: "attached", timeout: readyTimeout }).catch(() => {});
    }
    await page
      .waitForFunction(() => (document.body?.innerText ?? "").replace(/\s+/g, "").length >= 20, undefined, {
        timeout: readyTimeout,
      })
      .catch(() => {});
  }

  const bodyText = (await page.locator("body").innerText().catch(() => "")).slice(0, options.maxChars ?? 10_000);
  if (!failure && isPageUnavailable(page.url(), bodyText)) failure = "the page stayed empty";
  return { ok: !failure, bodyText, reason: failure };
}

/**
 * Waits until a list stops growing, at most `maxMs`. An empty list gets the whole time, so this is
 * never less patient than a fixed wait of the same length.
 */
export async function waitForStableCount(page: Page, selector: string, maxMs: number): Promise<void> {
  const step = 300;
  let previous = -1;
  for (let waited = 0; waited < maxMs; waited += step) {
    await page.waitForTimeout(step);
    const count = await page.locator(selector).count().catch(() => 0);
    if (count > 0 && count === previous) return;
    previous = count;
  }
}

export type HeavyResource = "Image" | "Media" | "Font";

/**
 * Stops pictures, video and fonts from loading while numbers are read. Returns the undo.
 * Uses the DevTools protocol because Playwright's page.route switches the whole browser cache off.
 */
export async function blockHeavyResources(
  page: Page,
  types: HeavyResource[] = ["Image", "Media", "Font"],
): Promise<() => Promise<void>> {
  try {
    const session = await page.context().newCDPSession(page);
    session.on("Fetch.requestPaused", event => {
      void session.send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => {});
    });
    await session.send("Fetch.enable", { patterns: types.map(resourceType => ({ resourceType })) });
    return async () => {
      await session.detach().catch(() => {});
    };
  } catch {
    // Saves bandwidth only. Without it the pages load as usual.
    return async () => {};
  }
}

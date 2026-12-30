/**
 * Reads the comment rows of TikTok Studio. Sync and reply use the same reading, so that the row that is
 * answered is the row the comment came from.
 */
import type { Page } from "playwright";

export const TIKTOK_COMMENT_ROWS = '[data-e2e*="comment"], [class*="CommentItem"], [class*="comment-item"]';

export interface TikTokCommentRow {
  /** Position among all matching elements. The element carries it as `data-vsp-row`. */
  index: number;
  author: string;
  text: string;
  timeLabel: string;
  videoTitle: string;
  videoHref: string;
  replyButtons: number;
  likeButtons: number;
  /** Undefined when the page does not say whether the owner liked it. */
  liked?: boolean;
  /** Rows inside this one. */
  contains: number[];
}

/** Runs in the page. Reads the rows, and marks the one button of row `target` that is about to be used. */
function readRowsInPage(input: { selector: string; target?: { index: number; action: "reply" | "like" } }): TikTokCommentRow[] {
  const items = Array.from(document.querySelectorAll(input.selector));
  const outermost = (list: Element[]) => list.filter(el => !list.some(other => other !== el && other.contains(el)));
  const replyButtons = (row: Element) =>
    Array.from(new Set(
      Array.from(row.querySelectorAll("*"))
        .filter(el => (el.children.length === 0 && /^reply$/i.test((el.textContent ?? "").trim()))
          || /^reply$/i.test(el.getAttribute("aria-label") ?? ""))
        .map(el => el.closest('button, [role="button"]') ?? el),
    ));
  const likeButtons = (row: Element) => {
    const all = Array.from(row.querySelectorAll('[aria-label*="like" i], [data-e2e*="like"]'))
      .filter(el => !/dislike/i.test(`${el.getAttribute("aria-label")} ${el.getAttribute("data-e2e")}`));
    const clickable = all.filter(el => el.matches('button, [role="button"]'));
    return outermost(clickable.length ? clickable : all);
  };
  const likedState = (button: Element): boolean | undefined => {
    const pressed = button.getAttribute("aria-pressed") ?? button.getAttribute("data-liked");
    if (pressed === "true" || pressed === "false") return pressed === "true";
    const label = button.getAttribute("aria-label") ?? "";
    if (/unlike|remove like|^liked\b/i.test(label)) return true;
    return /^like\b/i.test(label) ? false : undefined;
  };

  document.querySelectorAll("[data-vsp-target]").forEach(el => el.removeAttribute("data-vsp-target"));
  const rows: TikTokCommentRow[] = [];
  items.forEach((el, index) => {
    el.setAttribute("data-vsp-row", String(index));
    const lines = ((el as HTMLElement).innerText ?? "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.length < 2) return;
    const author = lines[0]!;
    const text = lines.find((l, i) => i > 0 && !/^(like|reply|\d+[smhdw]|ago)$/i.test(l)) ?? lines[1]!;
    const link = el.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
    const replies = replyButtons(el);
    const likes = likeButtons(el);
    if (input.target?.index === index) {
      const button = input.target.action === "reply" ? replies[0] : likes[0];
      button?.setAttribute("data-vsp-target", input.target.action);
    }
    rows.push({
      index,
      author,
      text,
      timeLabel: lines.find(l => /(\d+[smhdw]|ago|yesterday)/i.test(l)) ?? "",
      videoTitle: (link?.textContent ?? "").trim() || "TikTok Video",
      videoHref: link?.href ?? "",
      replyButtons: replies.length,
      likeButtons: likes.length,
      liked: likes.length === 1 ? likedState(likes[0]!) : undefined,
      contains: items.flatMap((other, i) => (other !== el && el.contains(other) ? [i] : [])),
    });
  });
  return rows;
}

export async function readTikTokCommentRows(
  page: Page,
  target?: { index: number; action: "reply" | "like" },
): Promise<TikTokCommentRow[]> {
  return page.evaluate(readRowsInPage, { selector: TIKTOK_COMMENT_ROWS, target });
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function name(value: string): string {
  return collapse(value).replace(/^@+/, "").toLowerCase();
}

/** The one row that is this comment by this author. Anything less certain gives the reason instead. */
export function matchTikTokCommentRow(
  rows: TikTokCommentRow[],
  comment: { authorName: string; text: string; videoRemoteId?: string },
  action: "reply" | "like",
): { row: TikTokCommentRow } | { reason: string; missing?: boolean } {
  const author = name(comment.authorName);
  const text = collapse(comment.text);
  const buttons = (row: TikTokCommentRow) => (action === "reply" ? row.replyButtons : row.likeButtons);
  const same = rows.filter(row => {
    const videoId = /\/video\/(\d+)/.exec(row.videoHref)?.[1];
    if (comment.videoRemoteId && videoId && videoId !== comment.videoRemoteId) return false;
    return name(row.author) === author && collapse(row.text.slice(0, 1200)) === text && buttons(row) > 0;
  });
  const innermost = same.filter(row => !same.some(other => other !== row && row.contains.includes(other.index)));
  if (innermost.length === 0) {
    return { reason: `Could not find this comment by ${comment.authorName} in TikTok Studio. Nothing was sent.`, missing: true };
  }
  if (innermost.length > 1) return { reason: "Several comments there look the same. Nothing was sent. Answer it on TikTok." };
  if (buttons(innermost[0]!) !== 1) {
    return { reason: "This comment cannot be told apart from the ones around it. Nothing was sent. Answer it on TikTok." };
  }
  return { row: innermost[0]! };
}

/** How often this text is shown as a finished comment, leaving out what is still in a text box. */
export async function countShownText(page: Page, text: string): Promise<number> {
  return page.evaluate(wanted => {
    const flat = (value: string) => value.replace(/\s+/g, " ").trim();
    const target = flat(wanted);
    // TikTok may put the name of the person answered in front.
    const is = (el: Element) => {
      const shown = flat((el as HTMLElement).innerText ?? "");
      return shown === target || shown.replace(/^@\S+ /, "") === target;
    };
    return Array.from(document.querySelectorAll("body *")).filter(el =>
      !el.closest('textarea, input, [contenteditable="true"]') && is(el) && !Array.from(el.children).some(is),
    ).length;
  }, text);
}

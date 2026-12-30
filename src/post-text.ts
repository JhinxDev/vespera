import type { PublishJob } from "./types.js";

type TextJob = Pick<PublishJob, "platform" | "title" | "payload">;

export const X_LIMIT = 280;

/** The field that the app saves the text of a post in. */
export function textField(platform: string): "caption" | "description" | "postText" {
  return platform === "youtube" ? "description" : platform === "x" ? "postText" : "caption";
}

/** The text of a post, from the field that the app shows and saves for its platform (`JobInspectorDrawer`). */
export function postBody({ platform, title, payload }: TextJob): string {
  const { caption, description, postText } = payload;
  if (platform === "youtube") return description ?? caption ?? postText ?? title;
  if (platform !== "x") return caption ?? description ?? postText ?? title;
  // A long text is saved for X cut off at the limit, even inside a word. The whole one can end at a word.
  if (postText && postText.length >= X_LIMIT - 1 && caption?.startsWith(postText)) return caption;
  return postText ?? caption ?? description ?? title;
}

/** What goes out: the text, and below it the hashtags that it does not have yet. */
export function composePostText(job: TextJob): string {
  const body = postBody(job).trim();
  // Not the "#part" of a web address.
  const used = new Set(Array.from(body.matchAll(/(?<![\p{L}\p{N}_/&])#([\p{L}\p{M}\p{N}_]+)/gu), match => match[1]!.toLowerCase()));
  const hashtags = Array.isArray(job.payload.hashtags) ? job.payload.hashtags : [];
  const missing = hashtags
    .map(tag => tag.trim())
    .filter(tag => {
      const name = tag.replace(/^#/, "").toLowerCase();
      if (!name || used.has(name)) return false;
      used.add(name);
      return true;
    });
  return [body, missing.join(" ")].filter(Boolean).join("\n\n");
}

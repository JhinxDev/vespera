import assert from "node:assert/strict";
import test from "node:test";
import { composePostText, postBody } from "../src/post-text.js";
import type { PublishJobPayload } from "../src/types.js";

const text = (platform: string, payload: PublishJobPayload) => composePostText({ platform, title: "The title", payload });

test("each platform publishes the text that the app shows and saves for it", () => {
  const payload = { caption: "The caption", description: "The description", postText: "The X text" };
  assert.equal(text("x", payload), "The X text");
  assert.equal(text("youtube", payload), "The description");
  for (const platform of ["tiktok", "instagram", "threads", "facebook", "reddit"]) assert.equal(text(platform, payload), "The caption", platform);

  assert.equal(text("x", { caption: "The caption" }), "The caption");
  assert.equal(text("youtube", { caption: "The caption" }), "The caption");
  assert.equal(text("tiktok", { description: "The description", postText: "The X text" }), "The description");
  assert.equal(text("x", {}), "The title");
});

test("a text that was cut for X in the middle of a word goes out from the whole one", () => {
  const caption = `${"word ".repeat(55)}another long sentence`;
  const job = (payload: PublishJobPayload) => postBody({ platform: "x", title: "The title", payload });
  assert.equal(job({ caption, postText: caption.slice(0, 280) }), caption);
  // Someone made it shorter on purpose, or wrote something else.
  assert.equal(job({ caption, postText: "word word" }), "word word");
  assert.equal(job({ caption, postText: "x".repeat(280) }), "x".repeat(280));
});

test("a hashtag goes out once", () => {
  assert.equal(
    text("tiktok", { caption: "Passkeys. #StewiesLab #Passkeys #Shorts", hashtags: ["#stewieslab", "#passkeys", "#cybersecurity", "#shorts"] }),
    "Passkeys. #StewiesLab #Passkeys #Shorts\n\n#cybersecurity",
  );
  assert.equal(text("youtube", { description: "All there #one", hashtags: ["#ONE"] }), "All there #one");
  assert.equal(text("x", { postText: "No tags", hashtags: ["#two", " #Two ", "", "#three"] }), "No tags\n\n#two #three");
  // A longer hashtag and the "#part" of an address are something else.
  assert.equal(text("x", { postText: "#ssds https://example.com/#ssd", hashtags: ["#ssd"] }), "#ssds https://example.com/#ssd\n\n#ssd");
  assert.equal(text("x", { postText: "Größe #größe", hashtags: ["#Größe"] }), "Größe #größe");
  assert.equal(text("tiktok", { caption: "", hashtags: ["#only"] }), "#only");
});

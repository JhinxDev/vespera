import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { Agent, request, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import sharp from "sharp";
import { pickEncoding } from "../src/http/compression.js";
import { isFromOtherSite } from "../src/http/same-site.js";
import { createThumbnailCache } from "../src/http/thumbnails.js";
import { handleMcpRequest } from "../src/mcp.js";
import { buildPublicMediaUrl, verifySignedMediaToken } from "../src/media-signing.js";
import { addChannel, addPost, at, onEnd, serve, START, tempDir } from "./helpers.js";

interface Raw {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** Sends exactly these headers and this path, which fetch would tidy up. */
function raw(base: string, path: string, options: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}) {
  const { hostname, port } = new URL(base);
  return new Promise<Raw>((resolve, reject) => {
    const req = request({ hostname, port, path, method: options.method ?? "GET", headers: options.headers }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

const json = (reply: Raw) => JSON.parse(reply.body.toString("utf8")) as Record<string, any>;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await pause(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("large JSON answers are compressed for clients that accept it", async t => {
  const { store, base } = await serve(t, tempDir(t));
  addChannel(store);
  for (let i = 0; i < 20; i++) addPost(store, `post ${i}`, at(i));

  const plain = await raw(base, "/api/bootstrap");
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(Number(plain.headers["content-length"]), plain.body.length);
  assert.equal(plain.headers.vary, "Accept-Encoding");
  assert.equal(json(plain).jobs.length, 20);

  const br = await raw(base, "/api/bootstrap", { headers: { "Accept-Encoding": "gzip, deflate, br" } });
  assert.equal(br.headers["content-encoding"], "br");
  assert.equal(br.headers.vary, "Accept-Encoding");
  assert.equal(Number(br.headers["content-length"]), br.body.length);
  assert.ok(br.body.length < plain.body.length / 3);
  assert.equal(JSON.parse(brotliDecompressSync(br.body).toString()).jobs.length, 20);

  const gz = await raw(base, "/api/jobs", { headers: { "Accept-Encoding": "br;q=0, gzip" } });
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.equal(JSON.parse(gunzipSync(gz.body).toString()).jobs.length, 20);

  const small = await raw(base, "/api/held-posts/nothing", { method: "PUT", headers: { "Accept-Encoding": "br" } });
  assert.equal(small.headers["content-encoding"], undefined);

  const head = await raw(base, "/api/health", { method: "HEAD", headers: { "Accept-Encoding": "br" } });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);

  assert.equal(pickEncoding(undefined), undefined);
  assert.equal(pickEncoding("*"), "br");
  assert.equal(pickEncoding("identity"), undefined);
});

test("bootstrap answers 304 until something that someone can see changes", async t => {
  const { store, scheduler, base } = await serve(t, tempDir(t));
  addChannel(store);
  addPost(store, "first", at(0), { status: "draft" });
  const tag = async () => {
    const reply = await raw(base, "/api/bootstrap");
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["cache-control"], "no-store");
    return String(reply.headers.etag);
  };

  const first = await tag();
  await pause(5);
  const before = scheduler.status().lastTickAt;
  await scheduler.tick({ forceRun: true, dryRun: true });
  assert.notEqual(scheduler.status().lastTickAt, before);
  await scheduler.tick({ forceRun: true, dryRun: true });
  assert.equal(await tag(), first);

  for (const header of [first, `"other", ${first.slice(2)}`]) {
    const same = await raw(base, "/api/bootstrap", { headers: { "If-None-Match": header, "Accept-Encoding": "br" } });
    assert.equal(same.status, 304);
    assert.equal(same.body.length, 0);
    assert.equal(same.headers.etag, first);
  }

  let last = first;
  for (const change of [
    () => addPost(store, "second", at(60), { status: "draft" }),
    () => store.updateChannelFields("studio", { name: "Studio 2" }),
    () => store.updateAutomationSettings({ sessionWatchdogHours: 5 }),
    () => store.setMaintenanceError("rss", "Feed did not answer."),
    () => store.upsertChannelComment({ channelId: "studio", platform: "youtube", remoteCommentId: "c1", authorName: "A", text: "Hi" }),
    () => store.setSetting("auto_scheduler_enabled", "true"),
  ]) {
    change();
    const next = await tag();
    assert.notEqual(next, last);
    const stale = await raw(base, "/api/bootstrap", { headers: { "If-None-Match": last } });
    assert.equal(stale.status, 200);
    last = next;
  }
});

test("with analytics on screen, an hour that changes nothing keeps the same tag", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const { store, scheduler, base } = await serve(t, tempDir(t));
  addChannel(store);
  store.upsertConnection({ channelId: "studio", platform: "youtube", handle: "studio", adapter: "webhook" });
  for (const [days, followers] of [[20, 400], [2, 450]]) {
    store.recordChannelSnapshot({
      channelId: "studio",
      platform: "youtube",
      capturedAt: at(-days * 1440),
      followers,
      totalViews: followers * 10,
    });
  }
  store.upsertVideoMetric({
    channelId: "studio",
    platform: "youtube",
    remoteId: "v1",
    title: "shown",
    views: 900,
    likes: 9,
    comments: 2,
    shares: 1,
    saves: 0,
    publishedAt: at(-3 * 1440),
    capturedAt: at(-60),
  });
  addPost(store, "shown", at(-3 * 1440), { platform: "youtube", status: "published" });
  const read = async () => String((await raw(base, "/api/bootstrap")).headers.etag);

  const first = await read();
  t.mock.timers.setTime(START + 60 * 60_000);
  await scheduler.tick({ forceRun: true, dryRun: true });
  assert.equal(await read(), first);
});

test("bootstrap leaves out what the web app loads on its own", async t => {
  const { store, call } = await serve(t, tempDir(t));
  addChannel(store);
  const { body } = await call("GET", "/api/bootstrap");
  const analytics = body.analytics as Record<string, any>;
  assert.deepEqual(Object.keys(analytics).sort(), ["accountChecks", "benchmarks", "intelligence", "learnings", "playbooks", "videos"]);
  for (const key of ["markdownBrief", "playbooks", "learnings", "benchmarks"]) assert.ok(!(key in analytics.intelligence), key);
  assert.ok(analytics.intelligence.summary);

  const full = (await call("GET", "/api/analytics/intelligence")).body.report as Record<string, unknown>;
  assert.equal(typeof full.markdownBrief, "string");
  assert.ok(Array.isArray(full.playbooks));
  const mcp = (await handleMcpRequest(store, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "vespera_video_intelligence", arguments: {} },
  })) as { result: { content: Array<{ text: string }> } };
  assert.equal(typeof JSON.parse(mcp.result.content[0].text).markdownBrief, "string");
});

test("the web app is served with caching, compression and no way out of its folder", async t => {
  const dir = tempDir(t);
  const web = join(dir, "dist", "web");
  mkdirSync(join(web, "assets"), { recursive: true });
  mkdirSync(join(dir, "dist", "web-other"), { recursive: true });
  writeFileSync(join(dir, "dist", "web-other", "secret.txt"), "SECRET");
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Vespera</title>");
  const script = `console.log("vespera");\n`.repeat(200);
  const asset = join(web, "assets", "app-abc.js");
  writeFileSync(asset, script);
  writeFileSync(join(web, "assets", "font.woff2"), Buffer.alloc(4000, 1));
  const { base } = await serve(t, dir);

  for (const path of ["/", "/channels", "/connect?workspace=studio"]) {
    const page = await raw(base, path);
    assert.equal(page.status, 200, path);
    assert.match(page.body.toString(), /Vespera/);
    assert.equal(page.headers["cache-control"], "no-cache");
    assert.equal(page.headers["content-security-policy"], "frame-ancestors 'self'");
    assert.equal(page.headers["referrer-policy"], "same-origin");
    assert.ok(page.headers.etag);
  }

  const js = await raw(base, "/assets/app-abc.js", { headers: { "Accept-Encoding": "br" } });
  assert.equal(js.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(js.headers["content-encoding"], "br");
  assert.equal(js.headers["x-content-type-options"], "nosniff");
  assert.equal(brotliDecompressSync(js.body).toString(), script);
  const gz = await raw(base, "/assets/app-abc.js", { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(gunzipSync(gz.body).toString(), script);
  const plain = await raw(base, "/assets/app-abc.js");
  assert.equal(plain.body.toString(), script);
  assert.equal(Number(plain.headers["content-length"]), script.length);

  const cached = await raw(base, "/assets/app-abc.js", { headers: { "If-None-Match": String(js.headers.etag) } });
  assert.equal(cached.status, 304);
  assert.equal(cached.body.length, 0);
  const headOnly = await raw(base, "/assets/app-abc.js", { method: "HEAD" });
  assert.deepEqual([headOnly.status, headOnly.body.length], [200, 0]);

  writeFileSync(asset, `${script}// new build\n`);
  utimesSync(asset, new Date(), new Date(Date.now() + 5000));
  const rebuilt = await raw(base, "/assets/app-abc.js", { headers: { "Accept-Encoding": "br" } });
  assert.match(brotliDecompressSync(rebuilt.body).toString(), /new build/);

  const font = await raw(base, "/assets/font.woff2", { headers: { "Accept-Encoding": "br" } });
  assert.equal(font.headers["content-encoding"], undefined);
  assert.equal(font.body.length, 4000);

  for (const path of [
    "/assets/missing.js",
    "/assets/missing",
    "/missing.png",
    "/..%2Fweb-other%2Fsecret.txt",
    "/%2e%2e%2fweb-other%2fsecret.txt",
    "/..%5Cweb-other%5Csecret.txt",
    "/assets/..%2F..%2Fweb-other%2Fsecret.txt",
    "/assets/%00.js",
  ]) {
    const reply = await raw(base, path);
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(reply.body.toString(), /SECRET|<!doctype/);
  }
  assert.equal((await raw(base, "/%E0%A4%A")).status, 400);
  assert.equal((await raw(base, "/api/nothing")).status, 404);
  assert.equal((await raw(base, "/channels", { method: "POST" })).status, 404);
});

test("videos and screenshots stream with the right headers and survive trouble", async t => {
  const dir = tempDir(t);
  const { store, base } = await serve(t, dir);
  addChannel(store);
  const video = join(dir, "clip.mp4");
  writeFileSync(video, "0123456789");
  const post = addPost(store, "video", at(0), { status: "draft", videoPath: video });
  const path = `/api/media/video/${post.id}`;

  const whole = await raw(base, path);
  assert.equal(whole.body.toString(), "0123456789");
  assert.equal(whole.headers["x-content-type-options"], "nosniff");
  const part = await raw(base, path, { headers: { Range: "bytes=2-4" } });
  assert.deepEqual([part.status, part.body.toString(), part.headers["content-range"]], [206, "234", "bytes 2-4/10"]);
  for (const range of ["bytes=20-", "items=0-1"]) {
    const bad = await raw(base, path, { headers: { Range: range } });
    assert.deepEqual([bad.status, bad.headers["content-range"]], [416, "bytes */10"]);
  }

  rmSync(video);
  assert.equal((await raw(base, path)).status, 404);
  mkdirSync(video);
  assert.ok([404, 500].includes((await raw(base, path)).status));
  rmSync(video, { recursive: true });

  // A player that goes away in the middle of a large file.
  writeFileSync(video, Buffer.alloc(20 * 1024 * 1024, 7));
  await new Promise<void>(resolve => {
    const req = request(`${base}${path}`, res => {
      res.once("data", () => {
        req.destroy();
        resolve();
      });
    });
    req.on("error", () => {});
    req.end();
  });
  assert.equal((await raw(base, "/api/health")).status, 200);

  mkdirSync(join(dir, "evidence"), { recursive: true });
  writeFileSync(join(dir, "evidence", "studio-check-1.png"), "png");
  writeFileSync(join(dir, "evidence", "notes.txt"), "text");
  const shot = await raw(base, "/api/evidence/studio-check-1.png");
  assert.deepEqual([shot.status, shot.headers["cache-control"]], [200, "private, max-age=86400"]);
  assert.equal(shot.headers["x-content-type-options"], "nosniff");
  assert.equal((await raw(base, "/api/evidence/notes.txt")).status, 404);
  assert.equal((await raw(base, "/api/evidence/none.png")).status, 404);
});

test("a broken off, empty, unwritable or oversized upload leaves no file and no crash", async t => {
  const dir = tempDir(t);
  const { base } = await serve(t, dir);
  const uploads = join(dir, "media", "uploads");
  const staged = join(dir, "media", "staged");
  const { hostname, port } = new URL(base);

  for (const [folder, path] of [
    [uploads, "/api/media/upload?filename=cut.mp4"],
    [staged, "/api/live-browser/stage-file?filename=cut.mp4"],
  ]) {
    const req = request({ hostname, port, path, method: "POST", headers: { "Content-Length": "1000000" } });
    req.on("error", () => {});
    req.write(Buffer.alloc(100_000, 1));
    await until(() => existsSync(folder) && readdirSync(folder).some(name => statSync(join(folder, name)).size > 0), "the upload to start");
    req.destroy();
    await until(() => readdirSync(folder).length === 0, "the half file to go");
  }
  assert.equal((await raw(base, "/api/health")).status, 200);

  const empty = await raw(base, "/api/media/upload?filename=empty.mp4", { method: "POST", headers: { "Content-Length": "0" } });
  assert.equal(empty.status, 400);
  // A name that the file system refuses fails when the file opens, before the first pause.
  const long = await raw(base, `/api/media/upload?filename=${"a".repeat(300)}.mp4`, { method: "POST", body: "data" });
  assert.equal(long.status, 500);
  assert.deepEqual(readdirSync(uploads), []);

  const tooLarge = await new Promise<number>((resolve, reject) => {
    // Its own connections: the answer arrives while this side is still sending.
    const agent = new Agent({ keepAlive: true });
    onEnd(t, () => agent.destroy());
    const options = { hostname, port, path: "/api/live-browser/stage-file?filename=big.mp4", method: "POST", agent };
    const req = request(options, res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    const chunk = Buffer.alloc(1024 * 1024, 1);
    let sent = 0;
    const more = () => {
      while (sent < 51) {
        sent += 1;
        if (!req.write(chunk)) return void req.once("drain", more);
      }
      req.end();
    };
    more();
  });
  assert.equal(tooLarge, 413);
  await until(() => readdirSync(staged).length === 0, "the oversized file to go");

  const fine = await raw(base, "/api/media/upload?filename=ok.mp4", { method: "POST", body: "data" });
  assert.equal(fine.status, 201);
  assert.equal(readFileSync(json(fine).path, "utf8"), "data");
  assert.equal(json(fine).sha256, "3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7");
});

test("isFromOtherSite", () => {
  const cases: Array<[string, Record<string, string>, boolean, Partial<Parameters<typeof isFromOtherSite>[0]>?]> = [
    ["curl, CLI and agents send neither header", { host: "vespera.test" }, false],
    ["own page", { host: "vespera.test", origin: "https://vespera.test", "sec-fetch-site": "same-origin" }, false],
    ["own page over http", { host: "vespera.test:4660", origin: "http://vespera.test:4660" }, false],
    ["only the port differs", { host: "vespera.test", origin: "https://vespera.test:8443" }, false],
    ["proxy forwards the public host", { host: "vespera:4660", "x-forwarded-host": "vespera.test", origin: "https://vespera.test" }, false],
    ["configured public address", { host: "vespera:4660", origin: "https://vespera.test" }, false, { publicBaseUrl: "https://vespera.test" }],
    ["proxy names the usual port", { host: "vespera.test:443", origin: "https://vespera.test" }, false],
    ["typed by hand", { host: "vespera.test", "sec-fetch-site": "none" }, false],
    ["another app on the same machine", { host: "vespera.test:4660", origin: "http://vespera.test:8080", "sec-fetch-site": "same-site" }, true],
    ["another app on port 80 of it", { host: "vespera.test:4660", origin: "http://vespera.test" }, true],
    ["another website", { host: "vespera.test", origin: "https://evil.test" }, true],
    ["browser says cross-site", { host: "vespera.test", "sec-fetch-site": "cross-site" }, true],
    ["sibling site", { host: "vespera.test", origin: "https://other.test", "sec-fetch-site": "same-site" }, true],
    ["same site, same host", { host: "vespera.test", origin: "https://vespera.test", "sec-fetch-site": "same-site" }, false],
    ["sandboxed frame", { host: "vespera.test", origin: "null" }, true],
    ["unreadable origin", { host: "vespera.test", origin: "http://" }, true],
    ["a valid token", { host: "vespera.test", origin: "https://evil.test" }, false, { hasValidToken: true }],
  ];
  for (const [name, headers, refused, extra] of cases) {
    assert.equal(isFromOtherSite({ method: "POST", headers, ...extra }), refused, name);
  }
  const evil = { host: "vespera.test", origin: "https://evil.test" };
  assert.equal(isFromOtherSite({ method: "GET", headers: evil }), false);
  assert.equal(isFromOtherSite({ method: "OPTIONS", headers: evil }), false);
  assert.equal(isFromOtherSite({ method: "GET", headers: evil, isUpgrade: true }), true);
});

test("the server refuses changes that come from another website", async t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "dist", "web"), { recursive: true });
  writeFileSync(join(dir, "dist", "web", "index.html"), "<!doctype html>");
  const { store, base } = await serve(t, dir);
  const enabled = () => store.getSetting("auto_scheduler_enabled");
  const turnOn = (headers: Record<string, string>) =>
    raw(base, "/api/scheduler", {
      method: "POST",
      headers: { "Content-Type": "text/plain", ...headers },
      body: JSON.stringify({ enabled: true }),
    });

  for (const headers of [
    { Origin: "https://evil.example" },
    { "Sec-Fetch-Site": "cross-site" },
    { Origin: "null" },
  ] as Array<Record<string, string>>) {
    const reply = await turnOn(headers);
    assert.equal(reply.status, 403);
    assert.match(json(reply).error, /comes from another website/);
  }
  assert.equal(enabled(), undefined);
  const mcp = await raw(base, "/mcp", {
    method: "POST",
    headers: { Origin: "https://evil.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(mcp.status, 403);

  const key = store.createApiKey("agent").rawKey;
  for (const headers of [
    {},
    { Origin: base, "Sec-Fetch-Site": "same-origin" },
    { Origin: "https://vespera.example", "X-Forwarded-Host": "vespera.example" },
    { Origin: "https://evil.example", Authorization: `Bearer ${key}` },
  ] as Array<Record<string, string>>) {
    assert.equal((await turnOn(headers)).status, 200, JSON.stringify(Object.keys(headers)));
  }
  // Reading stays open, and so does the way back from a sign-in at a platform.
  assert.equal((await raw(base, "/api/health", { headers: { Origin: "https://evil.example" } })).status, 200);
  const callback = await raw(base, "/api/oauth/youtube/callback?error=denied", { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(callback.status, 302);

  const { hostname, port } = new URL(base);
  const upgrade = (origin: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(
          `GET /live-browser/websockify HTTP/1.1\r\nHost: ${hostname}:${port}\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
        );
      });
      let answer = "";
      socket.on("data", chunk => (answer += chunk));
      socket.on("close", () => resolve(answer));
      socket.on("error", reject);
    });
  assert.match(await upgrade("https://evil.example"), /^HTTP\/1\.1 403 Forbidden/);
  // Without a session, a request of its own page is just closed.
  assert.equal(await upgrade(base), "");
});

test("only media files can be attached to a post or read back through it", async t => {
  const dir = tempDir(t);
  const { store, call, base } = await serve(t, dir);
  addChannel(store);
  const secret = join(dir, "notes.txt");
  writeFileSync(secret, "SECRET");
  const create = (extra: object) =>
    call("POST", "/api/jobs", { channelId: "studio", platforms: ["discord"], title: "files", ...extra });

  for (const extra of [{ videoPath: secret }, { coverPath: secret }, { captionsPath: secret }, { videoPath: "x.mp4\0.txt" }]) {
    const reply = await create(extra);
    assert.equal(reply.status, 400, JSON.stringify(Object.keys(extra)));
    assert.match(String(reply.body.error), /must be .* file/);
  }
  assert.equal(store.listJobs().length, 0);
  assert.equal((await create({ videoPath: "A.MOV", coverPath: "c.png", captionsPath: "c.vtt" })).status, 201);

  const [job] = store.listJobs();
  const patch = (payload: object) => call("PATCH", `/api/jobs/${job.id}`, { payload });
  assert.equal((await patch({ thumbnailPath: secret })).status, 400);
  assert.equal((await patch({ captionsPath: secret })).status, 400);
  assert.equal((await patch({ captionsPath: "c.vtt" })).status, 200);
  assert.equal(store.getJob(job.id)?.payload.thumbnailPath, undefined);
  assert.equal((await call("POST", `/api/jobs/${job.id}/replace-video`, { videoPath: secret })).status, 400);
  const mcp = (await handleMcpRequest(store, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "vespera_schedule_post",
      arguments: { channelId: "studio", platforms: ["discord"], title: "mcp", targetDate: "2026-12-20", videoPath: secret },
    },
  })) as { result: { isError?: boolean } };
  assert.equal(mcp.result.isError, true);
  const replace = (await handleMcpRequest(
    store,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "vespera_replace_youtube_video", arguments: { jobId: job.id, videoPath: secret } },
    },
    {} as never,
  )) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  assert.match(replace.result.content[0].text, /videoPath must be a video file/);

  // The signed links that platforms fetch from.
  const signed = (file: string) => {
    const url = buildPublicMediaUrl("https://vespera.example", file, "test-secret-that-is-long-enough-for-signing");
    return verifySignedMediaToken(new URL(url).pathname.split("/")[3], "test-secret-that-is-long-enough-for-signing", [dir], Date.now());
  };
  writeFileSync(join(dir, "clip.mp4"), "video");
  assert.equal(signed(join(dir, "clip.mp4")).ok, true);
  assert.deepEqual(signed(secret), { ok: false, statusCode: 403, error: "Only videos and pictures are served here." });

  // A post from before this check can still name such a file. It is not handed out.
  const old = addPost(store, "old", at(0), { status: "draft", videoPath: secret, coverPath: secret });
  for (const path of [`/api/media/video/${old.id}`, `/api/media/thumb/${old.id}`, `/api/media/thumb/${old.id}?w=96`]) {
    const reply = await raw(base, path);
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(reply.body.toString(), /SECRET/);
  }

  const manifest = join(dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ deliverables: [{ channelId: "studio", files: { videoPath: secret }, platforms: {} }] }));
  assert.equal((await call("POST", "/api/import-manifest", { manifestPath: manifest })).status, 400);
  const broken = await call("POST", "/api/import-manifest", { manifestPath: secret });
  assert.equal(broken.status, 400);
  assert.doesNotMatch(String(broken.body.error), /SECRET/);
});

test("addresses for the browser and webhooks have to be web addresses", async t => {
  const { store, call } = await serve(t, tempDir(t));
  addChannel(store);
  const flag = "--renderer-cmd-prefix=x";
  const refused: Array<[string, string, object]> = [
    ["POST", "/api/channels/studio/connect", { platform: "youtube", customUrl: flag }],
    ["POST", "/api/channels/studio/connect", { customUrl: "file:///etc/passwd" }],
    ["POST", "/api/live-browser/start", { channelId: "studio", url: flag }],
    ["POST", "/api/channels/studio/connections", { platform: "x", customLoginUrl: "javascript:alert(1)" }],
    ["POST", "/api/channels/studio/connections", { platform: "x", webhookUrl: "ftp://example.invalid" }],
    ["PATCH", "/api/channels/studio/connections/discord", { customComposeUrl: "chrome://settings" }],
    ["PATCH", "/api/channels/studio/connections/discord", { customAnalyticsUrl: "data:text/html,x" }],
    ["POST", "/api/platforms", { id: "mine", name: "Mine", loginUrl: flag }],
    ["POST", "/api/platforms", { id: "mine", name: "Mine", loginUrl: "https://ok.example", composeUrl: "file:///x" }],
    ["POST", "/api/webhooks", { name: "hook", targetUrl: "file:///x" }],
    ["POST", "/api/rss", { name: "feed", channelId: "studio", feedUrl: "file:///x" }],
  ];
  for (const [method, path, body] of refused) {
    const reply = await call(method, path, body);
    assert.equal(reply.status, 400, `${path} ${JSON.stringify(body)}`);
    assert.match(String(reply.body.error), /must be a web address/);
  }
  assert.deepEqual(
    store.getChannel("studio")?.connections.map(c => c.platform),
    ["discord", "telegram"],
  );
  assert.equal(store.listWebhooks().length, 0);
  assert.equal(store.listRssFeeds().length, 0);
  assert.equal((await call("POST", "/api/webhooks", { name: "hook", targetUrl: "https://example.invalid/h" })).status, 201);
  const platform = await call("POST", "/api/platforms", { id: "mine", name: "Mine", loginUrl: " https://ok.example/in " });
  assert.equal(platform.status, 201);
  assert.equal(store.getPlatformDefinition("mine")?.loginUrl, "https://ok.example/in");
});

test("covers come in small sizes, from a cache that stays small", async t => {
  const dir = tempDir(t);
  const { store, base } = await serve(t, dir);
  addChannel(store);
  const cover = join(dir, "cover.jpg");
  await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#642c8c" } }).jpeg().toFile(cover);
  const post = addPost(store, "cover", at(0), { status: "draft", coverPath: cover });
  const path = `/api/media/thumb/${post.id}`;
  const webp = { Accept: "image/avif,image/webp,*/*" };

  const original = await raw(base, path);
  assert.equal(original.headers["content-type"], "image/jpeg");
  assert.deepEqual(original.body, readFileSync(cover));

  const small = await raw(base, `${path}?w=96`, { headers: webp });
  assert.equal(small.status, 200);
  assert.equal(small.headers["content-type"], "image/webp");
  assert.equal(small.headers.vary, "Accept");
  assert.match(String(small.headers["cache-control"]), /^private, max-age=86400/);
  const { width, height } = await sharp(small.body).metadata();
  assert.deepEqual([width, height], [96, 54]);
  const jpeg = await raw(base, `${path}?w=192`);
  assert.deepEqual([jpeg.headers["content-type"], (await sharp(jpeg.body).metadata()).width], ["image/jpeg", 192]);
  const cache = join(dir, "cache", "thumbs");
  assert.equal(readdirSync(cache).length, 2);

  const again = await raw(base, `${path}?w=96`, { headers: { ...webp, "If-None-Match": String(small.headers.etag) } });
  assert.deepEqual([again.status, again.body.length], [304, 0]);
  await sharp({ create: { width: 800, height: 800, channels: 3, background: "#000" } }).jpeg().toFile(cover);
  utimesSync(cover, new Date(), new Date(Date.now() + 5000));
  const changed = await raw(base, `${path}?w=96`, { headers: { ...webp, "If-None-Match": String(small.headers.etag) } });
  assert.equal(changed.status, 200);
  assert.equal((await sharp(changed.body).metadata()).height, 96);

  for (const query of ["w=100", "w=", "w=4000"]) assert.equal((await raw(base, `${path}?${query}`)).status, 400, query);

  writeFileSync(cover, "not a picture");
  const broken = await raw(base, `${path}?w=480`, { headers: webp });
  assert.equal(broken.status, 200);
  assert.equal(broken.body.toString(), "not a picture");
});

test("the thumbnail cache resizes two at a time, prunes and copes without sharp", async t => {
  const dir = tempDir(t);
  let active = 0;
  let most = 0;
  const fake = () => {
    const chain = {
      rotate: () => chain,
      resize: () => chain,
      webp: () => chain,
      jpeg: () => chain,
      async toFile(target: string) {
        active += 1;
        most = Math.max(most, active);
        await pause(20);
        writeFileSync(target, Buffer.alloc(1000));
        active -= 1;
      },
    };
    return chain;
  };
  const cache = createThumbnailCache(join(dir, "thumbs"), {
    maxBytes: 3500,
    loadSharp: async () => fake as never,
  });
  const version = { size: 1, mtimeMs: 1 };
  const made = await Promise.all(["a", "b", "c", "d", "e", "f"].map(name => cache(name, version, 96, "webp").file()));
  assert.equal(most, 2);
  assert.ok(made.every(Boolean));
  assert.ok(readdirSync(join(dir, "thumbs")).length <= 3);

  const without = createThumbnailCache(join(dir, "none"), { loadSharp: async () => undefined });
  assert.equal(await without("a", version, 96, "webp").file(), undefined);
  assert.notEqual(without("a", version, 96, "webp").etag, without("a", version, 192, "webp").etag);
});

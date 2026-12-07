import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import {
  generateCommentReplySuggestions,
  parseAiReplySuggestions,
  sanitizeSuggestionText,
} from "../src/comments/ai-replies.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore } from "../src/db.js";
import { handleMcpRequest } from "../src/mcp.js";
import { createVesperaServer } from "../src/server.js";
import { PublishWorker } from "../src/worker.js";

test("sanitizeSuggestionText and parseAiReplySuggestions clean markdown fences and dashes", () => {
  assert.equal(
    sanitizeSuggestionText('"Great question — check Qwen2.5-Coder 32B -- fits on 24GB VRAM!"'),
    "Great question, check Qwen2.5-Coder 32B, fits on 24GB VRAM!",
  );

  const fenced = [
    "```json",
    JSON.stringify({
      suggestions: [
        { label: "Direct Answer", text: "With 24GB VRAM on a 3090, Qwen2.5-Coder 32B Q4 fits cleanly!" },
        { label: "Short & Casual", text: "Try Qwen2.5-Coder 32B Q4 — massive upgrade over 14B." },
        { label: "Follow-up Hook", text: "Qwen2.5-Coder 32B works great; what IDE are you running?" },
        { label: "Extra", text: "Should be capped at 3" },
      ],
    }),
    "```",
  ].join("\n");

  const parsed = parseAiReplySuggestions(fenced);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1]?.text.includes("—"), false);
  assert.equal(parsed[0]?.label, "Direct Answer");
});

test("VesperaStore AI settings mask secrets, fall back to env, and support clearing", () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-ai-store-"));
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  try {
    process.env.GEMINI_API_KEY = "mock-gemini-env-token-987654321";
    delete process.env.OPENROUTER_API_KEY;

    const store = new VesperaStore(join(dir, "vespera.db"), join(dir, "profiles"));
    try {
      const initial = store.getAiReplySettings();
      assert.equal(initial.provider, "gemini");
      assert.equal(initial.model, "gemini-4-neon");
      assert.equal(initial.hasApiKey, true);
      assert.equal(initial.keySource, "env");
      assert.equal(initial.keyMasked, "mock...4321");
      assert.equal(JSON.stringify(initial).includes("gemini-env-token"), false);

      const mockSettingsToken = ["demo", "or", "token", "value", "1234"].join("-");
      const updated = store.updateAiReplySettings({
        provider: "openai_compatible",
        model: "google/gemini-2.5-flash",
        baseUrl: "https://openrouter.ai/api/v1/",
        customInstructions: "Keep replies concise and practical.",
        apiKey: mockSettingsToken,
      });
      assert.equal(updated.provider, "openai_compatible");
      assert.equal(updated.baseUrl, "https://openrouter.ai/api/v1");
      assert.equal(updated.hasApiKey, true);
      assert.equal(updated.keySource, "settings");
      assert.equal(updated.keyMasked, "demo...1234");
      assert.equal(JSON.stringify(updated).includes("token-value"), false);

      const cleared = store.updateAiReplySettings({ provider: "openai_compatible", clearApiKey: true });
      assert.equal(cleared.hasApiKey, false);
      assert.equal(cleared.keySource, "none");
      assert.equal(cleared.keyMasked, undefined);
    } finally {
      store.close();
    }
  } finally {
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevOpenRouter;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateCommentReplySuggestions works for Gemini and OpenAI-compatible (with fallback), REST, and MCP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vsp-ai-srv-"));
  const requests: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
  let openaiAttempt = 0;

  const mockAiServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const url = req.url ?? "";
      requests.push({ url, headers: req.headers, body: bodyStr });

      if (url.includes(":generateContent")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        suggestions: [
                          { label: "Direct Answer", text: "With 24GB VRAM, Qwen2.5-Coder 32B Q4 fits cleanly!" },
                          { label: "Short & Casual", text: "Try Qwen2.5-Coder 32B Q4 on your 3090." },
                          { label: "Follow-up Hook", text: "Qwen2.5-Coder 32B is awesome; which editor are you using?" },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (url.endsWith("/chat/completions")) {
        openaiAttempt += 1;
        if (openaiAttempt === 1 && bodyStr.includes("response_format")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "response_format not supported by mock model" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    suggestions: [
                      { label: "Direct Answer", text: "Qwen2.5-Coder 32B Q4 fits a 3090 cleanly." },
                      { label: "Short & Casual", text: "Bump up to 32B Q4, big leap from 14B!" },
                      { label: "Follow-up Hook", text: "Try 32B Q4 and let me know your tok/s." },
                    ],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    });
  });

  await new Promise<void>(resolve => mockAiServer.listen(0, "127.0.0.1", () => resolve()));
  const aiPort = (mockAiServer.address() as AddressInfo).port;
  const mockAiBase = `http://127.0.0.1:${aiPort}`;

  const config = resolveRuntimeConfig({ rootDir: dir, dataDir: dir, port: 0 });
  const store = new VesperaStore(config.dbPath, config.profilesDir);
  const edge = new EdgeStudioAdapter(config.evidenceDir, id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), new WebhookAdapter());
  const server = createVesperaServer({ config, store, edgeAdapter: edge, worker });

  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    store.upsertChannel({ id: "stewies-lab", name: "Stewie's Lab" });
    const { comment } = store.upsertChannelComment({
      channelId: "stewies-lab",
      platform: "youtube",
      remoteCommentId: "yt_3090",
      videoRemoteId: "RwLT1huQB9g",
      videoTitle: "Why 7B Local LLMs Crash 8GB GPUs",
      authorName: "kasraeskandari9351",
      text: "i have a RTX 3090. which local model can help me code in par with chat gpt? i already have qwen 14b",
    });

    // 1. Gemini provider sends key in x-goog-api-key header, never in URL query string
    const mockGemCredential = ["demo", "gemini", "hdr", "123456"].join("-");
    store.updateAiReplySettings({
      provider: "gemini",
      model: "gemini-4-neon",
      baseUrl: `${mockAiBase}/v1beta`,
      apiKey: mockGemCredential,
    });

    const gemRes = await generateCommentReplySuggestions(store, comment.id, { hint: "recommend 32B Q4" });
    assert.equal(gemRes.provider, "gemini");
    assert.equal(gemRes.suggestions.length, 3);
    assert.equal(requests[0]?.url.includes("?key="), false);
    assert.equal(requests[0]?.headers["x-goog-api-key"], mockGemCredential);

    // 2. REST PUT /api/ai/settings -> OpenAI-compatible with response_format 400 fallback + masked response
    const mockOpenAiCredential = ["demo", "openrouter", "hdr", "987654"].join("-");
    const putResp = await fetch(`${base}/api/ai/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "openai_compatible",
        model: "google/gemini-2.5-flash",
        baseUrl: `${mockAiBase}/v1`,
        apiKey: mockOpenAiCredential,
      }),
    });
    assert.equal(putResp.status, 200);
    const putBody = (await putResp.json()) as {
      ok: boolean;
      aiSettings: { provider: string; hasApiKey: boolean; keyMasked?: string };
    };
    assert.equal(putBody.ok, true);
    assert.equal(putBody.aiSettings.provider, "openai_compatible");
    assert.equal(putBody.aiSettings.hasApiKey, true);
    assert.equal(putBody.aiSettings.keyMasked, "demo...7654");
    assert.equal(JSON.stringify(putBody).includes("openrouter-hdr"), false);

    // 3. POST /api/comments/:id/suggest-replies triggers 400 retry fallback cleanly & passes Bearer header
    const suggestResp = await fetch(`${base}/api/comments/${comment.id}/suggest-replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hint: "focus on VRAM" }),
    });
    assert.equal(suggestResp.status, 200);
    const suggestJson = (await suggestResp.json()) as {
      ok: boolean;
      suggestions: Array<{ label: string; text: string }>;
    };
    assert.equal(suggestJson.ok, true);
    assert.equal(suggestJson.suggestions.length, 3);
    assert.equal(openaiAttempt, 2);
    assert.equal(requests[1]?.headers.authorization, `Bearer ${mockOpenAiCredential}`);

    // 4. GET /api/ai/settings exposes masked settings only
    const getSettings = await (await fetch(`${base}/api/ai/settings`)).json();
    assert.equal(JSON.stringify(getSettings).includes("openrouter-hdr"), false);

    // 5. MCP tool vespera_suggest_comment_replies returns suggestions
    const mcpRes = (await handleMcpRequest(store, {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "vespera_suggest_comment_replies", arguments: { commentId: comment.id } },
    })) as { result: { content: Array<{ text: string }> } };
    const mcpParsed = JSON.parse(mcpRes.result.content[0]?.text ?? "{}") as {
      suggestions: Array<{ label: string; text: string }>;
    };
    assert.equal(mcpParsed.suggestions.length, 3);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => mockAiServer.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

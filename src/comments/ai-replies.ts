import type { VesperaStore } from "../db.js";
import type {
  AiProviderKind,
  ChannelComment,
  ChannelConfig,
  ChannelPlaybook,
  CommentReplySuggestion,
} from "../types.js";

export function sanitizeSuggestionText(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/\s+--\s+/g, ", ")
    .replace(/--+/g, "-")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function buildCommentReplyPrompt(input: {
  comment: ChannelComment;
  channel: ChannelConfig;
  playbook?: ChannelPlaybook;
  customInstructions?: string;
  userHint?: string;
}): { system: string; user: string } {
  const { comment, channel, playbook, customInstructions, userHint } = input;
  const systemLines = [
    `You draft reply options on behalf of the creator behind "${channel.name}" on ${comment.platform}.`,
    "Write helpful, authentic, concise creator replies that sound like a real human.",
    "Do NOT use em dashes, en dashes, or double hyphens anywhere in labels or reply text.",
    "Respond ONLY with valid JSON matching this exact shape:",
    '{"suggestions":[{"label":"Direct Answer","text":"..."},{"label":"Short & Casual","text":"..."},{"label":"Follow-up Hook","text":"..."}]}',
    "Provide exactly 3 distinct options, each 1 to 3 sentences, ready to post without placeholders.",
  ];
  if (customInstructions && customInstructions.trim()) {
    systemLines.push(`Creator instructions: ${customInstructions.trim()}`);
  }

  const userLines = [
    `Channel: ${channel.name}`,
    `Platform: ${comment.platform}`,
    comment.videoTitle ? `Video / Post: ${comment.videoTitle}` : "",
    `Viewer (${comment.authorName}): ${comment.text}`,
  ].filter(Boolean);

  if (Array.isArray(comment.replies) && comment.replies.length > 0) {
    userLines.push("Existing replies in thread:");
    for (const rep of comment.replies.slice(0, 4)) {
      const roleTag = rep.isOwnerReply ? "Creator" : `Community (${rep.authorName})`;
      userLines.push(`- ${roleTag}: ${rep.text}`);
    }
  }

  if (playbook) {
    if (playbook.hookFormula) {
      userLines.push(`Channel voice / hook note: ${playbook.hookFormula}`);
    }
    if (playbook.winningLanes.length > 0) {
      userLines.push(`Core topics: ${playbook.winningLanes.join(", ")}`);
    }
    if (playbook.packagingNotes) {
      userLines.push(`Channel context: ${playbook.packagingNotes}`);
    }
  }

  if (userHint && userHint.trim()) {
    userLines.push(`Specific direction for this reply: ${userHint.trim()}`);
  }

  return {
    system: systemLines.join("\n"),
    user: userLines.join("\n"),
  };
}

export function parseAiReplySuggestions(rawContent: string): CommentReplySuggestion[] {
  let cleaned = rawContent.trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const objStart = cleaned.indexOf("{");
    const objEnd = cleaned.lastIndexOf("}");
    const arrStart = cleaned.indexOf("[");
    const arrEnd = cleaned.lastIndexOf("]");
    if (objStart >= 0 && objEnd > objStart) {
      parsed = JSON.parse(cleaned.slice(objStart, objEnd + 1));
    } else if (arrStart >= 0 && arrEnd > arrStart) {
      parsed = JSON.parse(cleaned.slice(arrStart, arrEnd + 1));
    } else {
      throw new Error("AI provider returned non-JSON suggestion output.");
    }
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { suggestions?: unknown }).suggestions)
      ? (parsed as { suggestions: unknown[] }).suggestions
      : [];

  const defaultLabels = ["Direct Answer", "Short & Casual", "Follow-up Hook"];
  const seenTexts = new Set<string>();
  const out: CommentReplySuggestion[] = [];

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as { label?: unknown; text?: unknown; reply?: unknown };
    const text = sanitizeSuggestionText(String(obj.text ?? obj.reply ?? ""));
    if (!text) continue;
    const key = text.toLowerCase();
    if (seenTexts.has(key)) continue;
    seenTexts.add(key);
    const label = sanitizeSuggestionText(String(obj.label ?? "")) || defaultLabels[out.length] || `Option ${out.length + 1}`;
    out.push({ label, text });
    if (out.length >= 3) break;
  }

  if (out.length === 0) {
    throw new Error("AI provider returned zero usable reply suggestions.");
  }
  return out;
}

export async function generateCommentReplySuggestions(
  store: VesperaStore,
  commentId: string,
  opts?: { hint?: string; fetchImpl?: typeof fetch },
): Promise<{
  provider: AiProviderKind;
  model: string;
  suggestions: CommentReplySuggestion[];
}> {
  const comment = store.getChannelComment(commentId);
  if (!comment) {
    throw new Error(`Unknown comment '${commentId}'.`);
  }
  const channel = store.getChannel(comment.channelId);
  if (!channel) {
    throw new Error(`Unknown channel '${comment.channelId}'.`);
  }

  const cfg = store.getResolvedAiConfig();
  if (!cfg.apiKey) {
    throw new Error(
      "AI reply suggestions need an API key. Add a Gemini or OpenRouter/OpenAI key in Automations -> AI Reply Assistant (or set GEMINI_API_KEY / OPENROUTER_API_KEY).",
    );
  }

  const playbook = store.getChannelPlaybook(channel.id);
  const prompt = buildCommentReplyPrompt({
    comment,
    channel,
    playbook,
    customInstructions: cfg.customInstructions,
    userHint: opts?.hint,
  });
  const fetchFn = opts?.fetchImpl ?? fetch;

  let rawContent = "";
  if (cfg.provider === "gemini") {
    const endpoint = `${cfg.baseUrl}/models/${encodeURIComponent(cfg.model)}:generateContent`;
    const resp = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": cfg.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: prompt.system }] },
        contents: [{ role: "user", parts: [{ text: prompt.user }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.7,
        },
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(`Gemini API request failed (HTTP ${resp.status}): ${errText.slice(0, 200) || "no details"}`);
    }

    const json = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    rawContent = (json.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? "").join("");
  } else {
    const endpoint = `${cfg.baseUrl}/chat/completions`;
    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.apiKey}`,
      "HTTP-Referer": "https://vespera.local",
      "X-Title": "Vespera",
    };
    const messages = [
      { role: "system", content: prompt.system },
      { role: "user", content: prompt.user },
    ];

    let resp = await fetchFn(endpoint, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.7,
        response_format: { type: "json_object" },
        messages,
      }),
      signal: AbortSignal.timeout(30_000),
    });

    if (resp.status === 400) {
      resp = await fetchFn(endpoint, {
        method: "POST",
        headers: baseHeaders,
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.7,
          messages,
        }),
        signal: AbortSignal.timeout(30_000),
      });
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(`AI provider request failed (HTTP ${resp.status}): ${errText.slice(0, 200) || "no details"}`);
    }

    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    rawContent = String(json.choices?.[0]?.message?.content ?? "");
  }

  const suggestions = parseAiReplySuggestions(rawContent);
  return {
    provider: cfg.provider,
    model: cfg.model,
    suggestions,
  };
}

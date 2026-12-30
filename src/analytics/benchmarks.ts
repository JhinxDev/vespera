import type { VesperaStore } from "../db.js";
import type { BenchmarkVideoSample, ChannelBenchmark } from "../types.js";
import { parseCompactMetric, parseYouTubePublicChannelHtml } from "./collector.js";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function classifyBenchmarkHook(title: string): string {
  const trimmed = title.trim();
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  if (trimmed.includes("?")) return "Question";
  if (/\b\d+\b/.test(trimmed)) return "Number / Stat";
  if (words <= 7) return "Ultra-Short";
  if (words <= 11) return "Narrative";
  return "Descriptive";
}

export function normalizeYouTubeBenchmarkHandle(raw: string): { handle: string; channelUrl: string } {
  const input = raw.trim();
  if (/^https?:\/\//i.test(input) || /youtube\.com/i.test(input)) {
    const withProto = /^https?:\/\//i.test(input) ? input : `https://${input}`;
    try {
      const parsed = new URL(withProto);
      const parts = parsed.pathname.split("/").filter(Boolean);
      const first = parts[0] ?? "";
      if (first.startsWith("@")) {
        return {
          handle: first,
          channelUrl: `https://www.youtube.com/${first}`,
        };
      }
      if ((first === "channel" || first === "c" || first === "user") && parts[1]) {
        const seg = parts[1];
        return {
          handle: first === "channel" ? seg : `@${seg}`,
          channelUrl: `https://www.youtube.com/${first}/${seg}`,
        };
      }
    } catch {
      // Fall through to plain handle handling.
    }
  }

  const stripped = input.replace(/^https?:\/\/(www\.)?youtube\.com\//i, "").replace(/\/.*$/, "").trim();
  if (/^UC[A-Za-z0-9_-]{18,}$/.test(stripped)) {
    return {
      handle: stripped,
      channelUrl: `https://www.youtube.com/channel/${stripped}`,
    };
  }
  const cleanHandle = stripped.startsWith("@") ? stripped : `@${stripped.replace(/^@+/, "")}`;
  return {
    handle: cleanHandle,
    channelUrl: `https://www.youtube.com/${cleanHandle}`,
  };
}

export function extractYtInitialData(html: string): Record<string, unknown> | undefined {
  if (!html) return undefined;
  const patterns = [
    /var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/,
    /window\["ytInitialData"\]\s*=\s*(\{[\s\S]*?\});\s*/,
  ];
  for (const re of patterns) {
    const match = re.exec(html);
    if (!match?.[1]) continue;
    try {
      const parsed = JSON.parse(match[1]) as unknown;
      if (parsed && typeof parsed === "object") {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Continue trying next pattern.
    }
  }
  return undefined;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

export function parseYouTubeBenchmarkAbout(html: string): {
  displayName?: string;
  channelUrl?: string;
  subscribers?: number;
  totalViews?: number;
  totalVideos?: number;
  description?: string;
} {
  if (!html) return {};
  const ogTitle =
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html) ??
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i.exec(html);
  const displayName = ogTitle?.[1] ? decodeHtmlEntities(ogTitle[1]) : undefined;

  const data = extractYtInitialData(html);
  let aboutVm: Record<string, unknown> | undefined;
  if (data) {
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object" || aboutVm) return;
      const rec = node as Record<string, unknown>;
      if (rec.aboutChannelViewModel && typeof rec.aboutChannelViewModel === "object") {
        aboutVm = rec.aboutChannelViewModel as Record<string, unknown>;
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
      } else {
        for (const val of Object.values(rec)) walk(val);
      }
    };
    walk(data);
  }

  const metricFromText = (raw: unknown): number | undefined => {
    if (typeof raw !== "string") return undefined;
    const m = /([0-9][0-9.,]*(?:\.[0-9]+)?\s*[KMB]?)/i.exec(raw);
    return parseCompactMetric(m?.[1]);
  };

  const fallback = parseYouTubePublicChannelHtml(html);
  const canonicalRaw = typeof aboutVm?.canonicalChannelUrl === "string" ? aboutVm.canonicalChannelUrl : undefined;
  const channelUrl = canonicalRaw ? canonicalRaw.replace(/^http:\/\//i, "https://") : undefined;

  return {
    displayName,
    channelUrl,
    subscribers: metricFromText(aboutVm?.subscriberCountText) ?? fallback.followers,
    totalViews: metricFromText(aboutVm?.viewCountText) ?? fallback.totalViews,
    totalVideos: metricFromText(aboutVm?.videoCountText) ?? fallback.totalVideos,
    description: typeof aboutVm?.description === "string" ? aboutVm.description.trim() : undefined,
  };
}

export function parseYouTubeBenchmarkVideos(
  html: string,
  isShort: boolean,
): { videos: BenchmarkVideoSample[]; avgRecentViews?: number } {
  const data = extractYtInitialData(html);
  if (!data) return { videos: [] };

  const collected = new Map<string, BenchmarkVideoSample>();
  const parseViews = (raw?: string): number => {
    if (!raw) return 0;
    const m = /([0-9][0-9.,]*(?:\.[0-9]+)?\s*[KMB]?)/i.exec(raw);
    return parseCompactMetric(m?.[1]) ?? 0;
  };

  const readTextField = (field: unknown): string => {
    if (!field || typeof field !== "object") return "";
    const rec = field as Record<string, unknown>;
    if (typeof rec.simpleText === "string") return rec.simpleText.trim();
    if (typeof rec.content === "string") return rec.content.trim();
    if (Array.isArray(rec.runs)) {
      return rec.runs
        .map(r => (r && typeof r === "object" ? String((r as Record<string, unknown>).text ?? "") : ""))
        .join("")
        .trim();
    }
    return "";
  };

  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;

    if (rec.shortsLockupViewModel && typeof rec.shortsLockupViewModel === "object") {
      const vm = rec.shortsLockupViewModel as Record<string, unknown>;
      const overlay = vm.overlayMetadata as Record<string, unknown> | undefined;
      const title = readTextField(overlay?.primaryText);
      const viewsText = readTextField(overlay?.secondaryText);
      const onTap = vm.onTap as Record<string, unknown> | undefined;
      const cmd = onTap?.innertubeCommand as Record<string, unknown> | undefined;
      const reelEp = cmd?.reelWatchEndpoint as Record<string, unknown> | undefined;
      const videoId = typeof reelEp?.videoId === "string" ? reelEp.videoId.trim() : "";
      if (videoId && title && !collected.has(videoId)) {
        collected.set(videoId, {
          id: videoId,
          title,
          url: `https://www.youtube.com/shorts/${videoId}`,
          views: parseViews(viewsText),
          viewsText: viewsText || undefined,
          isShort: true,
          hookStyle: classifyBenchmarkHook(title),
        });
      }
    }

    if (rec.videoRenderer && typeof rec.videoRenderer === "object") {
      const vr = rec.videoRenderer as Record<string, unknown>;
      const videoId = typeof vr.videoId === "string" ? vr.videoId.trim() : "";
      const title = readTextField(vr.title);
      const viewsText = readTextField(vr.shortViewCountText) || readTextField(vr.viewCountText);
      if (videoId && title && !collected.has(videoId)) {
        collected.set(videoId, {
          id: videoId,
          title,
          url: isShort ? `https://www.youtube.com/shorts/${videoId}` : `https://www.youtube.com/watch?v=${videoId}`,
          views: parseViews(viewsText),
          viewsText: viewsText || undefined,
          isShort,
          hookStyle: classifyBenchmarkHook(title),
        });
      }
    }

    if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else {
      for (const val of Object.values(rec)) walk(val);
    }
  };

  walk(data);

  const all = Array.from(collected.values());
  const nonZeroViews = all
    .map(v => v.views)
    .filter(v => v > 0)
    .sort((a, b) => a - b);
  const avgRecentViews =
    nonZeroViews.length > 0 ? nonZeroViews[Math.floor(nonZeroViews.length / 2)] : undefined;

  const topVideos = all.sort((a, b) => b.views - a.views).slice(0, 6);
  return { videos: topVideos, avgRecentViews };
}

async function fetchHtml(url: string): Promise<string | undefined> {
  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) return undefined;
    return await resp.text();
  } catch {
    return undefined;
  }
}

export async function syncChannelBenchmark(store: VesperaStore, id: string): Promise<ChannelBenchmark> {
  const existing = store.getChannelBenchmark(id);
  if (!existing) {
    throw new Error(`Unknown benchmark '${id}'.`);
  }

  const normalized = normalizeYouTubeBenchmarkHandle(existing.channelUrl || existing.handle);
  const baseUrl = normalized.channelUrl.replace(/\/+$/, "");

  const [aboutHtml, shortsHtml] = await Promise.all([
    fetchHtml(`${baseUrl}/about`),
    fetchHtml(`${baseUrl}/shorts`),
  ]);

  const about = aboutHtml ? parseYouTubeBenchmarkAbout(aboutHtml) : {};
  let parsedVideos = shortsHtml ? parseYouTubeBenchmarkVideos(shortsHtml, true) : { videos: [] };

  if (parsedVideos.videos.length < 3) {
    const videosHtml = await fetchHtml(`${baseUrl}/videos`);
    if (videosHtml) {
      const longParsed = parseYouTubeBenchmarkVideos(videosHtml, false);
      if (longParsed.videos.length > parsedVideos.videos.length) {
        parsedVideos = longParsed;
      }
    }
  }

  // A blocked or changed page must not look like a fresh reading.
  const nothingRead = about.subscribers === undefined
    && about.totalViews === undefined
    && about.totalVideos === undefined
    && parsedVideos.videos.length === 0;
  if (nothingRead) {
    throw new Error(`YouTube returned no channel data for ${existing.handle}. The older numbers and date are kept.`);
  }

  return store.upsertChannelBenchmark({
    id: existing.id,
    channelId: existing.channelId,
    platform: existing.platform,
    handle: existing.handle || normalized.handle,
    displayName: about.displayName || existing.displayName,
    channelUrl: about.channelUrl || baseUrl,
    subscribers: about.subscribers ?? existing.subscribers,
    totalViews: about.totalViews ?? existing.totalViews,
    totalVideos: about.totalVideos ?? existing.totalVideos,
    avgRecentViews: parsedVideos.avgRecentViews ?? existing.avgRecentViews,
    topVideos: parsedVideos.videos.length > 0 ? parsedVideos.videos : existing.topVideos,
    lastSyncedAt: new Date().toISOString(),
  });
}

/** Reads all of them, or those of one channel. One that cannot be read keeps its last numbers and is named in `errors`. */
export async function syncChannelBenchmarks(
  store: VesperaStore,
  channelId?: string,
): Promise<{ benchmarks: ChannelBenchmark[]; errors: Array<{ id: string; handle: string; message: string }> }> {
  const benchmarks: ChannelBenchmark[] = [];
  const errors: Array<{ id: string; handle: string; message: string }> = [];
  for (const item of store.listChannelBenchmarks(channelId)) {
    try {
      benchmarks.push(await syncChannelBenchmark(store, item.id));
    } catch (err) {
      benchmarks.push(item);
      errors.push({ id: item.id, handle: item.handle, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return { benchmarks, errors };
}

import { randomBytes } from "node:crypto";
import type { VesperaStore } from "./db.js";
import { isUnclearHttpAnswer, maybePublic } from "./publish-once.js";
import type { ChannelConfig, ExecutionResult, PublishJob, SessionCheckResult } from "./types.js";
import { VESPERA_VERSION } from "./version.js";

export type SupportedOAuthPlatform = "youtube" | "reddit" | "instagram" | "threads";
export type MetaOAuthPlatform = "instagram" | "threads";

export const INSTAGRAM_GRAPH_API_VERSION = "v22.0";
export const INSTAGRAM_GRAPH_BASE = `https://graph.instagram.com/${INSTAGRAM_GRAPH_API_VERSION}`;
export const THREADS_GRAPH_BASE = "https://graph.threads.net/v1.0";

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const USER_AGENT = `Vespera/${VESPERA_VERSION}`;

interface PendingState {
  channelId: string;
  platform: SupportedOAuthPlatform;
  redirectUri: string;
  createdAt: number;
}

const pendingStates = new Map<string, PendingState>();
const STATE_TTL_MS = 15 * 60 * 1000;

function cleanupExpiredStates(): void {
  const cutoff = Date.now() - STATE_TTL_MS;
  for (const [key, item] of pendingStates) {
    if (item.createdAt < cutoff) pendingStates.delete(key);
  }
}

export function getYouTubeCredentials() {
  const clientId = process.env.YOUTUBE_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET?.trim() || "";
  return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
}

export function getRedditCredentials() {
  const clientId = process.env.REDDIT_CLIENT_ID?.trim() || "";
  const clientSecret = process.env.REDDIT_CLIENT_SECRET?.trim() || "";
  return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
}

export function getInstagramCredentials() {
  const clientId = process.env.INSTAGRAM_APP_ID?.trim() || process.env.META_APP_ID?.trim() || "";
  const clientSecret = process.env.INSTAGRAM_APP_SECRET?.trim() || process.env.META_APP_SECRET?.trim() || "";
  return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
}

export function getThreadsCredentials() {
  const clientId = process.env.THREADS_APP_ID?.trim() || process.env.META_APP_ID?.trim() || "";
  const clientSecret = process.env.THREADS_APP_SECRET?.trim() || process.env.META_APP_SECRET?.trim() || "";
  return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
}

export function getOAuthProviderStatus(): {
  youtubeConfigured: boolean;
  redditConfigured: boolean;
  instagramConfigured: boolean;
  threadsConfigured: boolean;
} {
  return {
    youtubeConfigured: getYouTubeCredentials().configured,
    redditConfigured: getRedditCredentials().configured,
    instagramConfigured: getInstagramCredentials().configured,
    threadsConfigured: getThreadsCredentials().configured,
  };
}

export function isOAuthProviderConfigured(platform: SupportedOAuthPlatform): boolean {
  const s = getOAuthProviderStatus();
  if (platform === "youtube") return s.youtubeConfigured;
  if (platform === "reddit") return s.redditConfigured;
  if (platform === "instagram") return s.instagramConfigured;
  return s.threadsConfigured;
}

export function isSupportedOAuthPlatform(value: string): value is SupportedOAuthPlatform {
  return value === "youtube" || value === "reddit" || value === "instagram" || value === "threads";
}

export function buildOAuthStartUrl(
  platform: SupportedOAuthPlatform,
  channelId: string,
  callbackBaseUrl: string,
): { ok: true; authUrl: string; state: string } | { ok: false; error: string } {
  cleanupExpiredStates();
  const base = callbackBaseUrl.replace(/\/+$/, "");
  const redirectUri = `${base}/api/oauth/${platform}/callback`;
  const state = randomBytes(24).toString("hex");

  if (platform === "youtube") {
    const creds = getYouTubeCredentials();
    if (!creds.configured) {
      return {
        ok: false,
        error: "YouTube OAuth is not configured on the server yet (set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET).",
      };
    }
    pendingStates.set(state, { channelId, platform, redirectUri, createdAt: Date.now() });
    const params = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload",
      access_type: "offline",
      prompt: "consent",
      state,
    });
    return { ok: true, state, authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}` };
  }

  if (platform === "reddit") {
    const creds = getRedditCredentials();
    if (!creds.configured) {
      return {
        ok: false,
        error: "Reddit OAuth is not configured on the server yet (set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET).",
      };
    }
    pendingStates.set(state, { channelId, platform, redirectUri, createdAt: Date.now() });
    const params = new URLSearchParams({
      client_id: creds.clientId,
      response_type: "code",
      state,
      redirect_uri: redirectUri,
      duration: "permanent",
      scope: "identity submit read",
    });
    return { ok: true, state, authUrl: `https://www.reddit.com/api/v1/authorize?${params.toString()}` };
  }

  if (platform === "instagram") {
    const creds = getInstagramCredentials();
    if (!creds.configured) {
      return {
        ok: false,
        error:
          "Instagram OAuth is not configured on the server yet (set INSTAGRAM_APP_ID and INSTAGRAM_APP_SECRET, or META_APP_ID / META_APP_SECRET).",
      };
    }
    pendingStates.set(state, { channelId, platform, redirectUri, createdAt: Date.now() });
    const params = new URLSearchParams({
      enable_fb_login: "0",
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: [
        "instagram_business_basic",
        "instagram_business_content_publish",
        "instagram_business_manage_comments",
        "instagram_business_manage_insights",
      ].join(","),
      state,
    });
    return { ok: true, state, authUrl: `https://www.instagram.com/oauth/authorize?${params.toString()}` };
  }

  const creds = getThreadsCredentials();
  if (!creds.configured) {
    return {
      ok: false,
      error:
        "Threads OAuth is not configured on the server yet (set THREADS_APP_ID and THREADS_APP_SECRET, or META_APP_ID / META_APP_SECRET).",
    };
  }
  pendingStates.set(state, { channelId, platform, redirectUri, createdAt: Date.now() });
  const params = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: [
      "threads_basic",
      "threads_content_publish",
      "threads_manage_insights",
      "threads_manage_replies",
      "threads_read_replies",
    ].join(","),
    state,
  });
  return { ok: true, state, authUrl: `https://threads.net/oauth/authorize?${params.toString()}` };
}

async function fetchYouTubeAccountLabel(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  const res = await fetchImpl("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return undefined;
  const data = (await res.json()) as {
    items?: Array<{ snippet?: { title?: string; customUrl?: string } }>;
  };
  const item = data.items?.[0]?.snippet;
  return item?.customUrl || item?.title || undefined;
}

async function fetchRedditAccountLabel(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  const res = await fetchImpl("https://oauth.reddit.com/api/v1/me", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": USER_AGENT,
    },
  });
  if (!res.ok) return undefined;
  const data = (await res.json()) as { name?: string };
  return data.name ? `u/${data.name}` : undefined;
}

export async function fetchInstagramAccountProfile(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ userId?: string; username?: string; accountLabel?: string } | undefined> {
  const url = `${INSTAGRAM_GRAPH_BASE}/me?fields=user_id,id,username,name&access_token=${encodeURIComponent(accessToken)}`;
  const res = await fetchImpl(url);
  if (!res.ok) return undefined;
  const data = (await res.json()) as { user_id?: string | number; id?: string | number; username?: string; name?: string };
  const rawUserId = data.user_id ?? data.id;
  const userId = rawUserId !== undefined && rawUserId !== null ? String(rawUserId) : undefined;
  const username = data.username?.trim() || undefined;
  const accountLabel = username ? `@${username.replace(/^@+/, "")}` : data.name?.trim() || undefined;
  return { userId, username, accountLabel };
}

export async function fetchThreadsAccountProfile(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ userId?: string; username?: string; accountLabel?: string } | undefined> {
  const url = `${THREADS_GRAPH_BASE}/me?fields=id,username,name&access_token=${encodeURIComponent(accessToken)}`;
  const res = await fetchImpl(url);
  if (!res.ok) return undefined;
  const data = (await res.json()) as { id?: string | number; username?: string; name?: string };
  const userId = data.id !== undefined && data.id !== null ? String(data.id) : undefined;
  const username = data.username?.trim() || undefined;
  const accountLabel = username ? `@${username.replace(/^@+/, "")}` : data.name?.trim() || undefined;
  return { userId, username, accountLabel };
}

export async function handleOAuthCallback(
  store: VesperaStore,
  platform: SupportedOAuthPlatform,
  code: string,
  state: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ channelId: string; accountLabel?: string }> {
  cleanupExpiredStates();
  const pending = pendingStates.get(state);
  if (!pending || pending.platform !== platform) {
    throw new Error("Invalid or expired OAuth state. Restart Connect from the dashboard.");
  }
  pendingStates.delete(state);

  const channel = store.getChannel(pending.channelId);
  if (!channel) {
    throw new Error(`Channel '${pending.channelId}' not found.`);
  }

  let accessToken = "";
  let refreshToken: string | undefined;
  let expiresIn = 3600;
  let scope: string | undefined;
  let accountLabel: string | undefined;
  let metaUserId: string | undefined;

  if (platform === "youtube") {
    const creds = getYouTubeCredentials();
    const res = await fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: pending.redirectUri,
        grant_type: "authorization_code",
      }),
    });
    if (!res.ok) {
      throw new Error(`Google token exchange failed (${res.status}).`);
    }
    const tokenJson = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    accessToken = tokenJson.access_token ?? "";
    refreshToken = tokenJson.refresh_token;
    expiresIn = Number(tokenJson.expires_in ?? 3600);
    scope = tokenJson.scope;
    accountLabel = accessToken ? await fetchYouTubeAccountLabel(accessToken, fetchImpl) : undefined;
  } else if (platform === "reddit") {
    const creds = getRedditCredentials();
    const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64");
    const res = await fetchImpl("https://www.reddit.com/api/v1/access_token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: pending.redirectUri,
      }),
    });
    if (!res.ok) {
      throw new Error(`Reddit token exchange failed (${res.status}).`);
    }
    const tokenJson = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
    };
    accessToken = tokenJson.access_token ?? "";
    refreshToken = tokenJson.refresh_token;
    expiresIn = Number(tokenJson.expires_in ?? 3600);
    scope = tokenJson.scope;
    accountLabel = accessToken ? await fetchRedditAccountLabel(accessToken, fetchImpl) : undefined;
  } else if (platform === "instagram") {
    const creds = getInstagramCredentials();
    const cleanCode = code.replace(/#_$/, "");
    const res = await fetchImpl("https://api.instagram.com/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        grant_type: "authorization_code",
        redirect_uri: pending.redirectUri,
        code: cleanCode,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Instagram token exchange failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    const shortJson = (await res.json()) as {
      access_token?: string;
      user_id?: string | number;
    };
    const shortToken = shortJson.access_token ?? "";
    if (!shortToken) {
      throw new Error("OAuth token missing from instagram short-lived token response.");
    }
    metaUserId = shortJson.user_id !== undefined ? String(shortJson.user_id) : undefined;
    accessToken = shortToken;
    expiresIn = 3600;
    scope = "instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_insights";

    // Upgrade short-lived (1h) token to 60-day long-lived user access token.
    const exchangeUrl =
      `https://graph.instagram.com/access_token?grant_type=ig_exchange_token`
      + `&client_secret=${encodeURIComponent(creds.clientSecret)}`
      + `&access_token=${encodeURIComponent(shortToken)}`;
    const llRes = await fetchImpl(exchangeUrl);
    if (llRes.ok) {
      const llJson = (await llRes.json()) as { access_token?: string; expires_in?: number };
      if (llJson.access_token) {
        accessToken = llJson.access_token;
        expiresIn = Number(llJson.expires_in ?? 60 * 24 * 3600);
      }
    }

    const profile = await fetchInstagramAccountProfile(accessToken, fetchImpl);
    if (profile?.userId) metaUserId = profile.userId;
    accountLabel = profile?.accountLabel;
  } else {
    const creds = getThreadsCredentials();
    const cleanCode = code.replace(/#_$/, "");
    const res = await fetchImpl("https://graph.threads.net/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        grant_type: "authorization_code",
        redirect_uri: pending.redirectUri,
        code: cleanCode,
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Threads token exchange failed (${res.status}): ${errText.slice(0, 200)}`);
    }
    const shortJson = (await res.json()) as {
      access_token?: string;
      user_id?: string | number;
    };
    const shortToken = shortJson.access_token ?? "";
    if (!shortToken) {
      throw new Error("OAuth token missing from threads short-lived token response.");
    }
    metaUserId = shortJson.user_id !== undefined ? String(shortJson.user_id) : undefined;
    accessToken = shortToken;
    expiresIn = 3600;
    scope = "threads_basic,threads_content_publish,threads_manage_insights,threads_manage_replies,threads_read_replies";

    const exchangeUrl =
      `https://graph.threads.net/access_token?grant_type=th_exchange_token`
      + `&client_secret=${encodeURIComponent(creds.clientSecret)}`
      + `&access_token=${encodeURIComponent(shortToken)}`;
    const llRes = await fetchImpl(exchangeUrl);
    if (llRes.ok) {
      const llJson = (await llRes.json()) as { access_token?: string; expires_in?: number };
      if (llJson.access_token) {
        accessToken = llJson.access_token;
        expiresIn = Number(llJson.expires_in ?? 60 * 24 * 3600);
      }
    }

    const profile = await fetchThreadsAccountProfile(accessToken, fetchImpl);
    if (profile?.userId) metaUserId = profile.userId;
    accountLabel = profile?.accountLabel;
  }

  if (!accessToken) {
    throw new Error(`OAuth token missing from ${platform} response.`);
  }

  const expiresAt = new Date(Date.now() + Math.max(60, expiresIn - 60) * 1000).toISOString();
  store.saveOAuthToken({
    channelId: channel.id,
    platform,
    accountLabel,
    accessToken,
    refreshToken,
    scope,
    expiresAt,
  });

  const conn = channel.connections.find(c => c.platform === platform);
  const expectedHandle = conn?.handle ?? accountLabel ?? (platform === "reddit" ? `u/${channel.id}` : `@${channel.id}`);
  const targetAdapter =
    platform === "youtube"
      ? "youtube_api"
      : platform === "instagram"
        ? "instagram_graph_api"
        : platform === "threads"
          ? "threads_api"
          : "edge_studio";

  if (!conn) {
    store.upsertConnection({
      channelId: channel.id,
      platform,
      handle: accountLabel ?? expectedHandle,
      enabled: true,
      adapter: targetAdapter,
    });
  } else {
    store.updateConnectionFields(channel.id, conn.id, {
      enabled: true,
      ...(platform === "instagram" || platform === "threads" ? { adapter: targetAdapter } : {}),
    });
  }

  if (platform === "instagram" && metaUserId) {
    store.setConnectionMetadata(channel.id, "instagram", { instagramUserId: metaUserId });
  } else if (platform === "threads" && metaUserId) {
    store.setConnectionMetadata(channel.id, "threads", { threadsUserId: metaUserId });
  }

  store.setConnectionAuthMethod(channel.id, platform, "oauth");

  store.saveSessionCheck({
    channelId: channel.id,
    platform,
    status: "signed_in",
    expectedHandle,
    observedHandle: accountLabel ?? expectedHandle,
    checkedAt: new Date().toISOString(),
    url: `oauth://${platform}`,
    note: `Verified via official ${platform} OAuth2 token.`,
  });

  return { channelId: channel.id, accountLabel };
}

/**
 * Return a valid Instagram or Threads access token and user ID, automatically
 * refreshing 60-day long-lived tokens when within 14 days of expiry.
 */
export async function ensureFreshMetaToken(
  store: VesperaStore,
  channelId: string,
  platform: MetaOAuthPlatform,
  fetchImpl: typeof fetch = fetch,
): Promise<{ accessToken: string; userId?: string } | null> {
  const record = store.getOAuthToken(channelId, platform);
  if (!record?.accessToken) return null;

  let accessToken = record.accessToken;
  const expiresMs = record.expiresAt ? Date.parse(record.expiresAt) : Number.NaN;
  const needsRefresh = Number.isFinite(expiresMs) && expiresMs <= Date.now() + FOURTEEN_DAYS_MS;

  if (needsRefresh) {
    try {
      const refreshUrl =
        platform === "instagram"
          ? `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(accessToken)}`
          : `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(accessToken)}`;
      const res = await fetchImpl(refreshUrl);
      if (res.ok) {
        const json = (await res.json()) as { access_token?: string; expires_in?: number };
        if (json.access_token) {
          accessToken = json.access_token;
          const nextExp = new Date(
            Date.now() + Math.max(60, Number(json.expires_in ?? 60 * 24 * 3600) - 60) * 1000,
          ).toISOString();
          store.saveOAuthToken({
            channelId,
            platform,
            accessToken,
            expiresAt: nextExp,
          });
        }
      }
    } catch {
      // Proceed with existing token; live /me probe catches revocation cleanly.
    }
  }

  const channel = store.getChannel(channelId);
  const conn = channel?.connections.find(c => c.platform === platform);
  const metaKey = platform === "instagram" ? "instagramUserId" : "threadsUserId";
  let userId = typeof conn?.metadata?.[metaKey] === "string" && conn.metadata[metaKey]
    ? String(conn.metadata[metaKey])
    : undefined;

  if (!userId) {
    const profile =
      platform === "instagram"
        ? await fetchInstagramAccountProfile(accessToken, fetchImpl).catch(() => undefined)
        : await fetchThreadsAccountProfile(accessToken, fetchImpl).catch(() => undefined);
    if (profile?.userId) {
      userId = profile.userId;
      store.setConnectionMetadata(channelId, platform, { [metaKey]: userId });
    }
  }

  return { accessToken, userId };
}

export async function verifyOAuthSession(
  store: VesperaStore,
  channelId: string,
  platform: SupportedOAuthPlatform,
  expectedHandle: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SessionCheckResult> {
  const checkedAt = new Date().toISOString();
  const record = store.getOAuthToken(channelId, platform);
  if (!record) {
    return {
      channelId,
      platform,
      status: "logged_out",
      expectedHandle,
      checkedAt,
      url: `oauth://${platform}`,
      note: `No ${platform} OAuth token stored.`,
    };
  }

  let accessToken = record.accessToken;

  if (platform === "instagram" || platform === "threads") {
    const fresh = await ensureFreshMetaToken(store, channelId, platform, fetchImpl);
    accessToken = fresh?.accessToken ?? accessToken;
    const profile =
      platform === "instagram"
        ? await fetchInstagramAccountProfile(accessToken, fetchImpl).catch(() => undefined)
        : await fetchThreadsAccountProfile(accessToken, fetchImpl).catch(() => undefined);
    const label = profile?.accountLabel ?? profile?.username;
    if (!label) {
      return {
        channelId,
        platform,
        status: "logged_out",
        expectedHandle,
        checkedAt,
        url: `oauth://${platform}`,
        note: `${platform} OAuth token expired or revoked; click Connect to re-authorize.`,
      };
    }
    return {
      channelId,
      platform,
      status: "signed_in",
      expectedHandle,
      observedHandle: label,
      checkedAt,
      url: `oauth://${platform}`,
      note: `Verified via official ${platform} OAuth2 token.`,
    };
  }

  const expired = record.expiresAt ? Date.parse(record.expiresAt) <= Date.now() + 60_000 : false;
  if (expired && record.refreshToken) {
    try {
      if (platform === "youtube") {
        const creds = getYouTubeCredentials();
        if (creds.configured) {
          const r = await fetchImpl("https://oauth2.googleapis.com/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              client_id: creds.clientId,
              client_secret: creds.clientSecret,
              refresh_token: record.refreshToken,
              grant_type: "refresh_token",
            }),
          });
          if (r.ok) {
            const j = (await r.json()) as { access_token?: string; expires_in?: number };
            if (j.access_token) {
              accessToken = j.access_token;
              store.saveOAuthToken({
                channelId,
                platform,
                accessToken,
                expiresAt: new Date(Date.now() + Math.max(60, Number(j.expires_in ?? 3600) - 60) * 1000).toISOString(),
              });
            }
          }
        }
      } else {
        const creds = getRedditCredentials();
        if (creds.configured) {
          const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64");
          const r = await fetchImpl("https://www.reddit.com/api/v1/access_token", {
            method: "POST",
            headers: {
              Authorization: `Basic ${basic}`,
              "Content-Type": "application/x-www-form-urlencoded",
              "User-Agent": USER_AGENT,
            },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: record.refreshToken,
            }),
          });
          if (r.ok) {
            const j = (await r.json()) as { access_token?: string; expires_in?: number };
            if (j.access_token) {
              accessToken = j.access_token;
              store.saveOAuthToken({
                channelId,
                platform,
                accessToken,
                expiresAt: new Date(Date.now() + Math.max(60, Number(j.expires_in ?? 3600) - 60) * 1000).toISOString(),
              });
            }
          }
        }
      }
    } catch {
      // Fall through to live probe which reports logged_out cleanly if token is invalid.
    }
  }

  const label =
    platform === "youtube"
      ? await fetchYouTubeAccountLabel(accessToken, fetchImpl).catch(() => undefined)
      : await fetchRedditAccountLabel(accessToken, fetchImpl).catch(() => undefined);

  if (!label) {
    return {
      channelId,
      platform,
      status: "logged_out",
      expectedHandle,
      checkedAt,
      url: `oauth://${platform}`,
      note: `${platform} OAuth token expired or revoked; click Connect to re-authorize.`,
    };
  }

  return {
    channelId,
    platform,
    status: "signed_in",
    expectedHandle,
    observedHandle: label,
    checkedAt,
    url: `oauth://${platform}`,
    note: `Verified via official ${platform} OAuth2 token.`,
  };
}

export async function submitRedditPostViaOAuth(
  store: VesperaStore,
  job: PublishJob,
  channel: ChannelConfig,
  dryRun = false,
): Promise<ExecutionResult> {
  const conn = channel.connections.find(c => c.platform === "reddit");
  const check = await verifyOAuthSession(store, channel.id, "reddit", conn?.handle ?? job.handle);
  if (check.status !== "signed_in") {
    return { status: "needs_login", message: check.note ?? "Reddit OAuth sign-in required." };
  }
  if (dryRun) {
    return {
      status: "queued",
      dryRun: true,
      message: `Dry-run passed: Reddit OAuth ready (${check.observedHandle ?? job.handle}).`,
    };
  }
  const subreddit = (job.payload.subreddit ?? "").trim().replace(/^r\//i, "");
  if (!subreddit) {
    return {
      status: "needs_human_action",
      message: "Reddit post requires a target subreddit (e.g. r/opensource) before auto-submitting.",
    };
  }
  const token = store.getOAuthToken(channel.id, "reddit")?.accessToken;
  if (!token) {
    return { status: "needs_login", message: "Reddit OAuth token missing." };
  }

  const bodyCopy = [
    job.payload.postText ?? job.payload.caption ?? job.payload.description ?? "",
    job.payload.hashtags?.length ? job.payload.hashtags.join(" ") : "",
  ]
    .filter(Boolean)
    .join("\n\n")
    .trim();

  const res = await fetch("https://oauth.reddit.com/api/submit", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body: new URLSearchParams({
      api_type: "json",
      sr: subreddit,
      kind: "self",
      title: (job.payload.title ?? job.title).slice(0, 300),
      text: bodyCopy || job.title,
      resubmit: "true",
    }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    json?: { errors?: unknown[]; data?: { id?: string; url?: string } };
  };
  const errors = payload.json?.errors ?? [];
  if (!res.ok || errors.length > 0) {
    const message = `Reddit API submit failed (${res.status}): ${JSON.stringify(errors)}`;
    return isUnclearHttpAnswer(res.status) ? maybePublic(message) : { status: "failed", message };
  }
  return {
    status: "published",
    remoteId: payload.json?.data?.id,
    remoteUrl: payload.json?.data?.url,
    message: `Posted to r/${subreddit} via Reddit OAuth2.`,
  };
}

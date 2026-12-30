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

/** How long an answer may take before the platform counts as not reachable. */
export const API_TIMEOUT_MS = 20_000;
/** For the request that publishes, which may take longer. */
export const PUBLISH_TIMEOUT_MS = 60_000;

/** A fetch that never waits forever. A caller's own signal wins. */
export function timeLimited(fetchImpl: typeof fetch, ms = API_TIMEOUT_MS): typeof fetch {
  return (input, init) => fetchImpl(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) });
}

export type AccountLookup =
  | { state: "found"; label: string; names: string[]; userId?: string; username?: string }
  | { state: "invalid_token" }
  | { state: "unavailable"; detail: string };

/**
 * Whether an answer says that the sign-in no longer works. Anything else, such as a server error or a
 * rate limit, says nothing about it.
 */
export function isInvalidTokenAnswer(status: number, body: unknown): boolean {
  if (status === 401) return true;
  const error = (body as { error?: unknown } | null | undefined)?.error;
  // Meta answers 400 with code 190 for a token that has expired or was taken back.
  return error === "invalid_grant" || error === "invalid_token" || (error as { code?: unknown } | undefined)?.code === 190;
}

interface AccountAnswer {
  name?: string;
  username?: string;
  id?: string | number;
  user_id?: string | number;
  items?: Array<{ id?: string; snippet?: { title?: string; customUrl?: string } }>;
}

/** Which account a token belongs to. Never says "signed out" just because nobody answered. */
export async function lookupAccount(
  platform: SupportedOAuthPlatform,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AccountLookup> {
  const token = encodeURIComponent(accessToken);
  const bearer = { Authorization: `Bearer ${accessToken}` };
  const [url, init]: [string, RequestInit?] =
    platform === "youtube"
      ? ["https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: bearer }]
      : platform === "reddit"
        ? ["https://oauth.reddit.com/api/v1/me", { headers: { ...bearer, "User-Agent": USER_AGENT } }]
        : platform === "instagram"
          ? [`${INSTAGRAM_GRAPH_BASE}/me?fields=user_id,id,username,name&access_token=${token}`]
          : [`${THREADS_GRAPH_BASE}/me?fields=id,username,name&access_token=${token}`];
  try {
    const res = await timeLimited(fetchImpl)(url, init);
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null);
      return isInvalidTokenAnswer(res.status, body)
        ? { state: "invalid_token" }
        : { state: "unavailable", detail: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as AccountAnswer;
    const username = data.username?.trim().replace(/^@+/, "") || undefined;
    let label: string | undefined;
    let names: Array<string | undefined>;
    let userId: string | number | undefined;
    if (platform === "youtube") {
      const item = data.items?.[0];
      label = item?.snippet?.customUrl || item?.snippet?.title || undefined;
      names = [item?.snippet?.customUrl, item?.snippet?.title];
      userId = item?.id;
    } else if (platform === "reddit") {
      label = data.name ? `u/${data.name}` : undefined;
      names = [data.name];
    } else {
      label = username ? `@${username}` : data.name?.trim() || undefined;
      names = [username ?? data.name];
      userId = data.user_id ?? data.id;
    }
    if (!label) return { state: "unavailable", detail: "the answer named no account" };
    return {
      state: "found",
      label,
      names: names.filter((name): name is string => Boolean(name)),
      userId: userId === undefined || userId === null ? undefined : String(userId),
      username,
    };
  } catch (error) {
    return { state: "unavailable", detail: error instanceof Error ? error.message : String(error) };
  }
}

function accountName(value: string | undefined): string {
  return (value ?? "").trim().replace(/^(?:@|\/?u\/)+/i, "").toLowerCase();
}

/**
 * Connect saves "@<channel id>" for an account whose name it does not know yet, and "@account" stands for
 * a connection that was saved without a handle. Neither says which account it should be.
 */
function isMadeUpHandle(handle: string | undefined, channelId: string | undefined): boolean {
  const name = accountName(handle);
  return !name || name === "account" || (channelId !== undefined && name === channelId.toLowerCase());
}

/** Whether the signed-in account is the one the channel names. A channel without a handle names none. */
export function isExpectedAccount(
  account: { names: string[]; userId?: string },
  connection: { handle?: string; channelId?: string; metadata?: Record<string, unknown> } | undefined,
  expectedHandle = connection?.handle,
): boolean {
  // A pinned YouTube channel id settles it.
  const pinned = connection?.metadata?.youtubeChannelId;
  if (typeof pinned === "string" && pinned && account.userId) return pinned === account.userId;
  // Some accounts really are called like their channel. A sign-in has confirmed the name then.
  const confirmed = connection?.metadata?.confirmedHandle;
  const isConfirmed = typeof confirmed === "string" && accountName(confirmed) === accountName(expectedHandle);
  if (!isConfirmed && isMadeUpHandle(expectedHandle, connection?.channelId)) return true;
  const wanted = accountName(expectedHandle);
  return account.names.some(name => accountName(name) === wanted);
}

export function wrongAccountMessage(signedIn: string, expected: string): string {
  return `Signed in as ${signedIn}, but this channel expects ${expected}.`;
}

async function fetchProfile(platform: MetaOAuthPlatform, accessToken: string, fetchImpl: typeof fetch) {
  const account = await lookupAccount(platform, accessToken, fetchImpl);
  return account.state === "found"
    ? { userId: account.userId, username: account.username, accountLabel: account.label }
    : undefined;
}

export async function fetchInstagramAccountProfile(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ userId?: string; username?: string; accountLabel?: string } | undefined> {
  return fetchProfile("instagram", accessToken, fetchImpl);
}

export async function fetchThreadsAccountProfile(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ userId?: string; username?: string; accountLabel?: string } | undefined> {
  return fetchProfile("threads", accessToken, fetchImpl);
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
  let metaUserId: string | undefined;
  const request = timeLimited(fetchImpl);

  if (platform === "youtube") {
    const creds = getYouTubeCredentials();
    const res = await request("https://oauth2.googleapis.com/token", {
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
  } else if (platform === "reddit") {
    const creds = getRedditCredentials();
    const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64");
    const res = await request("https://www.reddit.com/api/v1/access_token", {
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
  } else if (platform === "instagram") {
    const creds = getInstagramCredentials();
    const cleanCode = code.replace(/#_$/, "");
    const res = await request("https://api.instagram.com/oauth/access_token", {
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
    const llRes = await request(exchangeUrl);
    if (llRes.ok) {
      const llJson = (await llRes.json()) as { access_token?: string; expires_in?: number };
      if (llJson.access_token) {
        accessToken = llJson.access_token;
        expiresIn = Number(llJson.expires_in ?? 60 * 24 * 3600);
      }
    }
  } else {
    const creds = getThreadsCredentials();
    const cleanCode = code.replace(/#_$/, "");
    const res = await request("https://graph.threads.net/oauth/access_token", {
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
    const llRes = await request(exchangeUrl);
    if (llRes.ok) {
      const llJson = (await llRes.json()) as { access_token?: string; expires_in?: number };
      if (llJson.access_token) {
        accessToken = llJson.access_token;
        expiresIn = Number(llJson.expires_in ?? 60 * 24 * 3600);
      }
    }
  }

  if (!accessToken) {
    throw new Error(`OAuth token missing from ${platform} response.`);
  }

  const account = await lookupAccount(platform, accessToken, fetchImpl);
  const accountLabel = account.state === "found" ? account.label : undefined;
  if (account.state === "found" && (platform === "instagram" || platform === "threads")) {
    metaUserId = account.userId ?? metaUserId;
  }
  const conn = channel.connections.find(c => c.platform === platform);
  if (conn && account.state === "found" && !isExpectedAccount(account, conn)) {
    const note = `${wrongAccountMessage(account.label, conn.handle)} Nothing was saved. If ${account.label} is right, change the channel's handle and connect again.`;
    store.saveSessionCheck({
      channelId: channel.id,
      platform,
      status: "wrong_account",
      expectedHandle: conn.handle,
      observedHandle: account.label,
      checkedAt: new Date().toISOString(),
      url: `oauth://${platform}`,
      note,
    });
    throw Object.assign(new Error(note), { statusCode: 409 });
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

  // The first sign-in says which account it is. From then on, only that one is accepted.
  const isTaken = channel.connections.some(
    other => other !== conn && other.platform === platform && accountName(other.handle) === accountName(accountLabel),
  );
  const learnsHandle = Boolean(accountLabel) && !isTaken && isMadeUpHandle(conn?.handle, channel.id);
  const expectedHandle = (learnsHandle ? accountLabel : conn?.handle) ?? accountLabel ?? (platform === "reddit" ? `u/${channel.id}` : `@${channel.id}`);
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
      ...(learnsHandle ? { handle: accountLabel } : {}),
      ...(platform === "instagram" || platform === "threads" ? { adapter: targetAdapter } : {}),
    });
  }

  if (platform === "instagram" && metaUserId) {
    store.setConnectionMetadata(channel.id, "instagram", { instagramUserId: metaUserId });
  } else if (platform === "threads" && metaUserId) {
    store.setConnectionMetadata(channel.id, "threads", { threadsUserId: metaUserId });
  }

  if (accountLabel && !isTaken) store.setConnectionMetadata(channel.id, platform, { confirmedHandle: accountLabel });
  store.setConnectionAuthMethod(channel.id, platform, "oauth");

  store.saveSessionCheck({
    channelId: channel.id,
    platform,
    status: account.state === "found" ? "signed_in" : account.state === "invalid_token" ? "logged_out" : "unknown",
    expectedHandle,
    observedHandle: accountLabel,
    checkedAt: new Date().toISOString(),
    url: `oauth://${platform}`,
    note:
      account.state === "found"
        ? `Verified via official ${platform} OAuth2 token.`
        : account.state === "invalid_token"
          ? `${platform} did not accept the new sign-in. Connect again.`
          : `The sign-in was saved, but ${platform} did not say which account it is.`,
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
      const res = await timeLimited(fetchImpl)(refreshUrl);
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
  const answer = (status: SessionCheckResult["status"], note: string, observedHandle?: string): SessionCheckResult => ({
    channelId,
    platform,
    status,
    expectedHandle,
    observedHandle,
    checkedAt,
    url: `oauth://${platform}`,
    note,
  });
  const signedOut = () => answer("logged_out", `${platform} OAuth token expired or revoked; click Connect to re-authorize.`);
  const record = store.getOAuthToken(channelId, platform);
  if (!record) return answer("logged_out", `No ${platform} OAuth token stored.`);

  let accessToken = record.accessToken;
  /** Set when a needed renewal did not go through: was it refused, or did nobody answer? */
  let renewal: "refused" | "unanswered" | undefined;

  if (platform === "instagram" || platform === "threads") {
    const fresh = await ensureFreshMetaToken(store, channelId, platform, fetchImpl);
    accessToken = fresh?.accessToken ?? accessToken;
  } else if (record.refreshToken && record.expiresAt && Date.parse(record.expiresAt) <= Date.now() + 60_000) {
    const creds = platform === "youtube" ? getYouTubeCredentials() : getRedditCredentials();
    if (creds.configured) {
      const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: record.refreshToken });
      const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
      if (platform === "youtube") {
        form.set("client_id", creds.clientId);
        form.set("client_secret", creds.clientSecret);
      } else {
        headers.Authorization = `Basic ${Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString("base64")}`;
        headers["User-Agent"] = USER_AGENT;
      }
      try {
        const res = await timeLimited(fetchImpl)(
          platform === "youtube" ? "https://oauth2.googleapis.com/token" : "https://www.reddit.com/api/v1/access_token",
          { method: "POST", headers, body: form },
        );
        const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
        if (res.ok && json?.access_token) {
          accessToken = json.access_token;
          store.saveOAuthToken({
            channelId,
            platform,
            accessToken,
            expiresAt: new Date(Date.now() + Math.max(60, Number(json.expires_in ?? 3600) - 60) * 1000).toISOString(),
          });
        } else {
          renewal = isInvalidTokenAnswer(res.status, json) ? "refused" : "unanswered";
        }
      } catch {
        renewal = "unanswered";
      }
    }
  }

  if (renewal === "refused") return signedOut();
  if (renewal === "unanswered") {
    return answer("unknown", `The ${platform} sign-in could not be renewed right now. It is kept as it is.`);
  }

  const account = await lookupAccount(platform, accessToken, fetchImpl);
  if (account.state === "invalid_token") return signedOut();
  if (account.state === "unavailable") {
    return answer("unknown", `${platform} did not answer (${account.detail}). The sign-in is kept as it is.`);
  }
  const conn = store.getChannel(channelId)?.connections.find(c => c.platform === platform);
  if (!isExpectedAccount(account, conn, expectedHandle)) {
    return answer("wrong_account", wrongAccountMessage(account.label, expectedHandle), account.label);
  }
  return answer("signed_in", `Verified via official ${platform} OAuth2 token.`, account.label);
}

export async function submitRedditPostViaOAuth(
  store: VesperaStore,
  job: PublishJob,
  channel: ChannelConfig,
  dryRun = false,
): Promise<ExecutionResult> {
  const conn = channel.connections.find(c => c.platform === "reddit");
  const check = await verifyOAuthSession(store, channel.id, "reddit", conn?.handle ?? job.handle);
  if (check.status === "wrong_account") {
    return {
      status: "needs_human_action",
      wrongAccount: true,
      observedHandle: check.observedHandle,
      message: `${check.note} Nothing was published.`,
    };
  }
  if (check.status === "unknown") {
    // "Timed out" lets the automatic retry take it up again.
    return { status: "failed", message: "Timed out: Reddit did not answer. Nothing was published." };
  }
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
    signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    json?: { errors?: unknown[]; data?: { id?: string; url?: string } };
  };
  const errors = payload.json?.errors ?? [];
  if (!res.ok || errors.length > 0) {
    const message = `Reddit API submit failed (${res.status}): ${JSON.stringify(errors)}`;
    return isUnclearHttpAnswer(res.status) ? maybePublic(message) : { status: "failed", message };
  }
  if (!payload.json?.data?.id && !payload.json?.data?.url) {
    return maybePublic("Reddit answered without a link to the post.");
  }
  return {
    status: "published",
    remoteId: payload.json?.data?.id,
    remoteUrl: payload.json?.data?.url,
    message: `Posted to r/${subreddit} via Reddit OAuth2.`,
  };
}

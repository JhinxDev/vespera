import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { countPosts, HOLD_AFTER_OFFLINE_MINUTES, wasOffTooLong } from "./held-posts.js";
import { getBuiltinPlatform, mergePlatformRegistry } from "./platforms/registry.js";
import {
  isOut,
  isStopped,
  maybePublic,
  MAYBE_PUBLIC_MESSAGE,
  mayBePublic,
  messageAfterChange,
  saysMaybePublic,
  STOPPED_HERE_MESSAGE,
} from "./publish-once.js";
import type {
  AccountCheck,
  AdapterKind,
  AiProviderKind,
  AiReplySettings,
  ApiKeyRecord,
  AuthMethod,
  AutomationPlug,
  AutomationSettings,
  BenchmarkVideoSample,
  ChannelAnalyticsSnapshot,
  ChannelBenchmark,
  ChannelCadenceMode,
  ChannelComment,
  ChannelConfig,
  ChannelConnection,
  ChannelLearning,
  ChannelPlaybook,
  ChannelsFileDocument,
  CommentChannelCounts,
  CommentInboxSummary,
  CommentReplyItem,
  ExistingReceipt,
  FollowUpComment,
  GroupConfig,
  JobStatus,
  LearningCategory,
  LearningConfidence,
  LearningStatus,
  MaintenanceStep,
  OfflineBreak,
  PlatformDefinition,
  PostingSet,
  PublishAttempt,
  PublishJob,
  PublishJobPayload,
  PublishingManifest,
  RssFeedRecord,
  SessionCheckResult,
  SignatureRecord,
  VideoAnalyticsMetric,
  WebhookDelivery,
  WebhookSubscription,
} from "./types.js";

const MAINTENANCE_ERROR_KEYS: Record<MaintenanceStep, string> = {
  rss: "rss_auto_sync_last_error",
  watchdog: "session_watchdog_last_error",
  analytics: "analytics_auto_sync_last_error",
  comments: "comments_auto_sync_last_error",
};

const TERMINAL_DONE_STATUSES = new Set<JobStatus>(["scheduled", "published"]);

const BUSY_TIMEOUT_MS = 5000;

/** For a job `j`: whether its account, the first connection of its platform, is switched on. */
const ACCOUNT_IS_ON = `COALESCE((
  SELECT c.enabled FROM channel_connections c
  WHERE c.channel_id = j.channel_id AND c.platform = j.platform
  ORDER BY c.platform, c.handle LIMIT 1
), 0) <> 0`;

/** Errors of a failed post that a new sign-in can solve. */
const BROKEN_SESSION = /oops,\s*something went wrong|unexpected problems|sign-in|logged out|locator\('#textbox'\)/i;

/** The id that a channel gets for what someone typed. */
export const cleanChannelId = (id: string): string => id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");

/** Until the channel has answered or someone marks it as done. Reading a comment changes nothing here. */
const NEEDS_REPLY = "replied_by_owner = 0 AND is_handled = 0";

export interface CommentFilters {
  channelId?: string;
  platform?: string;
  state?: "needs_reply" | "unread" | "replied" | "handled" | "dismissed" | "all";
  unreadOnly?: boolean;
  needsReplyOnly?: boolean;
  handledOnly?: boolean;
  dismissedOnly?: boolean;
  includeDismissed?: boolean;
  limit?: number;
  offset?: number;
}

/** Fields where an empty value means that someone cleared them. */
const CLEARABLE = ["category", "videoLanguage", "subreddit", "thumbnailPath", "captionsPath"] as const;

/** Publishing needs a list. Scripts sometimes send "#one #two". */
export function hashtagList(tags: unknown): string[] | undefined {
  if (Array.isArray(tags)) return tags.map(String);
  return typeof tags === "string" ? tags.split(/[\s,]+/).filter(Boolean) : undefined;
}

function mergePayload(current: PublishJobPayload, patch: PublishJobPayload): PublishJobPayload {
  const merged = { ...current, ...patch };
  if (typeof merged.hashtags === "string") merged.hashtags = hashtagList(merged.hashtags);
  for (const key of CLEARABLE) {
    if (patch[key] === "" || patch[key] === null) delete merged[key];
  }
  return merged;
}

export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

export function hashSecret(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function maskApiKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 10) return "****";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export interface ResolvedAiConfig {
  provider: AiProviderKind;
  model: string;
  baseUrl: string;
  customInstructions: string;
  apiKey: string;
  keySource: "settings" | "env" | "none";
}

export interface UpsertChannelInput {
  id: string;
  name: string;
  groupId?: string;
  timezone?: string;
  defaultPostTime?: string;
  cadenceMode?: ChannelCadenceMode;
  profileDir?: string;
}

export interface UpsertConnectionInput {
  id?: string;
  channelId: string;
  platform: string;
  handle: string;
  enabled?: boolean;
  adapter?: AdapterKind;
  customLoginUrl?: string;
  customComposeUrl?: string;
  customAnalyticsUrl?: string;
  webhookUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface EnqueueJobInput {
  idempotencyKey?: string;
  channelId: string;
  videoId?: string;
  currentVersionId?: string;
  episode?: string;
  title: string;
  platform: string;
  handle?: string;
  adapter?: AdapterKind;
  targetDate: string;
  publishAt: string;
  publishNowIfPastSlot?: boolean;
  videoPath?: string;
  videoSha256?: string;
  videoBytes?: number;
  coverPath?: string;
  coverSha256?: string;
  status?: JobStatus;
  payload?: PublishJobPayload;
}

export class VesperaStore {
  readonly db: DatabaseSync;

  constructor(
    dbPath: string,
    private readonly profilesDir: string,
  ) {
    this.db = new DatabaseSync(dbPath);
    // The server writes every minute, so the CLI has to wait for a moment instead of failing.
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private inTransaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = run();
      this.db.exec("COMMIT;");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  private migrate(): void {
    const isNewDatabase = !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS platform_definitions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        short_code TEXT NOT NULL,
        category TEXT NOT NULL,
        accent_hex TEXT NOT NULL,
        login_url TEXT NOT NULL,
        compose_url TEXT NOT NULL,
        analytics_url TEXT,
        featured_order INTEGER,
        supports_video INTEGER NOT NULL DEFAULT 1,
        supports_scheduling INTEGER NOT NULL DEFAULT 0,
        supports_subreddit INTEGER NOT NULL DEFAULT 0,
        supports_custom_thumbnail INTEGER NOT NULL DEFAULT 0,
        supports_first_comment INTEGER NOT NULL DEFAULT 0,
        auth_modes_json TEXT NOT NULL,
        notes TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        group_id TEXT,
        timezone TEXT NOT NULL,
        default_post_time TEXT NOT NULL,
        cadence_mode TEXT NOT NULL DEFAULT 'scheduled',
        profile_dir TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channel_connections (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        handle TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        adapter TEXT NOT NULL DEFAULT 'edge_studio',
        custom_login_url TEXT,
        custom_compose_url TEXT,
        custom_analytics_url TEXT,
        webhook_url TEXT,
        session_status TEXT NOT NULL DEFAULT 'unconnected',
        observed_handle TEXT,
        last_checked_at TEXT,
        evidence_file TEXT,
        session_note TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(channel_id, platform, handle),
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        current_version_id TEXT NOT NULL,
        episode TEXT NOT NULL,
        title TEXT NOT NULL,
        platform TEXT NOT NULL,
        handle TEXT NOT NULL,
        adapter TEXT NOT NULL,
        target_date TEXT NOT NULL,
        publish_at TEXT NOT NULL,
        publish_now_if_past_slot INTEGER NOT NULL DEFAULT 1,
        video_path TEXT NOT NULL,
        video_sha256 TEXT NOT NULL,
        video_bytes INTEGER NOT NULL DEFAULT 0,
        cover_path TEXT,
        cover_sha256 TEXT,
        status TEXT NOT NULL,
        remote_id TEXT,
        remote_url TEXT,
        last_error TEXT,
        evidence_paths_json TEXT NOT NULL DEFAULT '[]',
        attempts_count INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        executed_at TEXT,
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        adapter TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        outcome TEXT NOT NULL,
        remote_id TEXT,
        remote_url TEXT,
        screenshot_file TEXT,
        message TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS follow_up_comments (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        comment_text TEXT NOT NULL,
        due_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        posted_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS posting_sets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        timezone TEXT NOT NULL,
        slots_json TEXT NOT NULL,
        platforms_json TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS signatures (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        channel_id TEXT,
        platform TEXT,
        body TEXT NOT NULL,
        auto_append INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS automation_plugs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        scope TEXT NOT NULL,
        channel_id TEXT,
        trigger_type TEXT NOT NULL,
        action_type TEXT NOT NULL,
        config_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        runs_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rss_feeds (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        feed_url TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        platforms_json TEXT NOT NULL,
        auto_publish INTEGER NOT NULL DEFAULT 0,
        default_time TEXT NOT NULL DEFAULT '10:00',
        last_checked_at TEXT,
        last_guid TEXT,
        last_error TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        target_url TEXT NOT NULL,
        secret TEXT NOT NULL,
        events_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_status INTEGER,
        last_delivered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        event TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        response_status INTEGER,
        response_body TEXT,
        delivered_at TEXT NOT NULL,
        FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );

      CREATE TABLE IF NOT EXISTS analytics_channel_snapshots (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        followers INTEGER,
        total_views INTEGER,
        total_likes INTEGER,
        total_videos INTEGER,
        note TEXT,
        raw_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS analytics_video_metrics (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        remote_id TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT,
        published_at TEXT,
        views INTEGER NOT NULL DEFAULT 0,
        likes INTEGER NOT NULL DEFAULT 0,
        comments INTEGER NOT NULL DEFAULT 0,
        shares INTEGER NOT NULL DEFAULT 0,
        saves INTEGER NOT NULL DEFAULT 0,
        avg_watch_seconds REAL,
        retention_pct REAL,
        engagement_rate REAL NOT NULL DEFAULT 0,
        captured_at TEXT NOT NULL,
        UNIQUE(channel_id, platform, remote_id)
      );

      CREATE TABLE IF NOT EXISTS oauth_tokens (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        account_label TEXT,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        scope TEXT,
        expires_at TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE(channel_id, platform),
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS channel_playbooks (
        channel_id TEXT PRIMARY KEY,
        target_duration_sec TEXT NOT NULL DEFAULT '',
        hook_formula TEXT NOT NULL DEFAULT '',
        winning_lanes_json TEXT NOT NULL DEFAULT '[]',
        avoid_patterns_json TEXT NOT NULL DEFAULT '[]',
        visual_rules_json TEXT NOT NULL DEFAULT '[]',
        packaging_notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS channel_learnings (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        title TEXT NOT NULL,
        insight TEXT NOT NULL,
        evidence TEXT NOT NULL DEFAULT '',
        action_rule TEXT NOT NULL DEFAULT '',
        confidence TEXT NOT NULL DEFAULT 'medium',
        source_period TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS channel_benchmarks (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'youtube',
        handle TEXT NOT NULL,
        display_name TEXT NOT NULL,
        channel_url TEXT NOT NULL,
        niche_note TEXT NOT NULL DEFAULT '',
        subscribers INTEGER,
        total_views INTEGER,
        total_videos INTEGER,
        avg_recent_views INTEGER,
        top_videos_json TEXT NOT NULL DEFAULT '[]',
        takeaways_json TEXT NOT NULL DEFAULT '[]',
        last_synced_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(channel_id, platform, handle),
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_channel_date ON jobs(channel_id, target_date);
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, publish_at);
      CREATE INDEX IF NOT EXISTS idx_attempts_job ON attempts(job_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_metrics_channel_views ON analytics_video_metrics(channel_id, views DESC);
      CREATE INDEX IF NOT EXISTS idx_channel_learnings_channel ON channel_learnings(channel_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_channel_benchmarks_channel ON channel_benchmarks(channel_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_attempts_started ON attempts(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_snapshots_latest ON analytics_channel_snapshots(channel_id, platform, captured_at);
      CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);

      CREATE TABLE IF NOT EXISTS channel_comments (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        remote_comment_id TEXT NOT NULL,
        video_remote_id TEXT NOT NULL DEFAULT '',
        video_title TEXT NOT NULL DEFAULT '',
        video_url TEXT NOT NULL DEFAULT '',
        comment_url TEXT NOT NULL DEFAULT '',
        author_name TEXT NOT NULL,
        author_handle TEXT NOT NULL DEFAULT '',
        author_avatar_url TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        published_label TEXT NOT NULL DEFAULT '',
        published_at TEXT,
        like_count INTEGER NOT NULL DEFAULT 0,
        reply_count INTEGER NOT NULL DEFAULT 0,
        liked_by_owner INTEGER NOT NULL DEFAULT 0,
        hearted_by_owner INTEGER NOT NULL DEFAULT 0,
        replied_by_owner INTEGER NOT NULL DEFAULT 0,
        owner_reply_text TEXT NOT NULL DEFAULT '',
        owner_replied_at TEXT,
        is_read INTEGER NOT NULL DEFAULT 0,
        is_dismissed INTEGER NOT NULL DEFAULT 0,
        is_handled INTEGER NOT NULL DEFAULT 0,
        replies_json TEXT NOT NULL DEFAULT '[]',
        first_seen_at TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        UNIQUE(channel_id, platform, remote_comment_id),
        FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_channel_comments_inbox ON channel_comments(is_dismissed, is_read, last_synced_at DESC);
      CREATE INDEX IF NOT EXISTS idx_channel_comments_channel ON channel_comments(channel_id, platform, last_synced_at DESC);
    `);

    const channelColumns = this.db.prepare("PRAGMA table_info(channels)").all() as Array<{ name?: string }>;
    if (!channelColumns.some(col => col.name === "cadence_mode")) {
      this.db.exec("ALTER TABLE channels ADD COLUMN cadence_mode TEXT NOT NULL DEFAULT 'scheduled';");
    }

    const jobColumns = this.db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name?: string }>;
    if (!jobColumns.some(col => col.name === "next_retry_at")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN next_retry_at TEXT;");
    }
    if (!jobColumns.some(col => col.name === "held_at")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN held_at TEXT;");
      // A webhook keeps a fixed list of events. One that reports posts that need someone should also
      // report this new kind.
      for (const hook of this.listWebhooks()) {
        if (hook.events.includes("job.needs_human_action") && !hook.events.includes("job.held")) {
          this.upsertWebhook({ ...hook, events: [...hook.events, "job.held"] });
        }
      }
    }
    if (!jobColumns.some(col => col.name === "confirmed_at")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN confirmed_at TEXT;");
    }
    if (!jobColumns.some(col => col.name === "uploading_since")) {
      this.inTransaction(() => {
        this.db.exec("ALTER TABLE jobs ADD COLUMN uploading_since TEXT;");
        this.markUnclearJobs();
      });
    }
    // Up to 1.13.0, these two messages meant the same. Not only once, because someone can go back to such
    // a version for a while.
    for (const start of ["Check on the platform whether this post is public", "Server restarted while job was running"]) {
      this.db
        .prepare(`
          UPDATE jobs SET last_error = ? || char(10) || last_error
          WHERE last_error LIKE ? AND status IN ('failed', 'needs_login', 'needs_human_action', 'cancelled', 'draft')
        `)
        .run(MAYBE_PUBLIC_MESSAGE, `${start}%`);
    }

    const feedColumns = this.db.prepare("PRAGMA table_info(rss_feeds)").all() as Array<{ name?: string }>;
    if (!feedColumns.some(col => col.name === "hold_next_items")) {
      this.db.exec("ALTER TABLE rss_feeds ADD COLUMN hold_next_items INTEGER NOT NULL DEFAULT 0;");
    }

    const metricColumns = this.db.prepare("PRAGMA table_info(analytics_video_metrics)").all() as Array<{ name?: string }>;
    if (!metricColumns.some(col => col.name === "viewed_vs_swiped_pct")) {
      this.db.exec("ALTER TABLE analytics_video_metrics ADD COLUMN viewed_vs_swiped_pct REAL;");
    }

    const commentColumns = this.db.prepare("PRAGMA table_info(channel_comments)").all() as Array<{ name?: string }>;
    if (!commentColumns.some(col => col.name === "is_handled")) {
      this.db.exec("ALTER TABLE channel_comments ADD COLUMN is_handled INTEGER NOT NULL DEFAULT 0;");
    }
    if (!commentColumns.some(col => col.name === "replies_json")) {
      this.db.exec("ALTER TABLE channel_comments ADD COLUMN replies_json TEXT NOT NULL DEFAULT '[]';");
    }

    this.markSelfAuthoredCommentsHandled();

    if (this.getSetting("migration_clear_explore_share_pct_v192") !== "1") {
      this.db
        .prepare("UPDATE analytics_video_metrics SET viewed_vs_swiped_pct = NULL WHERE platform = 'youtube'")
        .run();
      this.setSetting("migration_clear_explore_share_pct_v192", "1");
    }

    // A new database cannot have missed anything. An older one without this value might have.
    if (isNewDatabase) this.setSetting("last_alive_at", new Date().toISOString());
  }

  // ---------------- Platforms ----------------

  listCustomPlatforms(): PlatformDefinition[] {
    const rows = this.db.prepare("SELECT * FROM platform_definitions ORDER BY name ASC").all() as Record<string, unknown>[];
    return rows.map(row => ({
      id: String(row.id),
      name: String(row.name),
      shortCode: String(row.short_code),
      category: String(row.category) as PlatformDefinition["category"],
      accentHex: String(row.accent_hex),
      loginUrl: String(row.login_url),
      composeUrl: String(row.compose_url),
      analyticsUrl: row.analytics_url ? String(row.analytics_url) : undefined,
      featuredOrder: typeof row.featured_order === "number" ? row.featured_order : undefined,
      supportsVideo: Boolean(row.supports_video),
      supportsScheduling: Boolean(row.supports_scheduling),
      supportsSubreddit: Boolean(row.supports_subreddit),
      supportsCustomThumbnail: Boolean(row.supports_custom_thumbnail),
      supportsFirstComment: Boolean(row.supports_first_comment),
      authModes: safeJsonParse<AdapterKind[]>(String(row.auth_modes_json ?? "[]"), ["edge_studio"]),
      builtIn: false,
      notes: row.notes ? String(row.notes) : undefined,
      createdAt: String(row.created_at),
    }));
  }

  listAllPlatforms(): PlatformDefinition[] {
    return mergePlatformRegistry(this.listCustomPlatforms());
  }

  getPlatformDefinition(id: string): PlatformDefinition | undefined {
    const cleanId = id.trim().toLowerCase();
    const custom = this.listCustomPlatforms().find(p => p.id === cleanId);
    return custom ?? getBuiltinPlatform(cleanId);
  }

  upsertCustomPlatform(input: {
    id: string;
    name: string;
    shortCode?: string;
    accentHex?: string;
    loginUrl: string;
    composeUrl?: string;
    analyticsUrl?: string;
    supportsVideo?: boolean;
    supportsScheduling?: boolean;
    supportsSubreddit?: boolean;
    supportsCustomThumbnail?: boolean;
    supportsFirstComment?: boolean;
    authModes?: AdapterKind[];
    notes?: string;
  }): PlatformDefinition {
    const cleanId = input.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    if (!cleanId) throw new Error("Platform id must contain alphanumeric characters.");
    const existing = this.getPlatformDefinition(cleanId);
    const now = new Date().toISOString();
    const def: PlatformDefinition = {
      id: cleanId,
      name: input.name.trim(),
      shortCode: (input.shortCode?.trim() || input.name.trim().slice(0, 2)).toUpperCase(),
      category: "custom",
      accentHex: input.accentHex?.trim() || "#6366F1",
      loginUrl: input.loginUrl.trim(),
      composeUrl: (input.composeUrl ?? input.loginUrl).trim(),
      analyticsUrl: input.analyticsUrl?.trim() || undefined,
      featuredOrder: existing?.featuredOrder ?? 50,
      supportsVideo: input.supportsVideo ?? true,
      supportsScheduling: input.supportsScheduling ?? false,
      supportsSubreddit: input.supportsSubreddit ?? false,
      supportsCustomThumbnail: input.supportsCustomThumbnail ?? false,
      supportsFirstComment: input.supportsFirstComment ?? false,
      authModes: input.authModes?.length ? input.authModes : ["edge_studio", "custom_web", "webhook"],
      builtIn: false,
      notes: input.notes?.trim() || undefined,
      createdAt: existing?.createdAt ?? now,
    };

    this.db.prepare(`
      INSERT INTO platform_definitions (
        id, name, short_code, category, accent_hex, login_url, compose_url, analytics_url,
        featured_order, supports_video, supports_scheduling, supports_subreddit,
        supports_custom_thumbnail, supports_first_comment, auth_modes_json, notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        short_code = excluded.short_code,
        category = excluded.category,
        accent_hex = excluded.accent_hex,
        login_url = excluded.login_url,
        compose_url = excluded.compose_url,
        analytics_url = excluded.analytics_url,
        featured_order = excluded.featured_order,
        supports_video = excluded.supports_video,
        supports_scheduling = excluded.supports_scheduling,
        supports_subreddit = excluded.supports_subreddit,
        supports_custom_thumbnail = excluded.supports_custom_thumbnail,
        supports_first_comment = excluded.supports_first_comment,
        auth_modes_json = excluded.auth_modes_json,
        notes = excluded.notes
    `).run(
      def.id,
      def.name,
      def.shortCode,
      def.category,
      def.accentHex,
      def.loginUrl,
      def.composeUrl,
      def.analyticsUrl ?? null,
      def.featuredOrder ?? null,
      def.supportsVideo ? 1 : 0,
      def.supportsScheduling ? 1 : 0,
      def.supportsSubreddit ? 1 : 0,
      def.supportsCustomThumbnail ? 1 : 0,
      def.supportsFirstComment ? 1 : 0,
      JSON.stringify(def.authModes),
      def.notes ?? null,
      def.createdAt,
    );
    return def;
  }

  deleteCustomPlatform(id: string): boolean {
    const res = this.db.prepare("DELETE FROM platform_definitions WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  // ---------------- Groups ----------------

  listGroups(): GroupConfig[] {
    const rows = this.db.prepare("SELECT * FROM groups ORDER BY name ASC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      color: String(r.color),
      createdAt: String(r.created_at),
    }));
  }

  upsertGroup(input: { id: string; name: string; color?: string }): GroupConfig {
    const cleanId = input.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    const now = new Date().toISOString();
    const color = input.color?.trim() || "#6366F1";
    this.db.prepare(`
      INSERT INTO groups (id, name, color, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, color = excluded.color
    `).run(cleanId, input.name.trim(), color, now);
    return { id: cleanId, name: input.name.trim(), color, createdAt: now };
  }

  deleteGroup(id: string): boolean {
    this.db.prepare("UPDATE channels SET group_id = NULL WHERE group_id = ?").run(id);
    const res = this.db.prepare("DELETE FROM groups WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  // ---------------- Channels & Connections ----------------

  private mapConnection(row: Record<string, unknown>): ChannelConnection {
    const metadata = safeJsonParse<Record<string, unknown>>(String(row.metadata_json ?? "{}"), {});
    const rawAuthMethod = typeof metadata.authMethod === "string" ? metadata.authMethod : undefined;
    const authMethod: AuthMethod | undefined =
      rawAuthMethod === "live_browser" || rawAuthMethod === "oauth" || rawAuthMethod === "cookie_sync" || rawAuthMethod === "unknown"
        ? rawAuthMethod
        : undefined;
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      platform: String(row.platform),
      handle: String(row.handle),
      enabled: Boolean(row.enabled),
      adapter: String(row.adapter) as AdapterKind,
      customLoginUrl: row.custom_login_url ? String(row.custom_login_url) : undefined,
      customComposeUrl: row.custom_compose_url ? String(row.custom_compose_url) : undefined,
      customAnalyticsUrl: row.custom_analytics_url ? String(row.custom_analytics_url) : undefined,
      webhookUrl: row.webhook_url ? String(row.webhook_url) : undefined,
      sessionStatus: String(row.session_status) as ChannelConnection["sessionStatus"],
      authMethod,
      observedHandle: row.observed_handle ? String(row.observed_handle) : undefined,
      lastCheckedAt: row.last_checked_at ? String(row.last_checked_at) : undefined,
      evidenceFile: row.evidence_file ? String(row.evidence_file) : undefined,
      sessionNote: row.session_note ? String(row.session_note) : undefined,
      metadata,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listChannels(): ChannelConfig[] {
    const channelRows = this.db.prepare("SELECT * FROM channels ORDER BY name ASC").all() as Record<string, unknown>[];
    const connRows = this.db
      .prepare("SELECT * FROM channel_connections ORDER BY platform ASC, handle ASC")
      .all() as Record<string, unknown>[];
    const connByChannel = new Map<string, ChannelConnection[]>();
    for (const row of connRows) {
      const mapped = this.mapConnection(row);
      const list = connByChannel.get(mapped.channelId) ?? [];
      list.push(mapped);
      connByChannel.set(mapped.channelId, list);
    }

    return channelRows.map(row => this.mapChannel(row, connByChannel.get(String(row.id)) ?? []));
  }

  private mapChannel(row: Record<string, unknown>, connections: ChannelConnection[]): ChannelConfig {
    return {
      id: String(row.id),
      name: String(row.name),
      groupId: row.group_id ? String(row.group_id) : undefined,
      timezone: String(row.timezone),
      defaultPostTime: String(row.default_post_time),
      cadenceMode: String(row.cadence_mode ?? "scheduled") === "ad_hoc" ? "ad_hoc" : "scheduled",
      profileDir: String(row.profile_dir),
      connections,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getChannel(id: string): ChannelConfig | undefined {
    const row = this.db.prepare("SELECT * FROM channels WHERE id = ?").get(String(id)) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const connRows = this.db
      .prepare("SELECT * FROM channel_connections WHERE channel_id = ? ORDER BY platform ASC, handle ASC")
      .all(String(id)) as Record<string, unknown>[];
    return this.mapChannel(row, connRows.map(conn => this.mapConnection(conn)));
  }

  getConnection(channelId: string, platformOrConnId: string): ChannelConnection | undefined {
    const channel = this.getChannel(channelId);
    if (!channel) return undefined;
    return channel.connections.find(c => c.id === platformOrConnId || c.platform === platformOrConnId);
  }

  upsertChannel(input: UpsertChannelInput): ChannelConfig {
    const cleanId = cleanChannelId(input.id);
    if (!cleanId) throw new Error("Channel id must contain alphanumeric characters.");
    const existing = this.getChannel(cleanId);
    const now = new Date().toISOString();
    const profileDir = input.profileDir?.trim() || existing?.profileDir || join(this.profilesDir, cleanId);
    const cadenceMode: ChannelCadenceMode =
      input.cadenceMode === "ad_hoc" || input.cadenceMode === "scheduled"
        ? input.cadenceMode
        : existing?.cadenceMode ?? "scheduled";

    this.db.prepare(`
      INSERT INTO channels (id, name, group_id, timezone, default_post_time, cadence_mode, profile_dir, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        group_id = excluded.group_id,
        timezone = excluded.timezone,
        default_post_time = excluded.default_post_time,
        cadence_mode = excluded.cadence_mode,
        profile_dir = excluded.profile_dir,
        updated_at = excluded.updated_at
    `).run(
      cleanId,
      input.name.trim(),
      input.groupId ?? existing?.groupId ?? null,
      input.timezone ?? existing?.timezone ?? "America/New_York",
      input.defaultPostTime ?? existing?.defaultPostTime ?? "10:00",
      cadenceMode,
      profileDir,
      existing?.createdAt ?? now,
      now,
    );

    return this.getChannel(cleanId)!;
  }

  updateChannelFields(
    id: string,
    patch: Partial<{
      name: string;
      groupId: string | null;
      timezone: string;
      defaultPostTime: string;
      cadenceMode: ChannelCadenceMode;
    }>,
  ): ChannelConfig | undefined {
    const existing = this.getChannel(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    const nextCadence: ChannelCadenceMode =
      patch.cadenceMode === "ad_hoc" || patch.cadenceMode === "scheduled"
        ? patch.cadenceMode
        : existing.cadenceMode;
    this.db
      .prepare(`
        UPDATE channels SET
          name = ?,
          group_id = ?,
          timezone = ?,
          default_post_time = ?,
          cadence_mode = ?,
          updated_at = ?
        WHERE id = ?
      `)
      .run(
        patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
        patch.groupId === undefined ? existing.groupId ?? null : patch.groupId,
        patch.timezone !== undefined ? patch.timezone.trim() || existing.timezone : existing.timezone,
        patch.defaultPostTime !== undefined ? patch.defaultPostTime.trim() || existing.defaultPostTime : existing.defaultPostTime,
        nextCadence,
        now,
        existing.id,
      );
    return this.getChannel(existing.id);
  }

  /** Deletes the posts of the channel as well, so it waits for their uploads like `deleteJob`. */
  deleteChannel(id: string): boolean {
    const res = this.db
      .prepare(`
        DELETE FROM channels
        WHERE id = ? AND NOT EXISTS (SELECT 1 FROM jobs WHERE channel_id = channels.id AND uploading_since IS NOT NULL)
      `)
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  upsertConnection(input: UpsertConnectionInput): ChannelConnection {
    if (!this.getChannel(input.channelId)) throw new Error(`Unknown channel '${input.channelId}'`);
    const platform = input.platform.trim().toLowerCase();
    return this.holdingOverdue(input.channelId, platform, () => this.saveConnection(input, platform));
  }

  private saveConnection(input: UpsertConnectionInput, platform: string): ChannelConnection {
    const handle = input.handle.trim() || "@account";
    const now = new Date().toISOString();

    const existing = this.db
      .prepare("SELECT * FROM channel_connections WHERE id = ? OR (channel_id = ? AND platform = ? AND handle = ?)")
      .get(input.id ?? "", input.channelId, platform, handle) as Record<string, unknown> | undefined;

    const id = existing ? String(existing.id) : input.id ?? `${input.channelId}:${platform}:${randomUUID().slice(0, 8)}`;
    const enabled = input.enabled ?? (existing ? Boolean(existing.enabled) : true);
    const adapter = input.adapter ?? (existing ? (String(existing.adapter) as AdapterKind) : "edge_studio");

    this.db.prepare(`
      INSERT INTO channel_connections (
        id, channel_id, platform, handle, enabled, adapter,
        custom_login_url, custom_compose_url, custom_analytics_url, webhook_url,
        session_status, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        handle = excluded.handle,
        enabled = excluded.enabled,
        adapter = excluded.adapter,
        custom_login_url = excluded.custom_login_url,
        custom_compose_url = excluded.custom_compose_url,
        custom_analytics_url = excluded.custom_analytics_url,
        webhook_url = excluded.webhook_url,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.channelId,
      platform,
      handle,
      enabled ? 1 : 0,
      adapter,
      input.customLoginUrl ?? (existing?.custom_login_url ? String(existing.custom_login_url) : null),
      input.customComposeUrl ?? (existing?.custom_compose_url ? String(existing.custom_compose_url) : null),
      input.customAnalyticsUrl ?? (existing?.custom_analytics_url ? String(existing.custom_analytics_url) : null),
      input.webhookUrl ?? (existing?.webhook_url ? String(existing.webhook_url) : null),
      existing ? String(existing.session_status) : "unconnected",
      JSON.stringify(input.metadata ?? (existing ? safeJsonParse(String(existing.metadata_json), {}) : {})),
      existing ? String(existing.created_at) : now,
      now,
    );

    const saved = this.db.prepare("SELECT * FROM channel_connections WHERE id = ?").get(id) as Record<string, unknown>;
    return this.mapConnection(saved);
  }

  updateConnectionFields(
    channelId: string,
    connId: string,
    patch: Partial<{
      handle: string;
      enabled: boolean;
      adapter: AdapterKind;
      customLoginUrl: string | null;
      customComposeUrl: string | null;
      customAnalyticsUrl: string | null;
      webhookUrl: string | null;
    }>,
  ): ChannelConnection | undefined {
    const channel = this.getChannel(channelId);
    if (!channel) return undefined;
    const conn = channel.connections.find(c => c.id === connId || c.platform === connId);
    if (!conn) return undefined;
    return this.holdingOverdue(channelId, conn.platform, () => this.saveConnectionFields(conn, patch));
  }

  private saveConnectionFields(
    conn: ChannelConnection,
    patch: Parameters<VesperaStore["updateConnectionFields"]>[2],
  ): ChannelConnection {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE channel_connections SET
        handle = ?,
        enabled = ?,
        adapter = ?,
        custom_login_url = ?,
        custom_compose_url = ?,
        custom_analytics_url = ?,
        webhook_url = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      patch.handle ?? conn.handle,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : conn.enabled ? 1 : 0,
      patch.adapter ?? conn.adapter,
      patch.customLoginUrl === undefined ? conn.customLoginUrl ?? null : patch.customLoginUrl,
      patch.customComposeUrl === undefined ? conn.customComposeUrl ?? null : patch.customComposeUrl,
      patch.customAnalyticsUrl === undefined ? conn.customAnalyticsUrl ?? null : patch.customAnalyticsUrl,
      patch.webhookUrl === undefined ? conn.webhookUrl ?? null : patch.webhookUrl,
      now,
      conn.id,
    );

    const row = this.db.prepare("SELECT * FROM channel_connections WHERE id = ?").get(conn.id) as Record<string, unknown>;
    return this.mapConnection(row);
  }

  deleteConnection(channelId: string, connId: string): boolean {
    const conn = this.getChannel(channelId)?.connections.find(c => c.id === connId || c.platform === connId);
    if (!conn) return false;
    // With two accounts on one platform, the other one can take over the posts of a switched-off one.
    return this.holdingOverdue(channelId, conn.platform, () => {
      const res = this.db.prepare("DELETE FROM channel_connections WHERE channel_id = ? AND (id = ? OR platform = ?)").run(
        channelId,
        connId,
        connId,
      );
      this.holdPostsWaitingForSignIn(channelId, conn.platform);
      return Number(res.changes ?? 0) > 0;
    });
  }

  /** Their account is gone. The next sign-in of another one would put them back in the queue and publish them. */
  private holdPostsWaitingForSignIn(channelId: string, platform: string): void {
    const nowIso = new Date().toISOString();
    const waiting = [
      ...this.listJobs({ channelId, status: "needs_login" }),
      ...this.listJobs({ channelId, status: "failed" }).filter(job => BROKEN_SESSION.test(job.lastError ?? "")),
    ].filter(job => job.platform === platform && Date.parse(job.publishAt) <= Date.parse(nowIso) && !mayBePublic(job));
    for (const job of waiting) this.holdPost(job, "Put on hold: the account of this post was removed.", nowIso);
  }

  private holdPost(job: PublishJob, reason: string, nowIso: string): void {
    const next: PublishJob = { ...job, status: "held", heldAt: nowIso, lastError: undefined, nextRetryAt: undefined, updatedAt: nowIso };
    this.saveJob(next);
    this.recordHoldStep(next, "held", reason, nowIso);
    this.requestHeldAlert(nowIso);
  }

  setConnectionAuthMethod(
    channelId: string,
    platform: string | undefined,
    authMethod: Exclude<AuthMethod, "unknown">,
  ): void {
    const channel = this.getChannel(channelId);
    if (!channel) return;
    const now = new Date().toISOString();
    for (const conn of channel.connections) {
      if (platform && conn.platform !== platform) continue;
      if (!platform && !conn.enabled) continue;
      if (!platform && (conn.authMethod === "live_browser" || conn.authMethod === "oauth")) continue;
      const nextMeta = { ...conn.metadata, authMethod };
      this.db
        .prepare("UPDATE channel_connections SET metadata_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(nextMeta), now, conn.id);
    }
  }

  touchConnectionVerified(channelId: string, platform: string, checkedAt = new Date().toISOString()): void {
    this.db
      .prepare(`
        UPDATE channel_connections SET
          session_status = 'signed_in',
          last_checked_at = ?,
          session_note = NULL,
          updated_at = ?
        WHERE channel_id = ? AND platform = ?
      `)
      .run(checkedAt, checkedAt, channelId, platform);
  }

  /** Posts that say that they may be public stay where they are: a sign-in does not tell whether they are. */
  requeueNeedsLoginJobs(channelId: string, platform: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`
        UPDATE jobs SET status = 'queued', last_error = NULL, next_retry_at = NULL, updated_at = ?
        WHERE channel_id = ? AND platform = ? AND status = 'needs_login' AND coalesce(last_error, '') NOT LIKE ?
      `)
      .run(now, channelId, platform, `${MAYBE_PUBLIC_MESSAGE}%`);
    return Number(res.changes ?? 0);
  }

  /** Leaves out the same posts. */
  requeueSessionBrokenFailedJobs(channelId: string, platform: string): number {
    const now = new Date().toISOString();
    const rows = this.db
      .prepare(`
        SELECT id, last_error FROM jobs
        WHERE channel_id = ? AND platform = ? AND status = 'failed'
      `)
      .all(channelId, platform) as Array<{ id: string; last_error?: string | null }>;
    let count = 0;
    const stmt = this.db.prepare(
      "UPDATE jobs SET status = 'queued', last_error = NULL, next_retry_at = NULL, attempts_count = 0, updated_at = ? WHERE id = ?",
    );
    for (const row of rows) {
      if (row.last_error && !saysMaybePublic(row.last_error) && BROKEN_SESSION.test(row.last_error)) {
        stmt.run(now, row.id);
        count += 1;
      }
    }
    return count;
  }

  setConnectionMetadata(
    channelId: string,
    platform: string,
    patch: Record<string, unknown>,
  ): void {
    const channel = this.getChannel(channelId);
    if (!channel) return;
    const conn = channel.connections.find(c => c.platform === platform);
    if (!conn) return;
    const nextMeta = { ...conn.metadata };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) {
        delete nextMeta[k];
      } else {
        nextMeta[k] = v;
      }
    }
    this.db
      .prepare("UPDATE channel_connections SET metadata_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), new Date().toISOString(), conn.id);
  }

  saveSessionCheck(result: SessionCheckResult): void {
    const now = new Date().toISOString();
    if (result.status === "unknown") {
      // The page did not load, which says nothing about the sign-in. What the last real check found stays.
      this.db
        .prepare("UPDATE channel_connections SET session_note = ?, updated_at = ? WHERE channel_id = ? AND platform = ?")
        .run(result.note ?? null, now, result.channelId, result.platform);
      return;
    }
    this.db.prepare(`
      UPDATE channel_connections SET
        session_status = ?,
        observed_handle = ?,
        last_checked_at = ?,
        evidence_file = COALESCE(?, evidence_file),
        session_note = ?,
        updated_at = ?
      WHERE channel_id = ? AND platform = ?
    `).run(
      result.status,
      result.observedHandle ?? null,
      result.checkedAt,
      result.screenshotFile ?? null,
      result.note ?? null,
      now,
      result.channelId,
      result.platform,
    );
    if (result.status === "signed_in" && result.observedChannelId) {
      this.setConnectionMetadata(result.channelId, result.platform, {
        youtubeChannelId: result.observedChannelId,
      });
    }
    if (result.status === "signed_in") {
      const requeued = this.requeueNeedsLoginJobs(result.channelId, result.platform);
      const requeuedFailed = this.requeueSessionBrokenFailedJobs(result.channelId, result.platform);
      if (requeued + requeuedFailed > 0) {
        console.log(
          `[auth] Re-queued ${requeued} needs_login and ${requeuedFailed} broken-session failed job(s) for ${result.channelId}/${result.platform}`,
        );
      }
    }
  }

  // ---------------- Jobs & Attempts ----------------

  private mapJob(row: Record<string, unknown>): PublishJob {
    return {
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      channelId: String(row.channel_id),
      videoId: String(row.video_id),
      currentVersionId: String(row.current_version_id),
      episode: String(row.episode),
      title: String(row.title),
      platform: String(row.platform),
      handle: String(row.handle),
      adapter: String(row.adapter) as AdapterKind,
      targetDate: String(row.target_date),
      publishAt: String(row.publish_at),
      publishNowIfPastSlot: Boolean(row.publish_now_if_past_slot),
      videoPath: String(row.video_path),
      videoSha256: String(row.video_sha256),
      videoBytes: Number(row.video_bytes ?? 0),
      coverPath: row.cover_path ? String(row.cover_path) : undefined,
      coverSha256: row.cover_sha256 ? String(row.cover_sha256) : undefined,
      status: String(row.status) as JobStatus,
      remoteId: row.remote_id ? String(row.remote_id) : undefined,
      remoteUrl: row.remote_url ? String(row.remote_url) : undefined,
      lastError: row.last_error ? String(row.last_error) : undefined,
      nextRetryAt: row.next_retry_at ? String(row.next_retry_at) : undefined,
      evidencePaths: safeJsonParse<string[]>(String(row.evidence_paths_json ?? "[]"), []),
      attemptsCount: Number(row.attempts_count ?? 0),
      payload: safeJsonParse<PublishJobPayload>(String(row.payload_json ?? "{}"), {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      executedAt: row.executed_at ? String(row.executed_at) : undefined,
      heldAt: row.held_at ? String(row.held_at) : undefined,
      confirmedAt: row.confirmed_at ? String(row.confirmed_at) : undefined,
      uploadingSince: row.uploading_since ? String(row.uploading_since) : undefined,
    };
  }

  listJobs(filters?: { channelId?: string; platform?: string; status?: JobStatus }): PublishJob[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters?.channelId) {
      clauses.push("channel_id = ?");
      params.push(filters.channelId);
    }
    if (filters?.platform) {
      clauses.push("platform = ?");
      params.push(filters.platform);
    }
    if (filters?.status) {
      clauses.push("status = ?");
      params.push(filters.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY target_date ASC, publish_at ASC, created_at ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(r => this.mapJob(r));
  }

  getJob(id: string): PublishJob | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : undefined;
  }

  /**
   * Once, for the database of 1.13.0 or older. Those versions did not note whether a failed upload had sent
   * the post, and forgot that a post was out as soon as someone stopped it. A mark too many costs one
   * question, a missing one can publish a post twice.
   */
  private markUnclearJobs(): void {
    for (const job of this.listJobs()) {
      if (isOut(job) || job.status === "running") continue;
      const lastError = this.messageFor(job, job.status, job.lastError);
      if (saysMaybePublic(lastError)) {
        if (lastError !== job.lastError) this.saveJob({ ...job, lastError });
        continue;
      }
      const unclear = this.listAttempts(job.id).find(
        ({ outcome, message }) =>
          (outcome === "failed" || outcome === "needs_human_action") && !/^Missing \w+ file|SHA-256 mismatch/.test(message),
      );
      const isQueued = job.status === "queued";
      // Someone put it back in the queue after that, so this is not the automatic retry.
      if (!unclear || (isQueued && !job.nextRetryAt && (job.confirmedAt ?? "") > unclear.finishedAt)) continue;

      const reason = unclear.message.replace(/ \(Auto-retry [^)]*\)$/, "");
      const { message } = maybePublic(`An older version of Vespera did not note whether it had sent this post: ${reason}`);
      const status = isQueued ? "needs_human_action" : job.status;
      this.saveJob({ ...job, status, nextRetryAt: undefined, lastError: message });
      const now = new Date().toISOString();
      const outcome = "needs_human_action";
      this.recordAttempt({ jobId: job.id, adapter: job.adapter, startedAt: now, finishedAt: now, outcome, message });
    }
  }

  /**
   * The message to save with a new status. The history counts as well, because someone can put a post back
   * in the queue and stop it there, and the queue shows no old message.
   */
  private messageFor(job: PublishJob, status: JobStatus, message: string | undefined): string | undefined {
    const next = messageAfterChange(job, status, message);
    if (!isStopped(status) || saysMaybePublic(next)) return next;
    const deletedAt = job.payload.remoteDeletedAt ?? "";
    for (const attempt of this.listAttempts(job.id)) {
      if (attempt.finishedAt <= deletedAt) continue;
      if (saysMaybePublic(attempt.message)) return attempt.message;
      if (["published", "scheduled", "reconciled_receipt"].includes(attempt.outcome)) return STOPPED_HERE_MESSAGE;
    }
    return next;
  }

  getJobByIdempotencyKey(key: string): PublishJob | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE idempotency_key = ?").get(key) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : undefined;
  }

  /** Leaves `uploadingSince` alone: only the start and the end of an upload may change it. */
  saveJob(job: PublishJob): void {
    this.db.prepare(`
      INSERT INTO jobs (
        id, idempotency_key, channel_id, video_id, current_version_id, episode, title,
        platform, handle, adapter, target_date, publish_at, publish_now_if_past_slot,
        video_path, video_sha256, video_bytes, cover_path, cover_sha256, status,
        remote_id, remote_url, last_error, next_retry_at, evidence_paths_json, attempts_count,
        payload_json, created_at, updated_at, executed_at, held_at, confirmed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        platform = excluded.platform,
        handle = excluded.handle,
        adapter = excluded.adapter,
        target_date = excluded.target_date,
        publish_at = excluded.publish_at,
        publish_now_if_past_slot = excluded.publish_now_if_past_slot,
        video_path = excluded.video_path,
        video_sha256 = excluded.video_sha256,
        video_bytes = excluded.video_bytes,
        cover_path = excluded.cover_path,
        cover_sha256 = excluded.cover_sha256,
        status = excluded.status,
        remote_id = excluded.remote_id,
        remote_url = excluded.remote_url,
        last_error = excluded.last_error,
        next_retry_at = excluded.next_retry_at,
        evidence_paths_json = excluded.evidence_paths_json,
        attempts_count = excluded.attempts_count,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at,
        executed_at = excluded.executed_at,
        held_at = excluded.held_at,
        confirmed_at = excluded.confirmed_at
    `).run(
      job.id,
      job.idempotencyKey,
      job.channelId,
      job.videoId,
      job.currentVersionId,
      job.episode,
      job.title,
      job.platform,
      job.handle,
      job.adapter,
      job.targetDate,
      job.publishAt,
      job.publishNowIfPastSlot ? 1 : 0,
      job.videoPath,
      job.videoSha256,
      job.videoBytes,
      job.coverPath ?? null,
      job.coverSha256 ?? null,
      job.status,
      job.remoteId ?? null,
      job.remoteUrl ?? null,
      job.lastError ?? null,
      job.nextRetryAt ?? null,
      JSON.stringify(job.evidencePaths),
      job.attemptsCount,
      JSON.stringify(job.payload),
      job.createdAt,
      job.updatedAt,
      job.executedAt ?? null,
      job.heldAt ?? null,
      job.confirmedAt ?? null,
    );
  }

  enqueueJob(input: EnqueueJobInput): { job: PublishJob; created: boolean } {
    const channel = this.getChannel(input.channelId);
    if (!channel) throw new Error(`Unknown channel '${input.channelId}'`);

    const conn = channel.connections.find(c => c.platform === input.platform);
    const idempotencyKey =
      input.idempotencyKey
      ?? `${input.channelId}:${input.videoId ?? input.title}:${input.platform}:${input.targetDate}`;

    const existing = this.getJobByIdempotencyKey(idempotencyKey);
    if (existing) return { job: existing, created: false };

    const now = new Date().toISOString();
    const job: PublishJob = {
      id: randomUUID(),
      idempotencyKey,
      channelId: input.channelId,
      videoId: input.videoId ?? randomUUID(),
      currentVersionId: input.currentVersionId ?? "v1",
      episode: input.episode ?? input.targetDate,
      title: input.title,
      platform: input.platform,
      handle: input.handle ?? conn?.handle ?? "@account",
      adapter: input.adapter ?? conn?.adapter ?? "edge_studio",
      targetDate: input.targetDate,
      publishAt: input.publishAt,
      publishNowIfPastSlot: input.publishNowIfPastSlot ?? true,
      videoPath: input.videoPath ?? "",
      videoSha256: input.videoSha256 ?? "",
      videoBytes: input.videoBytes ?? 0,
      coverPath: input.coverPath,
      coverSha256: input.coverSha256,
      status: input.status ?? "queued",
      evidencePaths: [],
      attemptsCount: 0,
      payload: input.payload ?? {},
      createdAt: now,
      updatedAt: now,
      heldAt: input.status === "held" ? now : undefined,
    };
    this.saveJob(job);
    return { job, created: true };
  }

  updateJob(
    id: string,
    patch: Partial<{
      title: string;
      status: JobStatus;
      targetDate: string;
      publishAt: string;
      publishNowIfPastSlot: boolean;
      payload: PublishJobPayload;
      remoteId: string | null;
      remoteUrl: string | null;
      lastError: string | null;
      nextRetryAt: string | null;
      attemptsCount: number;
      confirmedAt: string;
      /** Kept in the history of the post, next to the change. */
      note: string;
    }>,
  ): PublishJob | undefined {
    const job = this.getJob(id);
    if (!job) return undefined;
    const status = patch.status ?? job.status;
    const lastError = patch.lastError === undefined ? job.lastError : patch.lastError ?? undefined;
    const updated: PublishJob = {
      ...job,
      title: patch.title ?? job.title,
      status,
      targetDate: patch.targetDate ?? job.targetDate,
      publishAt: patch.publishAt ?? job.publishAt,
      publishNowIfPastSlot: patch.publishNowIfPastSlot ?? job.publishNowIfPastSlot,
      payload: patch.payload ? mergePayload(job.payload, patch.payload) : job.payload,
      // A draft was not run. The history keeps the time.
      executedAt: isOut(job) && status === "draft" ? undefined : job.executedAt,
      remoteId: patch.remoteId === undefined ? job.remoteId : patch.remoteId ?? undefined,
      remoteUrl: patch.remoteUrl === undefined ? job.remoteUrl : patch.remoteUrl ?? undefined,
      lastError:
        status === job.status && patch.lastError === undefined && patch.remoteId === undefined
          ? job.lastError
          : this.messageFor(job, status, lastError),
      nextRetryAt: patch.nextRetryAt === undefined ? job.nextRetryAt : patch.nextRetryAt ?? undefined,
      attemptsCount: patch.attemptsCount !== undefined ? patch.attemptsCount : job.attemptsCount,
      confirmedAt: patch.confirmedAt ?? job.confirmedAt,
      updatedAt: new Date().toISOString(),
    };
    this.saveJob(updated);
    const note = patch.note?.trim();
    // Without this, nobody can see later that someone took back that a post is out.
    if ((isOut(job) && !isOut(updated)) || note) {
      const moved = status === job.status ? "" : `Changed from '${job.status}' to '${status}' by hand.`;
      this.recordAttempt({
        jobId: job.id,
        adapter: job.adapter,
        startedAt: updated.updatedAt,
        finishedAt: updated.updatedAt,
        outcome: status,
        message: [moved, note && `Note: ${note}`].filter(Boolean).join(" "),
      });
    }
    return updated;
  }

  /**
   * Saves a post only if nobody changed it since it was loaded. Another run or another process can
   * hold, cancel, move or start it at any moment, and an older copy must not undo that.
   */
  saveJobIfUnchanged(job: PublishJob, loaded: PublishJob): boolean {
    return this.inTransaction(() => {
      const current = this.getJob(job.id);
      if (current?.status !== loaded.status || current.updatedAt !== loaded.updatedAt) return false;
      this.saveJob(job);
      return true;
    });
  }

  /**
   * Starts an upload, unless one of the same post is running or someone changed the post since it was
   * loaded. The status alone cannot tell: someone can cancel a post and put it back in the queue
   * during its upload, and a second upload would publish it twice.
   */
  startUpload(job: PublishJob, loaded: PublishJob): boolean {
    return this.inTransaction(() => {
      const current = this.getJob(job.id);
      if (!current || current.uploadingSince) return false;
      if (current.status !== loaded.status || current.updatedAt !== loaded.updatedAt) return false;
      this.saveJob(job);
      this.db.prepare("UPDATE jobs SET uploading_since = ? WHERE id = ?").run(job.updatedAt, job.id);
      return true;
    });
  }

  /** Saves how an upload ended. In one step, so that no other upload can start before the result counts. */
  finishUpload(job: PublishJob): void {
    this.inTransaction(() => {
      this.saveJob(job);
      this.db.prepare("UPDATE jobs SET uploading_since = NULL WHERE id = ?").run(job.id);
    });
  }

  /** Not during an upload. Someone could add the same post again, and then both would go out. */
  deleteJob(id: string): boolean {
    const res = this.db.prepare("DELETE FROM jobs WHERE id = ? AND uploading_since IS NULL").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private resolveBulkTargetIds(
    jobIds?: string[],
    filter?: { channelId?: string; status?: JobStatus },
  ): string[] {
    if (Array.isArray(jobIds) && jobIds.length > 0) {
      return jobIds;
    }
    return this.listJobs({
      channelId: filter?.channelId,
      status: filter?.status,
    }).map(j => j.id);
  }

  /** Leaves out posts that may be public already. Someone has to look at each of them first. */
  bulkRetryJobs(jobIds?: string[], filter?: { channelId?: string; status?: JobStatus }): number {
    const ids = this.resolveBulkTargetIds(jobIds, filter);
    const now = new Date().toISOString();
    let changed = 0;
    const stmt = this.db.prepare(`
      UPDATE jobs
      SET status = 'queued', last_error = NULL, next_retry_at = NULL, attempts_count = 0, confirmed_at = ?, updated_at = ?
      WHERE id = ? AND status IN ('failed', 'needs_login', 'needs_human_action', 'cancelled', 'draft')
    `);
    for (const id of ids) {
      const job = this.getJob(id);
      if (job && !mayBePublic(job)) changed += Number(stmt.run(now, now, id).changes ?? 0);
    }
    return changed;
  }

  /** Also takes posts that are being uploaded: if the upload fails, they must not be tried again. */
  bulkCancelJobs(jobIds: string[]): number {
    const now = new Date().toISOString();
    let changed = 0;
    const stmt = this.db.prepare(
      "UPDATE jobs SET status = 'cancelled', next_retry_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND status <> 'published'",
    );
    for (const id of jobIds) {
      const job = this.getJob(id);
      if (!job) continue;
      const lastError = this.messageFor(job, "cancelled", job.lastError);
      changed += Number(stmt.run(lastError ?? null, now, id).changes ?? 0);
    }
    return changed;
  }

  bulkDeleteJobs(jobIds: string[]): number {
    let changed = 0;
    for (const id of jobIds) {
      if (this.deleteJob(id)) changed += 1;
    }
    return changed;
  }

  /**
   * Moves posts to a new time. A held post keeps its hold: only a release may let it go out. Posts that
   * may be public already stay where they are, because the new time would publish them again.
   */
  bulkRescheduleJobs(jobIds: string[], targetDate: string, publishAt: string): number {
    const now = new Date().toISOString();
    let changed = 0;
    const stmt = this.db.prepare(`
      UPDATE jobs
      SET target_date = ?, publish_at = ?, status = CASE WHEN status IN ('failed', 'needs_human_action', 'cancelled', 'draft') THEN 'queued' ELSE status END,
          confirmed_at = CASE WHEN status = 'held' THEN confirmed_at ELSE ? END,
          next_retry_at = NULL, last_error = NULL, updated_at = ?
      WHERE id = ? AND status <> 'published'
    `);
    for (const id of jobIds) {
      const job = this.getJob(id);
      if (job && !mayBePublic(job)) changed += Number(stmt.run(targetDate, publishAt, now, now, id).changes ?? 0);
    }
    return changed;
  }

  recordAttempt(attempt: Omit<PublishAttempt, "id">): PublishAttempt {
    const record: PublishAttempt = { id: randomUUID(), ...attempt };
    this.db.prepare(`
      INSERT INTO attempts (id, job_id, adapter, started_at, finished_at, outcome, remote_id, remote_url, screenshot_file, message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.jobId,
      record.adapter,
      record.startedAt,
      record.finishedAt,
      record.outcome,
      record.remoteId ?? null,
      record.remoteUrl ?? null,
      record.screenshotFile ?? null,
      record.message,
    );
    return record;
  }

  listAttempts(jobId?: string): PublishAttempt[] {
    const rows = (jobId
      ? this.db.prepare("SELECT * FROM attempts WHERE job_id = ? ORDER BY started_at DESC").all(jobId)
      : this.db.prepare("SELECT * FROM attempts ORDER BY started_at DESC LIMIT 200").all()) as Record<string, unknown>[];
    return rows.map(row => ({
      id: String(row.id),
      jobId: String(row.job_id),
      adapter: String(row.adapter) as AdapterKind,
      startedAt: String(row.started_at),
      finishedAt: String(row.finished_at),
      outcome: String(row.outcome) as PublishAttempt["outcome"],
      remoteId: row.remote_id ? String(row.remote_id) : undefined,
      remoteUrl: row.remote_url ? String(row.remote_url) : undefined,
      screenshotFile: row.screenshot_file ? String(row.screenshot_file) : undefined,
      message: String(row.message),
    }));
  }

  async verifyMediaIntegrity(job: PublishJob): Promise<{ ok: boolean; reason?: string }> {
    if (!job.videoPath) {
      return { ok: true };
    }
    if (!existsSync(job.videoPath)) {
      return { ok: false, reason: `Missing video file: ${job.videoPath}` };
    }
    if (job.videoSha256) {
      const videoHash = await computeFileSha256(job.videoPath);
      if (videoHash.toLowerCase() !== job.videoSha256.toLowerCase()) {
        return {
          ok: false,
          reason: `Video SHA-256 mismatch (expected ${job.videoSha256}, observed ${videoHash})`,
        };
      }
    }
    if (job.coverPath && job.coverSha256) {
      if (!existsSync(job.coverPath)) {
        return { ok: false, reason: `Missing cover file: ${job.coverPath}` };
      }
      const coverHash = await computeFileSha256(job.coverPath);
      if (coverHash.toLowerCase() !== job.coverSha256.toLowerCase()) {
        return {
          ok: false,
          reason: `Cover SHA-256 mismatch (expected ${job.coverSha256}, observed ${coverHash})`,
        };
      }
    }
    return { ok: true };
  }

  /**
   * Rows of the queued posts that no upload holds and whose account is switched on, with the time
   * each may go out. Plain rows, because the status is counted often and there are many old posts.
   */
  private queuedRows(columns: string, filters?: { channelId?: string; platform?: string; jobId?: string }) {
    const wanted = [
      ["j.channel_id", filters?.channelId],
      ["j.platform", filters?.platform],
      ["j.id", filters?.jobId],
    ].filter((entry): entry is [string, string] => Boolean(entry[1]));
    return this.db
      .prepare(`
        SELECT ${columns} FROM jobs j
        WHERE j.status = 'queued' AND COALESCE(j.uploading_since, '') = '' AND ${ACCOUNT_IS_ON}
        ${wanted.map(([column]) => `AND ${column} = ?`).join(" ")}
        ORDER BY j.target_date ASC, j.publish_at ASC, j.created_at ASC
      `)
      .all(...wanted.map(([, value]) => value)) as Record<string, unknown>[];
  }

  /** When a queued post may go out: at its time, and after a failed upload not before the next try. */
  private dueAt(row: Record<string, unknown>): number {
    const publishMs = Date.parse(String(row.publish_at));
    const retryMs = row.next_retry_at ? Date.parse(String(row.next_retry_at)) : NaN;
    return Number.isFinite(retryMs) ? Math.max(publishMs, retryMs) : publishMs;
  }

  listRunnableJobs(
    nowIso = new Date().toISOString(),
    filters?: { channelId?: string; platform?: string; jobId?: string },
  ): PublishJob[] {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) return [];
    return this.queuedRows("j.*", filters)
      .filter(row => this.dueAt(row) <= nowMs)
      .map(row => this.mapJob(row));
  }

  countDueQueuedJobs(nowIso = new Date().toISOString()): number {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) return 0;
    return this.queuedRows("j.publish_at, j.next_retry_at").filter(row => this.dueAt(row) <= nowMs).length;
  }

  countOverdueQueuedJobs(nowIso = new Date().toISOString()): number {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) return 0;
    const cutoff = nowMs - 60_000;
    return this.queuedRows("j.publish_at, j.next_retry_at").filter(
      row => this.dueAt(row) <= nowMs && Date.parse(String(row.publish_at)) < cutoff,
    ).length;
  }

  /** The next time a post is due. A post that is overdue for long is stuck, not coming up. */
  nextPublishAt(nowIso = new Date().toISOString()): string | undefined {
    const earliest = Date.parse(nowIso) - 120_000;
    const times = this.queuedRows("j.publish_at, j.next_retry_at")
      .map(row => this.dueAt(row))
      .filter(time => time >= earliest);
    return times.length > 0 ? new Date(times.reduce((a, b) => Math.min(a, b))).toISOString() : undefined;
  }

  /** Posts that wait for an account that is switched off or removed. Nothing happens with them. */
  countPausedJobs(statuses: Array<"queued" | "held"> = ["queued", "held"]): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM jobs j WHERE j.status IN (${statuses.map(() => "?").join(", ")}) AND NOT ${ACCOUNT_IS_ON}`)
      .get(...statuses) as { count: number };
    return Number(row.count);
  }

  // ---------------- Held posts ----------------

  countHeldJobs(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE status = 'held'").get() as { count: number };
    return Number(row.count);
  }

  getLastBreak(): OfflineBreak | undefined {
    const endedAt = this.getSetting("last_break_ended_at");
    if (!endedAt) return undefined;
    return { startedAt: this.getSetting("last_break_started_at") || undefined, endedAt };
  }

  /**
   * Finds the queued posts that were due before the last long break ended and that nobody has asked
   * for since. It looks at every queued post, so it also catches one that goes back to the queue by
   * itself later, for example after a sign-in. Changes nothing.
   */
  findMissedJobs(nowIso = new Date().toISOString()): { newBreak: boolean; jobs: PublishJob[] } {
    const nowMs = Date.parse(nowIso);
    const limit = this.getAutomationSettings().holdAfterOfflineMinutes;
    const newBreak = wasOffTooLong(this.getSetting("last_alive_at"), nowMs, limit);
    const breakEndMs = newBreak ? nowMs : Date.parse(this.getSetting("last_break_ended_at") ?? "");
    if (!Number.isFinite(breakEndMs)) return { newBreak, jobs: [] };

    const rows = this.db
      .prepare(`
        SELECT * FROM jobs
        WHERE status = 'queued' AND COALESCE(uploading_since, '') = ''
        ORDER BY target_date ASC, publish_at ASC, created_at ASC
      `)
      .all() as Record<string, unknown>[];
    // A post that is being uploaded is left out above. How its upload ends decides: on hold, a release
    // would publish it again.
    const missed = rows.filter(row => {
      const askedAfterBreak = Date.parse(String(row.confirmed_at || row.created_at)) >= breakEndMs;
      return Date.parse(String(row.publish_at)) <= breakEndMs && !askedAfterBreak;
    });
    return { newBreak, jobs: missed.map(row => this.mapJob(row)) };
  }

  /**
   * Saves that Vespera is running, and holds every post it missed. The scheduler does this at the
   * start and then every minute, and each run of due posts does it before every single post.
   *
   * Both belong in one step. The saved time is the only sign of a break, so saving it without
   * holding the missed posts would let them all go out. Never write it anywhere else.
   */
  checkIn(nowIso = new Date().toISOString()): PublishJob[] {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) throw new Error(`Invalid time '${nowIso}'.`);
    const held = this.inTransaction(() => {
      // The clock was ahead when the last break ended and is right again. Without this, new posts
      // would go on hold until it is that late.
      if (Date.parse(this.getSetting("last_break_ended_at") ?? "") > nowMs) {
        this.setSetting("last_break_ended_at", nowIso);
      }
      const { newBreak, jobs } = this.findMissedJobs(nowIso);
      if (newBreak) {
        const lastAliveAt = this.getSetting("last_alive_at") ?? "";
        this.setSetting("last_break_started_at", Date.parse(lastAliveAt) < nowMs ? lastAliveAt : "");
        this.setSetting("last_break_ended_at", nowIso);
        this.db.prepare("UPDATE rss_feeds SET hold_next_items = 1").run();
      }
      const heldNow = jobs.map(job => {
        const next: PublishJob = { ...job, status: "held", heldAt: nowIso, updatedAt: nowIso };
        this.saveJob(next);
        this.recordHoldStep(next, "held", "Put on hold: this post was due before Vespera came back.", nowIso);
        return next;
      });
      if (heldNow.length > 0) this.requestHeldAlert(nowIso);
      this.setSetting("last_alive_at", nowIso);
      return heldNow;
    });
    // SQLite writes to a second file (-wal) first. If only the main file of a backup is put back, a
    // time left in that second file would make the old database look alive. So empty it every time.
    // While another program reads the database that is not possible. Do not wait for it: everything
    // would stand still, and the next check tries again.
    this.db.exec("PRAGMA busy_timeout = 0;");
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    }
    if (held.length > 0) console.warn(`[hold] Put ${countPosts(held.length)} on hold: overdue when Vespera came back.`);
    return held;
  }

  /**
   * Changes or removes an account. If its platform is on after that and was off before, the posts from the
   * time before go on hold: a click on an account must not publish what has waited there for weeks. Every way
   * to switch one on comes through here.
   */
  private holdingOverdue<T>(channelId: string, platform: string, change: () => T): T {
    const nowIso = new Date().toISOString();
    const overdue = () =>
      this.queuedRows("j.*", { channelId, platform }).filter(row => Date.parse(String(row.publish_at)) <= Date.parse(nowIso));
    return this.inTransaction(() => {
      const before = new Set(overdue().map(row => row.id));
      const result = change();
      const woken = overdue().filter(row => !before.has(row.id));
      for (const row of woken) {
        this.holdPost(this.mapJob(row), "Put on hold: this post was due while its account was switched off.", nowIso);
      }
      return result;
    });
  }

  /** Asks for one alert about the posts on hold. It is saved, so it also goes out after a restart. */
  requestHeldAlert(nowIso = new Date().toISOString()): void {
    this.setSetting("held_alert_tries", "0");
    this.setSetting("held_alert_due_at", nowIso);
  }

  /** Puts held posts back in the queue. They go out late on purpose, so the past slot no longer stops them. */
  releaseHeldJobs(jobIds: string[], nowIso = new Date().toISOString()): PublishJob[] {
    return this.changeHeldJobs(jobIds, job => {
      const next: PublishJob = {
        ...job,
        status: "queued",
        publishNowIfPastSlot: job.publishNowIfPastSlot || Date.parse(job.publishAt) <= Date.parse(nowIso),
        lastError: undefined,
        nextRetryAt: undefined,
        attemptsCount: 0,
        confirmedAt: nowIso,
        updatedAt: nowIso,
      };
      this.recordHoldStep(next, "released", "Released from hold.", nowIso);
      return next;
    });
  }

  cancelHeldJobs(jobIds: string[], nowIso = new Date().toISOString()): PublishJob[] {
    return this.changeHeldJobs(jobIds, job => {
      const lastError = this.messageFor(job, "cancelled", job.lastError);
      const next: PublishJob = { ...job, status: "cancelled", lastError, nextRetryAt: undefined, updatedAt: nowIso };
      this.recordHoldStep(next, "cancelled", "Cancelled while on hold.", nowIso);
      return next;
    });
  }

  /** Changes only posts that are on hold at this moment, and returns those. */
  private changeHeldJobs(jobIds: string[], change: (job: PublishJob) => PublishJob): PublishJob[] {
    return this.inTransaction(() => {
      const changed: PublishJob[] = [];
      for (const id of jobIds) {
        const job = this.getJob(id);
        if (job?.status !== "held") continue;
        const next = change(job);
        this.saveJob(next);
        changed.push(next);
      }
      return changed;
    });
  }

  private recordHoldStep(job: PublishJob, outcome: PublishAttempt["outcome"], message: string, nowIso: string): void {
    this.recordAttempt({ jobId: job.id, adapter: job.adapter, startedAt: nowIso, finishedAt: nowIso, outcome, message });
  }

  /** For the start of the server: an upload from before cannot go on, and nobody knows how far it got. */
  recoverStaleRunningJobs(): PublishJob[] {
    const interrupted = this.listJobs().filter(job => job.status === "running" || job.uploadingSince);
    const now = new Date().toISOString();
    const { message } = maybePublic("Vespera restarted while it was uploading this post.");
    const recovered: PublishJob[] = [];
    for (const job of interrupted) {
      if (isOut(job)) {
        this.finishUpload(job);
        continue;
      }
      const updated: PublishJob = {
        ...job,
        // Someone stopped it during the upload. That counts, but it may be public all the same.
        status: job.status === "cancelled" || job.status === "draft" ? job.status : "needs_human_action",
        lastError: message,
        nextRetryAt: undefined,
        updatedAt: now,
      };
      this.finishUpload(updated);
      this.recordAttempt({
        jobId: job.id,
        adapter: job.adapter,
        startedAt: now,
        finishedAt: now,
        outcome: "needs_human_action",
        message,
      });
      recovered.push(updated);
    }
    return recovered;
  }

  listAllowedMediaRoots(): string[] {
    const roots = new Set<string>();
    for (const job of this.listJobs()) {
      if (job.videoPath) roots.add(resolve(dirname(job.videoPath)));
      if (job.coverPath) roots.add(resolve(dirname(job.coverPath)));
    }
    return Array.from(roots);
  }

  // ---------------- Channel Config & Manifest Importers ----------------

  importChannelsFile(filePath: string): { channels: number; connections: number } {
    if (!existsSync(filePath)) return { channels: 0, connections: 0 };
    const doc = JSON.parse(readFileSync(filePath, "utf8")) as ChannelsFileDocument;
    for (const group of doc.groups ?? []) {
      this.upsertGroup(group);
    }
    for (const customPlatform of doc.customPlatforms ?? []) {
      this.upsertCustomPlatform(customPlatform);
    }
    let connCount = 0;
    for (const ch of doc.channels ?? []) {
      this.upsertChannel({
        id: ch.id,
        name: ch.name,
        groupId: ch.groupId,
        timezone: ch.timezone,
        defaultPostTime: ch.defaultPostTime,
        cadenceMode: ch.cadenceMode,
        profileDir: ch.profileDir,
      });
      for (const conn of ch.connections ?? []) {
        this.upsertConnection({
          channelId: ch.id,
          platform: conn.platform,
          handle: conn.handle,
          enabled: conn.enabled ?? true,
          adapter: conn.adapter ?? "edge_studio",
          customLoginUrl: conn.customLoginUrl,
          customComposeUrl: conn.customComposeUrl,
          customAnalyticsUrl: conn.customAnalyticsUrl,
          webhookUrl: conn.webhookUrl,
          metadata: conn.metadata,
        });
        connCount += 1;
      }
    }
    this.markSelfAuthoredCommentsHandled();
    return { channels: doc.channels?.length ?? 0, connections: connCount };
  }

  importManifest(
    manifest: PublishingManifest,
    existingReceipts: ExistingReceipt[] = [],
  ): { totalJobs: number; created: number; held: number; reconciled: number; existing: number } {
    let created = 0;
    let held = 0;
    let reconciled = 0;
    let existingCount = 0;
    // An import often brings back what a restored database has lost. A post that was due before the
    // break ended may be public already, so it waits for a release like the others.
    const breakEndMs = Date.parse(this.getLastBreak()?.endedAt ?? "");

    const receiptMap = new Map<string, ExistingReceipt>();
    for (const r of existingReceipts) {
      receiptMap.set(`${r.channelId}:${r.videoId}:${r.platform}:${r.targetDate}`, r);
    }

    for (const d of manifest.deliverables) {
      const channel = this.getChannel(d.channelId);
      if (!channel) {
        throw new Error(`Manifest references unknown channel '${d.channelId}'`);
      }

      for (const [platform, target] of Object.entries(d.platforms)) {
        if (!target) continue;
        const conn = channel.connections.find(c => c.platform === platform && c.enabled);
        if (!conn) continue;

        const key = `${d.channelId}:${d.videoId}:${platform}:${d.targetDate}`;
        const coverPath = target.coverPath ?? target.thumbnailPath ?? d.files.coverPath;
        const publishAt = target.scheduleAt ?? d.publishAtToronto;
        const res = this.enqueueJob({
          idempotencyKey: key,
          channelId: d.channelId,
          videoId: d.videoId,
          currentVersionId: d.currentVersionId,
          episode: d.episode,
          title: d.title,
          platform,
          handle: conn.handle,
          adapter: conn.adapter,
          targetDate: d.targetDate,
          publishAt,
          status: Date.parse(publishAt) <= breakEndMs ? "held" : "queued",
          publishNowIfPastSlot: target.publishNowIfPastSlot ?? d.publishNowIfPastSlot ?? true,
          videoPath: d.files.videoPath,
          videoSha256: d.files.videoSha256,
          videoBytes: d.files.videoBytes,
          coverPath,
          coverSha256: d.files.coverSha256,
          payload: {
            title: target.title ?? d.title,
            description: target.description,
            caption: target.caption,
            postText: target.postText,
            hashtags: target.hashtags,
            tags: target.tags,
            category: target.category,
            videoLanguage: target.videoLanguage,
            visibility: target.visibility,
            subreddit: target.subreddit,
            madeForKids: target.madeForKids ?? false,
            aiDisclosure:
              target.alteredContentDisclosure ?? target.aiGeneratedDisclosure ?? target.aiLabel ?? true,
            method: target.method,
          },
        });

        let job = res.job;
        if (res.created) created += 1;
        else existingCount += 1;

        const matchedReceipt = receiptMap.get(key);
        if (matchedReceipt && job.status !== matchedReceipt.status && !TERMINAL_DONE_STATUSES.has(job.status)) {
          const now = new Date().toISOString();
          const screenshot = matchedReceipt.verifiedEvidence?.screenshot;
          job = {
            ...job,
            status: matchedReceipt.status,
            remoteId: matchedReceipt.remoteId ?? job.remoteId,
            remoteUrl: matchedReceipt.remoteUrl ?? job.remoteUrl,
            executedAt: matchedReceipt.publishedAtToronto ?? matchedReceipt.scheduledAtToronto ?? now,
            evidencePaths: screenshot ? Array.from(new Set([...job.evidencePaths, screenshot])) : job.evidencePaths,
            updatedAt: now,
          };
          this.saveJob(job);
          this.recordAttempt({
            jobId: job.id,
            adapter: job.adapter,
            startedAt: now,
            finishedAt: now,
            outcome: "reconciled_receipt",
            remoteId: job.remoteId,
            remoteUrl: job.remoteUrl,
            screenshotFile: screenshot,
            message: `Reconciled pre-existing ${matchedReceipt.status} receipt for ${job.handle}.`,
          });
          reconciled += 1;
        }
        if (res.created && job.status === "held") held += 1;
      }
    }

    if (held > 0) this.requestHeldAlert();
    return {
      totalJobs: this.listJobs().length,
      created,
      held,
      reconciled,
      existing: existingCount,
    };
  }

  // ---------------- Automations: Posting Sets, Signatures, Plugs, RSS, Webhooks, Comments ----------------

  listPostingSets(): PostingSet[] {
    const rows = this.db.prepare("SELECT * FROM posting_sets ORDER BY name ASC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      timezone: String(r.timezone),
      slots: safeJsonParse(String(r.slots_json), []),
      platforms: safeJsonParse(String(r.platforms_json), []),
      active: Boolean(r.active),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertPostingSet(input: Omit<PostingSet, "id" | "createdAt" | "updatedAt"> & { id?: string }): PostingSet {
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO posting_sets (id, name, timezone, slots_json, platforms_json, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        timezone = excluded.timezone,
        slots_json = excluded.slots_json,
        platforms_json = excluded.platforms_json,
        active = excluded.active,
        updated_at = excluded.updated_at
    `).run(id, input.name, input.timezone, JSON.stringify(input.slots), JSON.stringify(input.platforms), input.active ? 1 : 0, now, now);
    return this.listPostingSets().find(s => s.id === id)!;
  }

  deletePostingSet(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM posting_sets WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  listSignatures(): SignatureRecord[] {
    const rows = this.db.prepare("SELECT * FROM signatures ORDER BY name ASC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      channelId: r.channel_id ? String(r.channel_id) : undefined,
      platform: r.platform ? String(r.platform) : undefined,
      body: String(r.body),
      autoAppend: Boolean(r.auto_append),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertSignature(input: Omit<SignatureRecord, "id" | "createdAt" | "updatedAt"> & { id?: string }): SignatureRecord {
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO signatures (id, name, channel_id, platform, body, auto_append, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        channel_id = excluded.channel_id,
        platform = excluded.platform,
        body = excluded.body,
        auto_append = excluded.auto_append,
        updated_at = excluded.updated_at
    `).run(id, input.name, input.channelId ?? null, input.platform ?? null, input.body, input.autoAppend ? 1 : 0, now, now);
    return this.listSignatures().find(s => s.id === id)!;
  }

  deleteSignature(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM signatures WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  listPlugs(): AutomationPlug[] {
    const rows = this.db.prepare("SELECT * FROM automation_plugs ORDER BY name ASC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      scope: String(r.scope) as AutomationPlug["scope"],
      channelId: r.channel_id ? String(r.channel_id) : undefined,
      triggerType: String(r.trigger_type) as AutomationPlug["triggerType"],
      actionType: String(r.action_type) as AutomationPlug["actionType"],
      config: safeJsonParse(String(r.config_json), {}),
      enabled: Boolean(r.enabled),
      lastRunAt: r.last_run_at ? String(r.last_run_at) : undefined,
      runsCount: Number(r.runs_count ?? 0),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertPlug(input: Omit<AutomationPlug, "id" | "createdAt" | "updatedAt" | "runsCount"> & { id?: string }): AutomationPlug {
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO automation_plugs (
        id, name, scope, channel_id, trigger_type, action_type, config_json, enabled, runs_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        scope = excluded.scope,
        channel_id = excluded.channel_id,
        trigger_type = excluded.trigger_type,
        action_type = excluded.action_type,
        config_json = excluded.config_json,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.name,
      input.scope,
      input.channelId ?? null,
      input.triggerType,
      input.actionType,
      JSON.stringify(input.config ?? {}),
      input.enabled ? 1 : 0,
      now,
      now,
    );
    return this.listPlugs().find(p => p.id === id)!;
  }

  deletePlug(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM automation_plugs WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  incrementPlugRun(id: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE automation_plugs SET runs_count = runs_count + 1, last_run_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, id);
  }

  listRssFeeds(): RssFeedRecord[] {
    const rows = this.db.prepare("SELECT * FROM rss_feeds ORDER BY name ASC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      feedUrl: String(r.feed_url),
      channelId: String(r.channel_id),
      platforms: safeJsonParse(String(r.platforms_json), []),
      autoPublish: Boolean(r.auto_publish),
      defaultTime: String(r.default_time),
      lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : undefined,
      lastGuid: r.last_guid ? String(r.last_guid) : undefined,
      lastError: r.last_error ? String(r.last_error) : undefined,
      enabled: Boolean(r.enabled),
      holdNextItems: Boolean(r.hold_next_items),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertRssFeed(
    input: Omit<RssFeedRecord, "id" | "holdNextItems" | "createdAt" | "updatedAt"> & { id?: string },
  ): RssFeedRecord {
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO rss_feeds (
        id, name, feed_url, channel_id, platforms_json, auto_publish, default_time, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        feed_url = excluded.feed_url,
        channel_id = excluded.channel_id,
        platforms_json = excluded.platforms_json,
        auto_publish = excluded.auto_publish,
        default_time = excluded.default_time,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.name,
      input.feedUrl,
      input.channelId,
      JSON.stringify(input.platforms),
      input.autoPublish ? 1 : 0,
      input.defaultTime || "10:00",
      input.enabled ? 1 : 0,
      now,
      now,
    );
    return this.listRssFeeds().find(f => f.id === id)!;
  }

  updateRssFeedSync(
    id: string,
    patch: { lastCheckedAt: string; lastGuid?: string; lastError?: string | null; holdNextItems?: false },
  ): void {
    this.db.prepare(`
      UPDATE rss_feeds SET last_checked_at = ?, last_guid = COALESCE(?, last_guid), last_error = ?,
        hold_next_items = COALESCE(?, hold_next_items), updated_at = ?
      WHERE id = ?
    `).run(
      patch.lastCheckedAt,
      patch.lastGuid ?? null,
      patch.lastError ?? null,
      patch.holdNextItems === false ? 0 : null,
      patch.lastCheckedAt,
      id,
    );
  }

  deleteRssFeed(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM rss_feeds WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  listWebhooks(): WebhookSubscription[] {
    const rows = this.db.prepare("SELECT * FROM webhooks ORDER BY name ASC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      targetUrl: String(r.target_url),
      secret: String(r.secret),
      events: safeJsonParse(String(r.events_json), []),
      enabled: Boolean(r.enabled),
      lastStatus: typeof r.last_status === "number" ? r.last_status : undefined,
      lastDeliveredAt: r.last_delivered_at ? String(r.last_delivered_at) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertWebhook(input: { id?: string; name: string; targetUrl: string; secret?: string; events: string[]; enabled?: boolean }): WebhookSubscription {
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    const secret = input.secret?.trim() || `whsec_${randomBytes(16).toString("hex")}`;
    this.db.prepare(`
      INSERT INTO webhooks (id, name, target_url, secret, events_json, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        target_url = excluded.target_url,
        events_json = excluded.events_json,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(id, input.name, input.targetUrl, secret, JSON.stringify(input.events), input.enabled ?? true ? 1 : 0, now, now);
    return this.listWebhooks().find(w => w.id === id)!;
  }

  recordWebhookDelivery(delivery: Omit<WebhookDelivery, "id">): void {
    const id = randomUUID();
    this.db.exec(`
      DELETE FROM webhook_deliveries
      WHERE id NOT IN (SELECT id FROM webhook_deliveries ORDER BY delivered_at DESC LIMIT 499)
    `);
    this.db.prepare(`
      INSERT INTO webhook_deliveries (id, webhook_id, event, payload_json, response_status, response_body, delivered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      delivery.webhookId,
      delivery.event,
      delivery.payloadJson,
      delivery.responseStatus ?? null,
      delivery.responseBody ?? null,
      delivery.deliveredAt,
    );
    this.db.prepare("UPDATE webhooks SET last_status = ?, last_delivered_at = ? WHERE id = ?").run(
      delivery.responseStatus ?? null,
      delivery.deliveredAt,
      delivery.webhookId,
    );
  }

  deleteWebhook(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM webhooks WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  enqueueFollowUpComment(input: {
    jobId: string;
    channelId: string;
    platform: string;
    commentText: string;
    dueAt: string;
  }): FollowUpComment {
    const record: FollowUpComment = {
      id: randomUUID(),
      ...input,
      status: "queued",
      createdAt: new Date().toISOString(),
    };
    this.db.prepare(`
      INSERT INTO follow_up_comments (id, job_id, channel_id, platform, comment_text, due_at, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, record.jobId, record.channelId, record.platform, record.commentText, record.dueAt, record.status, record.createdAt);
    return record;
  }

  listFollowUpComments(): FollowUpComment[] {
    const rows = this.db.prepare("SELECT * FROM follow_up_comments ORDER BY due_at ASC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      jobId: String(r.job_id),
      channelId: String(r.channel_id),
      platform: String(r.platform),
      commentText: String(r.comment_text),
      dueAt: String(r.due_at),
      status: String(r.status) as FollowUpComment["status"],
      postedAt: r.posted_at ? String(r.posted_at) : undefined,
      lastError: r.last_error ? String(r.last_error) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  // ---------------- API Keys ----------------

  createApiKey(name: string): { record: ApiKeyRecord; rawKey: string } {
    const rawKey = `vsp_live_${randomBytes(20).toString("hex")}`;
    const record: ApiKeyRecord = {
      id: randomUUID(),
      name: name.trim() || "Automation Key",
      keyPrefix: rawKey.slice(0, 14),
      keyHash: hashSecret(rawKey),
      createdAt: new Date().toISOString(),
    };
    this.db.prepare(`
      INSERT INTO api_keys (id, name, key_prefix, key_hash, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(record.id, record.name, record.keyPrefix, record.keyHash, record.createdAt);
    return { record, rawKey };
  }

  listApiKeys(): ApiKeyRecord[] {
    const rows = this.db.prepare("SELECT * FROM api_keys ORDER BY created_at DESC").all() as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      name: String(r.name),
      keyPrefix: String(r.key_prefix),
      keyHash: String(r.key_hash),
      createdAt: String(r.created_at),
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : undefined,
    }));
  }

  verifyApiKey(bearerToken: string): boolean {
    const hashed = hashSecret(bearerToken);
    const row = this.db.prepare("SELECT id FROM api_keys WHERE key_hash = ?").get(hashed) as { id: string } | undefined;
    if (!row) return false;
    this.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), row.id);
    return true;
  }

  deleteApiKey(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM api_keys WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  // ---------------- Analytics ----------------

  recordChannelSnapshot(input: Omit<ChannelAnalyticsSnapshot, "id">): ChannelAnalyticsSnapshot {
    const snap: ChannelAnalyticsSnapshot = { id: randomUUID(), ...input };
    this.db.prepare(`
      INSERT INTO analytics_channel_snapshots (
        id, channel_id, platform, captured_at, followers, total_views, total_likes, total_videos, note, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      snap.id,
      snap.channelId,
      snap.platform,
      snap.capturedAt,
      snap.followers ?? null,
      snap.totalViews ?? null,
      snap.totalLikes ?? null,
      snap.totalVideos ?? null,
      snap.note ?? null,
      JSON.stringify(snap.rawJson ?? {}),
    );
    return snap;
  }

  /**
   * The newest comparison with each platform's own list. A sync that could not read the list has none,
   * so the one before it stays. Posts that are no longer marked as published are left out.
   */
  listAccountChecks(): AccountCheck[] {
    const rows = this.db
      .prepare(`
        SELECT channel_id, platform, MAX(captured_at) AS captured_at, raw_json
        FROM analytics_channel_snapshots
        WHERE json_type(raw_json, '$.missingOnPlatform') = 'array'
        GROUP BY channel_id, platform
      `)
      .all() as Record<string, unknown>[];
    const isPublished = this.db.prepare("SELECT 1 FROM jobs WHERE id = ? AND status = 'published'");
    return rows
      .map(row => {
        const raw = JSON.parse(String(row.raw_json)) as { missingOnPlatform: AccountCheck["missing"]; zeroViewsNote?: string };
        return {
          channelId: String(row.channel_id),
          platform: String(row.platform),
          checkedAt: String(row.captured_at),
          missing: raw.missingOnPlatform.filter(post => isPublished.get(post.jobId)),
          note: raw.zeroViewsNote,
        };
      })
      .filter(check => check.missing.length > 0 || check.note);
  }

  listLatestChannelSnapshots(channelId?: string): ChannelAnalyticsSnapshot[] {
    const rows = (channelId
      ? this.db
          .prepare(`
            SELECT s.* FROM analytics_channel_snapshots s
            INNER JOIN (
              SELECT channel_id, platform, MAX(captured_at) AS max_ts
              FROM analytics_channel_snapshots WHERE channel_id = ? GROUP BY channel_id, platform
            ) latest ON s.channel_id = latest.channel_id AND s.platform = latest.platform AND s.captured_at = latest.max_ts
          `)
          .all(channelId)
      : this.db
          .prepare(`
            SELECT s.* FROM analytics_channel_snapshots s
            INNER JOIN (
              SELECT channel_id, platform, MAX(captured_at) AS max_ts
              FROM analytics_channel_snapshots GROUP BY channel_id, platform
            ) latest ON s.channel_id = latest.channel_id AND s.platform = latest.platform AND s.captured_at = latest.max_ts
          `)
          .all()) as Record<string, unknown>[];

    return rows.map(r => ({
      id: String(r.id),
      channelId: String(r.channel_id),
      platform: String(r.platform),
      capturedAt: String(r.captured_at),
      followers: typeof r.followers === "number" ? r.followers : undefined,
      totalViews: typeof r.total_views === "number" ? r.total_views : undefined,
      totalLikes: typeof r.total_likes === "number" ? r.total_likes : undefined,
      totalVideos: typeof r.total_videos === "number" ? r.total_videos : undefined,
      note: r.note ? String(r.note) : undefined,
      rawJson: safeJsonParse(String(r.raw_json ?? "{}"), {}),
    }));
  }

  listChannelSnapshotHistory(channelId?: string): ChannelAnalyticsSnapshot[] {
    const rows = (channelId
      ? this.db
          .prepare(
            "SELECT * FROM (SELECT * FROM analytics_channel_snapshots WHERE channel_id = ? ORDER BY captured_at DESC LIMIT 5000) ORDER BY captured_at ASC",
          )
          .all(channelId)
      : this.db
          .prepare(
            "SELECT * FROM (SELECT * FROM analytics_channel_snapshots ORDER BY captured_at DESC LIMIT 5000) ORDER BY captured_at ASC",
          )
          .all()) as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      channelId: String(r.channel_id),
      platform: String(r.platform),
      capturedAt: String(r.captured_at),
      followers: typeof r.followers === "number" ? r.followers : undefined,
      totalViews: typeof r.total_views === "number" ? r.total_views : undefined,
      totalLikes: typeof r.total_likes === "number" ? r.total_likes : undefined,
      totalVideos: typeof r.total_videos === "number" ? r.total_videos : undefined,
      note: r.note ? String(r.note) : undefined,
      rawJson: safeJsonParse(String(r.raw_json ?? "{}"), {}),
    }));
  }

  upsertVideoMetric(input: Omit<VideoAnalyticsMetric, "id" | "engagementRate">): VideoAnalyticsMetric {
    const existing = this.db
      .prepare(
        "SELECT id, views, likes, comments, shares, saves, avg_watch_seconds, retention_pct, viewed_vs_swiped_pct FROM analytics_video_metrics WHERE channel_id = ? AND platform = ? AND remote_id = ?",
      )
      .get(input.channelId, input.platform, input.remoteId) as
      | {
          id: string;
          views?: number;
          likes?: number;
          comments?: number;
          shares?: number;
          saves?: number;
          avg_watch_seconds?: number | null;
          retention_pct?: number | null;
          viewed_vs_swiped_pct?: number | null;
        }
      | undefined;
    const id = existing?.id ?? randomUUID();

    const finalViews = Math.max(input.views ?? 0, 0);
    const finalLikes = input.likes > 0 ? input.likes : Math.max(input.likes ?? 0, existing?.likes ?? 0);
    const finalComments = input.comments > 0 ? input.comments : Math.max(input.comments ?? 0, existing?.comments ?? 0);
    const finalShares = input.shares > 0 ? input.shares : Math.max(input.shares ?? 0, existing?.shares ?? 0);
    const finalSaves = input.saves > 0 ? input.saves : Math.max(input.saves ?? 0, existing?.saves ?? 0);
    const finalAvgWatch =
      typeof input.avgWatchSeconds === "number" && Number.isFinite(input.avgWatchSeconds)
        ? input.avgWatchSeconds
        : typeof existing?.avg_watch_seconds === "number"
          ? existing.avg_watch_seconds
          : undefined;
    const finalRetention =
      typeof input.retentionPct === "number" && Number.isFinite(input.retentionPct)
        ? input.retentionPct
        : typeof existing?.retention_pct === "number"
          ? existing.retention_pct
          : undefined;
    const finalViewedVsSwiped =
      typeof input.viewedVsSwipedPct === "number" && Number.isFinite(input.viewedVsSwipedPct)
        ? input.viewedVsSwipedPct
        : typeof existing?.viewed_vs_swiped_pct === "number"
          ? existing.viewed_vs_swiped_pct
          : undefined;

    const interactions = finalLikes + finalComments + finalShares + finalSaves;
    const engagementRate = finalViews > 0 ? Number(((interactions / finalViews) * 100).toFixed(2)) : 0;

    this.db.prepare(`
      INSERT INTO analytics_video_metrics (
        id, channel_id, platform, remote_id, title, url, published_at,
        views, likes, comments, shares, saves, avg_watch_seconds, retention_pct, viewed_vs_swiped_pct, engagement_rate, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_id, platform, remote_id) DO UPDATE SET
        title = excluded.title,
        url = COALESCE(excluded.url, analytics_video_metrics.url),
        published_at = COALESCE(excluded.published_at, analytics_video_metrics.published_at),
        views = excluded.views,
        likes = excluded.likes,
        comments = excluded.comments,
        shares = excluded.shares,
        saves = excluded.saves,
        avg_watch_seconds = COALESCE(excluded.avg_watch_seconds, analytics_video_metrics.avg_watch_seconds),
        retention_pct = COALESCE(excluded.retention_pct, analytics_video_metrics.retention_pct),
        viewed_vs_swiped_pct = COALESCE(excluded.viewed_vs_swiped_pct, analytics_video_metrics.viewed_vs_swiped_pct),
        engagement_rate = excluded.engagement_rate,
        captured_at = excluded.captured_at
    `).run(
      id,
      input.channelId,
      input.platform,
      input.remoteId,
      input.title,
      input.url ?? null,
      input.publishedAt ?? null,
      finalViews,
      finalLikes,
      finalComments,
      finalShares,
      finalSaves,
      finalAvgWatch ?? null,
      finalRetention ?? null,
      finalViewedVsSwiped ?? null,
      engagementRate,
      input.capturedAt,
    );
    return {
      ...input,
      id,
      views: finalViews,
      likes: finalLikes,
      comments: finalComments,
      shares: finalShares,
      saves: finalSaves,
      avgWatchSeconds: finalAvgWatch,
      retentionPct: finalRetention,
      viewedVsSwipedPct: finalViewedVsSwiped,
      engagementRate,
    };
  }

  listVideoMetrics(filters?: { channelId?: string; platform?: string }): VideoAnalyticsMetric[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters?.channelId) {
      clauses.push("channel_id = ?");
      params.push(filters.channelId);
    }
    if (filters?.platform) {
      clauses.push("platform = ?");
      params.push(filters.platform);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM analytics_video_metrics ${where} ORDER BY views DESC, captured_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(r => ({
      id: String(r.id),
      channelId: String(r.channel_id),
      platform: String(r.platform),
      remoteId: String(r.remote_id),
      title: String(r.title),
      url: r.url ? String(r.url) : undefined,
      publishedAt: r.published_at ? String(r.published_at) : undefined,
      views: Number(r.views ?? 0),
      likes: Number(r.likes ?? 0),
      comments: Number(r.comments ?? 0),
      shares: Number(r.shares ?? 0),
      saves: Number(r.saves ?? 0),
      avgWatchSeconds: typeof r.avg_watch_seconds === "number" ? r.avg_watch_seconds : undefined,
      retentionPct: typeof r.retention_pct === "number" ? r.retention_pct : undefined,
      viewedVsSwipedPct: typeof r.viewed_vs_swiped_pct === "number" ? r.viewed_vs_swiped_pct : undefined,
      engagementRate: Number(r.engagement_rate ?? 0),
      capturedAt: String(r.captured_at),
    }));
  }

  // ---------------- Channel Playbooks & Learnings ----------------

  private mapPlaybookRow(r: Record<string, unknown>): ChannelPlaybook {
    return {
      channelId: String(r.channel_id),
      targetDurationSec: String(r.target_duration_sec ?? ""),
      hookFormula: String(r.hook_formula ?? ""),
      winningLanes: safeJsonParse<string[]>(String(r.winning_lanes_json ?? "[]"), []),
      avoidPatterns: safeJsonParse<string[]>(String(r.avoid_patterns_json ?? "[]"), []),
      visualRules: safeJsonParse<string[]>(String(r.visual_rules_json ?? "[]"), []),
      packagingNotes: String(r.packaging_notes ?? ""),
      updatedAt: String(r.updated_at),
    };
  }

  getChannelPlaybook(channelId: string): ChannelPlaybook | undefined {
    const row = this.db
      .prepare("SELECT * FROM channel_playbooks WHERE channel_id = ?")
      .get(channelId) as Record<string, unknown> | undefined;
    return row ? this.mapPlaybookRow(row) : undefined;
  }

  listChannelPlaybooks(channelId?: string): ChannelPlaybook[] {
    const rows = (channelId
      ? this.db.prepare("SELECT * FROM channel_playbooks WHERE channel_id = ? ORDER BY updated_at DESC").all(channelId)
      : this.db.prepare("SELECT * FROM channel_playbooks ORDER BY channel_id ASC").all()) as Record<string, unknown>[];
    return rows.map(r => this.mapPlaybookRow(r));
  }

  upsertChannelPlaybook(input: {
    channelId: string;
    targetDurationSec?: string;
    hookFormula?: string;
    winningLanes?: string[];
    avoidPatterns?: string[];
    visualRules?: string[];
    packagingNotes?: string;
  }): ChannelPlaybook {
    const existing = this.getChannelPlaybook(input.channelId);
    const now = new Date().toISOString();
    const next: ChannelPlaybook = {
      channelId: input.channelId,
      targetDurationSec: input.targetDurationSec ?? existing?.targetDurationSec ?? "",
      hookFormula: input.hookFormula ?? existing?.hookFormula ?? "",
      winningLanes: input.winningLanes ?? existing?.winningLanes ?? [],
      avoidPatterns: input.avoidPatterns ?? existing?.avoidPatterns ?? [],
      visualRules: input.visualRules ?? existing?.visualRules ?? [],
      packagingNotes: input.packagingNotes ?? existing?.packagingNotes ?? "",
      updatedAt: now,
    };
    this.db
      .prepare(`
        INSERT INTO channel_playbooks (
          channel_id, target_duration_sec, hook_formula, winning_lanes_json,
          avoid_patterns_json, visual_rules_json, packaging_notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel_id) DO UPDATE SET
          target_duration_sec = excluded.target_duration_sec,
          hook_formula = excluded.hook_formula,
          winning_lanes_json = excluded.winning_lanes_json,
          avoid_patterns_json = excluded.avoid_patterns_json,
          visual_rules_json = excluded.visual_rules_json,
          packaging_notes = excluded.packaging_notes,
          updated_at = excluded.updated_at
      `)
      .run(
        next.channelId,
        next.targetDurationSec,
        next.hookFormula,
        JSON.stringify(next.winningLanes),
        JSON.stringify(next.avoidPatterns),
        JSON.stringify(next.visualRules),
        next.packagingNotes,
        next.updatedAt,
      );
    return next;
  }

  private mapLearningRow(r: Record<string, unknown>): ChannelLearning {
    return {
      id: String(r.id),
      channelId: String(r.channel_id),
      category: String(r.category) as LearningCategory,
      status: String(r.status) as LearningStatus,
      title: String(r.title),
      insight: String(r.insight),
      evidence: String(r.evidence ?? ""),
      actionRule: String(r.action_rule ?? ""),
      confidence: String(r.confidence) as LearningConfidence,
      sourcePeriod: String(r.source_period ?? ""),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listChannelLearnings(filters?: { channelId?: string; status?: LearningStatus }): ChannelLearning[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters?.channelId) {
      clauses.push("channel_id = ?");
      params.push(filters.channelId);
    }
    if (filters?.status) {
      clauses.push("status = ?");
      params.push(filters.status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM channel_learnings ${where} ORDER BY updated_at DESC, created_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(r => this.mapLearningRow(r));
  }

  upsertChannelLearning(input: {
    id?: string;
    channelId: string;
    category: LearningCategory;
    status?: LearningStatus;
    title: string;
    insight: string;
    evidence?: string;
    actionRule?: string;
    confidence?: LearningConfidence;
    sourcePeriod?: string;
  }): ChannelLearning {
    const existing = input.id
      ? (this.db.prepare("SELECT * FROM channel_learnings WHERE id = ?").get(input.id) as Record<string, unknown> | undefined)
      : undefined;
    const id = input.id?.trim() || randomUUID();
    const now = new Date().toISOString();
    const createdAt = existing?.created_at ? String(existing.created_at) : now;
    const record: ChannelLearning = {
      id,
      channelId: input.channelId,
      category: input.category,
      status: input.status ?? (existing?.status ? (String(existing.status) as LearningStatus) : "active"),
      title: input.title.trim(),
      insight: input.insight.trim(),
      evidence: (input.evidence ?? (existing?.evidence ? String(existing.evidence) : "")).trim(),
      actionRule: (input.actionRule ?? (existing?.action_rule ? String(existing.action_rule) : "")).trim(),
      confidence: input.confidence ?? (existing?.confidence ? (String(existing.confidence) as LearningConfidence) : "medium"),
      sourcePeriod: (input.sourcePeriod ?? (existing?.source_period ? String(existing.source_period) : "")).trim(),
      createdAt,
      updatedAt: now,
    };

    this.db
      .prepare(`
        INSERT INTO channel_learnings (
          id, channel_id, category, status, title, insight, evidence,
          action_rule, confidence, source_period, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          channel_id = excluded.channel_id,
          category = excluded.category,
          status = excluded.status,
          title = excluded.title,
          insight = excluded.insight,
          evidence = excluded.evidence,
          action_rule = excluded.action_rule,
          confidence = excluded.confidence,
          source_period = excluded.source_period,
          updated_at = excluded.updated_at
      `)
      .run(
        record.id,
        record.channelId,
        record.category,
        record.status,
        record.title,
        record.insight,
        record.evidence,
        record.actionRule,
        record.confidence,
        record.sourcePeriod,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  deleteChannelLearning(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM channel_learnings WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  private mapBenchmarkRow(r: Record<string, unknown>): ChannelBenchmark {
    const parseJsonArray = <T>(raw: unknown): T[] => {
      try {
        const parsed = JSON.parse(String(raw ?? "[]"));
        return Array.isArray(parsed) ? (parsed as T[]) : [];
      } catch {
        return [];
      }
    };
    const numOrUndef = (v: unknown): number | undefined =>
      typeof v === "number" && Number.isFinite(v) ? v : undefined;

    return {
      id: String(r.id),
      channelId: String(r.channel_id),
      platform: String(r.platform ?? "youtube"),
      handle: String(r.handle),
      displayName: String(r.display_name),
      channelUrl: String(r.channel_url),
      nicheNote: String(r.niche_note ?? ""),
      subscribers: numOrUndef(r.subscribers),
      totalViews: numOrUndef(r.total_views),
      totalVideos: numOrUndef(r.total_videos),
      avgRecentViews: numOrUndef(r.avg_recent_views),
      topVideos: parseJsonArray<BenchmarkVideoSample>(r.top_videos_json),
      takeaways: parseJsonArray<string>(r.takeaways_json).map(x => String(x)),
      lastSyncedAt: r.last_synced_at ? String(r.last_synced_at) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  getChannelBenchmark(id: string): ChannelBenchmark | undefined {
    const row = this.db.prepare("SELECT * FROM channel_benchmarks WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapBenchmarkRow(row) : undefined;
  }

  listChannelBenchmarks(channelId?: string): ChannelBenchmark[] {
    const rows = (
      channelId
        ? this.db
            .prepare("SELECT * FROM channel_benchmarks WHERE channel_id = ? ORDER BY updated_at DESC, created_at DESC")
            .all(channelId)
        : this.db
            .prepare("SELECT * FROM channel_benchmarks ORDER BY channel_id ASC, updated_at DESC, created_at DESC")
            .all()
    ) as Record<string, unknown>[];
    return rows.map(r => this.mapBenchmarkRow(r));
  }

  upsertChannelBenchmark(input: {
    id?: string;
    channelId: string;
    platform?: string;
    handle: string;
    displayName?: string;
    channelUrl?: string;
    nicheNote?: string;
    subscribers?: number;
    totalViews?: number;
    totalVideos?: number;
    avgRecentViews?: number;
    topVideos?: BenchmarkVideoSample[];
    takeaways?: string[];
    lastSyncedAt?: string;
  }): ChannelBenchmark {
    const platform = (input.platform?.trim() || "youtube").toLowerCase();
    const handle = input.handle.trim();
    const existingRow = (input.id
      ? this.db.prepare("SELECT * FROM channel_benchmarks WHERE id = ?").get(input.id)
      : this.db
          .prepare("SELECT * FROM channel_benchmarks WHERE channel_id = ? AND platform = ? AND lower(handle) = lower(?)")
          .get(input.channelId, platform, handle)) as Record<string, unknown> | undefined;
    const existing = existingRow ? this.mapBenchmarkRow(existingRow) : undefined;
    const now = new Date().toISOString();
    const record: ChannelBenchmark = {
      id: existing?.id ?? (input.id?.trim() || randomUUID()),
      channelId: existing?.channelId ?? input.channelId,
      platform,
      handle,
      displayName: (input.displayName ?? existing?.displayName ?? handle.replace(/^@/, "")).trim(),
      channelUrl: (input.channelUrl ?? existing?.channelUrl ?? "").trim(),
      nicheNote: (input.nicheNote ?? existing?.nicheNote ?? "").trim(),
      subscribers: input.subscribers ?? existing?.subscribers,
      totalViews: input.totalViews ?? existing?.totalViews,
      totalVideos: input.totalVideos ?? existing?.totalVideos,
      avgRecentViews: input.avgRecentViews ?? existing?.avgRecentViews,
      topVideos: input.topVideos ?? existing?.topVideos ?? [],
      takeaways: input.takeaways ?? existing?.takeaways ?? [],
      lastSyncedAt: input.lastSyncedAt ?? existing?.lastSyncedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.db
      .prepare(`
        INSERT INTO channel_benchmarks (
          id, channel_id, platform, handle, display_name, channel_url, niche_note,
          subscribers, total_views, total_videos, avg_recent_views,
          top_videos_json, takeaways_json, last_synced_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          platform = excluded.platform,
          handle = excluded.handle,
          display_name = excluded.display_name,
          channel_url = excluded.channel_url,
          niche_note = excluded.niche_note,
          subscribers = excluded.subscribers,
          total_views = excluded.total_views,
          total_videos = excluded.total_videos,
          avg_recent_views = excluded.avg_recent_views,
          top_videos_json = excluded.top_videos_json,
          takeaways_json = excluded.takeaways_json,
          last_synced_at = excluded.last_synced_at,
          updated_at = excluded.updated_at
      `)
      .run(
        record.id,
        record.channelId,
        record.platform,
        record.handle,
        record.displayName,
        record.channelUrl,
        record.nicheNote,
        record.subscribers ?? null,
        record.totalViews ?? null,
        record.totalVideos ?? null,
        record.avgRecentViews ?? null,
        JSON.stringify(record.topVideos),
        JSON.stringify(record.takeaways),
        record.lastSyncedAt ?? null,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  deleteChannelBenchmark(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM channel_benchmarks WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  saveOAuthToken(input: {
    channelId: string;
    platform: string;
    accountLabel?: string;
    accessToken: string;
    refreshToken?: string;
    scope?: string;
    expiresAt?: string;
  }): void {
    const now = new Date().toISOString();
    const existing = this.getOAuthToken(input.channelId, input.platform);
    const id = existing?.id ?? randomUUID();
    const refreshToken = input.refreshToken ?? existing?.refreshToken ?? null;
    this.db
      .prepare(`
        INSERT INTO oauth_tokens (
          id, channel_id, platform, account_label, access_token, refresh_token, scope, expires_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel_id, platform) DO UPDATE SET
          account_label = COALESCE(excluded.account_label, oauth_tokens.account_label),
          access_token = excluded.access_token,
          refresh_token = COALESCE(excluded.refresh_token, oauth_tokens.refresh_token),
          scope = COALESCE(excluded.scope, oauth_tokens.scope),
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.channelId,
        input.platform,
        input.accountLabel ?? existing?.accountLabel ?? null,
        input.accessToken,
        refreshToken,
        input.scope ?? existing?.scope ?? null,
        input.expiresAt ?? null,
        now,
      );
  }

  getOAuthToken(channelId: string, platform: string): {
    id: string;
    channelId: string;
    platform: string;
    accountLabel?: string;
    accessToken: string;
    refreshToken?: string;
    scope?: string;
    expiresAt?: string;
    updatedAt: string;
  } | undefined {
    const row = this.db
      .prepare("SELECT * FROM oauth_tokens WHERE channel_id = ? AND platform = ?")
      .get(channelId, platform) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      channelId: String(row.channel_id),
      platform: String(row.platform),
      accountLabel: row.account_label ? String(row.account_label) : undefined,
      accessToken: String(row.access_token),
      refreshToken: row.refresh_token ? String(row.refresh_token) : undefined,
      scope: row.scope ? String(row.scope) : undefined,
      expiresAt: row.expires_at ? String(row.expires_at) : undefined,
      updatedAt: String(row.updated_at),
    };
  }

  deleteOAuthToken(channelId: string, platform: string): boolean {
    const info = this.db
      .prepare("DELETE FROM oauth_tokens WHERE channel_id = ? AND platform = ?")
      .run(channelId, platform);
    return Number(info.changes ?? 0) > 0;
  }

  listOAuthConnections(channelId?: string): Array<{
    channelId: string;
    platform: string;
    accountLabel?: string;
    expiresAt?: string;
    updatedAt: string;
  }> {
    const rows = (channelId
      ? this.db
          .prepare("SELECT channel_id, platform, account_label, expires_at, updated_at FROM oauth_tokens WHERE channel_id = ?")
          .all(channelId)
      : this.db
          .prepare("SELECT channel_id, platform, account_label, expires_at, updated_at FROM oauth_tokens")
          .all()) as Record<string, unknown>[];
    return rows.map(r => ({
      channelId: String(r.channel_id),
      platform: String(r.platform),
      accountLabel: r.account_label ? String(r.account_label) : undefined,
      expiresAt: r.expires_at ? String(r.expires_at) : undefined,
      updatedAt: String(r.updated_at),
    }));
  }

  getSetting(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as { value?: string } | undefined;
    return row?.value !== undefined ? String(row.value) : undefined;
  }

  setSetting(key: string, value: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(key, value, now);
  }

  getAutomationSettings(): AutomationSettings {
    const readBool = (key: string, fallback: boolean): boolean => {
      const raw = this.getSetting(key);
      if (raw === undefined) return fallback;
      return raw === "true";
    };
    const readPositiveInt = (key: string, fallback: number, min: number, max: number): number => {
      const raw = Number(this.getSetting(key));
      if (!Number.isFinite(raw)) return fallback;
      return Math.min(max, Math.max(min, Math.round(raw)));
    };
    return {
      sessionWatchdogEnabled: readBool("session_watchdog_enabled", true),
      sessionWatchdogHours: readPositiveInt("session_watchdog_hours", 12, 1, 168),
      sessionWatchdogLastAt: this.getSetting("session_watchdog_last_at"),
      sessionWatchdogLastSummary: this.getSetting("session_watchdog_last_summary"),
      sessionWatchdogLastError: this.getSetting(MAINTENANCE_ERROR_KEYS.watchdog),
      analyticsAutoSyncEnabled: readBool("analytics_auto_sync_enabled", true),
      analyticsAutoSyncHours: readPositiveInt("analytics_auto_sync_hours", 24, 1, 168),
      analyticsAutoSyncLastAt: this.getSetting("analytics_auto_sync_last_at"),
      analyticsAutoSyncLastError: this.getSetting(MAINTENANCE_ERROR_KEYS.analytics),
      rssAutoSyncEnabled: readBool("rss_auto_sync_enabled", true),
      rssAutoSyncMinutes: readPositiveInt("rss_auto_sync_minutes", 60, 5, 1440),
      rssAutoSyncLastAt: this.getSetting("rss_auto_sync_last_at"),
      rssAutoSyncLastError: this.getSetting(MAINTENANCE_ERROR_KEYS.rss),
      commentsAutoSyncEnabled: readBool("comments_auto_sync_enabled", true),
      commentsAutoSyncMinutes: readPositiveInt("comments_auto_sync_minutes", 60, 10, 1440),
      commentsAutoSyncLastAt: this.getSetting("comments_auto_sync_last_at"),
      commentsAutoSyncLastError: this.getSetting(MAINTENANCE_ERROR_KEYS.comments),
      holdAfterOfflineMinutes: readPositiveInt(
        "hold_after_offline_minutes",
        HOLD_AFTER_OFFLINE_MINUTES.default,
        HOLD_AFTER_OFFLINE_MINUTES.min,
        HOLD_AFTER_OFFLINE_MINUTES.max,
      ),
    };
  }

  updateAutomationSettings(patch: Partial<AutomationSettings>): AutomationSettings {
    if (typeof patch.sessionWatchdogEnabled === "boolean") {
      this.setSetting("session_watchdog_enabled", patch.sessionWatchdogEnabled ? "true" : "false");
    }
    if (typeof patch.sessionWatchdogHours === "number" && Number.isFinite(patch.sessionWatchdogHours)) {
      this.setSetting("session_watchdog_hours", String(Math.min(168, Math.max(1, Math.round(patch.sessionWatchdogHours)))));
    }
    if (typeof patch.sessionWatchdogLastAt === "string") {
      this.setSetting("session_watchdog_last_at", patch.sessionWatchdogLastAt);
    }
    if (typeof patch.sessionWatchdogLastSummary === "string") {
      this.setSetting("session_watchdog_last_summary", patch.sessionWatchdogLastSummary);
    }
    if (typeof patch.analyticsAutoSyncEnabled === "boolean") {
      this.setSetting("analytics_auto_sync_enabled", patch.analyticsAutoSyncEnabled ? "true" : "false");
    }
    if (typeof patch.analyticsAutoSyncHours === "number" && Number.isFinite(patch.analyticsAutoSyncHours)) {
      this.setSetting("analytics_auto_sync_hours", String(Math.min(168, Math.max(1, Math.round(patch.analyticsAutoSyncHours)))));
    }
    if (typeof patch.analyticsAutoSyncLastAt === "string") {
      this.setSetting("analytics_auto_sync_last_at", patch.analyticsAutoSyncLastAt);
    }
    if (typeof patch.rssAutoSyncEnabled === "boolean") {
      this.setSetting("rss_auto_sync_enabled", patch.rssAutoSyncEnabled ? "true" : "false");
    }
    if (typeof patch.rssAutoSyncMinutes === "number" && Number.isFinite(patch.rssAutoSyncMinutes)) {
      this.setSetting("rss_auto_sync_minutes", String(Math.min(1440, Math.max(5, Math.round(patch.rssAutoSyncMinutes)))));
    }
    if (typeof patch.rssAutoSyncLastAt === "string") {
      this.setSetting("rss_auto_sync_last_at", patch.rssAutoSyncLastAt);
    }
    if (typeof patch.commentsAutoSyncEnabled === "boolean") {
      this.setSetting("comments_auto_sync_enabled", patch.commentsAutoSyncEnabled ? "true" : "false");
    }
    if (typeof patch.commentsAutoSyncMinutes === "number" && Number.isFinite(patch.commentsAutoSyncMinutes)) {
      this.setSetting("comments_auto_sync_minutes", String(Math.min(1440, Math.max(10, Math.round(patch.commentsAutoSyncMinutes)))));
    }
    if (typeof patch.commentsAutoSyncLastAt === "string") {
      this.setSetting("comments_auto_sync_last_at", patch.commentsAutoSyncLastAt);
    }
    if (typeof patch.holdAfterOfflineMinutes === "number" && Number.isFinite(patch.holdAfterOfflineMinutes)) {
      const { min, max } = HOLD_AFTER_OFFLINE_MINUTES;
      this.setSetting(
        "hold_after_offline_minutes",
        String(Math.min(max, Math.max(min, Math.round(patch.holdAfterOfflineMinutes)))),
      );
    }
    return this.getAutomationSettings();
  }

  /** What went wrong the last time a background job ran. A run that works clears it. */
  setMaintenanceError(step: MaintenanceStep, message: string | undefined): void {
    const key = MAINTENANCE_ERROR_KEYS[step];
    if (!message) {
      this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(key);
      return;
    }
    this.setSetting(key, message.split("\n")[0].slice(0, 200));
  }

  // ---------------- Channel Comments Inbox ----------------

  private mapCommentRow(r: Record<string, unknown>): ChannelComment {
    return {
      id: String(r.id),
      channelId: String(r.channel_id),
      platform: String(r.platform),
      remoteCommentId: String(r.remote_comment_id),
      videoRemoteId: String(r.video_remote_id ?? ""),
      videoTitle: String(r.video_title ?? ""),
      videoUrl: String(r.video_url ?? ""),
      commentUrl: String(r.comment_url ?? ""),
      authorName: String(r.author_name),
      authorHandle: String(r.author_handle ?? ""),
      authorAvatarUrl: String(r.author_avatar_url ?? ""),
      text: String(r.text),
      publishedLabel: String(r.published_label ?? ""),
      publishedAt: r.published_at ? String(r.published_at) : undefined,
      likeCount: Number(r.like_count ?? 0),
      replyCount: Number(r.reply_count ?? 0),
      likedByOwner: Number(r.liked_by_owner ?? 0) === 1,
      heartedByOwner: Number(r.hearted_by_owner ?? 0) === 1,
      repliedByOwner: Number(r.replied_by_owner ?? 0) === 1,
      ownerReplyText: String(r.owner_reply_text ?? ""),
      ownerRepliedAt: r.owner_replied_at ? String(r.owner_replied_at) : undefined,
      isRead: Number(r.is_read ?? 0) === 1,
      isDismissed: Number(r.is_dismissed ?? 0) === 1,
      isHandled: Number(r.is_handled ?? 0) === 1,
      replies: safeJsonParse<CommentReplyItem[]>(String(r.replies_json ?? "[]"), []),
      firstSeenAt: String(r.first_seen_at),
      lastSyncedAt: String(r.last_synced_at),
    };
  }

  getChannelComment(id: string): ChannelComment | undefined {
    const row = this.db.prepare("SELECT * FROM channel_comments WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapCommentRow(row) : undefined;
  }

  private commentWhere(filters: CommentFilters): { where: string; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters.dismissedOnly || filters.state === "dismissed") {
      clauses.push("is_dismissed = 1");
    } else if (!filters.includeDismissed) {
      clauses.push("is_dismissed = 0");
    }
    if (filters.channelId && filters.channelId !== "all") {
      clauses.push("channel_id = ?");
      params.push(filters.channelId);
    }
    if (filters.platform && filters.platform !== "all") {
      clauses.push("platform = ?");
      params.push(filters.platform);
    }
    if (filters.unreadOnly || filters.state === "unread") clauses.push("is_read = 0");
    if (filters.handledOnly || filters.state === "handled") clauses.push("is_handled = 1");
    if (filters.state === "replied") clauses.push("replied_by_owner = 1");
    if (filters.needsReplyOnly || filters.state === "needs_reply") clauses.push(NEEDS_REPLY);
    return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
  }

  listChannelComments(filters: CommentFilters = {}): ChannelComment[] {
    const { where, params } = this.commentWhere(filters);
    const limit = Math.min(250, Math.max(1, filters.limit ?? 100));
    const offset = Math.max(0, Math.floor(filters.offset ?? 0));
    const rows = this.db
      .prepare(
        `SELECT * FROM channel_comments ${where} ORDER BY is_read ASC, is_handled ASC, replied_by_owner ASC, first_seen_at DESC, id ASC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Record<string, unknown>[];
    return rows.map(r => this.mapCommentRow(r));
  }

  /** How many comments match, without the limit of one page. */
  countChannelComments(filters: CommentFilters = {}): number {
    const { where, params } = this.commentWhere(filters);
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM channel_comments ${where}`).get(...params) as { count: number };
    return Number(row.count);
  }

  upsertChannelComment(input: {
    channelId: string;
    platform: string;
    remoteCommentId: string;
    videoRemoteId?: string;
    videoTitle?: string;
    videoUrl?: string;
    commentUrl?: string;
    authorName: string;
    authorHandle?: string;
    authorAvatarUrl?: string;
    text: string;
    publishedLabel?: string;
    publishedAt?: string;
    likeCount?: number;
    replyCount?: number;
    likedByOwner?: boolean;
    heartedByOwner?: boolean;
    repliedByOwner?: boolean;
    ownerReplyText?: string;
    ownerRepliedAt?: string;
    replies?: CommentReplyItem[];
    authoritativeReplyState?: boolean;
    isRead?: boolean;
    isHandled?: boolean;
    syncedAt?: string;
  }): { comment: ChannelComment; created: boolean } {
    const platform = input.platform.trim().toLowerCase();
    const remoteCommentId = input.remoteCommentId.trim();
    const existingRow = this.db
      .prepare("SELECT * FROM channel_comments WHERE channel_id = ? AND platform = ? AND remote_comment_id = ?")
      .get(input.channelId, platform, remoteCommentId) as Record<string, unknown> | undefined;
    const existing = existingRow ? this.mapCommentRow(existingRow) : undefined;
    const now = input.syncedAt ?? new Date().toISOString();

    const existingReplies = existing?.replies ?? [];
    let mergedReplies: CommentReplyItem[] = existingReplies;
    if (Array.isArray(input.replies)) {
      const byId = new Map<string, CommentReplyItem>();
      const bySig = new Map<string, CommentReplyItem>();
      for (const er of existingReplies) {
        if (er.id) byId.set(er.id, er);
        const sig = `${er.authorName.trim().toLowerCase()}|${er.text.trim().slice(0, 80).toLowerCase()}`;
        bySig.set(sig, er);
      }
      const nextList: CommentReplyItem[] = [];
      const seenKeys = new Set<string>();
      for (const ir of input.replies) {
        const cleanText = ir.text.trim();
        if (!cleanText) continue;
        const sig = `${ir.authorName.trim().toLowerCase()}|${cleanText.slice(0, 80).toLowerCase()}`;
        const prev = (ir.id ? byId.get(ir.id) : undefined) ?? bySig.get(sig);
        const id = ir.id || prev?.id || `r_${createHash("sha256").update(sig).digest("hex").slice(0, 12)}`;
        if (seenKeys.has(id) || seenKeys.has(sig)) continue;
        seenKeys.add(id);
        seenKeys.add(sig);
        nextList.push({
          id,
          authorName: ir.authorName.trim() || prev?.authorName || "Viewer",
          authorHandle: (ir.authorHandle || prev?.authorHandle || "").trim(),
          authorAvatarUrl: (ir.authorAvatarUrl || prev?.authorAvatarUrl || "").trim(),
          text: cleanText,
          publishedLabel: (ir.publishedLabel || prev?.publishedLabel || "").trim(),
          publishedAt: ir.publishedAt ?? prev?.publishedAt,
          likeCount: Math.max(0, ir.likeCount ?? prev?.likeCount ?? 0),
          likedByOwner: input.authoritativeReplyState ? Boolean(ir.likedByOwner) : Boolean(prev?.likedByOwner || ir.likedByOwner),
          heartedByOwner: input.authoritativeReplyState ? Boolean(ir.heartedByOwner) : Boolean(prev?.heartedByOwner || ir.heartedByOwner),
          isOwnerReply: Boolean(ir.isOwnerReply),
          commentUrl: ir.commentUrl || prev?.commentUrl,
        });
      }
      // Preserve locally posted owner replies not yet returned in scraped list
      for (const er of existingReplies) {
        if (!er.isOwnerReply) continue;
        const sig = `${er.authorName.trim().toLowerCase()}|${er.text.trim().slice(0, 80).toLowerCase()}`;
        if (!seenKeys.has(er.id) && !seenKeys.has(sig)) {
          const textMatches = nextList.some(n => n.isOwnerReply && n.text.trim() === er.text.trim());
          if (!textMatches) {
            nextList.push(er);
            seenKeys.add(er.id);
          }
        }
      }
      mergedReplies = nextList;
    }

    const latestOwnerReply = [...mergedReplies].reverse().find(r => r.isOwnerReply);
    const ownerReplyText = existing?.ownerReplyText || input.ownerReplyText || latestOwnerReply?.text || "";
    const ownerRepliedAt = existing?.ownerRepliedAt ?? input.ownerRepliedAt ?? latestOwnerReply?.publishedAt;
    const repliedByOwner = input.authoritativeReplyState
      ? Boolean(input.repliedByOwner || ownerReplyText || mergedReplies.some(r => r.isOwnerReply))
      : Boolean(existing?.repliedByOwner || input.repliedByOwner || mergedReplies.some(r => r.isOwnerReply));

    const allOwnedChannels = this.listChannels();
    const isSelfAuthor = this.isCommentAuthoredByAnyOwnedChannel(
      input.authorName,
      input.authorHandle,
      allOwnedChannels,
    );
    const nextIsRead = Boolean(existing?.isRead || input.isRead || isSelfAuthor);
    const nextIsHandled = Boolean(existing?.isHandled || input.isHandled || isSelfAuthor);

    const record: ChannelComment = {
      id: existing?.id ?? randomUUID(),
      channelId: input.channelId,
      platform,
      remoteCommentId,
      videoRemoteId: (input.videoRemoteId ?? existing?.videoRemoteId ?? "").trim(),
      videoTitle: (input.videoTitle || existing?.videoTitle || "").trim(),
      videoUrl: (input.videoUrl || existing?.videoUrl || "").trim(),
      commentUrl: (input.commentUrl || existing?.commentUrl || "").trim(),
      authorName: input.authorName.trim() || existing?.authorName || "Viewer",
      authorHandle: (input.authorHandle || existing?.authorHandle || "").trim(),
      authorAvatarUrl: (input.authorAvatarUrl || existing?.authorAvatarUrl || "").trim(),
      text: input.text.trim(),
      publishedLabel: (input.publishedLabel || existing?.publishedLabel || "").trim(),
      publishedAt: input.publishedAt ?? existing?.publishedAt,
      likeCount: input.likeCount ?? existing?.likeCount ?? 0,
      replyCount: Math.max(input.replyCount ?? existing?.replyCount ?? 0, mergedReplies.length),
      likedByOwner: input.authoritativeReplyState ? Boolean(input.likedByOwner) : Boolean(existing?.likedByOwner || input.likedByOwner),
      heartedByOwner: input.authoritativeReplyState ? Boolean(input.heartedByOwner) : Boolean(existing?.heartedByOwner || input.heartedByOwner),
      repliedByOwner,
      ownerReplyText,
      ownerRepliedAt,
      isRead: nextIsRead,
      isDismissed: existing?.isDismissed ?? false,
      isHandled: nextIsHandled,
      replies: mergedReplies,
      firstSeenAt: existing?.firstSeenAt ?? now,
      lastSyncedAt: now,
    };

    this.db
      .prepare(`
        INSERT INTO channel_comments (
          id, channel_id, platform, remote_comment_id, video_remote_id, video_title, video_url, comment_url,
          author_name, author_handle, author_avatar_url, text, published_label, published_at,
          like_count, reply_count, liked_by_owner, hearted_by_owner, replied_by_owner,
          owner_reply_text, owner_replied_at, is_read, is_dismissed, is_handled, replies_json, first_seen_at, last_synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel_id, platform, remote_comment_id) DO UPDATE SET
          video_remote_id = CASE WHEN excluded.video_remote_id != '' THEN excluded.video_remote_id ELSE channel_comments.video_remote_id END,
          video_title = CASE WHEN excluded.video_title != '' THEN excluded.video_title ELSE channel_comments.video_title END,
          video_url = CASE WHEN excluded.video_url != '' THEN excluded.video_url ELSE channel_comments.video_url END,
          comment_url = CASE WHEN excluded.comment_url != '' THEN excluded.comment_url ELSE channel_comments.comment_url END,
          author_name = excluded.author_name,
          author_handle = CASE WHEN excluded.author_handle != '' THEN excluded.author_handle ELSE channel_comments.author_handle END,
          author_avatar_url = CASE WHEN excluded.author_avatar_url != '' THEN excluded.author_avatar_url ELSE channel_comments.author_avatar_url END,
          text = excluded.text,
          published_label = CASE WHEN excluded.published_label != '' THEN excluded.published_label ELSE channel_comments.published_label END,
          published_at = COALESCE(excluded.published_at, channel_comments.published_at),
          like_count = excluded.like_count,
          reply_count = excluded.reply_count,
          liked_by_owner = excluded.liked_by_owner,
          hearted_by_owner = excluded.hearted_by_owner,
          replied_by_owner = excluded.replied_by_owner,
          owner_reply_text = CASE WHEN channel_comments.owner_reply_text != '' THEN channel_comments.owner_reply_text ELSE excluded.owner_reply_text END,
          owner_replied_at = COALESCE(channel_comments.owner_replied_at, excluded.owner_replied_at),
          is_read = CASE WHEN excluded.is_read = 1 THEN 1 ELSE channel_comments.is_read END,
          is_handled = CASE WHEN excluded.is_handled = 1 THEN 1 ELSE channel_comments.is_handled END,
          replies_json = excluded.replies_json,
          last_synced_at = excluded.last_synced_at
      `)
      .run(
        record.id,
        record.channelId,
        record.platform,
        record.remoteCommentId,
        record.videoRemoteId,
        record.videoTitle,
        record.videoUrl,
        record.commentUrl,
        record.authorName,
        record.authorHandle,
        record.authorAvatarUrl,
        record.text,
        record.publishedLabel,
        record.publishedAt ?? null,
        record.likeCount,
        record.replyCount,
        record.likedByOwner ? 1 : 0,
        record.heartedByOwner ? 1 : 0,
        record.repliedByOwner ? 1 : 0,
        record.ownerReplyText,
        record.ownerRepliedAt ?? null,
        record.isRead ? 1 : 0,
        record.isDismissed ? 1 : 0,
        record.isHandled ? 1 : 0,
        JSON.stringify(record.replies),
        record.firstSeenAt,
        record.lastSyncedAt,
      );

    return { comment: record, created: !existing };
  }

  markCommentRead(id: string, isRead = true): ChannelComment | undefined {
    const existing = this.getChannelComment(id);
    if (!existing) return undefined;
    this.db.prepare("UPDATE channel_comments SET is_read = ? WHERE id = ?").run(isRead ? 1 : 0, id);
    return { ...existing, isRead };
  }

  markAllCommentsRead(channelId?: string, platform?: string): number {
    const wanted = [
      ["channel_id", channelId],
      ["platform", platform],
    ].filter((entry): entry is [string, string] => Boolean(entry[1]) && entry[1] !== "all");
    const res = this.db
      .prepare(`UPDATE channel_comments SET is_read = 1 WHERE is_dismissed = 0 AND is_read = 0 ${wanted.map(([column]) => `AND ${column} = ?`).join(" ")}`)
      .run(...wanted.map(([, value]) => value));
    return Number(res.changes ?? 0);
  }

  markCommentHandled(id: string, isHandled = true): ChannelComment | undefined {
    const existing = this.getChannelComment(id);
    if (!existing) return undefined;
    if (isHandled) {
      this.db.prepare("UPDATE channel_comments SET is_handled = 1, is_read = 1 WHERE id = ?").run(id);
      return { ...existing, isHandled: true, isRead: true };
    }
    this.db.prepare("UPDATE channel_comments SET is_handled = 0 WHERE id = ?").run(id);
    return { ...existing, isHandled: false };
  }

  dismissComment(id: string): boolean {
    return Number(this.db.prepare("UPDATE channel_comments SET is_dismissed = 1, is_read = 1 WHERE id = ?").run(id).changes ?? 0) > 0;
  }

  restoreComment(id: string): ChannelComment | undefined {
    const existing = this.getChannelComment(id);
    if (!existing) return undefined;
    this.db.prepare("UPDATE channel_comments SET is_dismissed = 0 WHERE id = ?").run(id);
    return { ...existing, isDismissed: false };
  }

  recordCommentReaction(
    id: string,
    patch: { likedByOwner?: boolean; heartedByOwner?: boolean; likeCount?: number },
  ): ChannelComment | undefined {
    const existing = this.getChannelComment(id);
    if (!existing) return undefined;
    const likedByOwner = patch.likedByOwner !== undefined ? patch.likedByOwner : existing.likedByOwner;
    const heartedByOwner = patch.heartedByOwner !== undefined ? patch.heartedByOwner : existing.heartedByOwner;
    const likeCount = patch.likeCount !== undefined ? patch.likeCount : existing.likeCount;
    this.db
      .prepare("UPDATE channel_comments SET liked_by_owner = ?, hearted_by_owner = ?, like_count = ?, is_read = 1 WHERE id = ?")
      .run(likedByOwner ? 1 : 0, heartedByOwner ? 1 : 0, likeCount, id);
    return { ...existing, likedByOwner, heartedByOwner, likeCount, isRead: true };
  }

  recordCommentReplyReaction(
    commentId: string,
    replyId: string,
    patch: { likedByOwner?: boolean; heartedByOwner?: boolean; likeCount?: number },
  ): ChannelComment | undefined {
    const existing = this.getChannelComment(commentId);
    if (!existing) return undefined;
    const idx = existing.replies.findIndex(r => r.id === replyId);
    if (idx < 0) return undefined;
    const target = existing.replies[idx];
    const updatedReply: CommentReplyItem = {
      ...target,
      likedByOwner: patch.likedByOwner !== undefined ? patch.likedByOwner : target.likedByOwner,
      heartedByOwner: patch.heartedByOwner !== undefined ? patch.heartedByOwner : target.heartedByOwner,
      likeCount: patch.likeCount !== undefined ? Math.max(0, patch.likeCount) : target.likeCount,
    };
    const nextReplies = [...existing.replies];
    nextReplies[idx] = updatedReply;
    this.db
      .prepare("UPDATE channel_comments SET replies_json = ?, is_read = 1 WHERE id = ?")
      .run(JSON.stringify(nextReplies), commentId);
    return { ...existing, replies: nextReplies, isRead: true };
  }

  recordCommentReply(
    id: string,
    replyText: string,
    ownerAuthor?: { name?: string; handle?: string },
  ): ChannelComment | undefined {
    const existing = this.getChannelComment(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    const cleanReply = replyText.trim();
    const nextReplies = [...existing.replies];
    const alreadyPresent = nextReplies.some(r => r.isOwnerReply && r.text.trim() === cleanReply);
    if (!alreadyPresent) {
      nextReplies.push({
        id: `local_${randomUUID().slice(0, 12)}`,
        authorName: ownerAuthor?.name?.trim() || "You",
        authorHandle: ownerAuthor?.handle?.trim() || "",
        authorAvatarUrl: "",
        text: cleanReply,
        publishedLabel: "just now",
        publishedAt: now,
        likeCount: 0,
        likedByOwner: false,
        heartedByOwner: false,
        isOwnerReply: true,
        commentUrl: existing.commentUrl || existing.videoUrl,
      });
    }
    const nextReplyCount = Math.max(existing.replyCount + (alreadyPresent ? 0 : 1), nextReplies.length);
    this.db
      .prepare(
        "UPDATE channel_comments SET replied_by_owner = 1, owner_reply_text = ?, owner_replied_at = ?, reply_count = ?, replies_json = ?, is_read = 1 WHERE id = ?",
      )
      .run(cleanReply, now, nextReplyCount, JSON.stringify(nextReplies), id);
    return {
      ...existing,
      repliedByOwner: true,
      ownerReplyText: cleanReply,
      ownerRepliedAt: now,
      replyCount: nextReplyCount,
      replies: nextReplies,
      isRead: true,
    };
  }

  private isCommentAuthoredByAnyOwnedChannel(
    authorName: string,
    authorHandle: string | undefined,
    ownedChannels: ChannelConfig[],
  ): boolean {
    if (ownedChannels.length === 0) return false;
    const norm = (raw?: string) => (raw ?? "").trim().replace(/^@+|^u\//i, "").toLowerCase().replace(/\s+/g, " ");
    const slug = (raw?: string) => norm(raw).replace(/[^a-z0-9]/g, "");
    const authorTokens = [norm(authorHandle), norm(authorName)].filter(Boolean);
    const ownerTokens = ownedChannels
      .flatMap(ch => [norm(ch.name), ...ch.connections.map(c => norm(c.handle))])
      .filter(Boolean);
    for (const a of authorTokens) {
      for (const o of ownerTokens) {
        if (a === o) return true;
        const aSlug = slug(a);
        const oSlug = slug(o);
        if (aSlug.length >= 4 && aSlug === oSlug) return true;
      }
    }
    return false;
  }

  markSelfAuthoredCommentsHandled(): number {
    const ownedChannels = this.listChannels();
    const rows = this.db
      .prepare("SELECT id, channel_id, author_name, author_handle FROM channel_comments WHERE is_handled = 0 OR is_read = 0")
      .all() as Array<{ id: string; channel_id: string; author_name: string; author_handle: string }>;
    let updated = 0;
    const stmt = this.db.prepare("UPDATE channel_comments SET is_handled = 1, is_read = 1 WHERE id = ?");
    for (const row of rows) {
      if (this.isCommentAuthoredByAnyOwnedChannel(String(row.author_name ?? ""), String(row.author_handle ?? ""), ownedChannels)) {
        stmt.run(row.id);
        updated += 1;
      }
    }
    return updated;
  }

  commentSummary(channelId?: string): CommentInboxSummary {
    const scoped = channelId && channelId !== "all";
    const whereActive = scoped ? "WHERE is_dismissed = 0 AND channel_id = ?" : "WHERE is_dismissed = 0";
    const whereDismissed = scoped ? "WHERE is_dismissed = 1 AND channel_id = ?" : "WHERE is_dismissed = 1";
    const selectCols = `
      COUNT(*) AS totalCount,
      SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unreadCount,
      SUM(CASE WHEN is_read = 0 AND ${NEEDS_REPLY} THEN 1 ELSE 0 END) AS unreadNeedsReplyCount,
      SUM(CASE WHEN ${NEEDS_REPLY} THEN 1 ELSE 0 END) AS needsReplyCount,
      SUM(CASE WHEN replied_by_owner = 1 THEN 1 ELSE 0 END) AS repliedCount,
      SUM(CASE WHEN is_handled = 1 THEN 1 ELSE 0 END) AS handledCount,
      MAX(last_synced_at) AS lastSyncedAt
    `;
    const row = (scoped
      ? this.db
          .prepare(`SELECT ${selectCols} FROM channel_comments ${whereActive}`)
          .get(channelId)
      : this.db
          .prepare(`SELECT ${selectCols} FROM channel_comments ${whereActive}`)
          .get()) as Record<string, unknown>;
    const disRow = (scoped
      ? this.db.prepare(`SELECT COUNT(*) AS dismissedCount FROM channel_comments ${whereDismissed}`).get(channelId)
      : this.db.prepare(`SELECT COUNT(*) AS dismissedCount FROM channel_comments ${whereDismissed}`).get()) as Record<string, unknown>;
    return {
      totalCount: Number(row?.totalCount ?? 0),
      unreadCount: Number(row?.unreadCount ?? 0),
      unreadNeedsReplyCount: Number(row?.unreadNeedsReplyCount ?? 0),
      needsReplyCount: Number(row?.needsReplyCount ?? 0),
      repliedCount: Number(row?.repliedCount ?? 0),
      handledCount: Number(row?.handledCount ?? 0),
      dismissedCount: Number(disRow?.dismissedCount ?? 0),
      lastSyncedAt: row?.lastSyncedAt ? String(row.lastSyncedAt) : this.getSetting("comments_auto_sync_last_at"),
      byChannel: this.commentCountsByChannel(),
    };
  }

  /** Real counts for every channel. The web app only gets the newest comments of all channels together. */
  private commentCountsByChannel(): Record<string, CommentChannelCounts> {
    const rows = this.db
      .prepare(`
        SELECT channel_id,
          SUM(CASE WHEN is_dismissed = 0 THEN 1 ELSE 0 END) AS totalCount,
          SUM(CASE WHEN is_dismissed = 0 AND is_read = 0 THEN 1 ELSE 0 END) AS unreadCount,
          SUM(CASE WHEN is_dismissed = 0 AND ${NEEDS_REPLY} THEN 1 ELSE 0 END) AS needsReplyCount,
          SUM(CASE WHEN is_dismissed = 0 AND replied_by_owner = 1 THEN 1 ELSE 0 END) AS repliedCount,
          SUM(CASE WHEN is_dismissed = 0 AND is_handled = 1 THEN 1 ELSE 0 END) AS handledCount,
          SUM(CASE WHEN is_dismissed = 1 THEN 1 ELSE 0 END) AS dismissedCount
        FROM channel_comments GROUP BY channel_id
      `)
      .all() as Array<Record<string, unknown>>;
    return Object.fromEntries(
      rows.map(({ channel_id, ...counts }) => [
        String(channel_id),
        Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, Number(value)])) as unknown as CommentChannelCounts,
      ]),
    );
  }

  // ---------------- AI Reply Settings ----------------

  getResolvedAiConfig(): ResolvedAiConfig {
    const rawProvider = (this.getSetting("ai_provider") || process.env.VESPERA_AI_PROVIDER || "gemini").trim().toLowerCase();
    const provider: AiProviderKind = rawProvider === "openai_compatible" ? "openai_compatible" : "gemini";
    const defaultModel = provider === "gemini" ? "gemini-4-neon" : "google/gemini-2.5-flash";
    const defaultBaseUrl =
      provider === "openai_compatible"
        ? "https://openrouter.ai/api/v1"
        : "https://generativelanguage.googleapis.com/v1beta";

    const model = (this.getSetting("ai_model") || process.env.VESPERA_AI_MODEL || defaultModel).trim() || defaultModel;
    const rawBaseUrl = (this.getSetting("ai_base_url") || process.env.VESPERA_AI_BASE_URL || defaultBaseUrl).trim();
    const baseUrl = (rawBaseUrl || defaultBaseUrl).replace(/\/+$/, "");
    const customInstructions = this.getSetting("ai_custom_instructions") ?? "";

    const storedKey =
      provider === "gemini"
        ? (this.getSetting("ai_api_key_gemini") ?? "").trim()
        : (this.getSetting("ai_api_key_openai") ?? "").trim();

    if (storedKey) {
      return {
        provider,
        model,
        baseUrl,
        customInstructions,
        apiKey: storedKey,
        keySource: "settings",
      };
    }

    const envKey =
      provider === "gemini"
        ? (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim()
        : (process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY || "").trim();

    if (envKey) {
      return {
        provider,
        model,
        baseUrl,
        customInstructions,
        apiKey: envKey,
        keySource: "env",
      };
    }

    return {
      provider,
      model,
      baseUrl,
      customInstructions,
      apiKey: "",
      keySource: "none",
    };
  }

  getAiReplySettings(): AiReplySettings {
    const cfg = this.getResolvedAiConfig();
    return {
      provider: cfg.provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      customInstructions: cfg.customInstructions,
      hasApiKey: Boolean(cfg.apiKey),
      keySource: cfg.keySource,
      keyMasked: cfg.apiKey ? maskApiKey(cfg.apiKey) : undefined,
    };
  }

  updateAiReplySettings(patch: {
    provider?: AiProviderKind;
    model?: string;
    baseUrl?: string;
    customInstructions?: string;
    apiKey?: string;
    clearApiKey?: boolean;
  }): AiReplySettings {
    const current = this.getResolvedAiConfig();
    const nextProvider: AiProviderKind =
      patch.provider === "openai_compatible" || patch.provider === "gemini"
        ? patch.provider
        : current.provider;

    if (patch.provider === "openai_compatible" || patch.provider === "gemini") {
      this.setSetting("ai_provider", patch.provider);
    }
    if (typeof patch.model === "string") {
      this.setSetting("ai_model", patch.model.trim());
    }
    if (typeof patch.baseUrl === "string") {
      this.setSetting("ai_base_url", patch.baseUrl.trim().replace(/\/+$/, ""));
    }
    if (typeof patch.customInstructions === "string") {
      this.setSetting("ai_custom_instructions", patch.customInstructions.trim());
    }

    const keySettingName = nextProvider === "gemini" ? "ai_api_key_gemini" : "ai_api_key_openai";
    if (patch.clearApiKey) {
      this.db.prepare("DELETE FROM app_settings WHERE key = ?").run(keySettingName);
    } else if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
      this.setSetting(keySettingName, patch.apiKey.trim());
    }

    return this.getAiReplySettings();
  }

  statusSummary(): {
    channels: number;
    connections: number;
    signedInConnections: number;
    jobsByStatus: Record<string, number>;
    totalJobs: number;
    pausedJobs: number;
  } {
    const counts: Record<string, number> = {
      draft: 0,
      queued: 0,
      held: 0,
      running: 0,
      scheduled: 0,
      published: 0,
      needs_login: 0,
      needs_human_action: 0,
      failed: 0,
      cancelled: 0,
    };
    const rows = this.db.prepare("SELECT status, COUNT(*) AS count FROM jobs GROUP BY status").all() as Array<{
      status: string;
      count: number;
    }>;
    for (const row of rows) counts[row.status] = Number(row.count);
    const count = (sql: string) => Number((this.db.prepare(sql).get() as { count: number }).count);
    return {
      channels: count("SELECT COUNT(*) AS count FROM channels"),
      connections: count("SELECT COUNT(*) AS count FROM channel_connections WHERE enabled <> 0"),
      signedInConnections: count(
        "SELECT COUNT(*) AS count FROM channel_connections WHERE enabled <> 0 AND session_status = 'signed_in'",
      ),
      jobsByStatus: counts,
      totalJobs: rows.reduce((total, row) => total + Number(row.count), 0),
      pausedJobs: this.countPausedJobs(),
    };
  }
}

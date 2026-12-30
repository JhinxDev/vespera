export type AdapterKind =
  | "edge_studio"
  | "youtube_api"
  | "x_api"
  | "instagram_graph_api"
  | "threads_api"
  | "webhook"
  | "custom_web";

export type SessionState =
  | "signed_in"
  | "wrong_account"
  | "logged_out"
  | "challenge"
  | "unconnected"
  | "unknown";

export type JobStatus =
  | "draft"
  | "queued"
  | "held"
  | "running"
  | "scheduled"
  | "published"
  | "failed"
  | "needs_login"
  | "needs_human_action"
  | "cancelled";

export type PlatformCategory =
  | "priority"
  | "social"
  | "community"
  | "publishing"
  | "custom";

export interface PlatformDefinition {
  id: string;
  name: string;
  shortCode: string;
  category: PlatformCategory;
  accentHex: string;
  loginUrl: string;
  composeUrl: string;
  analyticsUrl?: string;
  featuredOrder?: number;
  supportsVideo: boolean;
  supportsScheduling: boolean;
  supportsSubreddit: boolean;
  supportsCustomThumbnail: boolean;
  supportsFirstComment: boolean;
  authModes: AdapterKind[];
  builtIn: boolean;
  notes?: string;
  createdAt: string;
}

export interface GroupConfig {
  id: string;
  name: string;
  color: string;
  createdAt: string;
}

export type AuthMethod = "live_browser" | "oauth" | "cookie_sync" | "unknown";

export type ChannelCadenceMode = "scheduled" | "ad_hoc";

export type YouTubeVisibility = "public" | "unlisted" | "private";

export interface ChannelConnection {
  id: string;
  channelId: string;
  platform: string;
  handle: string;
  enabled: boolean;
  adapter: AdapterKind;
  customLoginUrl?: string;
  customComposeUrl?: string;
  customAnalyticsUrl?: string;
  webhookUrl?: string;
  sessionStatus: SessionState;
  authMethod?: AuthMethod;
  observedHandle?: string;
  lastCheckedAt?: string;
  evidenceFile?: string;
  sessionNote?: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationSettings {
  sessionWatchdogEnabled: boolean;
  sessionWatchdogHours: number;
  sessionWatchdogLastAt?: string;
  sessionWatchdogLastSummary?: string;
  /** Set while the last run of that background job failed. */
  sessionWatchdogLastError?: string;
  analyticsAutoSyncEnabled: boolean;
  analyticsAutoSyncHours: number;
  analyticsAutoSyncLastAt?: string;
  analyticsAutoSyncLastError?: string;
  rssAutoSyncEnabled: boolean;
  rssAutoSyncMinutes: number;
  rssAutoSyncLastAt?: string;
  rssAutoSyncLastError?: string;
  commentsAutoSyncEnabled: boolean;
  commentsAutoSyncMinutes: number;
  commentsAutoSyncLastAt?: string;
  commentsAutoSyncLastError?: string;
  /** Posts that came due while Vespera was off for longer than this are held. */
  holdAfterOfflineMinutes: number;
}

export type MaintenanceStep = "rss" | "watchdog" | "analytics" | "comments";

/** The last time Vespera was off for longer than the limit. */
export interface OfflineBreak {
  /** Missing when the database does not say when Vespera last ran. */
  startedAt?: string;
  endedAt: string;
}

export interface ChannelConfig {
  id: string;
  name: string;
  groupId?: string;
  timezone: string;
  defaultPostTime: string;
  cadenceMode: ChannelCadenceMode;
  profileDir: string;
  connections: ChannelConnection[];
  createdAt: string;
  updatedAt: string;
}

export interface PublishJobPayload {
  title?: string;
  description?: string;
  caption?: string;
  postText?: string;
  hashtags?: string[];
  tags?: string[];
  category?: string;
  videoLanguage?: string;
  visibility?: YouTubeVisibility;
  subreddit?: string;
  thumbnailPath?: string;
  captionsPath?: string;
  madeForKids?: boolean;
  aiDisclosure?: boolean;
  signatureId?: string;
  postingSetId?: string;
  repeatIntervalDays?: number;
  repeatCount?: number;
  repeatMax?: number;
  delayCommentMinutes?: number;
  followUpComment?: string;
  method?: string;
  remoteDeletedAt?: string;
  deletedRemoteId?: string;
  replacesJobId?: string;
  replacesRemoteId?: string;
  replacedByJobId?: string;
  replacedByRemoteId?: string;
}

export interface PublishJob {
  id: string;
  idempotencyKey: string;
  channelId: string;
  videoId: string;
  currentVersionId: string;
  episode: string;
  title: string;
  platform: string;
  handle: string;
  adapter: AdapterKind;
  targetDate: string;
  publishAt: string;
  publishNowIfPastSlot: boolean;
  videoPath: string;
  videoSha256: string;
  videoBytes: number;
  coverPath?: string;
  coverSha256?: string;
  status: JobStatus;
  remoteId?: string;
  remoteUrl?: string;
  lastError?: string;
  nextRetryAt?: string;
  evidencePaths: string[];
  attemptsCount: number;
  payload: PublishJobPayload;
  createdAt: string;
  updatedAt: string;
  executedAt?: string;
  /** When Vespera last put this post on hold. */
  heldAt?: string;
  /** When someone last asked for this post to go out: a release, a retry or a new time. */
  confirmedAt?: string;
  /** Set as long as an upload of this post is running, whatever its status says. */
  uploadingSince?: string;
}

export interface PublishAttempt {
  id: string;
  jobId: string;
  adapter: AdapterKind;
  startedAt: string;
  finishedAt: string;
  outcome: JobStatus | "released" | "dry_run_ok" | "reconciled_receipt" | "remote_deleted";
  remoteId?: string;
  remoteUrl?: string;
  screenshotFile?: string;
  message: string;
}

export interface FollowUpComment {
  id: string;
  jobId: string;
  channelId: string;
  platform: string;
  commentText: string;
  dueAt: string;
  status: "queued" | "posted" | "failed" | "skipped";
  postedAt?: string;
  lastError?: string;
  createdAt: string;
}

export interface PostingSet {
  id: string;
  name: string;
  timezone: string;
  slots: Array<{ dayOfWeek: number; time: string }>;
  platforms: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SignatureRecord {
  id: string;
  name: string;
  channelId?: string;
  platform?: string;
  body: string;
  autoAppend: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationPlug {
  id: string;
  name: string;
  scope: "internal" | "global";
  channelId?: string;
  triggerType: "on_publish" | "on_milestone_views" | "on_crosspost" | "on_rss_item";
  actionType: "follow_up_comment" | "append_signature" | "cross_post" | "webhook_notify";
  config: Record<string, unknown>;
  enabled: boolean;
  lastRunAt?: string;
  runsCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface RssFeedRecord {
  id: string;
  name: string;
  feedUrl: string;
  channelId: string;
  platforms: string[];
  autoPublish: boolean;
  defaultTime: string;
  lastCheckedAt?: string;
  lastGuid?: string;
  lastError?: string;
  enabled: boolean;
  /** Set by a long break until the feed was read once, because those items may be public already. */
  holdNextItems: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookSubscription {
  id: string;
  name: string;
  targetUrl: string;
  secret: string;
  events: string[];
  enabled: boolean;
  lastStatus?: number;
  lastDeliveredAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  event: string;
  payloadJson: string;
  responseStatus?: number;
  responseBody?: string;
  deliveredAt: string;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface ChannelAnalyticsSnapshot {
  id: string;
  channelId: string;
  platform: string;
  capturedAt: string;
  followers?: number;
  totalViews?: number;
  totalLikes?: number;
  totalVideos?: number;
  note?: string;
  rawJson: Record<string, unknown>;
}

export interface VideoAnalyticsMetric {
  id: string;
  channelId: string;
  platform: string;
  remoteId: string;
  title: string;
  url?: string;
  publishedAt?: string;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  saves: number;
  avgWatchSeconds?: number;
  retentionPct?: number;
  viewedVsSwipedPct?: number;
  engagementRate: number;
  capturedAt: string;
}

export type LearningCategory =
  | "hook"
  | "topic"
  | "pacing"
  | "visual"
  | "packaging"
  | "distribution"
  | "experiment";

export type LearningStatus = "active" | "testing" | "retired";
export type LearningConfidence = "high" | "medium" | "low";

export interface ChannelPlaybook {
  channelId: string;
  targetDurationSec: string;
  hookFormula: string;
  winningLanes: string[];
  avoidPatterns: string[];
  visualRules: string[];
  packagingNotes: string;
  updatedAt: string;
}

export interface ChannelLearning {
  id: string;
  channelId: string;
  category: LearningCategory;
  status: LearningStatus;
  title: string;
  insight: string;
  evidence: string;
  actionRule: string;
  confidence: LearningConfidence;
  sourcePeriod: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecentPublishedPerformance {
  jobId: string;
  channelId: string;
  episode: string;
  targetDate: string;
  platform: string;
  title: string;
  remoteId?: string;
  remoteUrl?: string;
  views: number;
  likes: number;
  comments: number;
  engagementRate: number;
  avgWatchSeconds?: number;
  retentionPct?: number;
  viewedVsSwipedPct?: number;
  hasMetric: boolean;
}

export interface ChannelPlatformAnalytics {
  platform: string;
  handle: string;
  enabled: boolean;
  sessionStatus: SessionState;
  followers?: number;
  views: number;
  likes: number;
  comments: number;
  videos?: number;
  trackedVideos: number;
  avgEngagementRate: number;
  extraLabel?: string;
  extraValue?: number;
  lastCapturedAt?: string;
  note?: string;
  syncOk: boolean;
}

/** What the platform's own list of posts says about an account. */
export interface AccountCheck {
  channelId: string;
  platform: string;
  checkedAt: string;
  /** Posts that Vespera has as published, but that the platform does not list. */
  missing: Array<{ jobId: string; title: string; publishAt: string }>;
  /** Such as "TikTok shows 0 views on all 8 videos". */
  note?: string;
}

export interface ChannelAnalyticsGroup {
  channelId: string;
  channelName: string;
  timezone: string;
  defaultPostTime: string;
  cadenceMode: ChannelCadenceMode;
  totalFollowers: number;
  totalViews: number;
  totalLikes: number;
  totalComments: number;
  totalVideos: number;
  trackedVideos: number;
  avgEngagementRate: number;
  publishedJobs: number;
  queuedJobs: number;
  queuedEpisodes: number;
  publishedEpisodes: number;
  attentionEpisodes?: number;
  failedJobs: number;
  /** Waiting posts whose account is switched off. The other counts leave them out. */
  pausedCount: number;
  nextPublishAt?: string;
  activePlatformCount: number;
  pausedPlatformCount: number;
  topVideo?: VideoAnalyticsMetric;
  platforms: ChannelPlatformAnalytics[];
}

export type AnalyticsRange = "7d" | "30d" | "90d" | "all";
export type AnalyticsGranularity = "daily" | "weekly" | "monthly";

export interface AnalyticsTimeBucket {
  key: string;
  label: string;
  startDate: string;
  endDate: string;
  viewsGained: number;
  followersGained: number;
  totalViews: number;
  totalFollowers: number;
  daysCovered: number;
}

export interface ChannelPeriodDelta {
  channelId: string;
  viewsGained: number;
  followersGained: number;
  viewsPerDay: number;
  viewsPerWeek: number;
}

export interface AnalyticsTimeSeries {
  range: AnalyticsRange;
  granularity: AnalyticsGranularity;
  startDate?: string;
  endDate?: string;
  elapsedDays: number;
  viewsGained: number;
  followersGained: number;
  viewsPerDay: number;
  viewsPerWeek: number;
  momentum: "growing" | "steady" | "flat";
  buckets: AnalyticsTimeBucket[];
  channelDeltas: Record<string, ChannelPeriodDelta>;
}

export interface BenchmarkVideoSample {
  id: string;
  title: string;
  url: string;
  views: number;
  viewsText?: string;
  isShort: boolean;
  hookStyle: string;
}

export interface ChannelBenchmark {
  id: string;
  channelId: string;
  platform: string;
  handle: string;
  displayName: string;
  channelUrl: string;
  nicheNote: string;
  subscribers?: number;
  totalViews?: number;
  totalVideos?: number;
  avgRecentViews?: number;
  topVideos: BenchmarkVideoSample[];
  takeaways: string[];
  lastSyncedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommentReplyItem {
  id: string;
  authorName: string;
  authorHandle: string;
  authorAvatarUrl: string;
  text: string;
  publishedLabel: string;
  publishedAt?: string;
  likeCount: number;
  likedByOwner: boolean;
  heartedByOwner: boolean;
  isOwnerReply: boolean;
  commentUrl?: string;
}

export interface ChannelComment {
  id: string;
  channelId: string;
  platform: string;
  remoteCommentId: string;
  videoRemoteId: string;
  videoTitle: string;
  videoUrl: string;
  commentUrl: string;
  authorName: string;
  authorHandle: string;
  authorAvatarUrl: string;
  text: string;
  publishedLabel: string;
  publishedAt?: string;
  likeCount: number;
  replyCount: number;
  likedByOwner: boolean;
  heartedByOwner: boolean;
  repliedByOwner: boolean;
  ownerReplyText: string;
  ownerRepliedAt?: string;
  isRead: boolean;
  isDismissed: boolean;
  isHandled: boolean;
  replies: CommentReplyItem[];
  firstSeenAt: string;
  lastSyncedAt: string;
}

export interface YouTubeMonetizationSnapshot {
  source: "youtube_studio_earn" | "estimated_from_sync";
  subscribers?: number;
  watchHours365d?: number;
  shortsViews90d?: number;
  uploads90d?: number;
  twoStepEnabled?: boolean;
  noActiveStrikes?: boolean;
  countryNotSet?: boolean;
  channelStayedToWatchPct?: number;
  scrapedAt?: string;
}

export interface YouTubeMonetizationProgress {
  channelId: string;
  channelName: string;
  handle: string;
  dataSource: "youtube_studio_earn" | "estimated_from_sync";
  lastSyncedAt?: string;
  subscribers: number;
  watchHours365d?: number;
  shortsViews90d: number;
  uploads90d: number;
  tier1SubTarget: 500;
  tier1WatchHoursTarget: 3000;
  tier1ShortsViewsTarget: 3000000;
  tier1UploadsTarget: 3;
  tier1SubPct: number;
  tier1SecondaryPct: number;
  tier1Eligible: boolean;
  tier2SubTarget: 1000;
  tier2WatchHoursTarget: 4000;
  tier2ShortsViewsTarget: 10000000;
  tier2SubPct: number;
  tier2WatchHoursPct: number;
  tier2ShortsViewsPct: number;
  tier2SecondaryPct: number;
  tier2BestPath: "shorts_views" | "watch_hours";
  tier2Eligible: boolean;
  subsRemainingForFull: number;
  shortsViewsRemainingForFull: number;
  watchHoursRemainingForFull?: number;
  subsPerDay: number;
  viewsPerDay: number;
  estDaysTo1000Subs?: number;
  estDaysTo10MShorts?: number;
  /** Why there is no forecast. */
  estDaysTo1000SubsReason?: string;
  estDaysTo10MShortsReason?: string;
  twoStepEnabled?: boolean;
  noActiveStrikes?: boolean;
  countryNotSet?: boolean;
  channelStayedToWatchPct?: number;
}

export interface SeriesCohortSummary {
  channelId: string;
  cohort: string;
  episodeCount: number;
  measuredCount: number;
  totalViews: number;
  avgViews: number;
  medianViews: number;
  avgEngagementRate: number;
  avgViewedVsSwipedPct?: number;
  avgRetentionPct?: number;
  firstDate: string;
  lastDate: string;
}

export interface CommentChannelCounts {
  totalCount: number;
  unreadCount: number;
  /** No reply from the channel and not marked as done, read or not. */
  needsReplyCount: number;
  repliedCount: number;
  handledCount: number;
  dismissedCount: number;
}

export interface CommentInboxSummary extends CommentChannelCounts {
  /** Needs a reply and is new. */
  unreadNeedsReplyCount: number;
  lastSyncedAt?: string;
  /** By channel id, whatever channel the other counts are for. */
  byChannel: Record<string, CommentChannelCounts>;
}

export interface VideoIntelligenceReport {
  generatedAt: string;
  hasLiveData: boolean;
  summary: {
    trackedVideos: number;
    totalViews: number;
    totalFollowers: number;
    totalLikes: number;
    totalComments: number;
    avgEngagementRate: number;
    topPlatform?: string;
  };
  channelBreakdown: ChannelAnalyticsGroup[];
  platformBreakdown: Array<{
    platform: string;
    followers: number;
    views: number;
    videos: number;
    avgEngagementRate: number;
    lastCapturedAt?: string;
  }>;
  topVideos: Array<VideoAnalyticsMetric & { coverAvailable: boolean; matchedJobId?: string }>;
  titleInsights: Array<{
    bucket: string;
    count: number;
    avgViews: number;
    avgEngagementRate: number;
  }>;
  crossPlatformGaps: Array<{
    videoId: string;
    title: string;
    channelId: string;
    presentOn: string[];
    missingOn: string[];
  }>;
  takeaways: string[];
  recentPerformance: RecentPublishedPerformance[];
  retentionSummary: {
    measuredVideos: number;
    avgRetentionPct?: number;
    avgViewedVsSwipedPct?: number;
    avgWatchSeconds?: number;
    channelStayedToWatchPct?: number;
  };
  playbooks: ChannelPlaybook[];
  learnings: ChannelLearning[];
  timeSeries: AnalyticsTimeSeries;
  benchmarks: ChannelBenchmark[];
  monetization: YouTubeMonetizationProgress[];
  cohorts: SeriesCohortSummary[];
  markdownBrief: string;
}

export interface SessionCheckResult {
  channelId: string;
  platform: string;
  status: SessionState;
  expectedHandle: string;
  observedHandle?: string;
  observedChannelId?: string;
  checkedAt: string;
  url?: string;
  screenshotFile?: string;
  note?: string;
}

export interface ExecutionResult {
  status: JobStatus;
  dryRun?: boolean;
  wrongAccount?: boolean;
  observedHandle?: string;
  observedChannelId?: string;
  remoteId?: string;
  remoteUrl?: string;
  screenshotFile?: string;
  message: string;
}

export interface RemoteDeleteResult {
  ok: boolean;
  status: "deleted" | "already_missing" | "dry_run_ok" | "needs_login" | "needs_human_action" | "failed";
  channelId: string;
  platform: string;
  remoteId: string;
  jobId?: string;
  dryRun?: boolean;
  wrongAccount?: boolean;
  observedHandle?: string;
  observedChannelId?: string;
  screenshotFile?: string;
  message: string;
}

export interface ReplaceVideoResult {
  ok: boolean;
  status: "replaced" | "published_old_delete_failed" | "dry_run_ok" | "needs_login" | "needs_human_action" | "failed";
  oldJobId: string;
  oldRemoteId?: string;
  newJobId?: string;
  newRemoteId?: string;
  newRemoteUrl?: string;
  oldVideoPreserved: boolean;
  publishResult?: ExecutionResult;
  deleteResult?: RemoteDeleteResult;
  message: string;
}

export interface LiveBrowserSession {
  active: boolean;
  channelId: string;
  platform?: string;
  url: string;
  startedAt: string;
  expiresAt: string;
  viewerPath: string;
  engine?: "kasmvnc" | "novnc";
}

export interface ChannelsFileDocument {
  groups?: Array<{ id: string; name: string; color?: string }>;
  customPlatforms?: Array<Partial<PlatformDefinition> & { id: string; name: string; loginUrl: string }>;
  channels: Array<{
    id: string;
    name: string;
    groupId?: string;
    timezone?: string;
    defaultPostTime?: string;
    cadenceMode?: ChannelCadenceMode;
    profileDir?: string;
    connections: Array<{
      platform: string;
      handle: string;
      enabled?: boolean;
      adapter?: AdapterKind;
      customLoginUrl?: string;
      customComposeUrl?: string;
      customAnalyticsUrl?: string;
      webhookUrl?: string;
      metadata?: Record<string, unknown>;
    }>;
  }>;
}

export interface ManifestTarget {
  platform?: string;
  handle?: string;
  method?: string;
  title?: string;
  description?: string;
  caption?: string;
  postText?: string;
  hashtags?: string[];
  tags?: string[];
  category?: string;
  videoLanguage?: string;
  visibility?: YouTubeVisibility;
  subreddit?: string;
  scheduleAt?: string;
  publishNowIfPastSlot?: boolean;
  madeForKids?: boolean;
  alteredContentDisclosure?: boolean;
  aiGeneratedDisclosure?: boolean;
  aiLabel?: boolean;
  coverPath?: string;
  thumbnailPath?: string;
}

export interface PublishingManifest {
  deliverables: Array<{
    channelId: string;
    videoId: string;
    currentVersionId: string;
    episode: string;
    title: string;
    targetDate: string;
    publishAtToronto: string;
    publishNowIfPastSlot?: boolean;
    files: {
      videoPath: string;
      videoSha256: string;
      videoBytes: number;
      coverPath?: string;
      coverSha256?: string;
    };
    platforms: Record<string, ManifestTarget | undefined>;
  }>;
}

export interface ExistingReceipt {
  channelId: string;
  videoId: string;
  platform: string;
  targetDate: string;
  status: JobStatus;
  remoteId?: string;
  remoteUrl?: string;
  publishedAtToronto?: string;
  scheduledAtToronto?: string;
  verifiedEvidence?: {
    screenshot?: string;
  };
}

export type AiProviderKind = "gemini" | "openai_compatible";

export interface AiReplySettings {
  provider: AiProviderKind;
  model: string;
  baseUrl: string;
  customInstructions: string;
  hasApiKey: boolean;
  keySource: "settings" | "env" | "none";
  keyMasked?: string;
}

export interface CommentReplySuggestion {
  label: string;
  text: string;
}

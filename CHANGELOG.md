# Changelog

All notable changes to Vespera are documented in this file.

## Unreleased

## 1.14.3 - 2026-12-30

- **The Text You See Is the Text That Goes Out**: posts on X always used the general caption and left out the text for X that the app shows and saves. Edits to a post for X had no effect. X now gets its own text, and a Reddit post that goes out through the Reddit app gets the text you edited.
- **Every Hashtag Once**: hashtags that are in the text already are no longer added a second time below it. YouTube descriptions now get the hashtags from the hashtag field too.
- **Signatures Stay Whole**: a signature goes below exactly the text that is published, and only when it is not in there already. On X it is left out when it does not fit, instead of ending in half a link.
- **New TikTok Videos**: TikTok checks a new video before others can see it. Vespera now says that, instead of only "Only you can see it".

## 1.14.2 - 2026-12-30

- **Emojis in YouTube Comments**: YouTube draws emojis as pictures, so Vespera left them out, and a comment with nothing but an emoji could not be read at all. Both show up now, and comments that are saved already stay the same ones.
- **Empty Comment Lists**: a YouTube video whose comment list is empty no longer counts as "could not be read" in every sync.

## 1.14.1 - 2026-12-30

- **Right Number at the Top**: the bar at the top counts a video as published when one of its posts went back to draft, the same as the queue does.
- **Removing an Account Is Safe**: posts that are due and wait for a sign-in go on hold when their account is removed. Before, the next sign-in of another account on that platform could have published them there.
- **Replacing a Video**: the text fields are locked while the new video uploads, because it goes out with the text that is saved.
- **New Channel and Channel Time**: trying again after an account could not be added no longer adds the others twice, and the time fields are locked while they are being saved.

## 1.14.0 - 2026-12-30

- **Published Means It Is Really Out**: after the click on Post, TikTok sometimes asks "Continue to post?". Nobody answered, Vespera waited a few seconds and saved the post as published, although it never went out. Vespera now answers that question once, and a TikTok post counts as published only when it shows up in TikTok Studio's own list, which also gives its link. YouTube, X, Instagram, Facebook, Reddit and Threads have to show that a post went out as well. Without that proof, the post asks you to check it and nothing publishes it again.
- **Posts That Never Appeared Are Named**: every analytics sync compares your TikTok posts with TikTok's own list. The overview names the ones that TikTok does not have, and says when all new videos of an account get no views. A post that could not be confirmed right after its upload is settled by itself once TikTok lists it.
- **Back to Draft**: a post that is marked as published but never went out can go back to draft in the web app, with `PATCH /api/jobs/:id` or with the new MCP tool `vespera_mark_not_published`. Its history keeps a note, and publishing it again still has to be confirmed.
- **Much Faster**: answers are compressed, and data that did not change is not sent again. The app loads a tenth of the data that it did before, each view loads when you open it, covers arrive as small pictures instead of the 4K originals, and the page no longer jumps while it loads. The app also uses its own fonts now, so it asks no other server for anything.
- **New Overview**: it starts with what needs you, and is quiet when nothing does. Below that come the next posts by day, how the last ones did, and one list of your channels that says how far each one is planned.
- **Clearer Views**: queue, calendar, analytics, comments, channels and automations are easier to read, work on a phone and in the light theme, and can be used with the keyboard. Every delete asks first.
- **Queue and Calendar**: the queue has lists for posts that are paused and posts that are not on the platform. `+N more` in the calendar opens that day, and on a phone the month is a list of days. Moving several posts gives each channel the time on its own clock. `Run due posts` always covers all channels, and says so.
- **Comments Stay Open Until You Are Done**: reading a comment no longer takes it off `Needs Reply`. It stays there until you answer it or mark it as done. Counts cover all comments instead of the newest 80, and a reply that you are writing always belongs to the comment you see. Replies and likes go to exactly that comment, or nothing is sent.
- **Switched-Off Accounts**: posts that wait on an account that is switched off now show as paused. They no longer count as next, overdue or planned. When you switch the account on again, posts whose time has passed go on hold instead of going out all at once. Removing one of two accounts on a platform is as careful. Checking an account, or starting a sign-in without finishing it, no longer switches it on.
- **Bulk Actions Touch Only What You See**: `Retry` used to retry all failed posts if the selected ones were hidden by a filter. A post that someone cancelled or changed since the page was loaded stays as it is, and the app says so. `Reschedule` starts with a time that is still to come and refuses one that has passed, because those posts would go out right away. `Run due posts` says when a post did not go out.
- **Nothing Goes Out With Old Text**: a post with changes that you have not saved cannot be published before you save them, and what you type stays when the post changes elsewhere.
- **Channel Time You Can Change**: the usual posting time and the time zone of a channel are in its settings now, and the time zone comes from a list. A wrong one is refused, and a new channel never replaces one with the same name.
- **Honest Numbers**: a page that does not load keeps your old numbers instead of replacing them with zero, and no longer changes whether an account counts as signed in. One broken account no longer stops the sync for the others. Forecasts that rest on too little data are gone and say why. A sync of similar channels names the ones that it could not read.
- **Other Websites Stay Out**: Vespera has no sign-in, so a page that you open in the same browser could send it commands. Vespera now refuses requests that come from another website. Scripts, the CLI and agents are not affected. Posts accept only video, picture and caption files, and addresses for browsers and webhooks have to start with `http://` or `https://`.
- **Rules for New Posts**: YouTube, TikTok and Instagram posts need a video before they can be queued. The calendar day and the publishing time always belong together, and a date that does not exist is refused. A scheduled YouTube upload stops before the last click if its date or time could not be set.
- **Background Work That Cannot Get Stuck**: uploads, checks and syncs end after a time limit, and Automations shows what went wrong. Feeds no longer skip entries, repeating posts keep their local time when the clocks change, and follow-up comments say that you have to post them yourself.
- **Live Browser**: it no longer opens a profile that an upload or a check is using, and connecting another account than the channel expects is refused.
- **Container and Deploy**: finished browser processes are cleaned up, browser caches stay small, and the deploy script waits for a running upload, stops if a post is due within five minutes, and copies the database first.
- **Dependency Updates**: `vite` 8.4.6, `@vitejs/plugin-react` 6.4.0, `tsx` 4.23.18 and `lucide-react` 1.96.0. New: `sharp` for the small covers, and the fonts Inter and Plus Jakarta Sans.

## 1.13.1 - 2026-12-25

- **No Second Try After the Click on Post**: if something goes wrong after Vespera has clicked Post, Publish or Share, nobody can tell from outside whether the post is public. Vespera used to try again after 5, 15 and 30 minutes, which could publish it up to four times. Now the post gets the status `needs_human_action` and says that it may be public already, and nothing publishes it again until you have checked. This covers TikTok, YouTube, X, Instagram, Facebook, Reddit and Threads in the browser, the Instagram, Threads and Reddit APIs, and webhooks. Errors before the click are still tried again.
- **Posts That May Be Public Wait for You**: `Retry` and a new time for several posts leave them out, and say how many (`maybePublic`). The same goes for posts that were out once and are only cancelled in Vespera. The post drawer asks before it publishes such a post or puts one that is out back in the queue. If Vespera restarts during an upload, the post stays stopped and an alert goes out, also if someone put it back in the queue during that upload.
- **Old Pages and Scripts Cannot Publish Twice**: to publish a post again that is out or may be public, `POST /api/jobs/:id/run` and `PATCH /api/jobs/:id` now need its status as `expectedStatus` and also `publishAgain: true`. Without them the answer is `409`, and it says what to send. Reload pages that are still open from before the update.
- **One Upload at a Time**: while a post is being uploaded, it cannot be started a second time or deleted. Cancelling it, putting it back in the queue and publishing it used to send both versions. You can still cancel, move or change a post during its upload, but that only counts if the upload fails, and the web app and the API now say so (`notice`, and `uploading` for several posts).
- **Typos Stop a Command**: every CLI command refuses options that it does not know. `worker --dryrun` used to publish for real. The commands also notice when npm kept an option for itself because the `--` in front of it is missing. The MCP tools and the REST requests that publish or delete in public refuse unknown fields as well, and a limit has to be a whole number from 1.
- **Questions Before You Delete or Cancel**: the trash button in the post drawer, and `Cancel` and `Delete` for several posts in the queue, now ask first and say what will happen.
- **Replacing a Video**: if the upload of the new video fails, it no longer goes out later by itself. A second request for the same video does not upload it again, also if the old video was kept or could not be deleted, or if the first new version may be public.
- **Dry Runs and Missing Files**: a dry run that cannot find the video file no longer turns a post that is or may be public into a failed one, which the next retry would have published again.
- **First Start After This Update**: posts with a failed upload ask you to look at them once before they go out again, because older versions did not note whether they had been sent. Posts that were out and then cancelled in Vespera ask as well. Two kinds are left alone: posts whose file was missing or had changed, and posts that someone has put back in the queue since.

## 1.13.0 - 2026-12-25

- **Missed Posts Go on Hold**: a restored backup or a long outage can no longer publish old posts by itself. Vespera now saves every minute that it is running. If it was off for longer than 30 minutes (`Hold Missed Posts` under `Automations`, 5 minutes to 7 days), every waiting post that came due before the start goes on hold and stays there, also after more restarts, until you release or cancel it. The scheduler, `Run Due`, the CLI `worker` command and `vespera_run_due_jobs` all skip posts on hold. After a short restart, posts go out as before. Missed repeats are skipped, and posts that come in late from an RSS feed or an imported manifest go on hold too.
- **Release or Cancel Everywhere**: a notice in the web app lists the posts on hold by video and platform and asks before it releases or cancels anything. If something changed since the question appeared, nothing is released and it asks again. The queue has an `On Hold` tab, and the bell, calendar, overview and post drawer show the new status. The same actions are available over REST (`GET /api/held-posts`, `POST /api/held-posts/release`, `POST /api/held-posts/cancel`), CLI (`held`, `release-held`, `cancel-held`, all with `--json`) and MCP (`vespera_list_held_posts`, `vespera_release_held_posts`, `vespera_cancel_held_posts`). Webhooks can report the new event `job.held`. Those that listen to `job.needs_human_action` get it automatically, and Vespera repeats the alert up to ten times until a receiver accepts it.
- **Checked Right Before It Goes Out**: Vespera looks at every post again right before it publishes it. A cancellation, a new time or a corrected text counts until the last moment, and two runs at the same time no longer publish the same post twice.
- **Uploads That Break Off**: if publishing stops with an unexpected error, the post now asks you to look at it. Before, it stayed at `running` until the next restart, and the posts after it had to wait for the next run. If you cancel a post during its upload and the upload fails, it stays cancelled instead of going out with the automatic retry. If the upload ends without a clear result, the post and an alert say that it may be public. Saving a post during its upload no longer uploads it a second time, and if the upload fails, the new time and text stay and the retry uses them.
- **Enabling Auto-Post Asks First**: if posts are due, the web app asks before it turns Auto-Post on, because that publishes them right away. The number comes from the server, and if it changes in the meantime, the web app asks again.
- **No Accidental Double Taps**: when a notice, a warning or a question comes, goes or changes, taps do nothing for a moment. The second tap of a double tap can no longer hit a button that has just moved there, such as `Run Due`.
- **First Start After This Update**: posts that are already overdue go on hold once, because older versions did not save when they last ran. Start a restored database with 1.13 or newer, because 1.12 and older publish overdue posts a few seconds after they start. If you want to go back to an older version, pause Auto-Post first.
- **Bulk Retry Needs a Selection**: `POST /api/jobs/bulk` with `retry` now needs `jobIds` or a `filterStatus`. An empty request used to put every failed, cancelled and draft post back in the queue. The answer now also says how many of the posts stay on hold (`onHold`).
- **Typed Text Stays**: the page refreshes itself every 30 seconds, and that no longer throws away what you are typing in the post drawer. Saving a post changes its status only if you picked another one, and the message that it is saved stays visible.
- **Old Pages Cannot Publish Twice**: the web app can be up to 30 seconds behind. If a post went out or was cancelled in the meantime, publishing it or changing its status in the post drawer now says so and changes nothing. Cancelling still works from an old page as long as the post is not out yet, but it cannot stop an upload that has already started. A post that is already out no longer offers "Publish / Schedule" there, so a double click cannot repeat it; set it back to "queued" first if it really should go out again. Over REST, `POST /api/jobs/:id/run` and `PATCH /api/jobs/:id` take the status you know as `expectedStatus` for this.
- **No Endless Waiting**: if the web app asks for the current state and gets no answer within 30 seconds, it says so, and the buttons that were waiting for it work again.
- **Dependency Updates & README Header**: updated `typescript` to `7.1.2`, `playwright` to `1.66.1`, `lucide-react` to `1.94.0`, `@types/react` to `19.3.4`, and `tsx` to `4.23.16`, and brought the README header in line with the public repository standard.
- **Platform Page Wait Limit**: the 8 second limit on waiting for a social platform page to show its content is now applied. It was passed in the wrong position, so slow pages could hold a check for the full 30 second default.

## 1.12.0 - 2026-12-20

- **Official Instagram & Threads Meta APIs (OAuth2)**: added full `instagram_graph_api` (Instagram API with Instagram Login: `instagram_business_basic`, `instagram_business_content_publish`, `instagram_business_manage_comments`, `instagram_business_manage_insights`) and `threads_api` (`threads_basic`, `threads_content_publish`, `threads_manage_insights`, `threads_manage_replies`, `threads_read_replies`) support with 60-day long-lived token exchange, automatic refresh within 14 days of expiry, Reels 3-step container publishing, Threads 2-step publishing (TEXT/IMAGE/VIDEO), API analytics collection, and API comment sync/replies.
- **Short-Lived Signed Public Media URLs**: added `src/media-signing.ts` and `GET`/`HEAD` `/api/public-media/:token` with HMAC-SHA256 verification, expiry, realpath root containment, and HTTP `Range` (`206 Partial Content`) streaming so Meta's servers can ingest Reel and Threads videos securely without Bearer tokens.
- **KasmVNC + Real Google Chrome Live Browser**: upgraded the Docker Live Browser stack from `Xvfb` + `x11vnc` + `websockify` + `noVNC` to **KasmVNC `v1.5.2`** (with automatic fallback to legacy noVNC when absent) and switched container browser execution to **real Google Chrome Stable** (`google-chrome-stable`) across both Live Browser and Playwright automation. Added `/api/live-browser/stage-file`, `/api/live-browser/staged-files`, and a **Stage File** bar in `LiveBrowserModal` with one-click copy/delete.
- **Suspended-Account & Challenge Watchdog Guard**: classified `instagram.com/accounts/suspended`, `instagram.com/challenge`, `facebook.com/checkpoint`, and selfie/human-verification text as `challenge` (instead of `logged_out`), and paused background watchdog, analytics auto-sync, and comments auto-sync on challenged browser connections until recovered.
- **UI & Agent Surface Parity**: added Official API OAuth readiness strip and copyable callback URLs to `ChannelsView`, `Official API` badges and challenge pause notices across `ChannelsView` and `ConnectAppView`, replaced legacy `font-mono-num` handle/stat classes with clean sans-serif `tabular-nums`, exposed `oauth` flags and `liveBrowserEngine` in `/api/health`, `/api/bootstrap`, CLI status, and `vespera_status`, and updated `ApiMcpView`.

## 1.11.1 - 2026-12-19

- **2026 YouTube Studio `Delete` Menu Selector Compatibility**: updated `YOUTUBE_DELETE_FOREVER_MENU_ITEM_SELECTOR` and `YOUTUBE_DELETE_FOREVER_CONFIRM_BUTTON_SELECTOR` to match both `Delete forever` and YouTube Studio's updated exact `Delete` menu/button label, and expanded `YOUTUBE_DELETE_FOREVER_CONFIRM_CHECKBOX_SELECTOR` with `[role="checkbox"]` and `input[type="checkbox"]` fallbacks (verified via live Studio dry-run).

## 1.11.0 - 2026-12-19

- **YouTube Remote Video Deletion**: added `EdgeStudioAdapter.deleteYouTubeVideo` (with strict YouTube channel identity verification, Options menu detection, dry-run screenshots, confirmation checkbox/button handling, and oEmbed verification), `PublishWorker.deleteRemoteVideo`, REST endpoints (`POST /api/jobs/:id/delete-remote` and `POST /api/channels/:id/youtube/delete-video` requiring `confirm: true` or `dryRun: true`), MCP tool `vespera_delete_youtube_video`, CLI `vespera delete-video`, and an inline confirmation control inside `JobInspectorDrawer`.
- **Safe Upload-First YouTube Video Replacement**: added `PublishWorker.replaceYouTubeVideo`, REST endpoint `POST /api/jobs/:id/replace-video`, MCP tool `vespera_replace_youtube_video`, CLI `vespera replace-video`, and an `Upload & Replace` flow in `JobInspectorDrawer` that publishes the replacement first, preserves the original YouTube video if upload fails, links `replacesJobId`/`replacedByJobId` provenance, and optionally deletes the superseded video only after verified publish success.
- **Rich YouTube Metadata on `vespera_schedule_post`**: added optional `tags`, `category`, `videoLanguage`, and `aiDisclosure` fields directly to `vespera_schedule_post` over both Streamable HTTP `/mcp` and stdio MCP.
- **API & MCP Reference Update**: updated `ApiMcpView` to document `POST /mcp` and the three new YouTube lifecycle REST endpoints.

## 1.10.0 - 2026-12-19

- **Streamable HTTP MCP Endpoint (`POST /mcp`)**: exposed Vespera's existing MCP toolset over Streamable HTTP JSON-RPC 2.0 at `/mcp` (matching Vantage, Lumen Home, and Cadence), with `ping` support, protocol version negotiation defaulting to `2025-03-26`, batch requests, `202` notifications, `405` on `GET`, `204` on `DELETE`, and `mcpEnabled: true` in `/api/health`.
- **Vite 8 & `@vitejs/plugin-react` 6 Upgrade**: bumped `vite` from 6.x to `^8.4.4` and `@vitejs/plugin-react` from 4.x to `^6.3.1` together to resolve peer dependency coupling.

## 1.9.9 - 2026-12-17

- **X New React/Tailwind Composer Support**: support X's updated frontend where composer elements omit `data-testid` attributes and use a native `<textarea aria-label="What's happening?">` and `<button type="button">Post</button>`, fill `<textarea>` inputs reliably with keyboard fallback, poll `isDisabled()`/`aria-disabled` up to 90s for vertical video processing, and prefer toast or own-handle `/status/` links when capturing published X URLs.

## 1.9.8 - 2026-12-17

- **X Text-First Entry & Resilient Editor Fallback**: expand `X_EDITOR_SELECTOR` with `[role="textbox"][contenteditable="true"]` and `[aria-label="Post text"]` fallbacks, enter post text before attaching tall vertical videos so the preview never hides the composer textbox, scroll controls into view, and include live DOM candidate diagnostics if the textbox is missing.

## 1.9.7 - 2026-12-17

- **X Modal vs Inline Composer Scoping**: detect whether `div[role="dialog"]` holds the active X composer in `runXPost` and scope `fileInput`, `tweetTextarea_0`, and `tweetButton` consistently to that same composer container so an open modal and background `/home` composer never split media attachment and text entry.

## 1.9.6 - 2026-12-17

- **Dec 16 Views Growth Intra-Day Re-Baselining**: update `buildAnalyticsTimeSeries` to track `firstSameBasisViews` per `(day, channel, platform)` so intra-day `legacy_28d -> lifetime` metric switches retain genuine same-day views gained on the new basis (`+619` on Dec 16) instead of zeroing the day.
- **Blank-Page Detection & X Non-Headless Hydration**: run X checks and posts in the full non-headless Xvfb browser when available, automatically reload once when a page renders blank (`< 20` non-whitespace chars), never report blank pages or missing X home UI landmarks as `signed_in`, and surface clear blank-page diagnostics in `runXPost` and `formatFriendlyError`.
- **Actionable Failure Triage & Review Flow**: route Overview's `Review ->` and failed-items pill straight to `Queue -> Needs Attention`, replace truncated `Browser timed ...` strings with plain-English diagnosis lines and partial-success badges on Queue rows, and overhaul `JobInspectorDrawer` with a structured Failure Triage Card (live sibling summary, plain-English cause, numbered next steps, inline failure screenshot preview, and 1-click `Retry`, `Open in Live Browser`, and `Skip Slot` actions).

## 1.9.5 - 2026-12-16

- **Mobile Video Row Responsiveness**: wrap views, platform icons, and status chips below the video title on narrow screens (`< sm`) across `CalendarView`, `QueueView`, and `OverviewView` (`Upcoming Releases`) so titles remain completely readable on mobile while keeping the single-row desktop layout unchanged.

## 1.9.4 - 2026-12-16

- **Clean Sans-Serif Typography Everywhere**: completely removed `JetBrains Mono` from `web/index.html`, `web/src/styles.css`, and SVG charts, updating `.font-mono-num` to inherit clean `"Inter"` sans-serif with `tabular-nums` alignment across KPI readouts, YPP monetization cards, timestamps, badges, and tables (reserving monospace strictly for literal `<pre><code>` blocks).
- **Fluid Full-Width Workspace**: removed the `max-w-[1340px]` wrapper cap in `App.tsx` so content expands cleanly across wide/ultrawide displays and grows wider immediately when collapsing the sidebar.
- **Upscaled Readable Typography & Thumbnails**: increased sidebar rail (`228px`), header titles, video titles (`14px`), thumbnails (`32x48px`), metadata labels (`12px`-`13px`), platform badges, status pills, YPP cards, and Comments reader pane typography across every page for comfortable reading.

## 1.9.3 - 2026-12-16

- **2-Column Split Calendar & Queue Architecture**: split `CalendarView` Week Agenda into two independent vertical columns (`Mon` through `Thu` left, `Fri` through `Sun` right) so every day sits half-width with zero stretched empty voids, and reworked `QueueView` into a 2-column split panel (`Up Next` left, `Published` with synced views & retention right in `All`, or a compact 2-column grid per status tab).
- **Master-Detail Comments Split Inbox**: replaced variable-height comment grid cards with a scrollable uniform inbox rail paired with a sticky right-hand Thread, Reactions, Nested Replies, and Always-Ready Reply / AI Draft workspace.
- **Browser Surface & Typography Polish**: added `overflow-x: clip`, themed text selection, accent caret color, thin custom scrollbars, tactile press feedback, and tightened `Channel Release Readiness` subtitle wrapping on `Overview`.

## 1.9.2 - 2026-12-16

- **Views Growth Re-Baselining & Clean Shorts Metrics**: detect metric-scope switches between legacy 28-day YouTube summaries and lifetime totals in `buildAnalyticsTimeSeries` so Dec 16 does not show an artificial one-day spike, replace the ascending `LIMIT 200` snapshot history truncation with newest-5000 retention, stop populating `viewedVsSwipedPct` from YouTube Studio Explore channel view-share percentages, and add a one-time cleanup migration for `viewed_vs_swiped_pct`.
- **Seen Comments & Cross-Channel Auto-Handling**: exclude already-read (`is_read = 1`) comments from `Needs Reply` across `listChannelComments`, `commentSummary`, `NotificationCenter`, and `CommentsView`, and automatically mark cross-channel self-authored comments (`@PastPatternsArchive`, `@JhinxDev`) as handled across all owned workspaces.
- **Grouped Multi-Platform Videos Everywhere**: group queued and published jobs by video across `App` shell counters, `Overview`, `Queue`, `Calendar`, `Analytics`, Command Search (`Cmd+K`), and `JobInspectorDrawer` (including a sibling Platform Switcher) so multi-platform uploads count once (`10 queued`, `45 published`) instead of repeating per platform.
- **Compact Obsidian Studio UI Overhaul & Past Video Views**: refresh dark tokens and card density across every view, streamline `QueueView` without redundant KPI cards or file-size clutter, rework `CalendarView` into compact full-width daily schedule strips (>50% shorter vertically) showing synced views and retention on past published videos by date, and arrange `CommentsView` in a responsive 2-column grid.

## 1.9.1 - 2026-12-15

- **YouTube Studio `hub_content` & `/monetization/overview` Alignment**: update YouTube analytics sync to target YouTube Studio's `hub_content` Shorts 90-day overview (`parseYouTubeShortsOverviewText` for `shortsViews90d` and `Stayed to watch %`), `hub_content/explore` column-mapped table (`Average percentage viewed`, `Average view duration`) with title-based row matching, and `/monetization/overview` with `countryNotSet` detection when Country of Residence has not been configured in Studio Earn.

## 1.9.0 - 2026-12-15

- **YouTube Monetization (YPP) Tracker & Studio Earn Sync**: scrape YouTube Studio `/monetization` (`parseYouTubeEarnPageText`) alongside live subscriber/90d-Shorts/365d-watch-hour progress, compute Tier 1 (500 subs, 3K watch hrs or 3M Shorts) and Full YPP (1,000 subs, 4K watch hrs or 10M Shorts) completion percentages and pace ETAs in `buildVideoIntelligence`, and render per-channel YPP progress cards in Analytics + Readiness chips on Overview.
- **YouTube Shorts Retention & Lifetime Views Fixes**: query YouTube Studio Explore analytics (`SHORTS_ENGAGED_VIEWS_RATE`, `AVERAGE_WATCH_PERCENTAGE`, `AVERAGE_WATCH_TIME`) with Shorts-tab and per-video reach fallbacks (`parseYouTubeRetentionRows`) so `Stayed / Avg` populates reliably, and keep lifetime `totalViews` from being overwritten by 28-day Studio summaries.
- **Series Cohort Performance Comparison**: group published YouTube episodes by series cohort (`V2`, `V3`, `V4`) with average/median views, engagement, and retention deltas, plus automatic early-warning takeaways when a new batch drops below prior cohorts.
- **Ad-Hoc Channel Cadence & Clean Notifications**: add per-channel `cadenceMode` (`scheduled` vs `ad_hoc`) via `PATCH /api/channels/:id` and UI toggle so on-demand channels like `jhinx.dev` suppress false empty-queue alerts, track `unreadNeedsReplyCount` separately from seen comments so marked-read comments clear from Overview & Notification Center, and automatically mark self-authored channel comments as handled.
- **Unlisted & Private YouTube Posting + Upload Blockage Guardrails**: add `visibility` (`public`, `unlisted`, `private`) across `NewPostModal`, `JobInspectorDrawer`, `POST /api/jobs`, manifest import, MCP `vespera_schedule_post`, and `EdgeStudioAdapter` (handling `"Save anyway"` confirmations, `90s` processing wait, and non-scheduled timing for unlisted/private uploads), plus `detectYouTubeUploadBlockage` and non-retryable worker guards for daily upload limits, phone verification gates, copyright blocks, policy blocks, and duplicate/abandoned uploads.

## 1.8.3 - 2026-12-13

- **YouTube Studio Unheart Click Target**: prioritize `#creator-heart-button` ahead of the inner `ytcp-icon-button` when toggling Creator Heart so removing an existing heart is not intercepted by the `#hearted-thumbnail` avatar overlay.

## 1.8.2 - 2026-12-13

- **YouTube Studio Attestation Settle & Reload Readback Proof**: track YouTube Studio's post-click risk/reauth attestation chain (`att/get`, `att/esr`, `security/get_web_reauth_url`, `ars/grst`) and wait for the second attested `perform_comment_action` or `create_comment_reply` RPC to finish before closing the browser context; add authoritative reload readback verification on YouTube Studio reactions before mutating SQLite, and skip `#show-replies-button` clicks when `icon="COLLAPSE"` indicates replies are already expanded.

## 1.8.1 - 2026-12-13

- **YouTube Studio Reaction Persistence & `ytcp-icon-button` Selectors**: target YouTube Studio's actual `#creator-heart-button ytcp-icon-button`, `#like-button ytcp-icon-button`, `#show-replies-button`, and `#vote-count` elements, read `hearted` / `#hearted-thumbnail` / `Remove heart` / `Remove like` state accurately, fail closed instead of faking success when Studio does not confirm `perform_comment_action` or DOM state changes, wait `3500ms` for attestation settle, clear Studio's `"Response status: Unresponded"` filter chip (`#delete-icon`) so engaged and hearted threads remain syncable and actionable, heal stale reaction flags during authoritative syncs, and disable overlapping reaction buttons per comment while saving.

## 1.8.0 - 2026-12-13

- **Threaded Comment Replies & Per-Reply Reactions**: scrape and store nested child replies (`replies_json`, `CommentReplyItem`) across YouTube Studio and Reddit, distinguish channel-owner replies (`isAuthorMatchingChannelOwner`) from community replies so viewer replies no longer falsely clear `Needs Reply`, include thread context in AI reply prompts, and support live per-reply `Like`, YouTube `Creator Heart`, and `@mention` reply actions (`POST /api/comments/:id/react` with `replyId`, MCP `vespera_react_comment`).
- **Comments Inbox Handled, Search & Dismissed Recovery**: add 1-click `Mark Handled` (`POST /api/comments/:id/handle`, `Handled` tab), live search across comments, replies, and videos, and a `Dismissed` recovery tab with 1-click `Restore` (`POST /api/comments/:id/restore`).
- **Overview Timeframe, Dual-Mode Bento & Queue Runway**: add `7D` / `30D` / `90D` / `All` timeframe controls on Overview, explicit units (`views`, `followers`, `views/day`) everywhere, independent `Active Platforms` channel tabs, a compact `Needs Attention` strip, a dual-mode `Views Growth` / `7-Day Schedule` card showing stacked episode bars and the exact clicked day's episodes, and 14-day `Queue Runway` bars in `Channel Release Readiness` alongside friendly channel names and `Today`/`Tomorrow` labels in `Upcoming Releases`.
- **Full-App UX & Readability Polish**: show accurate `queued · published` counts in the top header, anchor `Calendar` to Monday with clickable day pills, `Today` jump, and Monday-first Month grid headers, add a `Queue` summary strip with scoped filter counts and urgency sorting, keep `Analytics` timeframe deltas explicit, and filter `Channels & Connect` by the active workspace selector with live follower/view metrics.

## 1.7.1 - 2026-12-07

- **YouTube Studio Post-Submit Attestation Settle Window**: wait `4000ms` after `create_comment_reply` confirmation (and `1500ms` after reaction confirmations) before closing the browser context so YouTube Studio's post-reply attestation calls (`att/get`, `att/esr`, `ars/grst`) complete reliably.

## 1.7.0 - 2026-12-07

- **YouTube Studio Verified Reply & Reaction Submission**: resolve inner native `<button>` elements ahead of Polymer wrapper elements (`#reply-dialog-id #submit-button button`, `#reply-button button`, `#like-button button`, `#creator-heart-button button`), fall back to keyboard typing when `.fill()` does not bind, and verify the live `create_comment_reply` response or composer dismissal (plus `perform_comment_action` / attribute changes for Like and Heart) before saving local reply state.
- **Comments Inbox Smart Default & Counts**: add live counts to all filter pills (`Needs Reply`, `Unread`, `Replied`, `All`), automatically switch to `All` on refresh or after answering the last pending comment so posted replies remain easy to inspect, and offer a `View N Replied` button from the empty unanswered state.
- **AI Comment Reply Recommendations**: generate 3 distinct, editable creator reply options (`Direct Answer`, `Short & Casual`, `Follow-up Hook`) with optional steering hints directly inside the `/comments` reply composer (`POST /api/comments/:id/suggest-replies`, MCP `vespera_suggest_comment_replies`).
- **Flexible AI Provider & Comments Auto-Sync UI**: configure Google Gemini (`gemini-4-neon`, key via `x-goog-api-key` header) or OpenAI-compatible/OpenRouter endpoints (`GET/PUT /api/ai/settings`) alongside the `Comments Auto-Sync` toggle and telemetry in **Automations -> Watchdog & Sync**.

## 1.6.1 - 2026-12-07

- **YouTube Studio Comment Dedupe & Shadow-DOM Video ID Extraction**: stabilize `remoteCommentId` across channel-wide and per-video YouTube Studio inbox scans so comments are never duplicated without a video link, and search nested Polymer/Shadow DOM elements for video links.

## 1.6.0 - 2026-12-07

- **Notification Center Popover**: add header bell button with unread badge and native `[popover="auto"]` dropdown (tethered via CSS Anchor Positioning with `@supports` fixed fallback) showing newly synced viewer comments, session/job alerts, 1-click mark-read, and direct jump into the Comments Inbox.
- **Unified Comments Inbox (`/comments`)**: add persistent SQLite `channel_comments` storage, periodic comment auto-sync (`commentsAutoSyncEnabled`, `commentsAutoSyncMinutes`), webhook notifications (`comment.received`), and multi-platform collector (`syncChannelComments`) supporting YouTube Studio, TikTok Studio, and Reddit JSON.
- **Live Direct Actions**: reply directly to viewer comments, toggle Like on YouTube/TikTok comments, and toggle Creator Heart on YouTube comments right from Vespera (`/api/comments/:id/reply`, `/api/comments/:id/react`, and MCP tools `vespera_list_comments`, `vespera_sync_comments`, `vespera_reply_comment`, `vespera_react_comment`).

## 1.5.0 - 2026-12-06

- **Clean Concise Analytics UI**: reorganize Analytics into 3 focused tabs (`Overview`, `Niche Benchmarks`, `Playbook & Learnings`), replace walls of text with a scannable 4-card KPI strip, 3-item Channel Pulse card, collapsible native `<details>` platform and learning accordions, conditional Retention columns, and top-8 content pagination.
- **Daily, Weekly & Monthly Views Velocity**: add `buildAnalyticsTimeSeries` (`7D`, `30D`, `90D`, `All` ranges; `Daily`, `Weekly`, `Monthly` buckets; explicit views/day and views/week metrics) with baseline zero-delta and null carry-forward protection across multi-account snapshots.
- **Niche Channel Benchmarks & Adaptation**: persist peer reference channels (`channel_benchmarks`), parse public YouTube `/about` & `/shorts` stats and outlier hooks (`syncChannelBenchmark`), expose CRUD/sync REST & MCP tools (`vespera_list_benchmarks`, `vespera_save_benchmark`, `vespera_sync_benchmark`), append benchmark takeaways to the Agent Intelligence Brief, and promote benchmark patterns into `channel_learnings` in one click.

## 1.4.0 - 2026-12-06

- **Channel Creative Playbooks & Analytics Learnings**: persist per-channel target duration, hook formulas, winning lanes, avoid patterns, visual rules, packaging notes, and structured analytics learnings in SQLite (`channel_playbooks`, `channel_learnings`), editable directly in Analytics UI, exposed via REST (`/api/analytics/playbooks`, `/api/channels/:id/playbook`, `/api/channels/:id/learnings`, `/api/learnings/:id`) and MCP (`vespera_get_playbook`, `vespera_update_playbook`, `vespera_save_learning`), and included in the Copy Agent Brief.
- **YouTube Real Likes Backfill & Fail-Soft Retention Scrape**: backfill integer like counts and view counts from public watch pages when Studio hides exact likes, preserve existing likes/retention on partial syncs, and fail-soft scrape YouTube Studio Shorts retention (`Viewed vs Swiped Away %`, `Avg % Viewed`, `Avg Watch Seconds`).
- **Recent Releases Table & Breakout Variance Intelligence**: toggle between Top Content and Recent Releases (last 21 days joined with live metrics) to surface both breakouts and recent underperformers directly in Analytics.
- Add Beta status badge and early-release note to `README.md`.

## 1.3.2 - 2026-12-01

- **YouTube `ytve-captions-editor-modal` completion & cleanup**: target the `Done` / `#publish-button` inside `<ytve-captions-editor-modal>` (`YOUTUBE_CAPTIONS_DONE_SELECTOR`), wait for the modal to close after clicking `Done`, and target inner `:visible` close controls (`YOUTUBE_STRAY_MODAL_CLOSE_SELECTOR`) so 0x0 custom-element wrappers never hide stray captions or video-picker overlays from dismissal before `#next-button`.

## 1.3.1 - 2026-12-01

- **YouTube Shorts captions selector fix & modal guard**: scope subtitles attachment strictly to `#subtitles-button` (`ytcp-video-metadata-subtitles` / `#subtitles-row`) instead of matching generic `"Add"` inside `ytcp-uploads-video-elements`, preventing Shorts' `"Add related video"` (`#shorts-content-links-add-button`) button from opening `ytcp-video-pick-dialog` over `#next-button`. Scope language/category dropdown item matching to visible `tp-yt-paper-item:visible` entries and automatically dismiss stray upload sub-dialogs (`ytcp-video-pick-dialog`, `ytcp-captions-editor`, `ytcp-captions-upload-dialog`) before advancing wizard steps.

## 1.3.0 - 2026-11-29

- **Channel-first Analytics & Overview redesign**: organize all Analytics metrics, reach rollups, and Overview connection cards by channel first with active platform accounts nested inside each workspace, scrollable keyboard-accessible channel tabs, responsive content table (`@container` stacked cards below `600px`), and clear per-channel queue vs published summaries (eliminating empty readiness gaps and misleading `scheduled or live` counts).
- **Deep multi-platform analytics collector**: scrape public/Studio YouTube subscriber/view/video counts (including Shorts + Uploads and accurate integer likes parsing), TikTok rehydration + Studio view/heart/video stats, Instagram follower/reel play counts, X follower/impression/like counts, and Reddit `about.json`/`submitted.json` karma and posts, while preserving prior valid fields via carry-forward protection.

## 1.2.1 - 2026-11-28

- **Fail-closed YouTube Brand Account identity lock**: automatically detect active channel `UC...` IDs in YouTube Studio, verify active identity against each connection's expected handle / locked `youtubeChannelId`, auto-switch Brand Accounts via `youtube.com/channel_switcher` when a shared Google login defaults to a different channel, and fail closed with `wrong_account` (`Wrong Channel`) before uploading or scraping analytics if a mismatch persists.
- **Worker, UI & API job recovery support**: prevent auto-retry loops on channel mismatches, dispatch `session.wrong_account` webhook/Discord alerts, display `WRONG CHANNEL` status and locked YouTube `UC...` badges in Channels & Overview, and support clearing `remoteId` / `remoteUrl` via `PATCH /api/jobs/:id`.

## 1.2.0 - 2026-11-28

- **Truthful session status & one-time Live Browser auth**: synchronize connection state (`signed_in`, `logged_out`, `challenge`) directly from publish worker and analytics outcomes, distinguish `Live Browser` vs `OAuth2` vs `Cookie Sync` auth provenance, and re-queue both `needs_login` and broken-session `failed` jobs automatically after verified sign-in.
- **YouTube Studio self-healing & smart auto-retry**: detect YouTube Studio error screens (`Oops, something went wrong` / `unexpected problems`), auto-retry with reload before failing, and schedule automatic exponential backoff retries (`5m -> 15m -> 30m`, up to 3 attempts) for transient errors while pausing immediately on expired sessions or 2FA challenges.
- **Proactive Session Watchdog & native Discord webhooks**: run configurable background Session Health Watchdog, Analytics snapshot auto-sync, and RSS auto-polling during idle scheduler ticks; auto-format Discord webhook alerts with color-coded embeds and a 1-click **Send Test** endpoint.
- **Full frontend UX overhaul**: global Needs Attention banner and live sidebar badges, Today-anchored Overview & Calendar views, Queue multi-select bulk actions (`Retry`, `Reschedule`, `Cancel`, `Delete`) and plain-English error summaries, drag-and-drop Composer with upload progress, per-platform copy tabs, character counters, Posting Set next-slot picker, and SVG Analytics growth trend chart.

## 1.1.0 - 2026-11-26

- **On-demand Live Browser (noVNC)**: launch an isolated `Xvfb` + `openbox` + `x11vnc` + `websockify` session inside the container with 15-minute auto-stop and clean Chromium cookie flush on exit.
- **Full-Chrome YouTube uploader**: populate YouTube tags, video language, category, and `.srt` captions in ephemeral Xvfb with native UA, enforce chapter-before-links ordering, and harden altered-content selection.
- **Scheduler & session persistence**: harden just-in-time dispatch, profile locking, one-time YouTube session stability, automatic re-queueing of `needs_login` jobs after verified sign-in, and Upcoming Releases UX clarity.
- **Automated GHCR & GitHub Releases**: add CI Docker build validation, automatic multi-tag GHCR publishing (`ghcr.io/jhinxdev/vespera`), version-verified release notes (`scripts/release-notes.mjs`), and tag-triggered GitHub Releases.

## 1.0.0 - 2026-11-25

- Initial open-source release of Vespera: self-hosted social media publishing workbench (Node.js 24, SQLite, React 19, Tailwind CSS v4), direct browser media upload, native Edge session sync, YouTube/Reddit OAuth2, HMAC-SHA256 webhooks, and stdio MCP server.

<p align="center">
  <img src="web/public/vespera-icon.svg" width="88" height="88" alt="Vespera" />
</p>

<h1 align="center">Vespera</h1>

<p align="center">
  <strong>Self-hosted, zero-subscription social media publishing workbench, direct video uploader, and AI/MCP creator studio.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-FF3B5C?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/JhinxDev/vespera/releases/latest"><img src="https://img.shields.io/github/v/release/JhinxDev/vespera?style=flat-square&color=7C5CFF" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/status-Beta-7C5CFF?style=flat-square" alt="Status: Beta" />
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933?style=flat-square" alt="Node.js 24+" /></a>
  <a href="https://github.com/JhinxDev/vespera/actions/workflows/ci.yml"><img src="https://github.com/JhinxDev/vespera/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/JhinxDev/vespera/pkgs/container/vespera"><img src="https://img.shields.io/badge/ghcr.io-jhinxdev%2Fvespera-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Container" /></a>
</p>

<p align="center">
  <a href="#quick-start-docker">Quick Start</a> ·
  <a href="#connecting-platforms-live-browser-session-sync--oauth2">Connecting Platforms</a> ·
  <a href="#api--mcp-highlights">API &amp; MCP</a> ·
  <a href="https://github.com/JhinxDev/vespera/pkgs/container/vespera">GHCR Package</a> ·
  <a href="https://github.com/JhinxDev/vespera/releases/latest">Releases</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

**Vespera** is a workbench for scheduling and uploading videos and posts to YouTube, TikTok, Instagram, X and other platforms from your own server, with a REST API and an MCP server for AI agents. It is a Beta early release that runs locally or in a lightweight Docker container backed by SQLite, so media, job history and sessions stay on your own hardware and no accounts or credentials are bundled. Built by a solo developer; report edge cases or bugs on [GitHub Issues](https://github.com/JhinxDev/vespera/issues).

![Vespera Overview](docs/vespera-overview.png)

## Why Vespera

- **$0/month Self-Hosted:** Runs locally or in a lightweight Docker container (`node:24-bookworm-slim` + SQLite), keeping all media, job history, and sessions on your own hardware.
- **Carbon Bento Workspace:** Structured dark/light bento UI with 7-day publishing cadence bars, grouped episode cards across Week Agenda & Month Grid calendars, 9:16 portrait thumbnails, and an inline `<video>` inspector drawer.
- **Direct Browser Media Uploads:** Stream `.mp4`, `.mov`, `.webm`, and cover images up to `512 MB` straight from the **New Post** modal (`POST /api/media/upload`) with automatic SHA-256 integrity checks.
- **On-Demand Live Browser (KasmVNC + Real Chrome), Session Sync & Official OAuth2:** Launch an isolated container browser via embedded **KasmVNC** (`Xvnc` + `openbox` + `google-chrome-stable`, idle-off with 15-minute auto-stop and file staging) to resolve 2FA or verification prompts directly in the persistent server profile, push local Edge `storageState` cookies (`npm run sync-sessions`), or configure free official OAuth2 (`youtube`, `reddit`, `instagram`, `threads`).
- **Full YouTube & Multi-Platform Uploader:** Populates YouTube titles, descriptions, tags, video language, and category in full Chrome on ephemeral Xvfb with native UA alongside support for **TikTok, Instagram, X, Facebook, Reddit, and Threads**, 11 built-in presets (**LinkedIn, Bluesky, Pinterest, Discord, Telegram, Slack, Mastodon, Twitch, Medium, Dev.to, WordPress**), and a UI **Custom Platform Builder**.
- **Guarded Auto-Post Scheduler:** Paused by default (`Auto-Post: Paused`) until toggled ON in the Queue view (`POST /api/scheduler`), with one-click `Dry-Run Due` validation before live publishing.
- **Missed Posts Wait for You:** If Vespera was off for longer than 30 minutes (adjustable), posts that came due in the meantime go on hold instead of going out late. You release or cancel them in the web app or over REST, CLI and MCP. This also stops a restored backup from publishing old posts a second time.

## Quick Start (Docker)

Pull and run the prebuilt GHCR image (`ghcr.io/jhinxdev/vespera:latest`):

```bash
git clone https://github.com/JhinxDev/vespera.git
cd vespera
cp .env.example .env
cp channels.example.json channels.local.json
docker compose up -d
```

To build from local source instead, run `docker compose build && docker compose up -d` (after uncommenting `build: .` in `docker-compose.yml`).

Open `http://127.0.0.1:4660` (data persists in the `vespera_data` `/data` volume).

## Quick Start (Local Development)

Requires **Node.js >= 24.0.0** (`node:sqlite` built-in).

```bash
git clone https://github.com/JhinxDev/vespera.git
cd vespera
npm ci
cp .env.example .env
cp channels.example.json channels.local.json
npm run build:server
npm run build:web
npm start
```

- Dashboard: `http://127.0.0.1:4660`
- Compact Connect View: `http://127.0.0.1:4660/connect`
- Health Check: `GET http://127.0.0.1:4660/api/health`

## Connecting Platforms (Live Browser, Session Sync & OAuth2)

When hosting Vespera in a headless Docker container, you have three authentication paths:

1. **On-Demand Live Browser (KasmVNC + Google Chrome):** Click **Live Browser** from the Channels or Connect view to start an isolated `KasmVNC` (`Xvnc`) + `openbox` + `google-chrome-stable` session (`POST /api/live-browser/start`) inside the embedded `/live-browser/` viewer (automatically falls back to noVNC if KasmVNC is absent). It stays idle-off until launched, auto-stops after 15 minutes, supports optional file staging (`Stage File` / `/api/live-browser/stage-file`), and flushes cookies cleanly on stop.
2. **Native Edge Session Sync (`npm run sync-sessions`):** Opens a clean, extension-free native Windows Edge profile so you sign in locally, then streams the resulting `storageState` cookies directly to your Vespera server:
   ```bash
   # Sign in interactively for one channel + platform and verify immediately
   npm run sync-sessions -- acme-studio tiktok --remote https://vespera.example.com

   # Export existing local Vespera Edge profiles to your remote server headlessly
   npm run sync-sessions -- --export-only --all --remote https://vespera.example.com
   ```
3. **Official YouTube, Reddit, Instagram & Threads OAuth2:** Populate `YOUTUBE_CLIENT_ID`/`YOUTUBE_CLIENT_SECRET`, `REDDIT_CLIENT_ID`/`REDDIT_CLIENT_SECRET`, `INSTAGRAM_APP_ID`/`INSTAGRAM_APP_SECRET`, or `THREADS_APP_ID`/`THREADS_APP_SECRET` (or shared `META_APP_ID`/`META_APP_SECRET`) in `.env` so clicking **Connect** redirects straight through `/api/oauth/:platform/start` and stores auto-refreshing tokens in SQLite (`oauth_tokens`). Meta Reels/Threads video publishing uses short-lived HMAC-signed URLs at `/api/public-media/:token` (set `VESPERA_PUBLIC_BASE_URL` to your HTTPS origin).

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `VESPERA_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | HTTP bind address |
| `VESPERA_PORT` | `4660` | HTTP server port |
| `VESPERA_DATA_DIR` | OS app data (`%LOCALAPPDATA%\Vespera` / `~/.local/share/vespera`, `/data` in Docker) | SQLite DB, uploaded media, profiles, and evidence screenshots |
| `VESPERA_CHANNELS_FILE` | `./channels.local.json` | Initial workspace & connection seed JSON |
| `VESPERA_PUBLIC_BASE_URL` | Request host headers | Public HTTPS base URL used for OAuth2 callbacks and Meta signed media URLs |
| `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` | Unset | Enables built-in Google/YouTube OAuth2 |
| `REDDIT_CLIENT_ID` / `REDDIT_CLIENT_SECRET` | Unset | Enables built-in Reddit OAuth2 & API posting |
| `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` | Unset (`META_APP_ID` fallback) | Enables official Instagram API with Instagram Login (Reels, insights, comments) |
| `THREADS_APP_ID` / `THREADS_APP_SECRET` | Unset (`META_APP_ID` fallback) | Enables official Threads API (posts/video, insights, replies) |

## CLI & Automation Commands

```bash
npm run dev                        # Start local TypeScript server
npm run dev:web                    # Start Vite frontend dev server
npm run typecheck                  # Typecheck server + React frontend
npm test                           # Run unit, HTTP/MCP, and hygiene tests
npm run sync-sessions -- <id> <p>  # Sign in with local Edge and push session to remote server
npm run connect -- <id> [platform] # Open isolated local Edge connect window (desktop mode)
npm run check -- [id] [platform]   # Verify live session status and save screenshots
npm run sync-analytics -- [id]     # Collect channel & per-video analytics into SQLite
npm run worker -- --dry-run        # Validate due jobs without posting
npm run worker -- --limit 4        # Execute due jobs up to limit
npm run held                       # List posts on hold (for scripts: npm run --silent held -- --json)
npm run release-held -- <id>       # Release a post on hold, or --all of them
npm run cancel-held -- <id>        # Cancel a post on hold, or --all of them
npm run mcp                        # Start stdio MCP server for AI agents
```

Put `--` in front of the options, or npm keeps them for itself. A command that gets an option it does not know, for example `--dryrun` instead of `--dry-run`, stops before it does anything.

In Docker, run a command inside the container, for example `docker compose exec vespera node dist/server/cli.js held`.

## API & MCP Highlights

- **Scheduler:** `GET /api/scheduler` and `POST /api/scheduler` (`{ enabled, runNow, dryRun }`)
- **Posts:** `POST /api/jobs/:id/run` (`{ expectedStatus, publishAgain, dryRun }`), `PATCH` and `DELETE /api/jobs/:id`, and `POST /api/jobs/bulk` (`{ action, jobIds }`). `expectedStatus` is the status that you know. If the post has another one by now, the answer is `409` and nothing changes. A post that is out or may be public always needs it, and to publish it again also `publishAgain: true`
- **Posts on Hold:** `GET /api/held-posts`, `POST /api/held-posts/release` and `POST /api/held-posts/cancel` (`{ jobIds: ["<id>"] }` or `{ all: true }`)
- **Direct Media Upload:** `POST /api/media/upload?kind=video|cover&filename=<name>`
- **Live Browser (KasmVNC, noVNC fallback):** `GET /api/live-browser`, `POST /api/live-browser/start`, `POST /api/live-browser/stop`, and `/live-browser/`
- **Session State Sync:** `POST /api/channels/:id/session-state` (requires Bearer API token)
- **OAuth2:** `GET /api/oauth/config`, `GET /api/oauth/:platform/start?channelId=<id>`
- **Webhooks & API Keys:** Outbound HMAC-SHA256 headers (`X-Vespera-Event`, `X-Vespera-Signature`) and scoped `vsp_live_*` Bearer keys
- **Comments:** `GET /api/comments?state=needs_reply&channelId=<id>&limit=50&offset=0` also returns the `total`. `POST /api/comments/:id/handle` marks one as done
- **MCP Server:** Exposes `vespera_*` status, job creation, dry-run/execution, posts on hold, analytics sync, and video intelligence tools over Streamable HTTP (`POST /mcp`) and stdio (`npm run mcp`)

Vespera has no sign-in. It refuses requests that change something if they come from another website, but everybody who can reach its address can use it. Keep it in your own network, see [SECURITY.md](SECURITY.md).

## When a Post Counts as Published

The click on Post is no proof. Vespera sets a post to `published` only if the platform shows that it is out: TikTok has to list it in TikTok Studio, and the other platforms have to show their own message or link for it. Everything else ends as "may be public", see below.

Every analytics sync also compares the TikTok posts of the last 60 days with TikTok's list:

- **TikTok lists a post that Vespera could not confirm:** it becomes `published` by itself, with its link.
- **TikTok does not list a post that Vespera has as published:** the overview names it. If you do not find it on TikTok either, set it back to draft there, with `PATCH /api/jobs/:id` (`{ "status": "draft", "expectedStatus": "published", "note": "..." }`) or with `vespera_mark_not_published`. Vespera never does that by itself, and it does not publish the post again.

## Uploads That Break Off

Vespera tries again by itself only if an upload failed before the post was sent. If something goes wrong after the last click on Post, Publish or Share, nobody can tell from outside whether the post is public. It then gets the status `needs_human_action`, Vespera sends an alert, and nothing publishes the post again until you have checked it on the platform:

- **It is public:** set its status to `published` and save.
- **It is not:** open it and click **Publish / Schedule**.

`Retry` and a new time for several posts leave such posts out. The same goes for posts that were out once and are only cancelled in Vespera.

While a post is being uploaded, it cannot be started again or deleted. You can cancel or change it, but that only counts if the upload fails. If `npm run worker` was closed in the middle of an upload, restart the server. It then marks the post, so that you can check it.

## Posts on Hold & Restored Backups

Vespera saves every minute that it is running. If it finds a gap of more than 30 minutes, it puts every waiting post that came due before the end of the gap on hold. Those posts stay on hold, also after more restarts, until you release or cancel them. The scheduler, **Run due posts**, `npm run worker` and the MCP tool `vespera_run_due_jobs` all skip them. After a short restart, posts go out as usual.

You change the limit under **Automations > Watchdog & Sync > Hold Missed Posts** or with `PATCH /api/automation-settings` (`{ "holdAfterOfflineMinutes": 60 }`), from 5 minutes to 7 days.

To put back a backup of the database:

1. Stop Vespera. Move `vespera.sqlite` out of the data folder, and also `vespera.sqlite-wal` and `vespera.sqlite-shm` if they are there. Those two belong to the newer database and must not stay.
2. Copy `vespera.sqlite` from the backup into the data folder. If the backup has a `vespera.sqlite-wal` next to it, copy that one too, because it holds the latest changes.
3. Start Vespera 1.13 or newer. Overdue posts go on hold.
4. Check which of them are public already, then release or cancel them.

What a hold does not cover:

- **Posts planned for later.** If you published, cancelled or moved one after the backup was made, the old plan is back. Check the queue after you restore a backup.
- **A very recent backup.** If it is younger than the limit, it looks like a short restart and nothing goes on hold.
- **Vespera 1.12 and older.** These versions hold nothing and publish overdue posts a few seconds after they start. If a backup brings one back, update it before you start it. If you want to go back to one, pause Auto-Post first.

If you release a post while Vespera is off, start it within the limit, or the post goes on hold again. If you run `npm run worker` from a timer without the server, set the limit longer than the time between two runs. You need to start the server once to change it.

The first start after an update from 1.12 or older puts all overdue posts on hold, because those versions did not save when they last ran.

## Configuration & Data Safety

Personal channel rosters, cookies, `.env`, local deployment targets (`.deploy.local.json`), uploaded videos, API tokens (`api-token.txt`), and SQLite databases (`vespera.sqlite`) stay strictly outside Git. Running `npm test` enforces that zero `.env`, `*.local.json`, `*.sqlite*`, private LAN IPs, leaked tokens, or local user paths are tracked.

## Contributing & Security

- Read [CONTRIBUTING.md](CONTRIBUTING.md) for local test/build steps before opening a pull request.
- Read [SECURITY.md](SECURITY.md) for private vulnerability reporting and deployment hardening notes.

## License

[MIT](LICENSE)

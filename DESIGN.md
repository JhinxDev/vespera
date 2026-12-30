# Vespera Design System (`DESIGN.md`)

Updated: 2026-12-30

## 1. Visual Direction & Brand Identity

**Vespera** uses a matte **Obsidian Studio** dark design system built for readable, high-clarity daily creator publishing operations. It pairs crisp `12px`/`9px` architectural cards, `1px` inner-lit hairline borders, violet active highlights (`#6D55E0` fills, `#A99CF9` text), emerald performance metrics (`#10B981`), authentic multi-color social vector icons, bunched multi-platform episode grouping, and crisp `9:16` portrait video thumbnails in a fluid full-width (`w-full`) workspace frame.

### Brand Mark & Typography Lockup
- **Logo Mark (V4 Architectural 3-Slice V):** Rounded dark surface square (`#1B202C` -> `#10131B`) housing three tapered diagonal slices forming a layered geometric **V**: primary cobalt-blue descending left slice (`#60A5FA` -> `#2563EB`), recessed inner slate slice (`#7B9ACC` -> `#4A6593`), crisp white ascending center slice (`#FFFFFF` -> `#E2E8F0`), and outer silver-blue slice (`#A8C1E8` -> `#647EB0`). Canonical assets: `web/public/vespera-icon.svg` and `docs/vespera-logo.svg`.
- **Wordmark Typography (V2 Sleek Geometric Sans):** `Plus Jakarta Sans` at weight `500`, tight `-0.025em` tracking, rendered clean in `#F8FAFC`.

## 2. Color Tokens (Dark Default + Light Mode Parity)

### Dark Mode (`:root[data-theme="dark"]` / default)
- Canvas background: `#090A0E` (`--bg-canvas`)
- Sidebar / header chrome: `#0C0D12` (`--bg-sidebar`)
- Primary card surface: `#111319` (`--bg-surface`)
- Subcard / control fill: `#171A22` (`--bg-elevated`)
- Hover surface: `#1E222D` (`--bg-hover`)
- Hairline border: `rgba(255, 255, 255, 0.07)` (`--border-subtle`)
- Focus / active border: `rgba(255, 255, 255, 0.15)` (`--border-strong`)
- Primary text: `#F4F6FB` (`--text-primary`)
- Secondary text: `#9AA2B4` (`--text-secondary`)
- Muted metadata text: `#838CA0` (`--text-muted`)
- Fill of filled buttons: `#6D55E0` (`--accent-primary`), hover `#7660E6` (`--accent-hover`)
- Text, links and icons in the accent colour: `#A99CF9` (`--accent-text`)

### Light Mode (`:root[data-theme="light"]`)
- Canvas background: `#F4F6FA`
- Primary card / sidebar surface: `#FFFFFF`
- Subcard / input fill: `#EEF1F7`
- Hover surface: `#E3E8F2`
- Hairline border: `rgba(15, 23, 42, 0.08)`
- Focus / active border: `rgba(15, 23, 42, 0.16)`
- Primary text: `#0F172A`
- Secondary text: `#475569`
- Muted text: `#586478`
- Brand accent: `#5B45C9` for fills and text, hover `#4C38B0`

### Text in a Status Colour

Use the tokens, never a fixed Tailwind shade such as `text-amber-300`. Fixed shades are unreadable in the light theme.

| Token | Dark | Light |
|---|---|---|
| `--text-success` | `#6EE7B7` | `#036B4D` |
| `--text-warning` | `#FCD34D` | `#92400E` |
| `--text-danger` | `#FDA4AF` | `#BE123C` |
| `--text-info` | `#7DD3FC` | `#0369A1` |

All text reaches 4.5:1 on every surface that it stands on.

### Status Palette for Dots, Bars and Tints
- Published / Verified Signed In: `#10B981`
- Scheduled: `#38BDF8`
- Queued / Draft / Waiting: `#F59E0B`
- Running: `#3B82F6`
- On Hold: `#A78BFA` dark, `#7C3AED` light (`--status-violet`)
- Needs Login / Action / Failed: `#F43F5E`

## 3. Typography & Numeric Discipline

- **Wordmark:** `"Plus Jakarta Sans", "Inter", system-ui, sans-serif`
- **UI Sans & Numeric Telemetry:** `"Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` (NEVER `JetBrains Mono` or monospace on UI text, KPIs, dates, handles, YPP stats, or badges; apply `font-variant-numeric: tabular-nums` via `.font-mono-num` / `.tabular-nums` cleanly).
- **Literal Code Blocks Only (`<pre><code>`):** `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`.
- **Readable Sizing:** Primary episode/card titles and body text `14px`-`15px`; dates, handles, counts, pills, and captions `12px`-`13px`.

Both fonts come from the server itself (`@fontsource-variable`), with fallbacks of the same width, so text does not move when they arrive.

## 4. Shared Blocks

Use these before writing a new one. All of them are in `web/src/components/`.

| Block | Use |
|---|---|
| `Dialog` | Every modal and drawer. A native `<dialog>` that keeps the focus inside, closes with `Escape` and gives the focus back. `data-autofocus` picks the first focus. |
| `Field` | A label, its input, a hint and an error that belong together for screen readers. |
| `DeleteButton` | Every delete. It asks first, inline, and says what is lost. |
| `StatusChip` | The status of a post, including `paused` for posts whose account is switched off. |
| `Thumb` | A cover at the size that is needed (`96`, `192` or `480` pixels wide), with a fixed place, so nothing moves. |
| `EmptyState`, `Skeleton` | Nothing there yet, and still loading. |

Write dates, counts and durations with `web/src/format.ts`, and times in a channel's time zone with `web/src/zonedTime.ts`.

## 5. Bento Architecture & Views

- **Grouped Navigation Rail (`228px` expanded, `68px` collapsed, slide-in drawer below `md`):**
  - `MAIN MENU`: Overview, Calendar, Queue, Analytics, Comments
  - `CHANNELS`: Channels & Connect
  - `SYSTEM`: Automations, API & MCP
  - Slim top bar with `⌘K` / `Ctrl+K` grouped-video Command Search Modal, workspace scope switcher, theme switch, Notification Center bell popover, and refresh control. Main canvas fills full fluid width (`w-full`) so wide monitors are used cleanly and collapsing the sidebar immediately widens all views.
- **Posts on Hold Notice (`HeldPostsNotice`, first block above every view):**
  - Shown only while posts are on hold. Violet hairline border and header tint, one plain sentence on what happened, then the posts grouped by video with one checkbox per platform. Nothing is preselected, and one action bar (`Cancel posts`, `Release posts`) serves the whole list.
  - Both actions ask first, inline and without a modal, and say what will happen (Auto-Post on, paused, or account paused). A question belongs to the selected posts and goes away when the selection changes. The post drawer uses the same `HeldPostsActions`.
  - A double click on a question never publishes: `Keep on hold` takes focus and the place of the pressed button. Whenever a notice, a bar or a question comes, goes or says something else, taps do nothing until there was a pause (`usePauseAfterChange`), because a different button can be under the finger by then. The pause is 600 ms for a question and 1.2 seconds when the page below it moves. The keyboard does not wait, because its focus does not depend on the place. `App.tsx` passes it a list of everything that stands above the page, so new notices belong in that list.
  - Before a release, and before the amber bar turns Auto-Post on, the page asks the server whether the question is still true. If not, it sends nothing, shows what is true now and asks again.
  - `Hide` folds the notice to one line until another post goes on hold. The bell lists it as well. Posts on hold do not count as upcoming in the overview or as `Next` in the queue.
- **Questions Before Something Important (`ConfirmQuestion`):**
  - One shared, inline question stands in place of the buttons that led to it: release and cancel for posts on hold, `Cancel` and `Delete` for several posts in the queue, the trash button in the post drawer, and there also `Publish / Schedule` and saving a post as `queued`, if it is or may be public already. It says in one or two sentences what a yes does, and the confirm button repeats the action (`Delete 3 posts`), never just `OK`.
  - The button that changes nothing (`Keep post`, `Keep on hold`) takes focus, answers to `Escape`, and stands as close as possible to the place of the button that asked. Only what cannot be undone is red.
  - Whoever shows it calls `usePauseAfterChange`, so that a double tap cannot answer it, and closes it with `closeQuestion`, which gives the keyboard focus back. An answer counts only for exactly the posts that it was asked for. In the drawer, the question closes when the post changes.
- **Queue (`/queue`) & Calendar (`/calendar`) Grouped Video Architecture:**
  - Every queued/published video is grouped once across platforms (10 queued, 45 published instead of 30 / 127 per-platform job duplicates), showing bunched clickable platform icons with live status dots and opening a sibling Platform Switcher inside `JobInspectorDrawer`.
  - Queue eliminates redundant KPI cards, wide dead-space table strips, and file-size noise in favor of a 2-column split panel (`Up Next · Queued` on left, `Published` with views & retention on right in `All`, or a 2-column compact grid on filtered tabs).
  - Calendar renders a 2-column side-by-side Week Agenda (`Mon-Thu` left, `Fri-Sun` right in independent flex stacks so zero vertical voids or wide chasms appear) plus grouped Month view cells displaying day total views and per-video views/retention.
- **Comments Inbox (`/comments`):**
  - Master-Detail split inbox (`lg:grid-cols-12`): uniform scrollable inbox rail on the left (`col-span-5`) and focused Thread + Reactions + Threaded Replies + Inline/AI Reply workspace on the right (`col-span-7`), automatically excluding seen/read comments from `Needs Reply` and auto-handling cross-channel owner comments.
- **Overview (Default Home):**
  - Overview includes a `7D`/`30D`/`90D`/`All` timeframe selector, compact `Needs Attention` strip, explicit-unit KPI reach & follower chips (`+X views`, `views/day`, lifetime total), independent `Active Platforms` tabs, a dual-mode `Views Growth` / `7-Day Schedule` bento with stacked episode bars and clicked-day episodes, `Channel Release Readiness` 14-day queue runway bars with per-channel growth and unread comment links, and `Upcoming Releases` with friendly channel names and `Today`/`Tomorrow` relative dates.
  - Analytics uses a clean 3-tab structure (`Overview`, `Niche Benchmarks`, `Playbook & Learnings`) with channel `tablist` + `7D`/`30D`/`90D`/`All` timeframe filters, Daily/Weekly/Monthly views-pace & gains SVG charts, a 3-item Channel Pulse card, collapsible native `<details>` channel platform & learnings disclosures, Niche Peer outlier benchmark cards with one-click learning promotion, and a container-responsive content table.
- **Channels & Connect + Dedicated `/connect` App Route:**
  - Quick platform icon bar, `Verify All Workspaces` + Watchdog status chip, auth-method provenance badges (`Live Browser`, `OAuth2`, `Cookie Sync`), verification freshness (`Verified X ago`), live followers/views per platform, workspace-scoped filtering, wrapped workspace cards (zero horizontal clipping at `1024px`, `1280px`, `1440px`), and a standalone frameless `/connect` web view.
- **Comments Inbox (`/comments`) & Automations (`/automations`):**
  - Scoped `Needs Reply`, `Unread`, `Replied`, `Handled`, `All`, and `Dismissed` filter bar with counts, inline search, smart default to `All` when no unanswered comments remain, full indented threaded replies with per-reply `Like`, YouTube `Heart`, and `@mention` `Reply` actions, 1-click `Mark Handled` and `Restore`, inline live reply composer with optional angle hint and 3 editable AI Reply Suggestion draft cards; and an `AI Reply Assistant` settings card alongside `Comments Auto-Sync` under `Watchdog & Sync`.

## 6. Motion, Accessibility & Verification Checklist

- Smooth `150ms cubic-bezier(0.16, 1, 0.3, 1)` transitions with full `@media (prefers-reduced-motion: reduce)` disable rule.
- Keyboard `Escape` dismisses drawer, command search, and modals; explicit `aria-label` on all icon buttons.
- Zero horizontal overflow (`scrollWidth <= innerWidth`) verified visually at `1440x900`, `1280x800`, `1024x768`, `980x720` (`/connect`), and `390x844` (mobile).

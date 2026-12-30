# Vespera — Agent & Contributor Instructions

Vespera is a self-hosted social media publishing workbench (Node.js 24, SQLite, Playwright, React 19, Tailwind CSS v4). Read `README.md`, `CONTRIBUTING.md`, and `DESIGN.md` before making substantial changes.

## Stack & Layout

- **Backend:** Node.js 24, TypeScript, SQLite, Playwright browser adapters, scheduler, MCP server.
- **Frontend:** React 19, Vite, Tailwind CSS v4 (`DESIGN.md`).
- **Tests:** Unit, HTTP/MCP integration, web app in Google Chrome (`tests/web*.test.ts`), release metadata, and repository hygiene checks (`tests/hygiene.test.ts`). They never publish anything: databases are temporary and platforms are stand-ins.

## Verify & Run Commands

```bash
npm run typecheck
npm test
npm run build:server
npm run build:web
npm run qa:ui   # opens every page of a running server on four screen sizes in both themes, only reads
```

## Active Skills & Tools

- **Frontend & UI:** `modern-web-guidance`, `react-best-practices`, `composition-patterns`, `hallmark`.
- **Automation, Security & CI:** `playwright`, `ffmpeg-skill`, `security-audit`, `gh-fix-ci`, `gh-address-comments`.

## Guardrails & Security

- `tests/hygiene.test.ts` enforces zero secrets, zero private LAN IPv4 addresses, zero local Windows user paths, and zero `.env` / `*.local.json` / `*.sqlite*` files in tracked or untracked source.
- **Published needs proof.** An adapter may return `published` or `scheduled` only when the platform showed that this post went out (`src/adapters/post-proof.ts`). A click is no proof. Anything unclear after the last click is `needs_human_action`, and nothing publishes it again by itself.
- **Nothing publishes by accident.** Every action that sends, deletes or publishes covers exactly what the page or the request names, and asks first (`ConfirmQuestion`). Fix a fault like that in the web app, the REST API, the CLI and the MCP tools together.
- Keep `VESPERA_VERSION` synchronized across `package.json`, `package-lock.json`, and `src/version.ts`.
- Verify UI changes in a real browser at desktop and mobile viewports with reduced-motion and accessibility checks.

## Release & Deploy

- Every user-facing feature, bug fix, or packaging change on `main` must bump SemVer in `package.json` and `package-lock.json`, move notes under `## <version>` in `CHANGELOG.md`, pass PR CI (`Typecheck, Tests & Build` + `Docker build`), and push an annotated `vX.Y.Z` tag on the merged `main` commit.
- `.github/workflows/docker-publish.yml` publishes `ghcr.io/jhinxdev/vespera` on `main` pushes and `v*` tags; `.github/workflows/release.yml` validates release metadata via `scripts/release-notes.mjs` and publishes GitHub Releases automatically.
- Live homelab deployment uses `scripts/Deploy-Vespera.ps1` (configured via untracked `.deploy.local.json`). It waits for a running upload, stops if a post is due within five minutes, copies the database, and brings the old release back if the new one does not answer. `-Rollback` goes back one release.

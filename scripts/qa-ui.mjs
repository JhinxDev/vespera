/**
 * Opens every page of a running Vespera on several screen sizes in both themes and reports what looks broken:
 * errors, failed requests, sideways scrolling, tiny text and layout jumps. It only reads. Every request that could
 * change something is stopped in the browser, so it is safe to run against the server that you use.
 *
 *   npm run qa:ui
 *   VESPERA_QA_URL=https://vespera.example.com QA_SCREENSHOT_DIR=./qa-screenshots npm run qa:ui
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const BASE_URL = (process.env.VESPERA_QA_URL || "http://127.0.0.1:4660").replace(/\/+$/, "");
const SHOT_DIR = process.env.QA_SCREENSHOT_DIR;
const PAGES = {
  overview: "/",
  calendar: "/calendar",
  queue: "/queue",
  analytics: "/analytics",
  comments: "/comments",
  channels: "/channels",
  automations: "/automations",
  "api-mcp": "/api-mcp",
  connect: "/connect",
};
const SIZES = [
  [1920, 1080],
  [1440, 900],
  [1024, 768],
  [390, 844],
];
const MAX_SHIFT = 0.1;

const problems = [];

async function inspect(browser, theme, [width, height]) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block" });
  await context.addInitScript(chosen => {
    localStorage.setItem("vespera-theme", chosen);
    window.layoutShift = 0;
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.layoutShift += entry.value;
    }).observe({ type: "layout-shift", buffered: true });
  }, theme);
  await context.route("**/*", route => (["GET", "HEAD"].includes(route.request().method()) ? route.continue() : route.abort()));

  for (const [name, path] of Object.entries(PAGES)) {
    const where = `${name} ${width}x${height} ${theme}`;
    const page = await context.newPage();
    page.on("pageerror", err => problems.push(`${where}: ${err.message}`));
    page.on("console", msg => msg.type() === "error" && problems.push(`${where}: ${msg.text()}`));
    page.on("response", res => {
      if (res.status() >= 400) problems.push(`${where}: HTTP ${res.status()} ${new URL(res.url()).pathname}`);
    });
    try {
      await page.goto(BASE_URL + path, { waitUntil: "networkidle", timeout: 30_000 });
      await page.locator("main").first().waitFor({ timeout: 10_000 });
      const found = await page.evaluate(() => {
        const tiny = [...document.querySelectorAll("main *")].filter(
          el =>
            [...el.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()) &&
            el.checkVisibility() &&
            !el.closest("pre, code, svg, .sr-only") &&
            parseFloat(getComputedStyle(el).fontSize) < 12,
        );
        return {
          sideways: document.documentElement.scrollWidth - window.innerWidth,
          tiny: tiny.slice(0, 3).map(el => el.textContent.trim().slice(0, 40)),
          shift: window.layoutShift,
        };
      });
      if (found.sideways > 0) problems.push(`${where}: ${found.sideways} pixels too wide`);
      if (found.tiny.length > 0) problems.push(`${where}: text under 12 pixels: ${found.tiny.join(" | ")}`);
      if (found.shift > MAX_SHIFT) problems.push(`${where}: layout shift ${found.shift.toFixed(3)}`);
      if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, `${name}-${width}-${theme}.png`), fullPage: true });
    } catch (err) {
      problems.push(`${where}: ${err.message.split("\n")[0]}`);
    }
    await page.close();
  }
  await context.close();
}

if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  for (const theme of ["dark", "light"]) for (const size of SIZES) await inspect(browser, theme, size);
} finally {
  await browser.close();
}

for (const problem of [...new Set(problems)]) console.error(problem);
console.log(problems.length === 0 ? "Every page looks fine." : `${new Set(problems).size} problems found.`);
process.exitCode = problems.length === 0 ? 0 : 1;

import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

/**
 * One browser at a time per profile. Two of them on one profile can damage the saved sign-in, and a run
 * that never ends would keep the profile for good, so every run has a time limit.
 */

const execFileAsync = promisify(execFile);

export const CHECK_TIME_LIMIT_MS = 10 * 60_000;
export const PUBLISH_TIME_LIMIT_MS = 30 * 60_000;
/** Reads several pages per account, for all accounts of a channel. Posts that are due wait meanwhile. */
export const SYNC_TIME_LIMIT_MS = 25 * 60_000;
/** How long work that ran out of time gets to end, once its browser is closed. */
const WIND_DOWN_MS = 10_000;

export class ProfileLockedError extends Error {
  readonly statusCode = 409;
}

export class ProfileTimeoutError extends Error {
  constructor() {
    super("Timed out: the browser work took too long and was stopped.");
  }
}

export interface ProfileRun {
  readonly key: string;
  /** The time is up. Nothing more may be published, and no browser may stay open. */
  expired: boolean;
  /** Close what this run opened. */
  readonly closers: Set<() => Promise<unknown>>;
}

const chains = new Map<string, Promise<unknown>>();
const runs = new AsyncLocalStorage<ProfileRun>();

export function profileKey(profileDir: string): string {
  return resolve(profileDir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** The run that the calling code belongs to, if it holds a profile. */
export function currentProfileRun(): ProfileRun | undefined {
  return runs.getStore();
}

/** Whether a post, a check, a collector or the live browser has this profile or waits for it. */
export function isChannelProfileLocked(profileDir: string): boolean {
  return chains.has(profileKey(profileDir));
}

/**
 * Takes a free profile for something that lasts until it is given back, such as the live browser.
 * Returns how to give it back, or null when the profile is taken. Other work waits meanwhile.
 */
export function holdChannelProfileLock(profileDir: string): (() => void) | null {
  const key = profileKey(profileDir);
  if (chains.has(key)) return null;
  let done!: () => void;
  const held = new Promise<void>(resolveHeld => {
    done = resolveHeld;
  });
  chains.set(key, held);
  return () => {
    if (chains.get(key) === held) chains.delete(key);
    done();
  };
}

export async function withChannelProfileLock<T>(
  profileDir: string,
  fn: (run: ProfileRun) => Promise<T>,
  { timeoutMs = CHECK_TIME_LIMIT_MS }: { timeoutMs?: number } = {},
): Promise<T> {
  const key = profileKey(profileDir);
  const prev = chains.get(key) ?? Promise.resolve();
  // The clock starts when the profile is free, not while waiting for it.
  const run = prev.catch(() => undefined).then(() => withTimeLimit(key, fn, timeoutMs));
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, tail);
  try {
    return await run;
  } finally {
    if (chains.get(key) === tail) {
      chains.delete(key);
    }
  }
}

async function withTimeLimit<T>(key: string, fn: (run: ProfileRun) => Promise<T>, timeoutMs: number): Promise<T> {
  const state: ProfileRun = { key, expired: false, closers: new Set() };
  const work = runs.run(state, async () => await fn(state));
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      state.expired = true;
      void (async () => {
        await Promise.allSettled([...state.closers].map(close => close()));
        // The work notices that its browser is gone. It gets a moment to end before the next one starts.
        await Promise.race([
          work.catch(() => undefined),
          new Promise(done => setTimeout(done, WIND_DOWN_MS).unref?.()),
        ]);
        reject(new ProfileTimeoutError());
      })();
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export async function isProfileInUseByEdge(profileDir: string): Promise<boolean> {
  if (!profileDir) return false;
  if (process.platform === "win32") {
    const normalized = profileDir.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    if (!normalized) return false;
    try {
      const psScript = [
        "$needle = $env:VESPERA_CHECK_PROFILE",
        "$hits = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and ($_.CommandLine -replace '/', '\\').ToLowerInvariant().Contains($needle) }",
        "if ($hits) { 'LOCKED' } else { 'FREE' }",
      ].join("; ");
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          windowsHide: true,
          timeout: 8_000,
          env: { ...process.env, VESPERA_CHECK_PROFILE: normalized },
        },
      );
      return stdout.includes("LOCKED");
    } catch {
      return false;
    }
  }

  try {
    await execFileAsync("pgrep", ["-f", profileDir], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

/** Matches the switch for exactly this folder, not one whose name only starts the same way. */
export function profileProcessPattern(profileDir: string): string {
  return `--user-data-dir=${profileDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`;
}

/** Last resort for a browser that does not close: end every process that uses this profile. */
export async function killProfileBrowser(profileDir: string): Promise<void> {
  const dir = resolve(profileDir);
  if (process.platform === "win32") {
    const psScript = [
      "$pattern = [regex]::Escape('--user-data-dir=' + $env:VESPERA_CHECK_PROFILE) + '(\"|\\s|$)'",
      "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -match $pattern } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    ].join("; ");
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, VESPERA_CHECK_PROFILE: dir },
    }).catch(() => {});
    return;
  }
  // pkill ends with an error when nothing matched, which is fine here.
  await execFileAsync("pkill", ["-KILL", "-f", "--", profileProcessPattern(dir)], { timeout: 5_000 }).catch(() => {});
}

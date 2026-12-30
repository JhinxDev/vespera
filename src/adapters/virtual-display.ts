import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";

/**
 * A virtual screen for browsers that need a window on a server without one. Every launch gets its own:
 * the X server picks a free number itself, so a second launch cannot take the first one's screen away.
 */
export interface VirtualDisplay {
  display: string;
  stop: () => void;
}

const running = new Set<ChildProcess>();
process.once("exit", () => {
  for (const server of running) server.kill("SIGTERM");
});

function hasEnded(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** A killed server leaves its lock behind. It is removed only if it names this very process. */
export function removeOwnDisplayLock(number: number, pid: number | undefined, tmpDir = "/tmp"): void {
  try {
    if (Number.parseInt(readFileSync(`${tmpDir}/.X${number}-lock`, "utf8").trim(), 10) !== pid) return;
    rmSync(`${tmpDir}/.X${number}-lock`, { force: true });
    rmSync(`${tmpDir}/.X11-unix/X${number}`, { force: true });
  } catch {
    // No lock left.
  }
}

export async function startVirtualDisplay({
  command = ["/usr/bin/Xvfb"],
  waitMs = 4_000,
}: { command?: string[]; waitMs?: number } = {}): Promise<VirtualDisplay | undefined> {
  const [executable, ...prefix] = command;
  const child = spawn(
    executable,
    [...prefix, "-displayfd", "3", "-screen", "0", "1360x900x24", "-ac", "-nolisten", "tcp"],
    // The server writes the number it picked to the fourth pipe.
    { stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  running.add(child);
  child.once("exit", () => running.delete(child));

  const number = await new Promise<number | undefined>(resolveNumber => {
    let text = "";
    const timer = setTimeout(() => resolveNumber(undefined), waitMs);
    const done = (value?: number) => {
      clearTimeout(timer);
      resolveNumber(value);
    };
    child.once("error", () => {
      running.delete(child);
      done();
    });
    child.once("exit", () => done());
    child.stdio[3]?.on("data", chunk => {
      text += String(chunk);
      const match = /^(\d+)\r?\n/.exec(text);
      if (match) done(Number(match[1]));
    });
  });

  const stop = () => {
    if (hasEnded(child)) return;
    child.kill("SIGTERM");
    const force = setTimeout(() => {
      if (hasEnded(child)) return;
      child.kill("SIGKILL");
      if (number !== undefined) removeOwnDisplayLock(number, child.pid);
    }, 2_000);
    force.unref?.();
    child.once("exit", () => clearTimeout(force));
  };

  if (number === undefined || hasEnded(child)) {
    stop();
    return undefined;
  }
  return { display: `:${number}`, stop };
}

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { EdgeStudioAdapter } from "../src/adapters/edge-studio.js";
import type { AdapterExecutionOptions } from "../src/adapters/types.js";
import { WebhookAdapter } from "../src/adapters/webhook.js";
import { YouTubeApiAdapter } from "../src/adapters/youtube-api.js";
import { resolveRuntimeConfig } from "../src/config.js";
import { VesperaStore, type EnqueueJobInput } from "../src/db.js";
import { createSchedulerManager, createVesperaServer } from "../src/server.js";
import type { ChannelConfig, ChannelConnection, ExecutionResult, PublishJob } from "../src/types.js";
import { PublishWorker } from "../src/worker.js";

/** Notes what would have been published. Nothing leaves the process. */
export class RecordingAdapter extends WebhookAdapter {
  readonly sent: string[] = [];
  respond: (job: PublishJob) => ExecutionResult | Promise<ExecutionResult> = () => ({
    status: "published",
    message: "Recorded.",
  });

  override async execute(
    job: PublishJob,
    _channel: ChannelConfig,
    _connection: ChannelConnection,
    options: AdapterExecutionOptions = {},
  ): Promise<ExecutionResult> {
    if (options.dryRun) return { status: "queued", dryRun: true, message: "Dry run." };
    this.sent.push(job.title);
    return this.respond(job);
  }
}

export const START = Date.parse("2026-06-01T12:00:00.000Z");
export const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

const cleanups = new WeakMap<TestContext, Array<() => unknown>>();

/** Like t.after, but last in, first out: a database has to be closed before its folder can go. */
export function onEnd(t: TestContext, cleanup: () => unknown): void {
  const list = cleanups.get(t) ?? [];
  if (list.length === 0) {
    cleanups.set(t, list);
    t.after(async () => {
      for (const run of list.reverse()) await run();
    });
  }
  list.push(cleanup);
}

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "vsp-test-"));
  onEnd(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One start of Vespera on the database in `dir`, up to the point where it accepts requests. */
export function boot(t: TestContext, dir: string) {
  const store = new VesperaStore(join(dir, "vespera.sqlite"), join(dir, "profiles"));
  const adapter = new RecordingAdapter();
  const edge = new EdgeStudioAdapter(join(dir, "evidence"), id => store.getPlatformDefinition(id));
  const worker = new PublishWorker(store, edge, new YouTubeApiAdapter(), adapter);
  const scheduler = createSchedulerManager(store, worker);
  let open = true;
  const shutDown = () => {
    if (!open) return;
    open = false;
    scheduler.stop();
    store.close();
  };
  onEnd(t, shutDown);
  return { store, adapter, edge, worker, scheduler, shutDown };
}

export function addChannel(store: VesperaStore, webhookUrl = "https://example.invalid/webhook"): void {
  store.upsertChannel({ id: "studio", name: "Studio" });
  for (const platform of ["discord", "telegram"]) {
    store.upsertConnection({ channelId: "studio", platform, handle: "studio", adapter: "webhook", webhookUrl });
  }
}

export function addPost(store: VesperaStore, title: string, publishAt: string, extra: Partial<EnqueueJobInput> = {}): PublishJob {
  return store.enqueueJob({
    idempotencyKey: title,
    channelId: "studio",
    title,
    platform: "discord",
    adapter: "webhook",
    targetDate: publishAt.slice(0, 10),
    publishAt,
    ...extra,
  }).job;
}

export const statusOf = (store: VesperaStore, title: string) => store.listJobs().find(job => job.title === title)?.status;
export const heldTitles = (store: VesperaStore) => store.listJobs({ status: "held" }).map(job => job.title).sort();

export function useClock(t: TestContext, minutes = 0): void {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: START + minutes * 60_000 });
}

/** Lets the clock run while Vespera is on, minute by minute. */
export async function runFor(t: TestContext, minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute++) {
    t.mock.timers.tick(60_000);
    for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setImmediate(resolve));
  }
}

/** Moves the clock while Vespera is off. */
export function passTime(t: TestContext, minutes: number): void {
  t.mock.timers.setTime(Date.now() + minutes * 60_000);
}

export interface Alert {
  title: string;
  count: number;
  message: string;
}

/** Adds a webhook and returns the alerts it gets. */
export function collectAlerts(t: TestContext, store: VesperaStore, event = "job.held"): Alert[] {
  store.upsertWebhook({ name: "Alerts", targetUrl: "https://example.invalid/alerts", events: [event], enabled: true });
  const alerts: Alert[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: { body: string }) => {
    alerts.push((JSON.parse(init.body) as { data: Alert }).data);
    return new Response("ok");
  });
  return alerts;
}

/** `rootDir` is where the server looks for the built web app. */
export async function serve(t: TestContext, dir: string, rootDir = dir) {
  const instance = boot(t, dir);
  const config = resolveRuntimeConfig({ rootDir, dataDir: dir, port: 0 });
  const server = createVesperaServer({
    config,
    store: instance.store,
    edgeAdapter: instance.edge,
    worker: instance.worker,
    scheduler: instance.scheduler,
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  onEnd(t, () => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { ...instance, base, call };
}

/** Starts the real CLI on the database in `dir`, and never on the one of whoever runs the tests. */
export function startCli(dir: string, args: string[], extraEnv: Record<string, string> = {}) {
  const { VESPERA_HOST: _host, VESPERA_PORT: _port, ...env } = process.env;
  return spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...args],
    { cwd: dir, env: { ...env, VESPERA_DATA_DIR: dir, VESPERA_CHANNELS_FILE: join(dir, "channels.json"), ...extraEnv } },
  );
}

/** Runs one CLI command to its end. */
export async function cli(dir: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = startCli(dir, args);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => (stdout += chunk));
  child.stderr.on("data", chunk => (stderr += chunk));
  const code = await new Promise<number | null>(resolve => child.once("close", resolve));
  return { code: code ?? 1, stdout, stderr };
}

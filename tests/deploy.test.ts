import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { tempDir } from "./helpers.js";

const repo = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const forward = (path: string) => path.replace(/\\/g, "/");

/** On Windows only Git's Bash counts: the one in System32 starts a Linux system. */
const BASH = process.platform === "win32" ? join(process.env.ProgramFiles ?? "", "Git", "bin", "bash.exe") : "/bin/bash";
const skip = existsSync(BASH) ? false : "no Bash here";

/** The plain Bash that the deploy script sends to the server, as written in it. */
function bashOf(name: string): string {
  const match = new RegExp(`\\$${name} = @'\\n([\\s\\S]*?)\\n'@`).exec(repo("scripts/Deploy-Vespera.ps1"));
  assert.ok(match, name);
  return match[1];
}

/** Runs it with a stand in for curl, docker and sleep. `health` are the answers in turn, the last one stays. */
function run(t: TestContext, script: string, health: Array<object | null>, dir = tempDir(t)) {
  const path = forward(dir);
  const answers = tempDir(t);
  health.forEach((answer, i) => {
    const name = i === health.length - 1 ? "health-last" : `health-${i + 1}`;
    if (answer) writeFileSync(join(answers, name), JSON.stringify(answer));
  });
  const stubs = `set -euo pipefail
HEALTH_URL=http://vespera.invalid/api/health
RELEASE=abc123
cd "${path}"
sleep() { :; }
node() { "${forward(process.execPath)}" "$@"; }
docker() { if [ "$2" = "-i" ]; then shift 3; else shift 2; fi; "$@"; }
curl() {
  echo x >> "${forward(answers)}/calls"
  local file="${forward(answers)}/health-$(($(wc -l < "${forward(answers)}/calls")))"
  [ -f "$file" ] || file="${forward(answers)}/health-last"
  [ -f "$file" ] || return 7
  cat "$file"
}
`;
  const result = spawnSync(BASH, ["-s"], { input: stubs + script, encoding: "utf8" });
  const log = join(answers, "calls");
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;
  return { code: result.status, out: result.stdout, err: result.stderr, calls };
}

const health = (scheduler: object = {}, running = 0) => ({
  ok: true,
  scheduler: { running: false, enabled: true, ...scheduler },
  summary: { jobsByStatus: { running } },
});
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

test("the deploy waits for uploads and refuses right before a due post", { skip }, t => {
  const wait = `${bashOf("guardScript")}\nwait_for_quiet\necho quiet`;

  const free = run(t, wait, [health({ nextPublishAt: inMinutes(60) })]);
  assert.deepEqual([free.code, free.calls], [0, 1], free.err);

  const busy = run(t, wait, [health({ running: true }), health({}, 1), health()]);
  assert.deepEqual([busy.code, busy.calls], [0, 3], busy.err);
  assert.match(busy.out, /An upload is running[\s\S]*quiet/);

  const soon = run(t, wait, [health({ nextPublishAt: inMinutes(3) })]);
  assert.equal(soon.code, 1);
  assert.match(soon.err, /A post is due at .*Nothing was changed/);
  assert.doesNotMatch(soon.out, /quiet/);
  assert.equal(run(t, wait, [health({ enabled: false, nextPublishAt: inMinutes(3) })]).code, 0);
  // The version before this one says nothing about the next post.
  assert.equal(run(t, wait, [{ ok: true, scheduler: { running: false }, summary: { jobsByStatus: {} } }]).code, 0);

  const down = run(t, wait, [null]);
  assert.deepEqual([down.code, down.calls], [0, 3], down.err);

  assert.match(wait, /seq 1 240/);
  const stuck = run(t, wait.replace("seq 1 240", "seq 1 3"), [health({ running: true })]);
  assert.equal(stuck.code, 1);
  assert.match(stuck.err, /after 20 minutes\. Nothing was changed/);
});

test("the deploy copies the database first and keeps two copies", { skip }, t => {
  /** The script works on /data in the container. Here that is a folder of this test. */
  const backupIn = (dir: string) =>
    `${bashOf("backupScript").replaceAll('"/data/', `"${forward(dir)}/`)}\nbackup_database\necho copied`;

  const silent = tempDir(t);
  const down = run(t, backupIn(silent), [null], silent);
  assert.equal(down.code, 0);
  assert.match(down.err, /no database copy/);
  assert.equal(existsSync(join(silent, "backups")), false);

  // Vespera answers but its database cannot be read.
  const damaged = tempDir(t);
  writeFileSync(join(damaged, "vespera.sqlite"), "not a database".repeat(100));
  const broken = run(t, backupIn(damaged), [health()], damaged);
  assert.equal(broken.code, 1);
  assert.match(broken.err, /could not be copied\. Nothing was changed/);
  assert.doesNotMatch(broken.out, /copied/);

  const dir = tempDir(t);
  const folder = join(dir, "backups");
  const db = new DatabaseSync(join(dir, "vespera.sqlite"));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE jobs (title TEXT); INSERT INTO jobs VALUES ('kept')");
  mkdirSync(folder, { recursive: true });
  for (const [name, age] of [["vespera-before-old1.sqlite", 200], ["vespera-before-old2.sqlite", 100]] as const) {
    writeFileSync(join(folder, name), "old");
    utimesSync(join(folder, name), new Date(), new Date(Date.now() - age * 1000));
  }
  writeFileSync(join(folder, "by-hand.sqlite"), "mine");

  const made = run(t, backupIn(dir), [health()], dir);
  db.close();
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(readdirSync(folder).sort(), ["by-hand.sqlite", "vespera-before-abc123.sqlite", "vespera-before-old2.sqlite"]);
  const copy = new DatabaseSync(join(folder, "vespera-before-abc123.sqlite"));
  assert.deepEqual(copy.prepare("SELECT title FROM jobs").all().map(row => row.title), ["kept"]);
  copy.close();

  // Deployed once more: the copy from before the first try stays, and there is a new one.
  writeFileSync(join(folder, "vespera-before-abc123.sqlite"), "from before");
  assert.equal(run(t, backupIn(dir), [health()], dir).code, 0);
  assert.equal(readFileSync(join(folder, "vespera-before-abc123.sqlite"), "utf8"), "from before");
  assert.equal(readdirSync(folder).filter(name => /^vespera-before-abc123-\d+\.sqlite$/.test(name)).length, 1);
});

test("deploy and rollback both wait before they switch, and keep two compose backups", () => {
  const script = repo("scripts/Deploy-Vespera.ps1");
  const part = (name: string) => new RegExp(`\\$${name} = @"\\n([\\s\\S]*?)\\n"@`).exec(script)![1];
  const deploy = part("deployScript");
  assert.match(deploy, /docker build[\s\S]*\nwait_for_quiet\nbackup_database\n[\s\S]*wait_for_quiet\n[\s\S]*up -d/);
  assert.match(deploy, /compose\.before-\*\.yaml 2>\/dev\/null \| tail -n \+3 \| xargs -r rm -f/);
  assert.match(part("rollbackScript"), /\$guardScript[\s\S]*\n\$\(if \(\$Force\) \{ "" \} else \{ "wait_for_quiet" \}\)\ncp [\s\S]*up -d/);
  // A container that does not start must still reach the health check, which brings the old one back.
  // And an old container that still answers is no success.
  for (const name of ["deployScript", "rollbackScript"]) {
    assert.match(part(name), /up -d --remove-orphans \|\| started=0\n+ok=0/);
    assert.match(part(name), /if \[ "`\$\(docker inspect -f '\{\{\.Config\.Image\}\}' vespera 2>\/dev\/null\)" = "[^"]+" \] && curl/);
  }
});

test("the container has an init process that collects what Chrome leaves behind", () => {
  const dockerfile = repo("Dockerfile");
  assert.match(dockerfile, /^\s+tini \\$/m);
  assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/bin\/tini", "--"\]\nCMD \["node", "dist\/server\/cli\.js", "serve"\]$/m);
  assert.doesNotMatch(repo("docker-compose.yml"), /^\s*init:/m);
});

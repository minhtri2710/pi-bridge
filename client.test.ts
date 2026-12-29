import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpCreateServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { assertPrivateDir, client, errnoCode } from "./client.ts";
import { config } from "./github.ts";

const repo = "org/demo", alias = "review";
const settings = { ownerId: 12, repositories: { [repo]: 7 }, secret: crypto.randomUUID(), token: crypto.randomUUID(), port: 0 };
const enable = { op: "enable", alias, repo, owner: settings.ownerId, repoId: 7 } as const;

test("client and daemon give a short error for a missing, unreachable, or owner-inaccessible bridge dir", async t => {
  const root = mkdtempSync(join(tmpdir(), ".test-"));
  const noOwner = join(root, "no-owner"), unreadable = join(root, "unreadable");
  t.after(() => { for (const p of [noOwner, unreadable]) chmodSync(p, 0o700); rmSync(root, { recursive: true, force: true }); });
  const file = join(root, "file");
  writeFileSync(file, "");
  mkdirSync(noOwner, { mode: 0o700 });
  chmodSync(noOwner, 0o500);
  mkdirSync(unreadable);
  chmodSync(unreadable, 0o000);
  const cases: [string, RegExp][] = [
    [join(root, "missing"), /^Bridge directory is missing or not accessible$/],
    [join(file, "child"), /^Bridge directory is missing or not accessible$/],
    [noOwner, /^Use a private bridge directory \(chmod 700\)$/],
    [unreadable, /^Use a private bridge directory \(chmod 700\)$/],
    [file, /^Use a private bridge directory \(chmod 700\)$/],
  ];
  const daemonPath = join(process.cwd(), "daemon.ts");
  for (const [dir, message] of cases) {
    assert.throws(() => client(dir, "A", dir), (e: unknown) => e instanceof Error && message.test(e.message));
    const run = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--no-warnings", daemonPath, dir], { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.once("close", (code) => resolve({ code, stderr }));
    });
    assert.equal(run.code, 1, dir);
    assert.match(run.stderr.trimEnd(), message);
    assert.doesNotMatch(run.stderr, /ENOENT|ENOTDIR|\bat |\.test-/);
  }
});

test("errnoCode reads only a string code; assertPrivateDir accepts a 0700 dir; close never spawns a missing daemon", async t => {
  assert.equal(errnoCode(Object.assign(new Error("x"), { code: "ENOENT" })), "ENOENT");
  for (const value of [new Error("x"), { code: 2 }, "ENOENT", null, undefined]) assert.equal(errnoCode(value), undefined);
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o700);
  assertPrivateDir(dir);
  const error = await client(dir, "A", dir)({ op: "close" }).then(() => undefined, (e: unknown) => e);
  assert.equal(errnoCode(error), "ENOENT");
  assert.ok(!existsSync(join(dir, "daemon.lock")) && !existsSync(join(dir, "bridge.sock")));
});

test("client keeps waiting past 3 s while another daemon holds the lock, and fails fast with the reason when its daemon dies", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const dead = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(dead, { recursive: true, force: true }); });

  // No github.json: the spawned daemon exits 1 at once and the client reports its message.
  // The clock stands still for 30 s, so only the daemon's exit can end the wait; then every deadline has passed, and a client that missed the exit gives up.
  const started = performance.now();
  const clock = t.mock.method(Date, "now", () => performance.now() - started < 30_000 ? 0 : Number.MAX_SAFE_INTEGER);
  await assert.rejects(client(dead, "A", dead)(enable), /Bridge daemon exited with code 1: .*ENOENT/);
  clock.mock.restore();

  // The test process holds daemon.lock as the winning daemon; the spawned loser exits, and the client must keep retrying the socket.
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => probe.once("listening", resolve));
  const n = (probe.address() as { port: number }).port;
  await new Promise(resolve => probe.close(resolve));
  writeFileSync(join(dir, "github.json"), JSON.stringify({ ...settings, port: n }), { mode: 0o600 });
  const winner = new DatabaseSync(join(dir, "daemon.lock"));
  winner.exec("BEGIN EXCLUSIVE");
  const server = httpCreateServer((_req, res) => res.end(JSON.stringify({ pid: 1 })));
  t.after(() => { server.close(); winner.close(); });
  const pending = client(dir, "A", dir)(enable);
  await wait(3500);
  await new Promise<void>(resolve => server.listen(join(dir, "bridge.sock"), resolve));
  assert.deepEqual(await pending, { pid: 1 });
});

/** Starts clients' daemons through a wrapper that records each pid and boots it or never does; the recorded ones are killed afterwards. */
function lateDaemons(t: TestContext, dir: string, boot: "at once" | "never") {
  const node = process.execPath, wrapper = join(dir, "node"), log = join(dir, "pids");
  const run = boot === "never" ? "exec sleep 600" : `exec '${node}' "$@"`;
  writeFileSync(wrapper, `#!/bin/sh\necho $$ >> '${log}'\n${run}\n`, { mode: 0o700 });
  process.execPath = wrapper;
  const pids = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(Number) : [];
  t.after(() => {
    process.execPath = node;
    for (const pid of pids()) if (running(pid)) process.kill(pid, "SIGKILL");
  });
  return pids;
}

function running(pid: number) {
  try { return process.kill(pid, 0); }
  catch (e) { if (errnoCode(e) !== "ESRCH") throw e; return false; }
}

async function until(done: () => boolean) {
  for (const deadline = Date.now() + 10_000; !done(); await wait(20)) assert.ok(Date.now() < deadline, "not within 10 s");
}

async function freshBridge() {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const port = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => port.once("listening", resolve));
  const n = (port.address() as { port: number }).port;
  await new Promise(resolve => port.close(resolve));
  writeFileSync(join(dir, "github.json"), JSON.stringify({ ...settings, port: n }), { mode: 0o600 });
  return dir;
}

for (const [reply, status] of [["a result", 200], ["a refusal", 400]] as const) {
  test(`a client that gets ${reply} from another daemon stops the one it started before that one boots`, async t => {
    const dir = await freshBridge();
    const winner = new DatabaseSync(join(dir, "daemon.lock"));
    winner.exec("BEGIN EXCLUSIVE");
    const server = httpCreateServer((_req, res) => res.writeHead(status).end(JSON.stringify({ text: "from the winner" })));
    // Registered first: it reads the recorded pids from the directory the next hook removes.
    const pids = lateDaemons(t, dir, "never");
    t.after(() => { server.close(); winner.close(); rmSync(dir, { recursive: true, force: true }); });
    const answered = client(dir, "A", dir)(enable).then(result => result.text, (e: Error) => e.message);
    await until(() => pids().length > 0);
    server.listen(join(dir, "bridge.sock"));
    assert.match((await answered)!, /from the winner/);
    await until(() => !pids().some(running));
  });
}

test("a client whose daemon found the lock taken starts another when nobody serves", async t => {
  const dir = await freshBridge();
  const other = new DatabaseSync(join(dir, "daemon.lock"));
  other.exec("BEGIN EXCLUSIVE");
  const pids = lateDaemons(t, dir, "at once");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pending = client(dir, "A", dir)(enable);
  pending.catch(() => {});
  await until(() => pids().length > 0 && !running(pids()[0]!));
  other.close();
  const { pid } = await pending;
  assert.deepEqual(pids().filter(running), [pid]);
});

test("a client whose daemon found the lock taken reports unusable settings instead of starting another", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  writeFileSync(join(dir, "github.json"), "not settings", { mode: 0o600 });
  const winner = new DatabaseSync(join(dir, "daemon.lock"));
  winner.exec("BEGIN EXCLUSIVE");
  const pids = lateDaemons(t, dir, "at once");
  t.after(() => { winner.close(); rmSync(dir, { recursive: true, force: true }); });
  await assert.rejects(client(dir, "A", dir)(enable), { message: "Invalid github.json" });
  assert.equal(pids().length, 1);
});

test("a github.json that is not JSON is named as the cause without quoting it, in the client's error and daemon.log", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "github.json"), '{"token": ghp_TOKENTOKENTOKEN}', { mode: 0o600 });
  assert.throws(() => config(dir), { message: "Invalid github.json" });
  await assert.rejects(client(dir, "A", dir)(enable), { message: "Bridge daemon exited with code 1: Invalid github.json" });
  assert.doesNotMatch(readFileSync(join(dir, "daemon.log"), "utf8"), /ghp_/);
});

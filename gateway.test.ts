import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as httpCreateServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { assertPrivateDir, client, DAEMON_LOCK_HELD, daemonEnv, errnoCode } from "./client.ts";
import { config, reply, webhook } from "./github.ts";
import { queue } from "./queue.ts";

const repo = "org/demo", alias = "review";
const settings = { ownerId: 12, repositories: { [repo]: 7 }, secret: crypto.randomUUID(), token: crypto.randomUUID(), port: 0 };
const enable = { op: "enable", alias, repo, owner: settings.ownerId, repoId: 7 } as const;
const user = { id: 12, type: "User" };
const payload = { action: "created", sender: user, repository: { full_name: repo, id: 7 }, issue: { number: 4, id: 99 }, comment: { user, id: 123, body: "/pi review inspect" } };

test("simultaneous sessions share one private listener; only signed owner commands reach the bound idle session", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const port = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => port.once("listening", resolve));
  const n = (port.address() as { port: number }).port;
  await new Promise(resolve => port.close(resolve));
  writeFileSync(join(dir, "github.json"), JSON.stringify({ ...settings, port: n }), { mode: 0o600 });
  const a = client(dir, "A", dir), b = client(dir, "B", dir);
  let pid: number | undefined;
  const stop = async () => {
    if (!pid) return;
    // The daemon removes its socket as it exits, so the process being gone is the event its exit is, not a number of ticks.
    const daemon = pid; pid = undefined;
    process.kill(daemon, "SIGTERM");
    const deadline = Date.now() + 10_000;
    for (let alive = true; alive;) {
      try { process.kill(daemon, 0); }
      catch (e) { if (errnoCode(e) !== "ESRCH") throw e; alive = false; break; }
      assert.ok(Date.now() < deadline, `daemon ${daemon} still running 10 s after SIGTERM (socket ${existsSync(join(dir, "bridge.sock")) ? "present" : "gone"})`);
      await wait(20);
    }
    assert.ok(!existsSync(join(dir, "bridge.sock")));
  };
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  const [one, two] = await Promise.all([a(enable), b({ ...enable, alias: "second" })]);
  pid = one.pid;
  assert.ok(pid && pid === two.pid);
  const poll = { op: "poll", idle: true, route: one.route! } as const;
  await a({ ...poll, idle: false });
  await assert.rejects(client(dir, "A", dir)(poll), /already connected/);
  await assert.rejects(client(dir, "third", dir)(enable), /already bound to another session/);
  const post = async (data: unknown, secret: string = settings.secret) => {
    const body = JSON.stringify(data);
    return (await fetch("http://127.0.0.1:" + n + "/github", { method: "POST", body, headers: {
      "X-Hub-Signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
      "X-GitHub-Event": "issue_comment", "X-GitHub-Delivery": crypto.randomUUID(),
    } })).status;
  };
  assert.equal(await post(payload, "wrong"), 401);
  assert.equal(await post({ ...payload, sender: { id: 13 } }), 403);
  assert.equal(await post({ ...payload, repository: { full_name: repo, id: 8 } }), 403);
  assert.equal(await post({ ...payload, comment: { ...payload.comment, user: { ...user, id: 13 } } }), 403);
  assert.equal(await post({ ...payload, action: "edited" }), 204);
  assert.equal(await post({ ...payload, comment: { ...payload.comment, body: "not a command" } }), 204);
  await a({ op: "close" });
  assert.equal(await post(payload), 202);
  assert.equal(await post(payload), 204);
  assert.equal((await b({ ...poll, route: two.route! })).job, undefined);
  await stop();
  pid = (await a({ op: "pause" })).pid ?? (await a({ op: "status" })).pid;
  assert.equal((await a(poll)).job, undefined);
  await a({ op: "resume" });
  assert.equal((await a({ ...poll, idle: false })).job, undefined);
  const job = (await a(poll)).job!;
  assert.deepEqual(job, { id: 1, issue: 4, prompt: "inspect" });
  assert.equal((await a({ ...poll, active: job.id })).job, undefined);
  await a({ op: "return", id: job.id });
  assert.deepEqual((await a(poll)).job, job);
  await stop();
  pid = (await a({ op: "status" })).pid;
  assert.match((await a({ op: "history" })).text!, /uncertain/);
  assert.equal((await a(poll)).job, undefined);
});

test("the outbox sends only to the original thread and does not retry ambiguous writes", async () => {
  const q = queue(":memory:", settings);
  const who = { session: "s", connection: "a", cwd: "/project" };
  const route = q.command(who, enable).route!;
  const event = { comment: 1, delivery: "1", repo, repoId: 7, issue: 4, issueId: 99, prompt: "inspect", alias };
  for (const id of [1,2]) {
    assert.equal(q.accept({ ...event, comment: id, delivery: String(id) }), 202);
    const job = q.command(who, { op: "poll", route, idle: true }).job!;
    assert.equal(job.id, id);
    q.command(who, { op: "finish", id, answer: "answer" });
  }
  const sent: string[] = [];
  await q.flush((job, answer) => reply(settings, job, answer, async (url, init) => {
    sent.push(String(url));
    if (!init?.method) return Response.json({ id: 99 });
    assert.equal(JSON.parse(String(init.body)).body, "Pi response:\n\nanswer");
    return new Response(null, { status: 201 });
  }));
  assert.deepEqual(sent, ["https://api.github.com/repos/org/demo/issues/4", "https://api.github.com/repos/org/demo/issues/4/comments"]);
  await assert.rejects(q.flush(async () => { throw new Error("lost ack"); }));
  assert.equal(await q.flush(async () => assert.fail()), false);
  const history = q.command(who, { op: "history" }).text!;
  assert.match(history, /uncertain/); assert.match(history, /sent/);
  q.close();
});

test("alias collision returns an explicit conflict error", () => {
  const q = queue(":memory:", settings);
  const first = { session: "s1", connection: "c1", cwd: "/project" };
  const second = { session: "s2", connection: "c2", cwd: "/project" };
  assert.equal(q.command(first, enable).route?.alias, alias);
  assert.throws(() => q.command(second, enable), /already bound to another session/);
  // Re-enabling the same session with its own alias remains idempotent.
  assert.equal(q.command(first, enable).route?.alias, alias);
  q.close();
});

test("github config lowercases case-insensitive repo names, rejects case collisions, and webhook rejects bidi/format chars", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "github.json"), JSON.stringify({ ...settings, port: 7788, repositories: { "Org/Demo": 7 } }), { mode: 0o600 });
  const parsed = config(dir);
  assert.deepEqual(parsed.repositories, { "org/demo": 7 });
  writeFileSync(join(dir, "github.json"), JSON.stringify({ ...settings, port: 7788, repositories: { "Org/Demo": 7, "org/demo": 8 } }), { mode: 0o600 });
  assert.throws(() => config(dir), /Invalid github\.json settings/);
  const makeReq = (bodyText: string) => {
    const body = JSON.stringify({ ...payload, comment: { ...payload.comment, body: bodyText } });
    const sig = "sha256=" + createHmac("sha256", settings.secret).update(body).digest("hex");
    return Object.assign((async function* () { yield Buffer.from(body); })(), {
      method: "POST",
      url: "/github",
      headers: { "x-hub-signature-256": sig, "x-github-event": "issue_comment", "x-github-delivery": crypto.randomUUID() },
    }) as any;
  };
  assert.equal(await webhook(makeReq("/pi review hello\u202eworld"), parsed), 400);
  assert.equal(await webhook(makeReq("/pi review hello\u200bworld"), parsed), 400);
  const ok = await webhook(makeReq("/pi review hello world"), parsed);
  assert.equal(typeof ok, "object");
});

test("daemon rejects missing argv[2], rejects UTF-8 bodies over 65536 bytes, and waits for in-flight POST on SIGTERM", async t => {
  const daemonPath = join(process.cwd(), "daemon.ts");
  const missing = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [daemonPath], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("exit", (code) => resolve({ code, stderr }));
  });
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /Usage:/);

  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const port = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => port.once("listening", resolve));
  const n = (port.address() as { port: number }).port;
  await new Promise(resolve => port.close(resolve));
  const cfg = { ...settings, port: n };
  writeFileSync(join(dir, "github.json"), JSON.stringify(cfg), { mode: 0o600 });
  // Seed one outbox job so the daemon enters reply() immediately on start.
  const q = queue(join(dir, "bridge.db"), cfg);
  const who = { session: "s", connection: "c", cwd: dir };
  const route = q.command(who, enable).route!;
  q.accept({ alias, repo, repoId: 7, comment: 1, delivery: "d1", issue: 4, issueId: 99, prompt: "hi" });
  const job = q.command(who, { op: "poll", route, idle: true }).job!;
  q.command(who, { op: "finish", id: job.id, answer: "reply-ok" });
  q.close();

  const hookUrl = `data:text/javascript,${encodeURIComponent(`
    globalThis.fetch = async (_url, init) => {
      if (!init?.method) return Response.json({ id: 99 });
      console.log("POST_STARTED");
      await new Promise((r) => setTimeout(r, 400));
      return new Response(null, { status: 201 });
    };
  `)}`;
  const child = spawn(process.execPath, ["--import", hookUrl, daemonPath, dir], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} rmSync(dir, { recursive: true, force: true }); });
  let out = "", err = "";
  let started!: () => void;
  const postStarted = new Promise<void>((resolve) => { started = resolve; });
  child.stdout.on("data", (chunk) => { out += String(chunk); if (out.includes("POST_STARTED")) started(); });
  child.stderr.on("data", (chunk) => { err += String(chunk); });
  await postStarted;

  // Send a multibyte JSON payload whose UTF-16 length (40000+) < 65536 but UTF-8 byte length > 65536.
  const bigStatus = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ socketPath: join(dir, "bridge.sock"), path: "/v1", method: "POST" }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += String(chunk); });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ who, action: { op: "status" }, pad: "é".repeat(40000) }));
  });
  assert.equal(bigStatus.status, 400);
  assert.match(bigStatus.body, /Request too large/);

  // Stop the daemon while the POST is still in flight; it must finish posting, record 'sent', and release lock.
  child.kill("SIGTERM");
  const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.equal(exitCode, 0, err);
  const db = new DatabaseSync(join(dir, "bridge.db"));
  const row = db.prepare("SELECT state FROM jobs WHERE id=?").get(job.id) as { state: string };
  db.close();
  assert.equal(row.state, "sent");
  const lock = new DatabaseSync(join(dir, "daemon.lock"));
  lock.exec("BEGIN EXCLUSIVE; ROLLBACK;");
  lock.close();
});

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

test("daemon rejects non-private or symlinked dir, forwards only allowlisted env vars, and records reply() errors via idempotent ALTER TABLE", async t => {
  const daemonPath = join(process.cwd(), "daemon.ts");
  const openDir = mkdtempSync(join(tmpdir(), ".test-"));
  const linkDir = join(tmpdir(), `.test-link-${crypto.randomUUID().slice(0, 8)}`);
  t.after(() => { rmSync(linkDir, { force: true }); rmSync(openDir, { recursive: true, force: true }); });
  chmodSync(openDir, 0o755);
  const badPerm = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [daemonPath, openDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("exit", (code) => resolve({ code, stderr }));
  });
  assert.notEqual(badPerm.code, 0);
  assert.match(badPerm.stderr, /private bridge directory/i);

  chmodSync(openDir, 0o700);
  symlinkSync(openDir, linkDir);
  const badLink = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [daemonPath, linkDir], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("exit", (code) => resolve({ code, stderr }));
  });
  assert.notEqual(badLink.code, 0);
  assert.match(badLink.stderr, /private bridge directory/i);

  assert.deepEqual(
    daemonEnv({
      HTTPS_PROXY: "http://proxy:8080",
      HTTP_PROXY: "http://proxy:8080",
      NO_PROXY: "localhost",
      https_proxy: "http://p",
      http_proxy: "http://p",
      no_proxy: "127.0.0.1",
      TMPDIR: "/tmp/custom",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
      PATH: "/usr/bin",
      GITHUB_TOKEN: "secret",
      OPENAI_API_KEY: "secret",
    }),
    {
      HTTPS_PROXY: "http://proxy:8080",
      HTTP_PROXY: "http://proxy:8080",
      NO_PROXY: "localhost",
      https_proxy: "http://p",
      http_proxy: "http://p",
      no_proxy: "127.0.0.1",
      TMPDIR: "/tmp/custom",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
      PATH: "/usr/bin",
    },
  );
  assert.deepEqual(daemonEnv({ PATH: "/bin", HTTPS_PROXY: undefined, SECRET: "nope" }), { PATH: "/bin" });

  // Legacy jobs table without `error` column migrates cleanly and records reply() failure reason in DB, history, and stderr.
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const port = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => port.once("listening", resolve));
  const n = (port.address() as { port: number }).port;
  await new Promise(resolve => port.close(resolve));
  const cfg = { ...settings, port: n };
  writeFileSync(join(dir, "github.json"), JSON.stringify(cfg), { mode: 0o600 });
  const legacy = new DatabaseSync(join(dir, "bridge.db"));
  legacy.exec(`CREATE TABLE routes(session TEXT PRIMARY KEY, cwd TEXT, alias TEXT UNIQUE, repo TEXT, repoId INTEGER, owner INTEGER, paused INTEGER);
    CREATE TABLE jobs(id INTEGER PRIMARY KEY, session TEXT, delivery TEXT UNIQUE, comment INTEGER UNIQUE, issue INTEGER, issueId INTEGER,
      prompt TEXT, state TEXT, answer TEXT, created INTEGER);
    INSERT INTO routes VALUES('s', '${dir.replaceAll("'", "''")}', '${alias}', '${repo}', 7, 12, 0);
    INSERT INTO jobs VALUES(1, 's', 'd1', 1, 4, 99, 'hi', 'outbox', 'reply-fail', ${Date.now()});`);
  legacy.close();
  const failHook = `data:text/javascript,${encodeURIComponent(`
    globalThis.fetch = async () => { throw new Error("boom\\u001b[31m\\u202e502"); };
  `)}`;
  const child = spawn(process.execPath, ["--import", failHook, daemonPath, dir], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} rmSync(dir, { recursive: true, force: true }); });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  for (let i = 0; i < 100 && !stderr.includes("Bridge reply failed:"); i++) await wait(25);
  assert.match(stderr, /Bridge reply failed:.*boom.*502/);
  assert.ok(!stderr.includes("\u001b") && !stderr.includes("\u202e"), JSON.stringify(stderr));
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const db = new DatabaseSync(join(dir, "bridge.db"));
  const row = db.prepare("SELECT state, error FROM jobs WHERE id=1").get() as { state: string; error: string };
  db.close();
  assert.equal(row.state, "uncertain");
  assert.match(row.error, /boom.*502/);
  assert.ok(!row.error.includes("\u001b") && !row.error.includes("\u202e"));
  const q = queue(join(dir, "bridge.db"), cfg);
  try {
    const history = q.command({ session: "s", connection: "c", cwd: dir }, { op: "history" }).text!;
    assert.match(history, /uncertain · .*boom.*502/);
  } finally {
    q.close();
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
  const began = Date.now();
  await assert.rejects(client(dead, "A", dead)(enable), /Bridge daemon exited with code 1: .*ENOENT/);
  assert.ok(Date.now() - began < 3000);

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

test("a poll its session gave up on, handled when a stalled daemon goes on, takes no request and marks none uncertain", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const port = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => port.once("listening", resolve));
  const n = (port.address() as { port: number }).port;
  await new Promise(resolve => port.close(resolve));
  const cfg = { ...settings, port: n };
  writeFileSync(join(dir, "github.json"), JSON.stringify(cfg), { mode: 0o600 });
  const q = queue(join(dir, "bridge.db"), cfg);
  const route = q.command({ session: "A", connection: "seed", cwd: dir }, enable).route!;
  for (const id of [1, 2, 3]) q.accept({ alias, repo, repoId: 7, comment: id, delivery: String(id), issue: 4, issueId: 99, prompt: "inspect" });
  q.close();
  const a = client(dir, "A", dir), poll = { op: "poll", idle: true, route } as const;
  const pid = (await a({ op: "status" })).pid ?? (await a({ ...poll, idle: false })).pid!;
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} rmSync(dir, { recursive: true, force: true }); });
  const states = async () => (await a({ op: "history" })).text!.split("\n").map(line => line.split(" · ").at(-1)).reverse();
  assert.equal((await a(poll)).job!.id, 1);
  process.kill(pid, "SIGSTOP");
  try { await assert.rejects(a(poll), /Bridge timeout/); } finally { process.kill(pid, "SIGCONT"); }
  await wait(300);
  assert.deepEqual(await states(), ["running", "queued", "queued"]);
  assert.equal((await a(poll)).job!.id, 2, "a poll sent now still releases a lost request");
  assert.deepEqual(await states(), ["uncertain", "running", "queued"]);
});

test("a daemon reads its settings only once it holds the lock", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const winner = new DatabaseSync(join(dir, "daemon.lock"));
  winner.exec("BEGIN EXCLUSIVE");
  writeFileSync(join(dir, "github.json"), "not settings", { mode: 0o600 });
  const child = spawn(process.execPath, [join(process.cwd(), "daemon.ts"), dir], { stdio: "ignore" });
  t.after(() => { child.kill("SIGKILL"); winner.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(await new Promise(resolve => child.once("exit", resolve)), DAEMON_LOCK_HELD);
});

/** Starts clients' daemons through a wrapper that records each pid and holds the boot back; the recorded ones are killed afterwards. */
function lateDaemons(t: TestContext, dir: string, seconds: number) {
  const node = process.execPath, wrapper = join(dir, "node"), log = join(dir, "pids");
  writeFileSync(wrapper, `#!/bin/sh\necho $$ >> '${log}'\nsleep ${seconds}\n: > '${join(dir, "booted")}'\nexec '${node}' "$@"\n`, { mode: 0o700 });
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
    const pids = lateDaemons(t, dir, 2);
    t.after(() => { server.close(); winner.close(); rmSync(dir, { recursive: true, force: true }); });
    const answered = client(dir, "A", dir)(enable).then(result => result.text, (e: Error) => e.message);
    await until(() => pids().length > 0);
    server.listen(join(dir, "bridge.sock"));
    assert.match((await answered)!, /from the winner/);
    await until(() => !pids().some(running));
    assert.ok(!existsSync(join(dir, "booted")), "the surplus daemon went on to boot");
  });
}

test("a client whose daemon found the lock taken starts another when nobody serves", async t => {
  const dir = await freshBridge();
  const other = new DatabaseSync(join(dir, "daemon.lock"));
  other.exec("BEGIN EXCLUSIVE");
  const pids = lateDaemons(t, dir, 0);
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
  const pids = lateDaemons(t, dir, 0);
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

test("config names a github.json that holds null as unusable settings", t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "github.json"), "null", { mode: 0o600 });
  assert.throws(() => config(dir), { message: "Invalid github.json settings" });
});

test("config refuses a token no header can carry without quoting it, and keeps every other token as written", t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = (token: string) => {
    writeFileSync(join(dir, "github.json"), JSON.stringify({ ...settings, port: 7788, token }), { mode: 0o600 });
    return config(dir).token;
  };
  for (const token of ["ghp_X\nabc", "ghp_X\rabc", "\nghp_X", "ghp_X\0abc", "ghp_X\u0100"]) assert.throws(() => read(token), { message: "Invalid github.json settings" }, JSON.stringify(token));
  for (const token of ["ghp_X\n", "ghp X\tabc", "ghp_é"]) assert.equal(read(token), token);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attach, truncateAnswer } from "./index.ts";
import { queue } from "./queue.ts";

const repo = "owner/code", alias = "dev";
const github = { ownerId: 17, port: 7788, repositories: { [repo]: 42 }, secret: crypto.randomUUID(), token: crypto.randomUUID() };

test("opt-in is local, idle-only, and survives reload; only the correlated final text is published", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const q = queue(join(dir, "bridge.db"), github);
  writeFileSync(join(dir, "github.json"), JSON.stringify(github), { mode: 0o600 });
  let idle = true, confirm = false, trusted = false;
  const ctx = { mode: "tui", cwd: dir, isProjectTrusted: () => trusted, isIdle: () => idle, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session") },
    ui: { notify() {}, setStatus() {}, confirm: async () => confirm } };
  const handlers = new Map<string, Function>();
  const messages: any[] = [];
  const api = { on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => handlers.set(name, command.handler),
    sendMessage: (message: any, options: any) => { assert.equal(options.triggerTurn, true); messages.push(message); } };
  const connect = () => attach(api as any, dir, (_, session, cwd) => {
    const who = { session, cwd, connection: crypto.randomUUID() };
    return async action => q.command(who, action);
  });
  connect();
  const emit = (name: string, event: any = {}) => handlers.get(name)!(event, ctx);
  const add = (id: number) => q.accept({ alias, repo, repoId: 42, comment: id, delivery: String(id), issue: 7, issueId: 88, prompt: "review" });
  const enable = "enable dev owner/code";
  t.after(async () => { await emit("session_shutdown"); q.close(); rmSync(dir, { recursive: true, force: true }); });
  await emit("bridge", enable); assert.equal(add(1), 404);
  trusted = true;
  await emit("bridge", enable); assert.equal(add(1), 404);
  confirm = true;
  await emit("bridge", enable);
  assert.equal(add(1), 202);
  await emit("session_shutdown");
  connect(); idle = false;
  await emit("session_start");
  assert.equal(messages.length, 0);
  idle = true;
  const answer = async (text: string) => emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "private" }, { type: "text", text }] } });
  for (const [i, situation] of ["ok", "user", "abort", "different", "paused"].entries()) {
    if (i) assert.equal(add(i + 1), 202);
    await emit("bridge", "resume");
    assert.equal(messages.length, i + 1);
    await emit("before_agent_start", { messageType: "custom", message: situation === "different" ? messages[0] : messages[i] });
    if (situation === "user") await emit("message_start", { message: { role: "user" } });
    if (situation === "paused") await emit("bridge", "pause");
    await answer(situation);
    await emit("agent_settled", { aborted: situation === "abort" });
  }
  await emit("bridge", "resume");
  const published: string[] = [];
  while (await q.flush(async (_, text) => { published.push(text); })) {}
  assert.deepEqual(published, ["ok"]);
});

test("failed pause RPC leaves session unpaused and active job unmixed, and flattens control chars in error notice", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const q = queue(join(dir, "bridge.db"), github);
  writeFileSync(join(dir, "github.json"), JSON.stringify(github), { mode: 0o600 });
  const notifications: string[] = [];
  let failPause = false;
  const ctx = { mode: "tui", cwd: dir, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session") },
    ui: { notify: (msg: string) => notifications.push(msg), setStatus() {}, confirm: async () => true } };
  const handlers = new Map<string, Function>();
  const messages: any[] = [];
  const api = { on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => handlers.set(name, command.handler),
    sendMessage: (message: any) => messages.push(message) };
  attach(api as any, dir, (_, session, cwd) => {
    const who = { session, cwd, connection: crypto.randomUUID() };
    return async action => {
      if (action.op === "pause" && failPause) throw new Error("boom\u001b[31m\u202ehidden");
      return q.command(who, action);
    };
  });
  const emit = (name: string, event: any = {}) => handlers.get(name)!(event, ctx);
  t.after(async () => { await emit("session_shutdown"); q.close(); rmSync(dir, { recursive: true, force: true }); });
  await emit("bridge", "enable dev owner/code");
  assert.equal(q.accept({ alias, repo, repoId: 42, comment: 1, delivery: "1", issue: 7, issueId: 88, prompt: "review" }), 202);
  await emit("bridge", "resume");
  assert.equal(messages.length, 1);
  await emit("before_agent_start", { messageType: "custom", message: messages[0] });
  failPause = true;
  await emit("bridge", "pause");
  assert.ok(notifications.some((m) => m.includes("boom") && !m.includes("\u001b") && !m.includes("[31m") && !m.includes("\u202e")), JSON.stringify(notifications));
  await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "still-sent" }] } });
  await emit("agent_settled", { aborted: false });
  const published: string[] = [];
  while (await q.flush(async (_, text) => { published.push(text); })) {}
  assert.deepEqual(published, ["still-sent"]);
});

test("truncateAnswer preserves surrogate pairs, appends a truncation indicator, and stays within 8000 code units", async t => {
  const short = "hello 😀";
  assert.equal(truncateAnswer(short), short);
  const exact = "a".repeat(8000);
  assert.equal(truncateAnswer(exact), exact);

  // Place a surrogate pair straddling the cut boundary (8000 - 14 = 7986: high at 7985, low at 7986).
  const text = "a".repeat(7985) + "😀" + "b".repeat(50);
  const cut = truncateAnswer(text);
  assert.ok(cut.length <= 8000, `length=${cut.length}`);
  assert.ok(cut.endsWith("\n… [truncated]"), JSON.stringify(cut.slice(-30)));
  // No lone high surrogate right before the truncation indicator.
  const prefix = cut.slice(0, cut.indexOf("\n… [truncated]"));
  assert.equal(prefix.length, 7985);
  const lastCode = prefix.charCodeAt(prefix.length - 1);
  assert.ok(lastCode < 0xd800 || lastCode > 0xdbff, `dangling surrogate: ${lastCode.toString(16)}`);

  // End-to-end through attach() and queue.ts (which rejects answers > 8000 code units).
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const q = queue(join(dir, "bridge.db"), github);
  writeFileSync(join(dir, "github.json"), JSON.stringify(github), { mode: 0o600 });
  const ctx = { mode: "tui", cwd: dir, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session") },
    ui: { notify: (msg: string, level?: string) => { if (level === "error") assert.fail(`unexpected error notify: ${msg}`); }, setStatus() {}, confirm: async () => true } };
  const handlers = new Map<string, Function>();
  const messages: any[] = [];
  const api = { on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => handlers.set(name, command.handler),
    sendMessage: (message: any) => messages.push(message) };
  attach(api as any, dir, (_, session, cwd) => {
    const who = { session, cwd, connection: crypto.randomUUID() };
    return async action => q.command(who, action);
  });
  const emit = (name: string, event: any = {}) => handlers.get(name)!(event, ctx);
  t.after(async () => { await emit("session_shutdown"); q.close(); rmSync(dir, { recursive: true, force: true }); });
  await emit("bridge", "enable dev owner/code");
  assert.equal(q.accept({ alias, repo, repoId: 42, comment: 1, delivery: "1", issue: 7, issueId: 88, prompt: "long" }), 202);
  await emit("bridge", "resume");
  await emit("before_agent_start", { messageType: "custom", message: messages[0] });
  await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
  await emit("agent_settled", { aborted: false });
  const published: string[] = [];
  while (await q.flush(async (_, answer) => { published.push(answer); })) {}
  assert.deepEqual(published, [cut]);
});

test("truncateAnswer with a limit below the indicator keeps only the indicator", () => {
  assert.equal(truncateAnswer("abcdef", 3), "\n… [truncated]");
  assert.equal(truncateAnswer("a".repeat(8001)).length, 8000);
});

test("bridge command refuses untrusted sessions and malformed arguments without connecting", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "github.json"), JSON.stringify(github), { mode: 0o600 });
  const notices: [string, string | undefined][] = [];
  let trusted = false, connects = 0;
  const ctx = { mode: "tui", cwd: dir, isProjectTrusted: () => trusted, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session") },
    ui: { notify: (msg: string, level?: string) => notices.push([msg, level]), setStatus() {}, confirm: async () => assert.fail("no confirm") } };
  const handlers = new Map<string, Function>();
  const api = { on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: { handler: Function }) => handlers.set(name, command.handler), sendMessage: () => assert.fail("no message") };
  attach(api as never, dir, () => { connects++; return async () => assert.fail("no RPC"); });
  const emit = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
  await emit("bridge", "status");
  assert.deepEqual(notices.pop(), ["Error: Requires a trusted, saved TUI session", "error"]);
  assert.equal(connects, 0);
  trusted = true;
  for (const args of ["enable BadAlias owner/code", "enable dev owner/code extra", "pause now", "unknown"]) {
    await emit("bridge", args);
    assert.equal(notices.pop()?.[1], "warning", args);
  }
  await emit("bridge", "enable dev other/repo");
  assert.deepEqual(notices.pop(), ["Error: Repository not configured", "error"]);
  await emit("session_shutdown");
});

test("bridge command offers subcommand argument completions", () => {
  const commands = new Map<string, any>();
  const api = { on() {}, registerCommand: (name: string, command: any) => commands.set(name, command), sendMessage() {} };
  attach(api as any, "/tmp/unused");
  const complete = commands.get("bridge").getArgumentCompletions;
  assert.deepEqual(complete(""), ["enable", "sessions", "inbox", "history", "pause", "resume", "status"].map((value) => ({ value, label: value })));
  assert.deepEqual(complete("s"), [{ value: "sessions", label: "sessions" }, { value: "status", label: "status" }]);
  assert.equal(complete("enable "), null);
  assert.equal(complete("nope"), null);
});


test("a request whose poll reply was lost becomes uncertain and the next one runs; polls during that one leave it running", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const q = queue(join(dir, "bridge.db"), github);
  writeFileSync(join(dir, "github.json"), JSON.stringify(github), { mode: 0o600 });
  const notices: string[] = [];
  const ctx = { mode: "tui", cwd: dir, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session") },
    ui: { notify: (msg: string) => notices.push(msg), setStatus() {}, confirm: async () => true } };
  const handlers = new Map<string, Function>();
  const messages: any[] = [];
  const api = { on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => handlers.set(name, command.handler),
    sendMessage: (message: any) => messages.push(message) };
  let lose = true;
  attach(api as any, dir, (_, session, cwd) => {
    const who = { session, cwd, connection: crypto.randomUUID() };
    return async action => {
      const result = q.command(who, action);
      if (lose && result.job) { lose = false; throw new Error("socket hang up"); }
      return result;
    };
  });
  const emit = (name: string, event: any = {}) => handlers.get(name)!(event, ctx);
  t.after(async () => { await emit("session_shutdown"); q.close(); rmSync(dir, { recursive: true, force: true }); });
  await emit("bridge", "enable dev owner/code");
  for (const id of [1, 2]) assert.equal(q.accept({ alias, repo, repoId: 42, comment: id, delivery: String(id), issue: 7, issueId: 88, prompt: "request " + id }), 202);
  await emit("bridge", "resume");
  assert.equal(messages.length, 0);
  await emit("bridge", "resume");
  assert.equal(messages.length, 1);
  assert.match(messages[0].content, /request 2$/);
  await emit("before_agent_start", { messageType: "custom", message: messages[0] });
  await emit("bridge", "resume");
  await emit("bridge", "history");
  assert.deepEqual(notices.at(-1)!.split("\n").map((line) => line.split(" · ").at(-1)), ["running", "uncertain"]);
  await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "second answer" }] } });
  await emit("agent_settled", { aborted: false });
  const published: string[] = [];
  while (await q.flush(async (_, text) => { published.push(text); })) {}
  assert.deepEqual(published, ["second answer"]);
});

test("a hidden pi-background message holds the answer back; another extension's hidden note does not", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  const q = queue(join(dir, "bridge.db"), github);
  writeFileSync(join(dir, "github.json"), JSON.stringify(github), { mode: 0o600 });
  const ctx = { mode: "tui", cwd: dir, isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session") },
    ui: { notify() {}, setStatus() {}, confirm: async () => true } };
  const handlers = new Map<string, Function>();
  const messages: any[] = [];
  const api = { on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => handlers.set(name, command.handler),
    sendMessage: (message: any) => messages.push(message) };
  attach(api as any, dir, (_, session, cwd) => {
    const who = { session, cwd, connection: crypto.randomUUID() };
    return async action => q.command(who, action);
  });
  const emit = (name: string, event: any = {}) => handlers.get(name)!(event, ctx);
  t.after(async () => { await emit("session_shutdown"); q.close(); rmSync(dir, { recursive: true, force: true }); });
  await emit("bridge", "enable dev owner/code");
  for (const [i, customType] of ["background-bash", "pi-orchestrator"].entries()) {
    assert.equal(q.accept({ alias, repo, repoId: 42, comment: i + 1, delivery: String(i + 1), issue: 7, issueId: 88, prompt: "review" }), 202);
    await emit("bridge", "resume");
    await emit("before_agent_start", { messageType: "custom", message: messages[i] });
    await emit("message_start", { message: { role: "custom", customType, content: "hidden", display: false } });
    await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: customType }] } });
    await emit("agent_settled", { aborted: false });
  }
  const published: string[] = [];
  while (await q.flush(async (_, text) => { published.push(text); })) {}
  assert.deepEqual(published, ["pi-orchestrator"]);
});

test("a garbled reply from the daemon is not blamed on github.json", async t => {
  const dir = mkdtempSync(join(tmpdir(), ".test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "github.json"), JSON.stringify(github), { mode: 0o600 });
  const notices: string[] = [];
  const ctx = { mode: "tui", cwd: dir, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "session") },
    ui: { notify: (msg: string) => notices.push(msg), setStatus() {} } };
  const handlers = new Map<string, Function>();
  const api = { on: (name: string, handler: Function) => handlers.set(name, handler),
    registerCommand: (name: string, command: any) => handlers.set(name, command.handler), sendMessage() {} };
  attach(api as any, dir, () => async () => JSON.parse("{"));
  await handlers.get("bridge")!("status", ctx);
  assert.match(notices.join(), /^SyntaxError: /);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { attach } from "./index.ts";
import { queue } from "./queue.ts";

const repo = "owner/code", alias = "dev";
const github = { ownerId: 17, port: 7788, repositories: { [repo]: 42 }, secret: crypto.randomUUID(), token: crypto.randomUUID() };

test("opt-in is local, idle-only, and survives reload; only the correlated final text is published", async t => {
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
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
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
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
  assert.ok(notifications.some((m) => m.includes("boom") && !m.includes("\u001b") && !m.includes("\u202e")), JSON.stringify(notifications));
  await emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "still-sent" }] } });
  await emit("agent_settled", { aborted: false });
  const published: string[] = [];
  while (await q.flush(async (_, text) => { published.push(text); })) {}
  assert.deepEqual(published, ["still-sent"]);
});

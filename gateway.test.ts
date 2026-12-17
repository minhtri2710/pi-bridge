import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { client } from "./client.ts";
import { reply } from "./github.ts";
import { queue } from "./queue.ts";

const repo = "org/demo", alias = "review";
const settings = { ownerId: 12, repositories: { [repo]: 7 }, secret: crypto.randomUUID(), token: crypto.randomUUID(), port: 0 };
const enable = { op: "enable", alias, repo, owner: settings.ownerId, repoId: 7 } as const;
const user = { id: 12, type: "User" };
const payload = { action: "created", sender: user, repository: { full_name: repo, id: 7 }, issue: { number: 4, id: 99 }, comment: { user, id: 123, body: "/pi review inspect" } };

test("simultaneous sessions share one private listener; only signed owner commands reach the bound idle session", async t => {
  const dir = mkdtempSync(join(process.cwd(), ".test-"));
  const port = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => port.once("listening", resolve));
  const n = (port.address() as { port: number }).port;
  await new Promise(resolve => port.close(resolve));
  writeFileSync(join(dir, "github.json"), JSON.stringify({ ...settings, port: n }), { mode: 0o600 });
  const a = client(dir, "A", dir), b = client(dir, "B", dir);
  let pid: number | undefined;
  const stop = async () => {
    if (!pid) return;
    process.kill(pid, "SIGTERM"); pid = undefined;
    for (let i = 0; i < 100 && existsSync(join(dir, "bridge.sock")); i++) await wait(20);
    assert.ok(!existsSync(join(dir, "bridge.sock")));
  };
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });
  const [one, two] = await Promise.all([a(enable), b({ ...enable, alias: "second" })]);
  pid = one.pid;
  assert.ok(pid && pid === two.pid);
  const poll = { op: "poll", idle: true, route: one.route! } as const;
  await a({ ...poll, idle: false });
  await assert.rejects(client(dir, "A", dir)(poll), /already connected/);
  await assert.rejects(client(dir, "third", dir)(enable), /not available/);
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
  assert.equal((await a(poll)).job, undefined);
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

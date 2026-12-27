import { lstatSync, unlinkSync, watchFile } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertPrivateDir, DAEMON_LOCK_HELD, errnoCode } from "./client.ts";
import { config, reply, webhook } from "./github.ts";
import { queue } from "./queue.ts";

function listen(server: Server, address: string | number) {
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (typeof address === "number") server.listen(address, "127.0.0.1", resolve);
    else server.listen(address, resolve);
  });
}

async function main(dir: string | undefined) {
  if (!dir || dir.includes("\0")) {
    console.error("Usage: daemon.ts <dir>");
    process.exit(1);
  }
  try { assertPrivateDir(dir); } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const socket = join(dir, "bridge.sock");
  // An OS-released lock also covers removing a stale socket after a crash.
  const lock = new DatabaseSync(join(dir, "daemon.lock"));
  try { lock.exec("BEGIN EXCLUSIVE"); }
  catch (e) {
    if ((e as { errcode?: number }).errcode !== 5) throw e;
    process.exit(DAEMON_LOCK_HELD);
  }
  const settings = config(dir);
  const store = queue(join(dir, "bridge.db"), settings);
  const hook = createServer(async (req, res) => {
    try {
      const event = await webhook(req, settings);
      res.writeHead(typeof event === "number" ? event : store.accept(event)).end();
    } catch (e) { res.writeHead(e instanceof SyntaxError ? 400 : 500).end(); }
  });
  let last = Date.now();
  const ipc = createServer(async (req, res) => {
    // Tells a client whether the daemon it started is the one that serves.
    res.setHeader("x-pid", process.pid);
    if (req.method !== "POST" || req.url !== "/v1") return res.writeHead(404).end();
    try {
      let body = "", size = 0;
      req.setEncoding("utf8");
      for await (const part of req) {
        size += Buffer.byteLength(part, "utf8");
        if (size > 65536) throw new Error("Request too large");
        body += part;
      }
      const { who, action, at } = JSON.parse(body);
      const result = store.command(who, action, at);
      last = Date.now();
      res.end(JSON.stringify(result));
    } catch (e) { res.writeHead(400).end(e instanceof Error ? e.message : "Invalid request"); }
  });
  await listen(hook, settings.port);
  try { if (lstatSync(socket).isSocket()) unlinkSync(socket); }
  catch (e) { if (errnoCode(e) !== "ENOENT") throw e; }
  await listen(ipc, socket);
  let posting = false;
  let stopping = false;
  let closed = false;
  let stopPromise: Promise<void> | undefined;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    store.close();
    lock.close();
  };
  const timer = setInterval(async () => {
    if (posting || stopping) return;
    if (!store.expire() && Date.now() - last > 60_000) { await stop(); return; }
    posting = true;
    try { await store.flush((job, answer) => reply(settings, job, answer)); }
    catch (e) {
      /* history records an uncertain POST; do not repeat it */
      console.error("Bridge reply failed:", (e instanceof Error ? e.message : String(e)).replace(/[\p{Cf}\u0000-\u001f\u007f-\u009f]+/gu, " ").trim().slice(0, 500));
    }
    finally {
      posting = false;
      if (stopping) cleanup();
    }
  }, 500);
  timer.unref?.();
  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    clearInterval(timer);
    stopPromise = Promise.all([hook, ipc].map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }))).then(() => {
      if (!posting) cleanup();
    });
    return stopPromise;
  }
  watchFile(join(dir, "github.json"), { interval: 1000, persistent: false }, stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

process.umask(0o077);
try { await main(process.argv[2]); }
catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

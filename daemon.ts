import { lstatSync, unlinkSync, watchFile } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config, reply, webhook } from "./github.ts";
import { queue } from "./queue.ts";

process.umask(0o077);
const dir = process.argv[2];
const settings = config(dir);
const socket = join(dir, "bridge.sock");
// An OS-released lock also covers removing a stale socket after a crash.
const lock = new DatabaseSync(join(dir, "daemon.lock"));
lock.exec("BEGIN EXCLUSIVE");
const store = queue(join(dir, "bridge.db"), settings);
const hook = createServer(async (req, res) => {
  try {
    const event = await webhook(req, settings);
    res.writeHead(typeof event === "number" ? event : store.accept(event)).end();
  } catch (e) { res.writeHead(e instanceof SyntaxError ? 400 : 500).end(); }
});
let last = Date.now();
const ipc = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1") return res.writeHead(404).end();
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) { body += part; if (body.length > 65536) throw new Error("Request too large"); }
    const { who, action } = JSON.parse(body);
    const result = store.command(who, action);
    last = Date.now();
    res.end(JSON.stringify(result));
  } catch (e) { res.writeHead(400).end(e instanceof Error ? e.message : "Invalid request"); }
});
function listen(server: Server, address: string | number) {
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (typeof address === "number") server.listen(address, "127.0.0.1", resolve);
    else server.listen(address, resolve);
  });
}
await listen(hook, settings.port);
try { if (lstatSync(socket).isSocket()) unlinkSync(socket); }
catch (e: any) { if (e.code !== "ENOENT") throw e; }
await listen(ipc, socket);
let posting = false;
const timer = setInterval(async () => {
  if (posting) return;
  if (!store.expire() && Date.now() - last > 60_000) { await stop(); return; }
  posting = true;
  try { await store.flush((job, answer) => reply(settings, job, answer)); }
  catch { /* history records an uncertain POST; do not repeat it */ }
  finally { posting = false; }
}, 500);
async function stop() {
  clearInterval(timer);
  await Promise.all([hook, ipc].map(server => new Promise(resolve => server.close(resolve))));
  if (!posting) { store.close(); lock.close(); }
}
watchFile(join(dir, "github.json"), { interval: 1000, persistent: false }, stop);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

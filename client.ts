import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { config } from "./github.ts";
import type { Identity, Operation, Response } from "./queue.ts";

/** Longest a client waits for a daemon that is still starting; a daemon that exits is reported at once. */
export const DAEMON_START_TIMEOUT_MS = 30_000;
/** How long a session waits for the daemon's reply to one message. */
export const REPLY_TIMEOUT_MS = 3000;
/** Daemon exit code meaning another daemon holds daemon.lock and serves the bridge. */
export const DAEMON_LOCK_HELD = 75;
/** Two daemons starting at once can both find the lock taken; this long after one did, a client starts another. */
const DAEMON_RETRY_MS = 1000;

const FORWARDED_ENV = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "TMPDIR", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "PATH"] as const;

export function daemonEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of FORWARDED_ENV) if (source[key] !== undefined) env[key] = source[key];
  return env;
}

export function errnoCode(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null || !("code" in e)) return undefined;
  return typeof e.code === "string" ? e.code : undefined;
}

/** Throws a short error unless dir is a real directory (no symlink) owned by this user with mode exactly 0700. */
export function assertPrivateDir(dir: string) {
  let stat;
  try { stat = lstatSync(dir); } catch { throw new Error("Bridge directory is missing or not accessible"); }
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) throw new Error("Use a private bridge directory (chmod 700)");
}

export function client(dir: string, session: string, cwd: string) {
  assertPrivateDir(dir);
  const socketPath = join(dir, "bridge.sock");
  if (Buffer.byteLength(socketPath) > 103) throw new Error("Bridge socket path too long");
  const who: Identity = { session, connection: crypto.randomUUID(), cwd };
  /** `started` is the daemon this client spawned: a reply from another one makes it surplus, and left to boot late it would serve on. */
  function send(action: Operation, started?: ChildProcess) {
    return new Promise<Response>((resolve, reject) => {
      const req = request({ socketPath, path: "/v1", method: "POST", agent: false }, res => {
        if (started && Number(res.headers["x-pid"]) !== started.pid) started.kill();
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(body));
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      });
      req.setTimeout(REPLY_TIMEOUT_MS, () => req.destroy(new Error("Bridge timeout")));
      req.on("error", reject);
      req.end(JSON.stringify({ who, action, at: Date.now() }));
    });
  }
  /** Starts a detached daemon with stderr in daemon.log; reason() returns what it wrote since the start. */
  function startDaemon() {
    const log = join(dir, "daemon.log");
    const fd = openSync(log, "a", 0o600);
    const offset = fstatSync(fd).size;
    const state: { exit?: number } = {};
    try {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./daemon.ts", import.meta.url)), dir], {
        cwd: dir, detached: true, stdio: ["ignore", "ignore", fd], env: daemonEnv(),
      });
      child.unref();
      child.once("exit", (code) => { state.exit = code ?? -1; });
      const spawned = new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      const reason = () => readFileSync(log).subarray(offset).toString("utf8").replace(/[\p{Cf}\u0000-\u001f\u007f-\u009f]+/gu, " ").trim().slice(0, 500);
      return { child, at: Date.now(), state, spawned, reason };
    } finally { closeSync(fd); }
  }
  return async (action: Operation) => {
    let daemon: ReturnType<typeof startDaemon> | undefined;
    let deadline = 0;
    for (;;) {
      try { return await send(action, daemon?.child); }
      catch (e) {
        const code = errnoCode(e);
        if ((code !== "ENOENT" && code !== "ECONNREFUSED") || action.op === "close") throw e;
        if (!daemon || (daemon.state.exit === DAEMON_LOCK_HELD && Date.now() - daemon.at >= DAEMON_RETRY_MS)) {
          // Unusable settings would stop the next daemon too: report them instead of starting it.
          if (daemon) config(dir);
          deadline ||= Date.now() + DAEMON_START_TIMEOUT_MS;
          daemon = startDaemon();
          await daemon.spawned;
        }
        const { exit } = daemon.state;
        // A daemon that lost daemon.lock leaves the serving to the winner, whose socket this loop keeps trying.
        if (exit !== undefined && exit !== DAEMON_LOCK_HELD) {
          const reason = daemon.reason();
          throw new Error("Bridge daemon exited with code " + exit + (reason ? ": " + reason : ""));
        }
        if (Date.now() >= deadline) throw new Error("Bridge did not start within " + DAEMON_START_TIMEOUT_MS / 1000 + " s. Check github.json, permissions and loopback port.");
        await wait(100);
      }
    }
  };
}

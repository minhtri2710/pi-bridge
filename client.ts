import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Identity, Operation, Response } from "./queue.ts";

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
  function send(action: Operation) {
    return new Promise<Response>((resolve, reject) => {
      const req = request({ socketPath, path: "/v1", method: "POST", agent: false }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(body));
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      });
      req.setTimeout(3000, () => req.destroy(new Error("Bridge timeout")));
      req.on("error", reject);
      req.end(JSON.stringify({ who, action }));
    });
  }
  return async (action: Operation) => {
    for (let attempt = 0; ; attempt++) {
      try { return await send(action); }
      catch (e) {
        const code = errnoCode(e);
        if ((code !== "ENOENT" && code !== "ECONNREFUSED") || action.op === "close") throw e;
        if (attempt >= 30) throw new Error("Bridge did not start. Check github.json, permissions and loopback port.");
        if (!attempt) {
          const child = spawn(process.execPath, [fileURLToPath(new URL("./daemon.ts", import.meta.url)), dir], {
            cwd: dir, detached: true, stdio: "ignore", env: daemonEnv(),
          });
          child.unref();
          await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
        }
        await wait(100);
      }
    }
  };
}

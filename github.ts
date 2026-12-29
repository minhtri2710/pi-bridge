import { createHmac, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";

export type Config = { port: number; ownerId: number; repositories: Record<string, number>; secret: string; token: string };
export const aliasPattern = /^[a-z][a-z0-9_-]{0,31}$/;
const id = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;

export function config(dir: string): Config {
  const path = join(dir, "github.json");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw new Error("github.json must be a private file (chmod 600)");
  const text = readFileSync(path, "utf8");
  let c: Config;
  // The parser's message quotes the file, which holds the token and the secret.
  try { c = JSON.parse(text); }
  catch { throw new Error("Invalid github.json"); }
  if (!c || !id(c.port) || c.port > 65535 || !id(c.ownerId) || typeof c.secret !== "string" || c.secret.length < 32 || typeof c.token !== "string" || !c.token.trim() ||
    !c.repositories || typeof c.repositories !== "object" || Array.isArray(c.repositories) || !Object.keys(c.repositories).length) throw new Error("Invalid github.json settings");
  // A header refuses some characters with an error that quotes the whole token.
  try { new Headers({ Authorization: "Bearer " + c.token }); }
  catch { throw new Error("Invalid github.json settings"); }
  const repositories: Record<string, number> = {};
  for (const [repo, n] of Object.entries(c.repositories)) {
    const lower = repo.toLowerCase();
    if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/.test(lower) || !id(n) || Object.hasOwn(repositories, lower)) throw new Error("Invalid github.json settings");
    repositories[lower] = n;
  }
  return { ...c, repositories };
}

export type Request = { delivery: string; comment: number; repo: string; repoId: number; issue: number; issueId: number; alias: string; prompt: string };
export async function webhook(req: IncomingMessage, c: Config): Promise<Request | number> {
  if (req.method !== "POST" || req.url !== "/github") return 404;
  const mac = createHmac("sha256", c.secret);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) return 413;
    chunks.push(chunk); mac.update(chunk);
  }
  const sig = req.headers["x-hub-signature-256"];
  if (typeof sig !== "string" || !/^sha256=[a-f0-9]{64}$/.test(sig) || !timingSafeEqual(mac.digest(), Buffer.from(sig.slice(7), "hex"))) return 401;
  if (req.headers["x-github-event"] !== "issue_comment") return 204;
  const delivery = req.headers["x-github-delivery"];
  if (typeof delivery !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(delivery)) return 400;
  const data = JSON.parse(Buffer.concat(chunks).toString());
  if (data?.action !== "created") return 204;
  const { sender, comment, issue, repository } = data;
  if (sender?.id !== c.ownerId || sender.type !== "User" || comment?.user?.id !== c.ownerId || comment.user.type !== "User") return 403;
  const repo = typeof repository?.full_name === "string" ? repository.full_name.toLowerCase() : "";
  if (!id(repository?.id) || c.repositories[repo] !== repository.id) return 403;
  if (!id(issue?.number) || !id(issue.id) || !id(comment.id) || typeof comment.body !== "string") return 400;
  const command = /^\/pi ([a-z][a-z0-9_-]{0,31})[ \t]+([\s\S]+)$/.exec(comment.body);
  if (!command) return 204;
  const prompt = command[2].trim();
  if (!prompt || prompt.length > 8000 || /[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(prompt)) return 400;
  return { delivery, repo, repoId: repository.id, comment: comment.id, issue: issue.number, issueId: issue.id, alias: command[1], prompt };
}

export async function reply(c: Config, job: Pick<Request, "repo" | "repoId" | "issue" | "issueId">, answer: string, send = fetch) {
  if (c.repositories[job.repo] !== job.repoId) throw new Error("Route revoked");
  const url = "https://api.github.com/repos/" + job.repo + "/issues/" + job.issue;
  const options = { headers: { Authorization: "Bearer " + c.token, "Content-Type": "application/json", "User-Agent": "pi-bridge" }, redirect: "error" as const, signal: AbortSignal.timeout(15_000) };
  const current = await send(url, options);
  if (!current.ok || (await current.json() as { id: number }).id !== job.issueId) throw new Error("Issue moved or unavailable");
  const result = await send(url + "/comments", { ...options, method: "POST", body: JSON.stringify({ body: "Pi response:\n\n" + answer }) });
  await result.body?.cancel();
  if (result.status !== 201) throw new Error("GitHub did not confirm comment");
}

import { DatabaseSync } from "node:sqlite";
import { REPLY_TIMEOUT_MS } from "./client.ts";
import { aliasPattern, type Config, type Request } from "./github.ts";

export type Identity = { session: string; connection: string; cwd: string };
export type Route = { alias: string; repo: string; repoId: number; owner: number };
export type Job = { id: number; issue: number; prompt: string };
export type Operation = { op: "enable"; alias: string; repo: string; owner: number; repoId: number } | { op: "pause" | "resume" | "status" | "close" | "inbox" | "history" | "sessions" }
  | { op: "poll"; idle: boolean; route: Route; active?: number } | { op: "finish"; id: number; answer?: string } | { op: "return"; id: number };
export type Response = { pid?: number; route?: Route; job?: Job; paused?: boolean; text?: string };
const TTL = 15_000;
/** A poll this old is not acted on: its session has given up on it, or would before the reply arrives. */
const STALE_POLL_MS = REPLY_TIMEOUT_MS - 1000;
const safeError = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/[\p{Cf}\u0000-\u001f\u007f-\u009f]+/gu, " ").trim().slice(0, 500);

/** The daemon is the sole database owner. Only a queued job can start; a lost start or POST is never silently repeated. */
export function queue(path: string, c: Config) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS routes(session TEXT PRIMARY KEY, cwd TEXT, alias TEXT UNIQUE, repo TEXT, repoId INTEGER, owner INTEGER, paused INTEGER);
    CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, session TEXT, delivery TEXT UNIQUE, comment INTEGER UNIQUE, issue INTEGER, issueId INTEGER,
      prompt TEXT, state TEXT, answer TEXT, created INTEGER);
    CREATE INDEX IF NOT EXISTS inbox ON jobs(session,state,id);
    UPDATE jobs SET state='uncertain' WHERE state IN ('running','posting');`);
  const jobColumns = db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[];
  if (!jobColumns.some((col) => col.name === "error")) db.exec("ALTER TABLE jobs ADD COLUMN error TEXT");
  const live = new Map<string, { connection: string; expires: number; idle: boolean }>();
  function detach(session: string) {
    live.delete(session);
    db.prepare("UPDATE jobs SET state='uncertain' WHERE session=? AND state='running'").run(session);
  }
  function expire() {
    for (const [key, value] of live) if (value.expires <= Date.now()) detach(key);
    return live.size;
  }
  function accept(event: Request) {
    const route = db.prepare("SELECT session FROM routes WHERE alias=? AND repo=? AND repoId=? AND owner=?").get(event.alias, event.repo, event.repoId, c.ownerId);
    if (!route) return 404;
    const result = db.prepare("INSERT OR IGNORE INTO jobs(session,delivery,comment,issue,issueId,prompt,state,created) VALUES(?,?,?,?,?,?,'queued',?)")
      .run(route.session, event.delivery, event.comment, event.issue, event.issueId, event.prompt, Date.now());
    return result.changes ? 202 : 204;
  }
  /** `at` is when the session sent `action`, by the clock both share. */
  function command(who: Identity, action: Operation, at = Date.now()): Response {
    expire();
    const { session, connection, cwd } = who;
    if (!session || !connection || !cwd) throw new Error("Missing identity");
    const active = live.get(session);
    if (active && active.connection !== connection) throw new Error("Session already connected");
    if (action.op === "close") { if (active) detach(session); return {}; }
    if (action.op === "sessions") {
      const rows = db.prepare("SELECT alias,repo,session,paused FROM routes WHERE owner=? ORDER BY alias").all(c.ownerId);
      return { text: rows.map(r => {
        const link = live.get(String(r.session));
        return [r.alias, r.repo, r.paused ? "paused" : !link ? "offline" : link.idle ? "idle" : "busy"].join(" · ");
      }).join("\n") || "No sessions" };
    }
    if (action.op === "enable") {
      const { alias, repo } = action;
      if (!aliasPattern.test(alias) || !Object.hasOwn(c.repositories, repo) || action.owner !== c.ownerId || action.repoId !== c.repositories[repo]) throw new Error("Invalid alias or repository not allowed");
      const taken = db.prepare("SELECT session FROM routes WHERE alias=?").get(alias);
      if (taken && taken.session !== session) throw new Error(`Alias "${alias}" is already bound to another session`);
      db.prepare("INSERT OR IGNORE INTO routes VALUES(?,?,?,?,?,?,0)").run(session,cwd,alias,repo,c.repositories[repo],c.ownerId);
    }
    const row = db.prepare("SELECT * FROM routes WHERE session=? AND cwd=? AND owner=?").get(session, cwd, c.ownerId);
    if (!row && action.op === "status") return { pid: process.pid };
    if (!row || c.repositories[String(row.repo)] !== row.repoId) throw new Error("Route not available; check alias, repository and session");
    const { alias, repo, repoId, owner } = row as unknown as Route;
    const route = { alias, repo, repoId, owner };
    if (action.op === "enable" && (alias !== action.alias || repo !== action.repo)) throw new Error("This session is already bound");
    if (action.op === "poll") {
      const expected = action.route;
      if (expected.alias !== alias || expected.repo !== repo || expected.repoId !== repoId || expected.owner !== owner) throw new Error("Binding changed; refusing dispatch");
      if (Date.now() - at >= STALE_POLL_MS) {
        if (active) active.expires = Date.now() + TTL;
        return { pid: process.pid, route, paused: Boolean(row.paused) };
      }
      live.set(session, { connection, expires: Date.now() + TTL, idle: action.idle });
      // The session names the request it works on: a running one it does not name was lost on its way there.
      db.prepare("UPDATE jobs SET state='uncertain' WHERE session=? AND state='running' AND id IS NOT ?").run(session, action.active ?? null);
      if (!row.paused && action.idle) {
        const job = db.prepare(`UPDATE jobs SET state='running' WHERE id=(SELECT min(id) FROM jobs WHERE session=? AND state='queued')
          AND NOT EXISTS(SELECT 1 FROM jobs WHERE session=? AND state='running') RETURNING id,issue,prompt`).get(session, session);
        if (job) return { job: job as unknown as Job, route };
      }
    } else if (action.op === "return" || action.op === "finish") {
      if (!active) throw new Error("Connection expired");
      const answer = action.op === "finish" ? action.answer?.trim() : undefined;
      if (answer && answer.length > 8000) throw new Error("Answer too large");
      const state = action.op === "return" ? "queued" : answer ? "outbox" : "withheld";
      if (!db.prepare("UPDATE jobs SET state=?,answer=? WHERE id=? AND session=? AND state='running'").run(state, answer ?? null, action.id, session).changes) throw new Error("No such active task");
    } else if (action.op === "pause" || action.op === "resume") {
      const paused = action.op === "pause";
      db.prepare("UPDATE routes SET paused=? WHERE session=?").run(Number(paused), session);
      return { route, paused };
    } else if (action.op === "inbox" || action.op === "history") {
      const jobs = db.prepare("SELECT id,issue,state,created,error FROM jobs WHERE session=? AND (? OR state IN ('queued','running','outbox','posting')) ORDER BY id DESC LIMIT 30").all(session, Number(action.op === "history"));
      return { text: jobs.map(j => [j.id, new Date(Number(j.created)).toISOString(), repo + "#" + j.issue, j.state, ...(j.error ? [String(j.error)] : [])].join(" · ")).join("\n") || "Empty" };
    }
    return { pid: process.pid, route, paused: Boolean(row.paused) };
  }
  async function flush(post: (job: Pick<Request, "repo" | "repoId" | "issue" | "issueId">, answer: string) => Promise<void>) {
    const job = db.prepare(`SELECT j.id,j.issue,j.issueId,j.answer,r.repo,r.repoId FROM jobs j JOIN routes r USING(session)
      WHERE j.state='outbox' AND r.owner=? AND r.paused=0 ORDER BY j.id LIMIT 1`).get(c.ownerId);
    if (!job) return false;
    db.prepare("UPDATE jobs SET state='posting' WHERE id=?").run(job.id);
    let state = "uncertain";
    let error: string | null = null;
    try { await post(job as unknown as Pick<Request, "repo" | "repoId" | "issue" | "issueId">, String(job.answer)); state = "sent"; }
    catch (e) { error = safeError(e); throw e; }
    finally { db.prepare("UPDATE jobs SET state=?,answer=NULL,prompt='',error=? WHERE id=?").run(state, error, job.id); }
    return true;
  }
  return { accept, command, expire, flush, close: () => db.close() };
}

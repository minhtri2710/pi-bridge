# pi-bridge reference

For people who already use pi-bridge and want the details. New here? Start with the [README](../README.md).

## Words used here

- **Alias**: the short name of a connected session: a lowercase letter, then up to 31 lowercase letters, digits, `_` or `-`.
- **Daemon**: a small background program that receives GitHub's calls and keeps the queue.
- **Agent dir**: Pi's settings folder, normally `~/.pi/agent`.

## github.json

The folder `<agent dir>/bridge/` must belong to you, have mode `0700` and not be a symlink. `github.json` must have mode `0600`.

- `port`: integer `1`–`65535`; the webhook server binds to `127.0.0.1:<port>` at `POST /github`.
- `ownerId`: numeric GitHub user ID; only `issue_comment` events with `action: "created"` where both `sender` and `comment.user` are `User` matching `ownerId` are accepted.
- `repositories`: map of `owner/repo` (case-folded) to numeric GitHub repository ID.
- `secret`: HMAC-SHA256 webhook secret (`>=32` characters) verified against `x-hub-signature-256` with `timingSafeEqual`.
- `token`: non-empty GitHub token, without characters an HTTP header refuses (such as a line break inside it), used to verify the issue ID and post the comment reply.

## Which comments are accepted

A comment must start with `/pi <alias> ` followed by the request. The request is at most 8000 characters and may not contain format characters or control characters other than tab, line feed and carriage return.

## Commands

Commands need a trusted, saved, interactive session. A connected session reconnects by itself when it starts again.

- `enable`: binds this session to an alias (`/^[a-z][a-z0-9_-]{0,31}$/`) and configured repository after an interactive confirmation prompt.
- `sessions`: lists all routes bound to the configured owner (`paused`, `offline`, `idle`, or `busy`).
- `inbox` / `history`: lists this session's last 30 queued/running/outbox/posting jobs, or its last 30 jobs in any state, with reply errors.
- `pause` / `resume`: pauses or resumes dispatch for this session (pausing marks any in-flight turn as mixed so its reply is withheld).
- `status`: reports the session's current route and pause state.

## The daemon

Spawned on demand with a strict environment allowlist (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `https_proxy`, `http_proxy`, `no_proxy`, `TMPDIR`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `PATH`) and `umask 0077`. It communicates over `<agent dir>/bridge/bridge.sock` (`POST /v1`, 64 KiB request limit) and stops automatically after 60 seconds idle (with no connected sessions) or when `github.json` changes. A daemon reads `github.json` once it holds `daemon.lock`, and only the holder serves. A session that gets its answer from another daemon stops the one it was starting; if its daemon found the lock taken and nobody serves, it starts another, or reports why `github.json` cannot be used.

## The queue

Owned exclusively by the daemon via `node:sqlite` (`bridge.db`) under an OS-released `BEGIN EXCLUSIVE` lock (`daemon.lock`). Repository and thread content are framed as untrusted data.

## Limits and held-back answers

Prompts and answers are capped at 8,000 characters (answers truncated safely at surrogate boundaries). Turns that are aborted, paused, mixed with a user message, another visible custom message or any pi-background job message (also a hidden one, since it carries a command's output), or fail to start within 30 seconds are withheld. Any other hidden message an extension adds, such as a pi-orchestrator phase note, does not hold the answer back, so the answer may draw on it.

Running/posting jobs interrupted on restart, requests lost on their way to the session and failed GitHub comment POSTs are marked `uncertain` and never silently repeated. A session waits 3 seconds for the daemon; one that was stalled does not act on the old polls it finds when it goes on.

Pi refuses `/reload` while a response is running or a compaction is under way. It accepts one once the run has ended, also while other extensions are still handling that end. If the reload closes the bridge before it has started to report the answer, the request is marked `uncertain` and nothing is posted: at that point the bridge cannot tell whether the run was aborted.

## The webhook

`POST /github` enforces a 1 MiB body limit, `15s` request timeout, `10s` headers timeout, and rejects the characters named under [Which comments are accepted](#which-comments-are-accepted).

## Working on pi-bridge

Run `npm install --legacy-peer-deps`, then `npm run typecheck` and `npm test` (the tests need [ripgrep](https://github.com/BurntSushi/ripgrep)).

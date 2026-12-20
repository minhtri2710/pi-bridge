# pi-bridge

Routes signed GitHub `issue_comment` `/pi <alias> <prompt>` requests from a configured owner to opted-in local Pi TUI sessions and posts the final answer back as a GitHub comment.

Standalone extension with no dependency on `@minhtri2710/pi-durable-shared`. Requires Node `>=22.18.0`.

## Install

```sh
pi install <path to this directory>
```

## Configuration

Create `<agent dir>/bridge/` owned by the current user with mode `0700` (not a symlink), and place `github.json` inside it with mode `0600`:

```json
{
  "port": 8787,
  "ownerId": 123456,
  "repositories": {
    "owner/repo": 987654
  },
  "secret": "<webhook secret, at least 32 characters>",
  "token": "<GitHub token with issue comment read/write>"
}
```

- `port`: integer `1`–`65535`; the webhook server binds to `127.0.0.1:<port>` at `POST /github`.
- `ownerId`: numeric GitHub user ID; only `issue_comment` events with `action: "created"` where both `sender` and `comment.user` are `User` matching `ownerId` are accepted.
- `repositories`: map of `owner/repo` (case-folded) to numeric GitHub repository ID.
- `secret`: HMAC-SHA256 webhook secret (`>=32` characters) verified against `x-hub-signature-256` with `timingSafeEqual`.
- `token`: non-empty GitHub token used to verify the issue ID and post the comment reply.

## Commands

Requires a trusted, saved interactive TUI session (`session_start` reconnects automatically when `github.json` and `bridge.db` exist).

```text
/bridge enable <alias> <owner/repo> | sessions | inbox | history | pause | resume | status
```

- `enable`: binds this session to an alias (`/^[a-z][a-z0-9_-]{0,31}$/`) and configured repository after an interactive confirmation prompt.
- `sessions`: lists all routes bound to the configured owner (`paused`, `offline`, `idle`, or `busy`).
- `inbox` / `history`: lists active queued/running/outbox/posting jobs or the last 30 jobs (including reply errors).
- `pause` / `resume`: pauses or resumes dispatch for this session (pausing marks any in-flight turn as mixed so its reply is withheld).
- `status`: reports the session's current route and pause state.

## Architecture and safety

- **Detached daemon (`daemon.ts` / `client.ts`)**: spawned on demand with a strict environment allowlist (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `https_proxy`, `http_proxy`, `no_proxy`, `TMPDIR`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `PATH`) and `umask 0077`. It communicates over `<agent dir>/bridge/bridge.sock` (`POST /v1`, 64 KiB request limit) and stops automatically after 60 seconds idle (with no connected sessions) or when `github.json` changes.
- **SQLite queue (`queue.ts`)**: owned exclusively by the daemon via `node:sqlite` (`bridge.db`) under an OS-released `BEGIN EXCLUSIVE` lock (`daemon.lock`). Repository and thread content are framed as untrusted data.
- **Caps and withholding**: prompts and answers are capped at 8,000 characters (answers truncated safely at surrogate boundaries). Turns that are aborted, paused, mixed with other user/custom messages, or fail to start within 30 seconds are withheld. Running/posting jobs interrupted on restart or failed GitHub comment POSTs are marked `uncertain` and never silently repeated.
- **Webhook limits**: `POST /github` enforces a 1 MiB body limit, `15s` request timeout, `10s` headers timeout, and rejects control/format characters in prompts.

## Develop

```sh
npm test
npm run typecheck
```

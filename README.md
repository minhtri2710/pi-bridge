# pi-bridge

pi-bridge lets you ask your own Pi session for help from a GitHub issue or pull request. You write a comment, Pi does the work on your computer, and the answer comes back as a comment.

![The question Pi asks before a repository may send requests: who may run them, and that answers may be public](docs/images/enable.png)

## What you can do with it

- **Ask from anywhere.** Comment `/pi recipes why does the search test fail?` from your phone.
- **Choose which session answers.** Each session gets a short name, its *alias*.
- **Stay in control.** Only your GitHub account is accepted, and you confirm each session once.
- **Pause at any time.** `/bridge pause` holds new requests.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-bridge
```

Restart Pi.

## Set it up

1. Make the folder `~/.pi/agent/bridge` with permissions `700` (only you can open it).
2. In it, create `github.json` with permissions `600`:

```json
{
  "port": 8787,
  "ownerId": 123456,
  "repositories": { "sam/recipe-box": 987654 },
  "secret": "a random text of at least 32 characters",
  "token": "a GitHub token that can read and write issue comments"
}
```

The two numbers are GitHub's identifiers: `gh api user --jq .id` for you, and `gh api repos/sam/recipe-box --jq .id` for the repository.

3. On GitHub, add a *webhook* (GitHub's way of calling your computer when something happens) to the repository. Choose the "Issue comments" event, content type `application/json` and the same secret.
4. pi-bridge listens only on your own computer, at `http://127.0.0.1:8787/github`. You need a tunnel or proxy of your choice that passes GitHub's calls to that address.

## First request

Open Pi in the project, trust it when asked, and type:

```text
/bridge enable recipes sam/recipe-box
```

Choose **Yes**. Then comment `/pi recipes summarise this issue` on an issue.

## Commands

| Type | What it does |
| --- | --- |
| `/bridge enable <alias> <owner/repo>` | Connect this session |
| `/bridge` or `/bridge status` | Show this session's alias and state |
| `/bridge sessions` | List the sessions you enabled, also offline ones |
| `/bridge inbox`, `/bridge history` | Show waiting or past requests |
| `/bridge pause`, `/bridge resume` | Hold or release requests |

## Good to know

- **Requests use this session's tools and model quota.** Use a session kept for this.
- **Answers may be public.** They are posted where you asked.
- **Pi must be open**, in an interactive, saved session.
- **Some answers are held back**, for example when you type in the session while Pi works on the request.

Every setting, limit and safety rule is in the [reference](docs/reference.md).

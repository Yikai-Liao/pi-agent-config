# Pi Agent Config

Personal Pi package for sharing Pi extensions and skills across machines.

## Install

```sh
pi install git:github.com/Yikai-Liao/pi-agent-config
```

Update Pi and the installed plugins with `pi update --all`.
The pnpm configuration uses a hoisted dependency layout for Pi's TypeScript
extension loader and explicitly allows required dependency build scripts.

## Linux x64 release

The **Pi binary** GitHub Actions workflow compiles the official Pi 1.12.0 npm distribution
with Bun 1.5.0 AOT. It does not fork Pi. A manual dispatch with the full current main
commit tests the build; only a version tag publishes a Release. Verify `SHA256SUMS`
after downloading, then extract `pi-linux-x64.tar.gz` and keep the entire
`pi-linux-x64/` directory together. The executable loads user-installed extensions
from disk. Accounts, settings, sessions and extension caches are not part of the archive.
The offline fixture covers command discovery, compact, memory, steer, Code Mode, worker
assets and terminal startup, not a paid model request.

## Codex subscription usage

For official `/login openai`, run `/codex-usage` after a response that included Codex rate
limit headers. It displays the last reported five-hour and weekly usage, remaining quota
and local reset times where available. It never requests credentials, polls an endpoint,
or caches account data on disk. No headers means unknown, not 0% used. For remaining
percentages in the default Starship footer enable **Codex quota** in `/zentui` or set
`components.footer.codexQuota` to `true` in `~/.pi/agent/zentui.json`.

## Optional offline compilation cache

Run `scripts/pi-fast --prewarm` after a Pi or extension update. Then start Pi through
`scripts/pi-fast` with your usual arguments. Both invocations use the installed `pi` with
the same on-disk Node compile cache and Jiti translation cache. Prewarming runs command
discovery in an empty directory with `--offline --no-session`, without a model request.
The default root is `~/code/.tmp/pi-fast`; set `PI_FAST_ROOT` to another absolute, private,
disk-backed directory if needed. This is caching, not a standalone Bun AOT binary. There is
no fork, copied login, package pin or replacement for `pi update --all`. Run `pi` directly
to bypass the wrapper.

## Dependency update checks

The `Pi package CI / verify` job runs on pull requests and pushes to `main`.
It installs the lockfile, checks every declared extension and skill path, then
starts Pi with this package in an isolated agent directory to verify that
all bundled extensions load without error and register their commands (`/subagents`, `/memory`, `/effort`, `/websearch`, `/zentui`).
Dependabot auto-merge runs only after this job passes.
Run the same smoke check locally with `python3 scripts/check-pi-package.py`
after `pnpm install --frozen-lockfile`.

## What is tracked

- `agents/`
- `extensions/`
- `skills/`
- Pi package metadata
- npm dependencies for these Pi packages:
  - `pi-self-compact`
  - `pi-web-access`
  - `@juicesharp/rpiv-ask-user-question`
  - `pi-subagents`
  - `pi-draft-history`
  - `@machine-made/pi-effort`
  - `pi-zentui`
  - `pi-project-memory`

The local pnpm registry must be the public npm registry rather than the
npmmirror mirror. This is important for `pi-zentui`: the public registry
provides the `0.24.0` tarball, while the mirror returned
`ERR_PNPM_FETCH_404` for it.

## Optional local extensions

`extensions/steer-continuity.ts` ships with the package as of v0.2.0. Remove any separately loaded copy before upgrading. It identifies delivered interactive/RPC steers, adds a conditional note only in model context, and records delivery and settlement metadata. It never issues a follow-up, claims the task is done, or reopens a stopped run. A text fingerprint is stored in the session, not a second copy of the prompt. Ordinary prompts, queued follow-ups and extension inputs are not marked. Test with `node --test tests/*.test.mts` on Node 24.

The compact memory prompt must load **after** `pi-project-memory`. It expects a shared `agy-memory` CLI for locked writes. Avoid also loading the upstream copies of extensions replaced by a local profile.

## What stays local

- `~/.pi/agent/auth.json`
- `~/.pi/agent/trust.json`
- `~/.pi/agent/settings.json`
- sessions, package caches, runtime model state

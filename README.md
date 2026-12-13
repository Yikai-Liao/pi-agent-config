# Pi Agent Config

Personal Pi package for sharing Pi extensions and skills across machines.

## Install

```sh
pi install git:github.com/Yikai-Liao/pi-agent-config
```

Update Pi and the installed plugins with `pi update --all`.
The pnpm configuration uses a hoisted dependency layout for Pi's TypeScript
extension loader and explicitly allows required dependency build scripts.

## Dependency update checks

The `Pi package CI / verify` job runs on pull requests and pushes to `main`.
It installs the lockfile, checks every declared extension and skill path, then
starts Pi with this package in an isolated agent directory to verify that
all bundled extensions load without error and register their commands (`/subagents`, `/memory`, `/fold`, `/goal`, `/effort`, `/websearch`, `/zentui`).
Dependabot auto-merge runs only after this job passes.
Run the same smoke check locally with `python3 scripts/check-pi-package.py`
after `pnpm install --frozen-lockfile`.

## What is tracked

- `skills/`
- Pi package metadata
- npm dependencies for these Pi packages:
  - `pi-fold`
  - `pi-web-access`
  - `@juicesharp/rpiv-ask-user-question`
  - `@plannotator/pi-extension`
  - `@narumitw/pi-goal`
  - `pi-subagents`
  - `pi-draft-history`
  - `@machine-made/pi-effort`
  - `pi-zentui`
  - `pi-project-memory`

The local pnpm registry must be the public npm registry rather than the
npmmirror mirror. This is important for `pi-zentui`: the public registry
provides the `0.24.0` tarball, while the mirror returned
`ERR_PNPM_FETCH_404` for it.

## What stays local

- `~/.pi/agent/auth.json`
- `~/.pi/agent/trust.json`
- `~/.pi/agent/settings.json`
- `~/.config/pi-fold/settings.json`
- sessions, package caches, runtime model state

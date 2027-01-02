# pi-kit

A Pi client distribution: extensions, [session compaction](extensions/compaction/README.md),
and a reproducible Linux release built from upstream Pi. Other clients do not need
Pi to use shared services. See [client boundaries](docs/clients.md) for the proposed
cross-client memory contract.

## Install

For this checkout, run `pnpm install --frozen-lockfile` and use
`pi -e "$PWD"` in a clean profile. Do not load this package alongside another
copy of the distribution or the standalone `pi-self-compact` extension.
The existing `pi-self-compact` settings key and saved sessions still work.

For a Git installation use the new URL below, replacing any prior `pi-agent-config`
entry rather than loading both. Configure Pi's `npmCommand` as `["pnpm"]`
to apply the pinned subagent routing patch. npm alone ignores pnpm patches.

```sh
pi install git:github.com/Yikai-Liao/pi-kit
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
assets and terminal startup, not a paid model request. CI removes development dependencies
before exercising the binary, just as the managed installation uses production plugins.

The upstream CLI and its workers use machine-code AOT (`bun compile`). Extensions
remain loadable from disk. The `bundle` fallback (`bun build --compile`) is not AOT.
The release job compares the npm CLI and the binary both without plugins and with
the locked production profile. Its job summary reports the first offline RPC run and
the median of five further processes including exit. Set `PI_STARTUP_SAMPLES=1..20`
to change the repeat count locally. These timings include sandbox overhead and are
not a measure of model latency or an isolated comparison of compiler flags.

## Sync managed Linux hosts

Use the sync script and its host installer from current main on tkbook **after**
the GitHub release is published. The default is the whole
fleet, beginning with the local canary. To catch up an offline node, name it explicitly:

```bash
scripts/sync-fleet v0.4.2
scripts/sync-fleet v0.4.2 mechanic
```

The script resolves the published tag, verifies the runtime archive, and installs
frozen production dependencies from the tagged tree, not your working files.
It needs GitHub CLI access, Node/pnpm, SSH aliases and GNU tar with zstd. Targets
must already use the managed release layout and have Bun and FFmpeg (or the
previous release's pinned FFmpeg). No credentials are copied.
Each host verifies files before switching, backs up settings and launcher links
in `~/.pi/agent/backups/pi-fleet.*`, and rolls back if activation checks fail.
Repeat runs verify the active release. A failed local canary stops the rollout;
other failures are listed at the end with a nonzero exit. Restart Pi to pick up
the new runtime. Remove any separate trial copy of the skill extension if it
differs from the release; the installer only retires identical copies.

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
After a frozen install, `bun run check` runs three checks in parallel: native
TypeScript 7 checks compaction, Code Mode, Fleet and the package probe; Node runs the extension
compatibility suite alongside Bun's compaction tests; and a Bun script checks
declared resource paths and starts the pinned npm Pi in an isolated home to verify that
all bundled extensions load without error and register their commands (`/subagents`, `/memory`, `/effort`, `/websearch`, `/zentui`, `/audio`, `/codemode-view`).
Dependabot auto-merge runs only after this job passes.
Run the same checks locally with Bun 1.5.0, Node 24, pnpm 11.4.0 and a disk-backed scratch directory:

```sh
export TMPDIR="$HOME/code/.tmp"
mkdir -p "$TMPDIR"
pnpm install --frozen-lockfile
bun run check
```

## What is tracked

- `agents/`
- `extensions/`
- `skills/`
- Pi package metadata
- npm dependencies for these Pi packages:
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

## Optional workflows

- [Fleet batch](skills/fleet-batch/SKILL.md) includes a quota-aware fan-out
  template and a read-only, on-demand quota probe. No agent is launched on install.
- [Research sources](skills/research-social/SKILL.md) covers opt-in public research
  with a separately installed Agent Reach. It does not install a browser or sign in.
- Upgrading from local previews: remove matching user skill copies to avoid
  duplicate names. Use the packaged compaction extension, not a profile override.
  Machine-local instructions, provider accounts and watchdog settings stay local.

## Code Mode and Fleet

Run `TMPDIR="$HOME/code/.tmp" bun ~/code/pi-kit/scripts/pi-vps.ts` from a project to try the two extensions from source. This starts a private, temporary local Hub unless `PI_VPS_URL` is set. See [Fleet usage](examples/vps/USAGE.md) for setup, recipes and optional native background jobs. No installed service or Pi profile is changed.

- `extensions/codemode-view.ts` formats completed JS calls to the terminal width and uses Pi's native highlighter. `/codemode-view raw` shows the original; `pretty` restores formatting. Execution, history, streaming calls, errors and scripts over 16 KiB are untouched.
- `extensions/vps/index.ts` registers deferred `tools.vps` and `tools.ops` from a trusted Hub's catalog when `PI_VPS_URL` is set. `PI_VPS_TOKEN` is the optional access token. This preserves native Code Mode and local tools. Direct literal calls get a best-effort typo and argument check before the script runs; dynamic inputs are checked at dispatch by the Hub. This is not a transaction or a sandbox for remote commands.
- `TMPDIR="$HOME/code/.tmp" bun scripts/check-vps.ts` exercises one script on an isolated Hub MCP worker and Pi's native runtime, including a saved Bun recipe. Requires the sibling `../agent-fleet` checkout and a Pi CLI (`PI_BIN` overrides `pi`). Model responses are fixtures.
- The release job runs `bun scripts/check-vps-routing.ts` with and without `--single` on the new AOT binary. It validates mixed local/remote and remote-only launches through a loopback model and job service, not a paid account.

## Optional local extensions

`extensions/steer-continuity.ts` ships with the package as of v0.2.0. Remove any separately loaded copy before upgrading. It identifies delivered interactive/RPC steers, adds a conditional note only in model context, and records delivery and settlement metadata. It never issues a follow-up, claims the task is done, or reopens a stopped run. A text fingerprint is stored in the session, not a second copy of the prompt. Ordinary prompts, queued follow-ups and extension inputs are not marked. Run the Node compatibility suite with `bun run test:node`.

The compact memory prompt must load **after** `pi-project-memory`. It expects a shared `agy-memory` CLI for locked writes. Avoid also loading the upstream copies of extensions replaced by a local profile.

### Skill mentions (v0.3.2)

Type `$` in the editor, narrow the list by name, then use ↑/↓ and Tab.
For example: `Use $agentic-review to review the patch, then $clarity to edit the report.`
Pi loads each referenced skill once, in mention order, and keeps the request intact.
Only exact names from the current skill list expand. Use a space before `$` for
automatic suggestions. Escape a literal mention with a backslash or use backticks.
Slash commands (including `/skill:name`) keep their original behavior.
In a shell, single-quote the prompt: `pi -p '$clarity edit README.md'`.

### Native audio (v0.3.1)

Use `Listen to @demo.wav` or `@"mix demo.flac" Describe the bass line.` in Pi. Selecting a completion can remove the @; the model can then use `read` on the path. For a specific excerpt ask it to read e.g. seconds 12–20. The existing `read` tool accepts optional `start` and `duration` (seconds) and `question` for media, and delegates other paths to Pi. Use trusted local media only. Both explicit references and model reads can upload audio.

`/audio` only shows or changes session settings: `/audio [auto|direct|off] [music|speech] [1-60]`. Defaults: auto, music, 60 seconds. Music uses Ogg Opus 192 kbps constrained VBR at 48 kHz; speech uses 48 kbps mono MP3 at 24 kHz. Requires FFmpeg with libopus and libmp3lame.

Official Codex Astra receives the recording in the current request. In auto mode unsupported official OpenAI/Codex models use a separate Codex Astra request with just the clip and question, not history or tools. This needs a local Codex login. Direct mode disables fallback; off disables both paths. Audio bytes are transient, not session content. Other extensions logging outbound requests can see audio.

For CLI use `pi -p 'Listen to @demo.wav'`. The fleet launcher (`scripts/pi-launch` installed as `<release>/bin/pi`) also handles `pi -p @demo.wav 'What do you hear?'`. Without the launcher upstream Pi treats standalone @ arguments as text files before extensions run.

`--send` uses the current official GPT-6.3 Astra route and conversation. OpenAI subscription sharing rejected `input_audio` (HTTP 400), so the command blocks that route locally. The API key path is unverified. Tool steps and retries can resend audio during the run. Later turns retain text, not audio. Extensions that log request payloads may see encoded audio.

## What stays local

- `~/.pi/agent/auth.json`
- `~/.pi/agent/trust.json`
- `~/.pi/agent/settings.json`
- sessions, package caches, runtime model state

#!/usr/bin/env bash
# Host side of sync-fleet. Only upgrade an existing managed installation.
set -euo pipefail
umask 077
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin"
export TMPDIR="$HOME/code/.tmp"
action=$1 name=$2 digest=$3
base="$HOME/.pi/agent"
releases="$HOME/.local/share/pi/releases"
export PACKAGE_ROOT="$releases/$name"
mkdir -p "$TMPDIR" "$base/backups"
cd "$releases"
exec 8>.sync.lock
flock -n 8
entry=$(readlink "$HOME/.local/bin/pi")
old=${entry%/bin/pi}
[[ $(uname -m) == x86_64 && $entry == "$releases"/pi-*-config-*/bin/pi && -x $entry ]]
[[ $name =~ ^pi-([0-9.]+)-config-([0-9.]+)$ ]]
runtime=${BASH_REMATCH[1]}
version=${BASH_REMATCH[2]}

verify_files() {
  echo "$digest  files.sha256" | sha256sum -c --quiet
  sha256sum -c --quiet files.sha256
  if [[ -e bin/ffmpeg ]]; then
    echo 'e7e7fb30477f717e6f55f9180a70386c62677ef8a4d4d1a5d948f4098aa3eb99  bin/ffmpeg' | sha256sum -c --quiet
  fi
}

probe() {
  local PASEO_PID
  PASEO_PID=$(systemctl --user show -p MainPID --value paseo 2>/dev/null || :)
  export PASEO_PID
  bun pi-probe.mjs
  [[ $(pi --version) == "$runtime" ]]
}

if [[ $old == "$PACKAGE_ROOT" ]]; then
  cd "$PACKAGE_ROOT"
  verify_files >&2
  grep -Fq "$PACKAGE_ROOT/plugins" "$base/settings.json"
  probe >&2
  echo current
  exit 0
fi
[[ ! -e $PACKAGE_ROOT && $(printf '%s\n' "${old##*-}" "$version" | sort -V | tail -1) == "$version" ]]
if [[ $action == prepare ]]; then
  mktemp -d "$name.stage.XXXXXXXX"
  exit 0
fi
stage=$4
[[ $action == activate && $stage == "$name".stage.* && $stage != */* ]]
cd "$stage"
if [[ -x $old/bin/ffmpeg ]]; then
  cp -p "$old/bin/ffmpeg" bin/ffmpeg
  export PATH="$PWD/bin:$PATH"
fi
verify_files
ffmpeg -nostdin -v error -f lavfi -i sine=frequency=440:duration=1 -ar 48000 -c:a libopus -b:a 192k -vbr constrained -f ogg test.opus
ffmpeg -nostdin -v error -i test.opus -ar 24000 -ac 1 -c:a libmp3lame -b:a 48k -f null -
[[ $(./pi-linux-x64/pi --version) == "$runtime" ]]

b=$(mktemp -d "$base/backups/pi-fleet.XXXXXXXX")
echo "backup: $b"
cp -p "$base/settings.json" "$b/settings.json"
# Retire the local trial extension only if it matches this release.
trial="$base/extensions/skill-mentions.ts"
if [[ -e $trial ]]; then cmp "$trial" plugins/extensions/skill-mentions.ts; fi
paths=("$HOME/.local/bin/pi")
for p in "$HOME"/.local/share/fnm/node-versions/*/installation/bin/pi "$HOME/.local/share/pnpm/bin/pi" /data/cache/pnpm/bin/pi; do
  [[ -L $p && $(readlink "$p") == "$entry" ]] || continue
  # pnpm/bin can alias ~/.local/bin. Compare directories, not the symlinks'
  # final targets, since separate launchers intentionally share a target.
  for existing in "${paths[@]}"; do
    if [[ ${p%/*} -ef ${existing%/*} ]]; then continue 2; fi
  done
  paths+=("$p")
done
printf '%s\n' "${paths[@]}" >"$b/entries"
for i in "${!paths[@]}"; do cp -a "${paths[$i]}" "$b/entry-$i"; done
bun -e '
const fs = require("node:fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const from = process.argv[2] + "/plugins";
const matches = JSON.parse(src).packages.filter(p => (typeof p === "string" ? p : p.source) === from);
if (matches.length !== 1 || src.split(from).length !== 2) throw Error("unknown settings");
fs.writeFileSync(process.argv[3], src.replace(from, process.env.PACKAGE_ROOT + "/plugins"), {flag:"wx", mode:0o600});
' "$b/settings.json" "$old" "$b/updated"

rollback() {
  trap - EXIT
  set +e
  if cmp -s "$b/updated" "$base/settings.json"; then cp -p "$b/settings.json" "$base/settings.json"; fi
  if [[ -L $b/skill-mentions.ts || -f $b/skill-mentions.ts ]]; then mv "$b/skill-mentions.ts" "$trial"; fi
  for i in "${!paths[@]}"; do
    p=${paths[$i]}
    if [[ $(readlink "$p") == "$PACKAGE_ROOT/bin/pi" ]]; then
      cp -a "$b/entry-$i" "$p.revert-$$" && mv -Tf "$p.revert-$$" "$p"
    fi
  done
  mv -T "$PACKAGE_ROOT" "$PACKAGE_ROOT.failed-${b##*.}"
  echo "Activation failed; check rollback against $b" >&2
}

mv -T "$releases/$stage" "$PACKAGE_ROOT"
trap rollback EXIT
cd "$PACKAGE_ROOT"
cmp "$b/settings.json" "$base/settings.json"
if [[ -e $trial ]]; then mv "$trial" "$b/skill-mentions.ts"; fi
cp "$b/updated" "$base/settings.json.stage-$$"
mv -T "$base/settings.json.stage-$$" "$base/settings.json"
for p in "${paths[@]}"; do
  [[ $(readlink "$p") == "$entry" ]]
  ln -s "$PACKAGE_ROOT/bin/pi" "$p.new-$$"
  mv -Tf "$p.new-$$" "$p"
done
probe
result=$(pi --offline --no-session -nt -ns -np -nc --no-mcp --no-approve -p '/audio' </dev/null 2>&1)
[[ $result == *"Opus 192 kbps"* ]]
if [[ -x $PACKAGE_ROOT/bin/ffmpeg ]]; then export PATH="$PACKAGE_ROOT/bin:$PATH"; fi
# shellcheck disable=SC2016 # Literal skill mentions, not shell variables.
bun -e '
import {encodeClip, references} from "./plugins/extensions/audio/core.ts";
import {selectedSkills} from "./plugins/extensions/skills/mentions.ts";
const names = selectedSkills("$review $write $review", new Map([["review",1],["write",1]]));
if (names.join() !== "review,write") throw Error("skill mentions");
const path = references("listen @test.opus").paths[0];
const bytes = await encodeClip({path,start:0,duration:1,speech:false},process.cwd());
if (!bytes.includes("OpusHead")) throw Error("codec");
'
trap - EXIT
printf 'Activated %s (%s launchers)\n' "$name" "${#paths[@]}"

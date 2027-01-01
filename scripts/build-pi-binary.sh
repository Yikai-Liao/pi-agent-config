#!/usr/bin/env bash
# Linux build. First install this checkout's locked plugins using pnpm, or set
# PI_BINARY_PLUGINS to an equivalent frozen tree. Never reads your Pi profile.
#   export TMPDIR="$HOME/code/.tmp"
#   scripts/build-pi-binary.sh [aot|bundle]
# Keep the whole resulting directory together: Pi reads assets beside the ELF.
set -euo pipefail
export TMPDIR="${TMPDIR:-$HOME/code/.tmp}"
case $TMPDIR in /tmp|/tmp/*|/dev/shm|/dev/shm/*) echo 'Set disk-backed TMPDIR' >&2; exit 2;; esac
export UV_CACHE_DIR="${UV_CACHE_DIR:-$TMPDIR/uv}"
umask 077
mode=${1:-aot}
case $mode in
  aot) flags=(compile --aot-allow-code-from-disk) ;;
  bundle) flags=(build --compile) ;; # upstream fallback, NOT machine-code AOT
  *) echo 'Usage: build-pi-binary.sh [aot|bundle]' >&2; exit 2 ;;
esac
scripts=$(dirname "$(realpath "$0")")
export PI_BINARY_OUTPUT="${PI_BINARY_OUTPUT:-$HOME/code/.build/pi-binary}"
root=$PI_BINARY_OUTPUT
mkdir -p "$TMPDIR" "$root"
[[ -O $root && ! -L $root && $(realpath "$root") == "$root" ]]
chmod 700 "$root"
cd "$root"
bun=$(realpath "$(command -v bun)")
entry=$(realpath "${PI_NPM_CLI:-$(command -v pi)}")
export PI_NPM_CLI="$entry"
pkg=${entry%/dist/bundle/cli.js}
[[ $pkg != "$entry" && $("$bun" --version) == 1.5.0 ]] || {
  echo 'Expected Bun 1.5.0 and the official npm pi entry' >&2; exit 1;
}
node -e 'const p=require(process.argv[1]); if (p.name!=="@earendil-works/pi-coding-agent" || p.version!=="1.12.0") throw Error("Expected upstream Pi 1.12.0")' "$pkg/package.json"

work=$(mktemp -d "$root/.build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
out=$work/out
mkdir -p "$work"/{tmp,src/utils,src/extensions/codemode} "$out"/{theme,assets,export-html/vendor}
# npm ships dist/ rather than src/. Preserve the exact embedded worker names
# looked up by config.js and image-resize.js, without editing any upstream files.
printf '%s\n' 'import "../../dist/utils/image-resize-worker.js";' > "$work/src/utils/image-resize-worker.ts"
printf '%s\n' 'import "../../../dist/extensions/codemode/worker.js";' > "$work/src/extensions/codemode/worker.ts"

# Only mount published inputs at neutral paths. Do not expose the profile,
# user bunfig, checkout, environment, or network to the compiler.
start=$EPOCHREALTIME
"$scripts/pi-binary-sandbox.sh" --setenv HOME /scratch --setenv TMPDIR /scratch \
  --bind "$work/tmp" /scratch --ro-bind /usr /usr --perms 0755 --dir /build \
  --ro-bind "$bun" /bun --ro-bind "$pkg/dist" /build/dist \
  --ro-bind "$pkg/node_modules" /build/node_modules --ro-bind "$pkg/package.json" /build/package.json \
  --ro-bind "$work/src" /build/src --bind "$out" /out --chdir /build -- \
  /bun "${flags[@]}" --no-compile-autoload-bunfig --no-compile-autoload-dotenv \
  --compile-autoload-package-json ./dist/bun/cli.js ./src/utils/image-resize-worker.ts \
  ./src/extensions/codemode/worker.ts --outfile /out/pi --metafile=/out/build.json
awk -v s="$start" -v e="$EPOCHREALTIME" 'BEGIN{printf "compile wall time: %.3fs\n",e-s}'
node - "$out/build.json" <<'JS'
const inputs = Object.keys(require(process.argv[2]).inputs);
if (inputs.some(x => !/^(dist|node_modules|src)\//.test(x) || x.split('/').includes('..')) ||
    !inputs.includes('node_modules/quickjs-wasi/quickjs.wasm')) throw Error('Unexpected build graph');
JS
# Fail closed on matches as well as grep errors.
scan=0
LC_ALL=C grep -aFq "$HOME/" "$out/pi" || scan=$?
[[ $scan == 1 ]] || { echo 'Local path check failed' >&2; exit 1; }
# Mirror copy-binary-assets using the npm distribution. Include CSS and JS
# too: the HTML template references its siblings in this version.
cp -R "$pkg"/{package.json,README.md,CHANGELOG.md,docs,examples,node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm} "$out/"
cp "$pkg"/dist/modes/interactive/theme/*.json "$out/theme/"
cp "$pkg"/dist/modes/interactive/assets/*.png "$out/assets/"
cp "$pkg"/dist/core/export-html/template.{html,css,js} "$out/export-html/"
cp "$pkg"/dist/core/export-html/vendor/*.js "$out/export-html/vendor/"
cp "$scripts/pi-LICENSE.txt" "$out/LICENSE"
chmod 700 "$out/pi"
uv run --offline --no-project python "$scripts/verify-pi-binary.py" "$out/pi"
# Each verified build gets its own immutable-by-convention directory, no switch.
dest=$root/pi-1.12.0-bun-1.5.0-$mode-${work##*.}
mv -T "$out" "$dest"
sha256sum "$dest/pi"

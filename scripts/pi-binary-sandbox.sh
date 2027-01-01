#!/usr/bin/env bash
# Usage: pi-binary-sandbox.sh [bwrap mount/environment options] -- command ...
set -euo pipefail
mounts=()
while [[ $1 != -- ]]; do mounts+=("$1"); shift; done
shift
sandbox=(bwrap --unshare-all)
drop=()
if [[ ${PI_BINARY_PRIVILEGED_SETUP:-0} == 1 ]]; then
  # Ubuntu 24.04 can deny unprivileged user namespaces. On the hosted VM
  # only, let root set up the other namespaces, then drop to the runner UID
  # before executing anything from npm. No AppArmor/sysctl changes.
  sandbox=(sudo -n /usr/bin/bwrap --unshare-ipc --unshare-pid --unshare-net --unshare-uts
    --cap-drop ALL --cap-add CAP_SETUID --cap-add CAP_SETGID --ro-bind /usr/bin/setpriv /drop)
  drop=(/drop --reuid="$(id -u)" --regid="$(id -g)" --clear-groups --no-new-privs)
fi
# On Debian/Ubuntu /lib64 is not the same directory as /lib.
exec "${sandbox[@]}" --die-with-parent --clearenv --dev /dev --proc /proc \
  --perms 0755 --dir /lib64 --symlink usr/lib /lib --ro-bind /lib64/ld-linux-x86-64.so.2 /lib64/ld-linux-x86-64.so.2 \
  "${mounts[@]}" -- "${drop[@]}" "$@"

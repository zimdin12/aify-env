#!/usr/bin/env bash
# The Linux half of `npm run suite:linux`, started by run.mjs as the leader of its own process group:
#   inside.sh <node version> <env from> <commit> <wrapper from> <commit> <comms from> <commit>
# Everything it makes is in one new folder under /tmp, which it removes however it ends. The Node versions it
# downloads stay in ~/.cache/aify-suite-linux for the next run. The suite runs in a sandbox without a network, with a
# home folder of its own and nothing of this computer except /usr, read-only.
set -euo pipefail
say() { echo "suite-linux: $*"; }
die() { say "$*"; exit 3; }

# As root the tests about file permissions prove nothing, and root is some WSL installs' default user.
if [[ $(id -u) == 0 ]]; then
  user=$(getent passwd | awk -F: '$3 >= 1000 && $3 < 60000 { print $1; exit }')
  [[ -n $user ]] || die "missing: a Linux user other than root"
  exec runuser -u "$user" -- env HOME="$(getent passwd "$user" | cut -d: -f6)" bash "$0" "$@"
fi

version=$1 env_from=$2 env_commit=$3 wrapper_from=$4 wrapper_commit=$5 comms_from=$6 comms_commit=$7
missing=()
for tool in git curl tar make python3 c++; do command -v "$tool" > /dev/null || missing+=("$tool"); done
command -v bwrap > /dev/null || missing+=("bwrap, the sandbox tool (package bubblewrap)")
[[ ${#missing[@]} == 0 ]] || die "missing on Linux: $(printf '%s; ' "${missing[@]}")"
bwrap --unshare-user --unshare-pid --unshare-net --ro-bind / / /bin/true || die "the sandbox tool bwrap is installed but may not start here"
case $(uname -m) in x86_64) arch=x64 ;; aarch64) arch=arm64 ;; *) die "no Node download for $(uname -m)" ;; esac

root=$(mktemp -d /tmp/aq.XXXXXX) # short: a socket's path may have 107 bytes at most
nodes=$HOME/.cache/aify-suite-linux name=node-v$version-linux-$arch
node=$nodes/$name partial=$nodes/partial.$$
trap 'status=$?; trap "" TERM; kill "${watcher:-}" 2> /dev/null || true; rm -rf -- "$root" "$partial"; exit "$status"' EXIT
trap 'exit 143' TERM INT HUP
# Standard input closes when run.mjs is gone: stop this whole group then.
exec 3<&0 < /dev/null
{ read -r _ || true; kill -TERM 0; } <&3 > /dev/null 2>&1 &
watcher=$!
exec 3<&-

if [[ ! -x $node/bin/node ]]; then
  say "downloading Node $version"
  site=https://nodejs.org/dist/v$version
  curl -fsS "$site/SHASUMS256.txt" -o "$root/sums" && curl -fsS "$site/$name.tar.gz" -o "$root/$name.tar.gz" ||
    die "missing: Node $version. nodejs.org did not give it: there is no such version, or no network"
  (cd "$root" && grep "  $name.tar.gz\$" sums | sha256sum --check --quiet -) || die "Node $version does not match its published checksum"
  mkdir -p "$partial"
  tar -xf "$root/$name.tar.gz" -C "$partial"
  mv -T "$partial/$name" "$node"
fi

# npm and git see empty settings, a throwaway home and cache, and no variable of this session.
mkdir "$root/home" "$root/tmp" "$root/box-home" "$root/box-tmp"
: > "$root/npm.rc"
printf '[safe]\n\tdirectory = *\n' > "$root/gitconfig"
clean=(env -i PATH="$node/bin:/usr/bin:/bin" HOME="$root/home" TMPDIR="$root/tmp" LANG=C.UTF-8
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$root/gitconfig" GIT_TERMINAL_PROMPT=0
  npm_config_cache="$root/npm-cache" npm_config_userconfig="$root/npm.rc" npm_config_globalconfig="$root/npm-global.rc"
  npm_config_nodedir="$node" npm_config_audit=false npm_config_fund=false npm_config_update_notifier=false)

checkout() { # <folder> <from> <commit>
  git init -q "$1"
  "${clean[@]}" git -C "$1" fetch --quiet --no-tags --depth=1 -- "$2" "$3" || die "cannot read $3 from $2"
  git -C "$1" -c core.autocrlf=false checkout --quiet --detach FETCH_HEAD
}
say "preparing the three repositories"
checkout "$root/aify-env" "$env_from" "$env_commit"
checkout "$root/aify-wrapper" "$wrapper_from" "$wrapper_commit"
checkout "$root/aify-comms" "$comms_from" "$comms_commit"

# Wrapper's lock file names one Env commit by its GitHub address. Read it here when this repository has it.
leaf=$(grep -om1 'aify-env\.git#[0-9a-f]\{40\}' "$root/aify-wrapper/package-lock.json" | cut -d'#' -f2)
leaf_from=https://github.com/zimdin12/aify-env.git
! "${clean[@]}" git --git-dir="$env_from" cat-file -e "$leaf^{commit}" 2> /dev/null || leaf_from=file://$env_from
for address in ssh://git@github.com/ git@github.com: https://github.com/; do
  printf '[url "%s"]\n\tinsteadOf = %szimdin12/aify-env.git\n' "$leaf_from" "$address" >> "$root/gitconfig"
done
(cd "$root/aify-env" && "${clean[@]}" npm ci) || die "npm ci failed for aify-env"
(cd "$root/aify-wrapper" && "${clean[@]}" npm ci --omit=optional --ignore-scripts &&
  "${clean[@]}" node lib/checkout-env-pin.mjs) || die "npm ci failed for aify-wrapper"

box=(bwrap --die-with-parent --unshare-user --unshare-pid --unshare-net --unshare-ipc
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --ro-bind "$node" /opt/node
  --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind-try /etc/alternatives /etc/alternatives
  --ro-bind /etc/ld.so.cache /etc/ld.so.cache --proc /proc --dev /dev --tmpfs /tmp
  --bind "$root/aify-env" "$root/aify-env" --bind "$root/aify-wrapper" "$root/aify-wrapper" --bind "$root/aify-comms" "$root/aify-comms"
  --bind "$root/box-home" "$root/home" --bind "$root/box-tmp" /tmp/t
  --chdir "$root/aify-env" --clearenv --setenv PATH /opt/node/bin:/usr/bin:/bin --setenv LANG C.UTF-8 --setenv TZ UTC
  --setenv HOME "$root/home" --setenv USERPROFILE "$root/home" --setenv XDG_CONFIG_HOME "$root/home" --setenv TMPDIR /tmp/t
  --setenv AIFY_ADVERTISE 0 --setenv NPM_CONFIG_OFFLINE true --setenv npm_config_update_notifier false
  --setenv AIFY_WRAPPER_REPO "$root/aify-wrapper" --setenv AIFY_COMMS_REPO "$root/aify-comms")
# A test that asks for /usr/bin/node gets the chosen one too.
[[ ! -e /usr/bin/node ]] || box+=(--ro-bind "$node/bin/node" /usr/bin/node)

say "running the suite with Node $("${box[@]}" -- node --version)"
status=0
"${box[@]}" -- npm test || status=$?
left=$(git -C "$root/aify-env" status --porcelain --ignored | grep -v ' node_modules/$' || true)
[[ -z $left ]] || say "the suite left files in the checkout: $left"
exit "$status"

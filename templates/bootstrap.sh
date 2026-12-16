#!/usr/bin/env bash
# Copy to <repo>/.sandcastle/bootstrap.sh, commit it, and drive the loop with
# one command from a clean clone:
#   ssh -t <host> 'cd <repo> && ./.sandcastle/bootstrap.sh start'
# It installs the pinned harness when .sandcastle/node_modules is missing and
# hands over to sandcastle-loop, which builds the Docker image itself.
#
# Exit 75: another start of this repo holds the update lock and did not let
# go in time. Nothing was changed; run the same command again.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# nvm is not on PATH in non-interactive shells (ssh, tmux): pick the newest
# installed node, otherwise npm is not found.
if ! command -v node >/dev/null 2>&1; then
  # Without nvm the ls fails: under `set -e -o pipefail` both the assignment
  # and a bare `[[ ... ]] && export` would end the script with no message.
  NVM_NODE="$(ls -d "$HOME/.nvm/versions/node"/*/bin 2>/dev/null | sort -V | tail -1)" || NVM_NODE=""
  if [[ -n "$NVM_NODE" ]]; then export PATH="$NVM_NODE:$PATH"; fi
fi
# ssh sessions get a minimal PATH: Homebrew (tmux, docker CLI) and the Docker
# CLI shipped inside Docker.app are missing.
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin"

if ! command -v npm >/dev/null 2>&1; then
  echo "No node/npm found (PATH and ~/.nvm/versions/node/*/bin); install node 22+ on this machine." >&2
  exit 1
fi

# Several runs of one repo are started at once. The launcher replaces the
# install under its update lock (src/update-lock.mts in the harness); the
# install below, and the moment the launcher's files are read, must not fall
# into another start's `npm ci`. So this script takes the same lock, with the
# same files: holding the lock is owning the highest `<n>.json` in the lock
# directory, created with a hard link (atomic, fails when the name exists),
# and letting go is writing `<n>.released`. A holder is its pid and the time
# that process started; one that is gone or older than an hour holds nothing.
LOCK_DIR="$HERE/logs/update-lock"
LOCK_WAIT_SECONDS="${SANDCASTLE_LOCK_WAIT_SECONDS:-900}"
LOCK_STALE_MS=3600000
LOCK_GENERATION=""
unset SANDCASTLE_UPDATE_LOCK

lock_started() {
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | tr -s ' ' | sed 's/^ //; s/ $//'
}

lock_highest() {
  local max=0 file n
  for file in "$LOCK_DIR"/*.json; do
    n="${file##*/}"
    n="${n%.json}"
    if [[ "$n" =~ ^[0-9]+$ ]] && ((n > max)); then max="$n"; fi
  done
  echo "$max"
}

# Prints the pid holding generation $1; nothing when it is free.
lock_holder() {
  local n="$1" text pid at started now
  if [[ "$n" -eq 0 || -e "$LOCK_DIR/$n.released" ]]; then return 0; fi
  text="$(cat "$LOCK_DIR/$n.json" 2>/dev/null)" || return 0
  pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' <<<"$text")"
  at="$(sed -n 's/.*"at":\([0-9][0-9]*\).*/\1/p' <<<"$text")"
  started="$(sed -n 's/.*"started":"\([^"]*\)".*/\1/p' <<<"$text")"
  if [[ -z "$pid" || -z "$at" ]]; then return 0; fi
  now="$(($(date +%s) * 1000))"
  if ((now - at > LOCK_STALE_MS)); then return 0; fi
  if ! kill -0 "$pid" 2>/dev/null; then return 0; fi
  if [[ -n "$started" ]]; then
    now="$(lock_started "$pid")"
    if [[ -n "$now" && "$now" != "$started" ]]; then return 0; fi
  fi
  echo "$pid"
}

lock_acquire() {
  local deadline n holder token temp announced=""
  mkdir -p "$LOCK_DIR"
  deadline="$(($(date +%s) + LOCK_WAIT_SECONDS))"
  token="$$-$(date +%s)-$RANDOM$RANDOM"
  while :; do
    n="$(($(lock_highest) + 1))"
    holder="$(lock_holder "$((n - 1))")"
    if [[ -n "$holder" ]]; then
      if [[ -z "$announced" ]]; then
        echo "Another start (process $holder) is updating this clone; waiting for it." >&2
        announced=1
      fi
      if (($(date +%s) >= deadline)); then
        echo "$LOCK_DIR is held by process $holder and did not come free in $LOCK_WAIT_SECONDS s. Nothing was changed; start again later (exit 75)." >&2
        exit 75
      fi
      sleep 0.2
      continue
    fi
    temp="$LOCK_DIR/tmp-$token"
    printf '{"pid":%s,"at":%s,"token":"%s","started":"%s"}' \
      "$$" "$(($(date +%s) * 1000))" "$token" "$(lock_started "$$")" >"$temp"
    if ln "$temp" "$LOCK_DIR/$n.json" 2>/dev/null; then
      rm -f "$temp"
      # A generation made from a listing that was already out of date.
      if [[ "$(lock_highest)" -eq "$n" ]]; then
        LOCK_GENERATION="$n"
        return 0
      fi
      rm -f "$LOCK_DIR/$n.json"
    else
      rm -f "$temp"
    fi
  done
}

lock_release() {
  if [[ -n "$LOCK_GENERATION" && ! -e "$LOCK_DIR/$LOCK_GENERATION.released" ]]; then
    echo "$$" >"$LOCK_DIR/$LOCK_GENERATION.released"
  fi
  LOCK_GENERATION=""
}

lock_acquire
trap lock_release EXIT

LAUNCHER="$HERE/node_modules/.bin/sandcastle-loop"
if [[ ! -x "$LAUNCHER" ]]; then
  # A repo that holds the harness on one version commits a lockfile and gets
  # exactly that (npm ci). Every other repo has no lockfile: package.json
  # names the newest release (#semver:*) and no lockfile is written, so the
  # clone stays clean and the next fresh install is the newest release again.
  # npm's output goes to stderr: stdout is the launcher's alone (the
  # Dispatcher's commands print one JSON object there).
  if [[ -f "$HERE/package-lock.json" ]]; then
    npm ci --prefix "$HERE" >&2
  else
    npm install --prefix "$HERE" --no-package-lock >&2
  fi
fi
if [[ ! -x "$LAUNCHER" ]]; then
  echo "Harness install did not produce $LAUNCHER; check .sandcastle/package.json and the git credentials for the harness repo." >&2
  exit 1
fi

# The launcher goes on under the lock taken here (this process becomes it, so
# the holder on record stays right) and lets go of it itself. A harness from
# before the lock could be handed over would wait for it instead: for that
# one it is let go here.
if grep -q adoptDirLock "$HERE/node_modules/@honzapav/sandcastle-harness/src/update-lock.mts" 2>/dev/null; then
  export SANDCASTLE_UPDATE_LOCK="$LOCK_GENERATION"
  trap - EXIT
else
  lock_release
  trap - EXIT
fi

# A pin bump is the launcher's business: start and check compare the tag in
# package.json with the installed version and run npm ci themselves.
exec "$LAUNCHER" "$@"

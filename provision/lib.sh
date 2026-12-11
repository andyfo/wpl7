#!/usr/bin/env bash
# Shared helpers for the provision/ scripts. Sourced, never executed.
#
#   . "$REPO_DIR/provision/lib.sh"
# @docs get-started/installation, reference/installer-and-scripts

# --------------------------------------------------------------------- .env

# Read KEY=... out of an .env file. `VAR="$(grep … | cut …)"` looks harmless but aborts the
# caller under `set -euo pipefail` whenever grep matches nothing, which makes every
# "${VAR:-fallback}" downstream unreachable. `|| true` keeps the assignment succeeding. A value
# wpl7_env_set wrote in quotes comes back as it was given.
wpl7_env_get() {
  local value out="" char i
  value="$(grep -m1 "^$2=" "$1" 2>/dev/null | cut -d= -f2-)" || true
  if [ "${#value}" -ge 2 ] && [ "${value:0:1}" = '"' ] && [ "${value: -1}" = '"' ]; then
    value=${value:1:${#value}-2}
    for (( i = 0; i < ${#value}; i++ )); do
      char=${value:i:1}
      if [ "$char" = '\' ] || { [ "$char" = '$' ] && [ "${value:i+1:1}" = '$' ]; }; then
        i=$((i + 1))
        char=${value:i:1}
      fi
      out+=$char
    done
    value=$out
  fi
  [ -z "$value" ] || printf '%s\n' "$value"
}

# A value as deploy/.env must hold it for compose to read it back unchanged. Compose expands `$`,
# cuts ` #…` off as a comment and takes quotes off a value written plain, and stops at a lone
# quote. A value of characters it leaves alone is written as it is, so the scripts that grep the
# file read it as before; any other goes in double quotes, with \, " and $ escaped ("$$" is "$").
wpl7_env_quote() {
  local value=$1 out="" char i
  case "$value" in
    *[!]A-Za-z0-9._@:/+,=%[-]*) ;;
    *) printf '%s' "$value"; return 0 ;;
  esac
  for (( i = 0; i < ${#value}; i++ )); do
    char=${value:i:1}
    case "$char" in
      '\' | '"') out+="\\$char" ;;
      '$') out+='$$' ;;
      *) out+=$char ;;
    esac
  done
  printf '"%s"' "$out"
}

# Replace KEY=... in an .env file, appending when the key is absent. Pure bash on purpose:
# values (passwords especially) may contain &, \ or | which sed would interpret, silently
# corrupting the file that holds this install's database password.
wpl7_env_set() {
  local file=$1 key=$2 value line out="" found=0
  value="$(wpl7_env_quote "$3")"
  while IFS= read -r line || [ -n "$line" ]; do
    if [ "${line%%=*}" = "$key" ] && [ "${line#"$key"=}" != "$line" ]; then
      out+="$key=$value"$'\n'
      found=1
    else
      out+="$line"$'\n'
    fi
  done < "$file"
  [ "$found" = 1 ] || out+="$key=$value"$'\n'
  printf '%s' "$out" > "$file"
}

# ------------------------------------------------------------------- mail relay

# Make NAME the hostname the mail relay announces, as `setup.sh --mail-hostname=NAME` asks:
# MAIL_HOSTNAME in the .env, and no hostname left in the panel's relay.env. Mail -> Setup
# guide writes one there, and compose reads that file after .env, so it would win. The
# override goes even when .env already says NAME: that is when it is the only thing between
# the operator and the name they asked for. Other settings in the file are kept; a file with
# none left is removed, so the compose `env_file` is simply absent again.
#
# Touches no container: `compose up` recreates the relay, its environment having changed.
wpl7_mail_hostname_set() {
  local env_file=$1 relay_env=$2 name=$3 old override kept changed=0
  old="$(wpl7_env_get "$env_file" MAIL_HOSTNAME)"
  if [ "$old" != "$name" ]; then
    wpl7_env_set "$env_file" MAIL_HOSTNAME "$name"
    echo "MAIL_HOSTNAME: ${old:-(unset)} -> $name"
    changed=1
  fi
  if [ -f "$relay_env" ] && grep -q '^POSTFIX_myhostname=' "$relay_env"; then
    override="$(grep '^POSTFIX_myhostname=' "$relay_env" | tail -n 1 | cut -d= -f2-)"
    kept="$(grep -v '^POSTFIX_myhostname=' "$relay_env" || true)"
    if grep -q '^[A-Za-z_][A-Za-z0-9_]*=' <<<"$kept"; then
      printf '%s\n' "$kept" > "$relay_env.tmp" && mv "$relay_env.tmp" "$relay_env"
    else
      rm -f "$relay_env"
    fi
    echo "Cleared the hostname set in the panel ($override), so $name is the one that applies"
    changed=1
  fi
  if [ "$changed" = 1 ]; then
    echo "Next: add an A record for $name -> this server, and change the server's reverse DNS to"
    echo "match. Panel -> Mail -> Setup guide checks both."
  else
    echo "The mail relay already announces $name"
  fi
}

# -------------------------------------------------------------- build identity

# How this install gets its panel image.
#
#   image  (default)  pull the released image named by WPL7_VERSION
#   build             build it from this checkout
#
# Image mode is what a release is for: an update becomes a pull and a recreate rather than a
# compile on a customer's VPS, and every server in a fleet runs the identical binary. Build
# mode is for developing on the box (provision/build.sh switches an install into it) and for
# anyone who would rather compile what they run.
wpl7_source_mode() {
  local file=$1
  if [ -f "$file" ] && [ "$(wpl7_env_get "$file" WPL7_SOURCE)" = build ]; then echo build; else echo image; fi
}

# Stamp the panel image with what it is.
#
# panel/Dockerfile turns these two into WPL7_VERSION and WPL7_GIT_SHA inside the image, and
# that is the only way the panel can know its own version: .dockerignore drops .git, so it
# cannot read the commit at runtime, and a number hardcoded in the source is one someone has
# to remember to bump in two places. compose.sh inherits the exported values.
#
# Only ever called in build mode. In image mode the version is whatever .env says is
# installed, and overriding it here would have compose pull a tag that was never published.
#
#   wpl7_stamp "$REPO_DIR" dev       # a local build of whatever is on disk
#   wpl7_stamp "$REPO_DIR" source    # a build of a committed revision -> "<package>-source"
#   wpl7_stamp "$REPO_DIR" 0.3.0     # a release
wpl7_stamp() {
  local repo_dir=$1 version=$2
  if [ "$version" = source ]; then
    # `|| true` because callers run with `set -euo pipefail`: a sed that cannot open the file
    # would otherwise take the assignment, and the whole script, down - defeating the 0.0.0
    # fallback on the next line. A bundle without panel/ is a real caller (a worker server).
    version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$repo_dir/panel/package.json" 2>/dev/null | head -1 || true)"
    version="${version:-0.0.0}-source"
  fi
  WPL7_VERSION="$version"
  WPL7_GIT_SHA="$(git -C "$repo_dir" rev-parse --short HEAD 2>/dev/null || echo unknown)"
  export WPL7_VERSION WPL7_GIT_SHA
}

# ------------------------------------------------------------- panel database

# Copy the panel's SQLite database, write-ahead log included.
#
# Only ever with the panel stopped: it is the single writer, and a copy taken while it runs
# is a torn one. The -wal and -shm files go with it because a clean shutdown checkpoints the
# WAL but a killed process does not, and restoring a .db next to somebody else's -wal is
# worse than either half on its own.
wpl7_db_copy() {
  local src=$1 dst=$2 suffix
  [ -f "$src" ] || return 0
  cp -a "$src" "$dst"
  for suffix in -wal -shm; do
    if [ -f "$src$suffix" ]; then cp -a "$src$suffix" "$dst$suffix"; else rm -f "$dst$suffix"; fi
  done
}

# Hold the lock the panel's nightly Docker clean-up takes while it removes images on this server
# (panel/src/services/dockerCleanup.ts), from now until this shell exits. An update names the images
# it pulls only after pulling them, and the clean-up would take them for leftovers. The lock is the
# kernel's flock, on fd 9, so it goes when this shell does, crash or not. A clean-up under way is
# waited for, for ten minutes at most; past that this returns 1, and the update stops instead of
# running into it.
wpl7_hold_image_lock() {
  mkdir -p "$1"
  exec 9>"$1/docker.lock"
  flock --exclusive --nonblock 9 && return 0
  echo "   waiting for the panel's Docker clean-up to finish"
  flock --exclusive --wait "${WPL7_IMAGE_LOCK_WAIT_SEC:-600}" 9
}

# Put the panel's database back from a snapshot (setup.sh --restore, --restore-from=), before the
# panel's first start. panel/src/cli/restore.ts does it, in the panel image about to be started:
# its migrations are the ones the database has to suit. SRV_ROOT is mounted at the same path, as
# compose mounts it into the panel, because the rclone container the restore starts beside itself
# binds a folder under it and the daemon reads that path on the host. The restore container needs
# no network of its own: it talks to the daemon over the socket.
#
#   wpl7_restore_snapshot IMAGE SRV_ROOT ENV_OUT FROM PREFIX INTERACTIVE
#
# FROM is a snapshot downloaded by hand, or empty to be asked for the destination, which needs
# INTERACTIVE=1 and a terminal. A file is mounted with its folder, for the manifest beside it.
# PREFIX is offered as the destination's path prefix. ENV_OUT is where the values for .env go.
wpl7_restore_snapshot() {
  local image=$1 srv=$2 env_out=$3 from=$4 prefix=$5 interactive=$6
  local docker_args=(run --rm --network none -v /var/run/docker.sock:/var/run/docker.sock -v "$srv:$srv" -e "SRV_ROOT=$srv")
  local cli_args=(--env-out="$env_out")
  if [ "$interactive" = 1 ]; then docker_args+=(-it); fi
  if [ -n "$prefix" ]; then cli_args+=(--prefix="$prefix"); fi
  if [ -d "$from" ]; then
    docker_args+=(-v "$from:/restore-from:ro")
    cli_args+=(--from=/restore-from)
  elif [ -n "$from" ]; then
    docker_args+=(-v "$(dirname "$from"):/restore-from:ro")
    cli_args+=(--from="/restore-from/$(basename "$from")")
  fi
  docker "${docker_args[@]}" "$image" node dist/src/cli/restore.js "${cli_args[@]}"
}

# What a snapshot gives deploy/.env, and what the snapshot is, as the restore writes them to ENV_OUT
# (panel/src/cli/snapshotRestore.ts, envFileText).
WPL7_RESTORE_KEYS="SNAPSHOT_TS SNAPSHOT_VERSION SNAPSHOT_SERVER PANEL_DOMAIN DEV_DOMAIN ACME_EMAIL TLS_MODE ACME_RESOLVER DNS_PROVIDER WPL7_CHANNEL MAIL_HOSTNAME SMTP_RELAYHOST SMTP_USERNAME SMTP_PASSWORD BACKUP_ROOT HETZNER_API_KEY DO_AUTH_TOKEN"

# Read ENV_OUT into RESTORED_<KEY>, for each key above. Read line by line and never sourced: the
# values came out of a bucket. A key not on the list is skipped.
# What a restore brings back of the old deploy/.env into FILE (wpl7_restore_env_read), when RESTORE is
# 1, then the DNS provider and its token as given to this run: a token given replaces the snapshot's,
# which may have been rotated since. The database and session secrets stay new: the old MariaDB is
# gone with its server, and the old sessions are worth nothing here.
WPL7_RESTORED_ENV_KEYS="TLS_MODE ACME_RESOLVER WPL7_CHANNEL SMTP_RELAYHOST SMTP_USERNAME SMTP_PASSWORD BACKUP_ROOT HETZNER_API_KEY DO_AUTH_TOKEN"
wpl7_env_restored_and_dns() {
  local file=$1 restore=$2 provider=$3 token=$4 key var
  if [ "$restore" = 1 ]; then
    for key in $WPL7_RESTORED_ENV_KEYS; do
      var="RESTORED_$key"
      if [ -n "${!var:-}" ]; then wpl7_env_set "$file" "$key" "${!var}"; fi
    done
  fi
  [ -n "$provider" ] || return 0
  wpl7_env_set "$file" DNS_PROVIDER "$provider"
  [ -n "$token" ] || return 0
  case "$provider" in
    cloudflare) wpl7_env_set "$file" CF_DNS_API_TOKEN "$token" ;;
    hetzner) wpl7_env_set "$file" HETZNER_API_KEY "$token" ;;
    digitalocean) wpl7_env_set "$file" DO_AUTH_TOKEN "$token" ;;
    *) echo "WARNING: no token variable known for provider '$provider'; set it in .env manually" >&2 ;;
  esac
}

wpl7_restore_env_read() {
  local file=$1 line key
  while IFS= read -r line || [ -n "$line" ]; do
    key="${line%%=*}"
    [ "$key" != "$line" ] || continue
    case "$key" in ''|*[!A-Z0-9_]*) continue ;; esac
    case " $WPL7_RESTORE_KEYS " in
      *" $key "*) printf -v "RESTORED_$key" '%s' "${line#*=}" ;;
    esac
  done < "$file"
}

# Remove the copies earlier updates took (`panel.db.pre-<version>`, with their -wal and -shm),
# all but `keep` and its own. Only the newest can still undo anything: it is the database as it
# was before the version now running migrated it. Each is as big as the database.
wpl7_prune_db_copies() {
  local dir=$1 keep=$2 copy
  for copy in "$dir"/panel.db.pre-*; do
    [ -e "$copy" ] || continue
    case "$copy" in "$keep"|"$keep-wal"|"$keep-shm") continue ;; esac
    rm -f -- "$copy"
  done
}

# ------------------------------------------------------------------- health

# Wait for a container to report healthy (or merely running, for images without a
# HEALTHCHECK). Returns non-zero on a container that has exited or never got there, so the
# caller can roll back. WPL7_HEALTH_TIMEOUT bounds it.
wpl7_wait_healthy() {
  local name=$1 timeout=${2:-${WPL7_HEALTH_TIMEOUT:-300}} state health
  # A separate statement on purpose. Bash expands every word of a `local` before it assigns
  # any of them, so a deadline computed on the line above reads $timeout while it is still
  # unset - and under `set -u` that aborts the caller instead of waiting. update.sh runs with
  # nounset, so the first health gate would kill the update rather than roll it back.
  local deadline=$((SECONDS + timeout))
  echo "Waiting for $name to report healthy (up to ${timeout}s)"
  while [ "$SECONDS" -lt "$deadline" ]; do
    state="$(docker inspect --format '{{.State.Status}}' "$name" 2>/dev/null || echo missing)"
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$name" 2>/dev/null || echo none)"
    case "$state/$health" in
      running/healthy|running/none) echo "  $name: $state/$health"; return 0 ;;
      exited/*|dead/*) echo "  $name: $state" >&2; return 1 ;;
    esac
    sleep 3
  done
  echo "  $name: still $state/$health after ${timeout}s" >&2
  return 1
}

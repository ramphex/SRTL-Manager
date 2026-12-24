#!/bin/sh
# Installs or updates srtl-stack-helper and connects SRTL Manager to it.
#
#   curl -fsSL https://github.com/ramphex/SRTL-Manager/releases/download/vVERSION/install-stack-helper.sh | sudo sh
#
# Each SRTL release carries this script as install-stack-helper.sh, with the release's
# version filled in below. It downloads the helper of the same release, checks it
# against the release's SHA256SUMS, and runs `srtl-stack-helper setup`, which:
#   - installs the helper, its config, its two secrets (one for SRTL's api, and one that
#     only reads the status for its worker) and srtl-stack-helper.service;
#   - adds docker-compose.stacks.yml to SRTL's folder and, in SRTL's .env, COMPOSE_FILE,
#     SRTL_STACKS and SRTL_STACK_HELPER_SECRET_FILE (each changed file is backed up first);
#   - runs docker compose up -d for SRTL.
# Running it again is safe: it changes only what differs. It never turns on the ordered
# start at boot; that is `srtl-stack-helper boot enable`.
#
# Options (after `sh -s --` when piped):
#   --srtl-dir DIR        SRTL's folder (the one with docker-compose.yml and .env); asked otherwise
#   --allowed-roots DIRS  folders whose Compose projects SRTL may manage, separated by commas; asked on
#                         a first install, and without a terminal the folder SRTL's folder is in
#   --yes                 ask nothing: use the defaults
#   --no-restart          do not run docker compose up -d for SRTL
#   --helper-file FILE    install this copy of the helper instead of downloading one
set -eu

RELEASE="__SRTL_RELEASE__"
RELEASES="https://github.com/ramphex/SRTL-Manager/releases"
proto="=https"

srtl_dir=""
helper_file=""
no_restart=""
allowed_roots=""
yes=""

fail() {
  printf 'install-stack-helper: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --srtl-dir) [ $# -ge 2 ] || fail "--srtl-dir needs a folder"; srtl_dir="$2"; shift 2 ;;
    --srtl-dir=*) srtl_dir="${1#*=}"; shift ;;
    --helper-file) [ $# -ge 2 ] || fail "--helper-file needs a file"; helper_file="$2"; shift 2 ;;
    --allowed-roots) [ $# -ge 2 ] || fail "--allowed-roots needs a folder"; allowed_roots="$2"; shift 2 ;;
    --allowed-roots=*) allowed_roots="${1#*=}"; shift ;;
    --yes) yes="--yes"; shift ;;
    --no-restart) no_restart="--no-restart"; shift ;;
    -h|--help) sed -n '2,23p' "$0" 2>/dev/null || true; exit 0 ;;
    *) fail "unknown option $1" ;;
  esac
done

# Tests only: a scratch root for every system path, and releases served from a loopback port.
root="${SRTL_STACK_HELPER_ROOT:-}"
if [ -n "${SRTL_STACK_HELPER_TEST_RELEASES:-}" ]; then
  case "$SRTL_STACK_HELPER_TEST_RELEASES" in
    http://127.0.0.1:*) RELEASES="$SRTL_STACK_HELPER_TEST_RELEASES"; proto="=http" ;;
    *) fail "SRTL_STACK_HELPER_TEST_RELEASES must be http://127.0.0.1:PORT" ;;
  esac
  [ -z "${SRTL_STACK_HELPER_TEST_RELEASE:-}" ] || RELEASE="$SRTL_STACK_HELPER_TEST_RELEASE"
fi

if [ -z "$root" ] && [ "$(id -u)" != "0" ]; then
  fail "run it as root: curl -fsSL <this script's address> | sudo sh"
fi

command -v python3 >/dev/null 2>&1 || fail "python3 is missing. The helper needs Python 3.11 or newer."
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' || fail "python3 is $(python3 -c 'import platform; print(platform.python_version())'); the helper needs 3.11 or newer."
command -v systemctl >/dev/null 2>&1 || fail "systemctl is missing: the helper needs systemd."
command -v docker >/dev/null 2>&1 || fail "docker is missing."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT INT TERM

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

if [ -n "$helper_file" ]; then
  [ -f "$helper_file" ] || fail "$helper_file does not exist"
  cp "$helper_file" "$work/srtl-stack-helper"
  echo "Using $helper_file"
else
  case "$RELEASE" in
    __SRTL_RELEASE__) fail "this copy of the script has no release in it. Use the one attached to an SRTL release, or pass --helper-file." ;;
  esac
  command -v curl >/dev/null 2>&1 || fail "curl is missing."
  base="$RELEASES/download/v$RELEASE"
  echo "Downloading srtl-stack-helper from SRTL $RELEASE"
  curl -fsSL --proto "$proto" --proto-redir "$proto" -o "$work/SHA256SUMS" "$base/SHA256SUMS" || fail "could not download $base/SHA256SUMS"
  curl -fsSL --proto "$proto" --proto-redir "$proto" -o "$work/srtl-stack-helper" "$base/srtl-stack-helper" || fail "could not download $base/srtl-stack-helper"
  expected="$(awk '$2 == "srtl-stack-helper" || $2 == "*srtl-stack-helper" { print $1 }' "$work/SHA256SUMS")"
  [ -n "$expected" ] || fail "SHA256SUMS has no line for srtl-stack-helper"
  actual="$(sha256_of "$work/srtl-stack-helper")"
  [ "$expected" = "$actual" ] || fail "the downloaded helper does not match SHA256SUMS (expected $expected, got $actual). Nothing was installed."
  echo "sha256 matches SHA256SUMS: $actual"
fi

looks_like_srtl() {
  [ -f "$1/.env" ] && grep -Eq '^[[:space:]]*SRTL_GID[[:space:]]*=' "$1/.env" 2>/dev/null
}

if [ -z "$srtl_dir" ]; then
  default=""
  recorded="$(python3 -I -c 'import json, sys
try:
    print(json.load(open(sys.argv[1])).get("srtlDir") or "")
except Exception:
    print("")' "$root/var/lib/srtl-stack-helper/install.json" 2>/dev/null || true)"
  if [ -n "$recorded" ] && looks_like_srtl "$recorded"; then
    default="$recorded"
  elif looks_like_srtl "$(pwd)"; then
    default="$(pwd)"
  fi
  # In a subshell: without a terminal the failed redirection would end this script.
  if [ -z "$yes" ] && (: </dev/tty) 2>/dev/null; then
    printf "SRTL's folder (with docker-compose.yml and .env)%s: " "${default:+ [$default]}" >/dev/tty
    read -r answer </dev/tty || answer=""
    srtl_dir="${answer:-$default}"
  else
    srtl_dir="$default"
  fi
  [ -n "$srtl_dir" ] || fail "SRTL's folder is not known. Run it from that folder, or pass it: ... | sudo sh -s -- --srtl-dir /path/to/srtl"
fi

status=0
python3 -I "$work/srtl-stack-helper" setup --srtl-dir "$srtl_dir" --source "$work/srtl-stack-helper" ${allowed_roots:+--allowed-roots "$allowed_roots"} $yes $no_restart || status=$?
exit "$status"

#!/bin/bash
# install.sh — the Mac's H2O decision tier, made from what this checkout pins (SMD-5704).
#
#   jev/h2o/install.sh [options]           make the environment, install the LaunchAgent, start the tier and check it
#   jev/h2o/install.sh [options] --check   change nothing; say whether what is installed is what this checkout pins
#
# The tier (serve.py, behind ob1-jev/1 on 127.0.0.1:8022) is a host process: PyTorch MPS runs only on the host. Until
# this script its environment was made by hand, on a Python something else owned, and removing that Python took the
# tier down at the next restart of the machine (2026-12-28). Here everything the tier runs sits in one directory of
# its own, outside any checkout:
#
#   <dir>/env-<id>/python/    a standalone CPython (python-build-standalone, fetched by its sha256) holding the
#                             packages of requirements-macos-arm64.txt, each by its hash; <id> names the two pins
#   <dir>/app-<id>/           this checkout's serve.py and ../contract.py; <id> names their bytes
#   <dir>/backups/            each plist an install replaced
#
# Why a Python of its own: Homebrew's and uv's are removed by a clean-up of theirs (an uninstall, an autoremove),
# and the tier is the only thing that knows it needs one. This one goes only when its directory does.
#
# An install never changes a directory an earlier install made, so the plist it replaces still runs what it ran. If
# the new tier does not answer as pinned, that plist is put back and started again, and the script exits 1.
#
# Options:
#   --check             change nothing: one line for the Python, the packages, serve.py, contract.py, the plist, the
#                       agent and the tier's answer; exit 0 when every one is as pinned, else 1
#   --dir DIR           the tier's directory (default ~/.local/share/open-brain/h2o-tier)
#   --label NAME        the LaunchAgent's label (default com.openbrain.h2o-tier)
#   --port N            the port the tier serves (default 8022)
#   --agents DIR        where the plist goes (default ~/Library/LaunchAgents)
#   --log FILE          the tier's log (default ~/Library/Logs/ob1-h2o-tier.log; <label>.log under another label)
#   --wait SECONDS      how long a started tier has to answer (default 300: a start hashes 9.1 GB of weights)
#   -h, --help          this text
#
# Exit: 0 done, or as pinned; 1 it failed, or something differs; 2 it was asked wrongly, or can't run here.
#
# It needs curl, tar, shasum (or sha256sum) and launchctl, and the network: github.com for the Python,
# pypi.org for the packages, and huggingface.co for the weights the first time (9.1 GB).
set -euo pipefail
unset ENV APP PY BUILDING SWITCHING BACKUP NEWPLIST 2>/dev/null || true

# ── what is pinned ────────────────────────────────────────────────────────────────────────────────────────────────
# The Python: python-build-standalone's install_only build for Apple silicon. Its version is the one the tier was
# tested on (jev/h2o/README.md, "The environment").
PYTHON_VERSION=3.14.11
PYTHON_BUILD=20261215
PYTHON_SHA256=1484d8e95022ead98930a7adb668a33f318c23e99ac148b416d8b9c31f37fcd9
# The model: what /info must name once the tier is up. serve.py's default revision, v1.2.3, is this commit of
# h2oai/h2o-lightning-4b, and these are its weights (the hash H2O's routing set names).
MODEL_REVISION=acaf0d4ea251e54de928c75ef4352670d33192d3
WEIGHTS_SHA256=2d51561f221e1549d91bd1c38b3512a1435dd32950d454a9f040f1d4d11497b6

HERE="$(cd "$(dirname "$0")" && pwd -P)"
REQUIREMENTS="$HERE/requirements-macos-arm64.txt"
SERVE_PY="$HERE/serve.py"
CONTRACT_PY="$HERE/../contract.py"
TEMPLATE="$HERE/com.openbrain.h2o-tier.plist.example"

say() { printf 'h2o-tier: %s\n' "$*"; }
warn() { printf 'h2o-tier: %s\n' "$*" >&2; }
refuse() { warn "$*"; exit 2; }

# ── arguments ─────────────────────────────────────────────────────────────────────────────────────────────────────
CHECK=0
DIR="${HOME:?HOME is not set}/.local/share/open-brain/h2o-tier"
LABEL=com.openbrain.h2o-tier
PORT=8022
AGENTS="$HOME/Library/LaunchAgents"
LOG=""
WAIT=300
while [ $# -gt 0 ]; do
  case "$1" in
    --check) CHECK=1 ;;
    --dir|--label|--port|--agents|--log|--wait)
      [ $# -ge 2 ] || refuse "$1 takes a value (--help says what each option is)."
      case "$1" in
        --dir) DIR="$2" ;; --label) LABEL="$2" ;; --port) PORT="$2" ;;
        --agents) AGENTS="$2" ;; --log) LOG="$2" ;; --wait) WAIT="$2" ;;
      esac
      shift ;;
    -h|--help) sed -n '2,/^set -euo pipefail$/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
    *) refuse "no option $1 (--help lists them)." ;;
  esac
  shift
done

whole() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "${#1}" -le 6 ]; }
whole "$PORT" && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || refuse "--port is a port number, 1 to 65535, not $PORT."
whole "$WAIT" && [ "$WAIT" -ge 1 ] || refuse "--wait is a number of seconds, 1 or more, not $WAIT."
case "$LABEL" in ''|*[!A-Za-z0-9._-]*) refuse "--label is letters, digits, dots, hyphens and underscores, not $LABEL." ;; esac
[ -n "$LOG" ] || { if [ "$LABEL" = com.openbrain.h2o-tier ]; then LOG="$HOME/Library/Logs/ob1-h2o-tier.log"; else LOG="$HOME/Library/Logs/$LABEL.log"; fi; }
NL='
'
for p in "$DIR" "$AGENTS" "$LOG"; do
  case "$p" in /*) ;; *) refuse "$p is not an absolute path: launchd reads the plist with no directory of ours." ;; esac
  case "$p" in *"$NL"*) refuse "a path holds a line break." ;; esac
done

# ── can it run here? Nothing is made before this passes ───────────────────────────────────────────────────────────
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] \
  || refuse "this makes the tier of a Mac with Apple silicon (its packages and its LaunchAgent are that machine's), and this is $(uname -s) $(uname -m). On Linux the tier is a container's (SMD-5705)."
for f in "$REQUIREMENTS" "$SERVE_PY" "$CONTRACT_PY" "$TEMPLATE"; do
  [ -f "$f" ] && [ -r "$f" ] || refuse "$f is not a readable file: run this from a checkout, where it sits beside them."
done
if command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 | cut -c1-64; }
elif command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum | cut -c1-64; }
else refuse "neither shasum nor sha256sum is on PATH."; fi
for t in curl tar launchctl; do
  command -v "$t" >/dev/null 2>&1 || refuse "$t is not on PATH."
done

ENV_ID="$({ printf '%s %s %s\n' "$PYTHON_VERSION" "$PYTHON_BUILD" "$PYTHON_SHA256"; cat "$REQUIREMENTS"; } | sha256 | cut -c1-12)"
APP_ID="$(cat "$SERVE_PY" "$CONTRACT_PY" | sha256 | cut -c1-12)"
ENV="$DIR/env-$ENV_ID"
APP="$DIR/app-$APP_ID"
PY="$ENV/python/bin/python${PYTHON_VERSION%.*}"
PLIST="$AGENTS/$LABEL.plist"
DOMAIN="gui/$(id -u)"
URL="http://127.0.0.1:$PORT"

# ── the environment ───────────────────────────────────────────────────────────────────────────────────────────────
# name==version of every pinned package, names folded as PEP 503 folds them, sorted.
pinned_packages() {
  awk '/^[A-Za-z0-9]/ { split($1, a, "=="); n = tolower(a[1]); gsub(/[-_.]+/, "-", n); print n "==" a[2] }' "$REQUIREMENTS" | LC_ALL=C sort
}
# The same of what the Python holds, pip itself left out: it came with the Python, and installs the rest.
INSTALLED_PROBE='import importlib.metadata as m, re
for line in sorted({re.sub(r"[-_.]+", "-", d.metadata["Name"]).lower() + "==" + d.version for d in m.distributions()} - {"pip==" + m.version("pip")}): print(line)'

# What is wrong with the environment at $ENV, in a line; nothing when it is as pinned.
env_problem() {
  local got want
  [ -e "$ENV" ] || { echo "$ENV is not there"; return 0; }
  [ -f "$PY" ] && [ -x "$PY" ] || { echo "$PY is not there"; return 0; }
  [ -f "$ENV/.complete" ] || { echo "$ENV is a build that did not finish"; return 0; }
  got="$("$PY" -I -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null)" || { echo "$PY does not run"; return 0; }
  [ "$got" = "$PYTHON_VERSION" ] || { echo "$PY is Python $got, not the pinned $PYTHON_VERSION"; return 0; }
  got="$("$PY" -I -c "$INSTALLED_PROBE" 2>/dev/null | LC_ALL=C sort)" || { echo "$PY can't list its packages"; return 0; }
  want="$(pinned_packages)"
  [ "$got" = "$want" ] && return 0
  echo "its packages are not the pinned ones: $(diff <(printf '%s\n' "$want") <(printf '%s\n' "$got") | awk '/^</ { printf "%s%s pinned", s, $2; s = "; " } /^>/ { printf "%s%s installed", s, $2; s = "; " }' | cut -c1-400)"
}

# What is wrong with the copies at $APP; nothing when they are this checkout's.
app_problem() {
  [ -f "$APP/serve.py" ] || { echo "$APP/serve.py is not there"; return 0; }
  cmp -s "$SERVE_PY" "$APP/serve.py" || { echo "$APP/serve.py is not this checkout's serve.py"; return 0; }
  [ -f "$APP/contract.py" ] || { echo "$APP/contract.py is not there"; return 0; }
  cmp -s "$CONTRACT_PY" "$APP/contract.py" || { echo "$APP/contract.py is not this checkout's contract.py"; return 0; }
}

# ── the plist ─────────────────────────────────────────────────────────────────────────────────────────────────────
# The template with its five placeholders filled, each value escaped for XML. Plain text replacement, no pattern: a
# path may hold anything but a line break.
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
rendered_plist() {
  F_LABEL="$(xml "$LABEL")" F_PYTHON="$(xml "$PY")" F_SERVE="$(xml "$APP/serve.py")" F_PORT="$PORT" F_LOG="$(xml "$LOG")" awk '
    function fill(s, k, v,   i, out) { out = ""; while ((i = index(s, k)) > 0) { out = out substr(s, 1, i - 1) v; s = substr(s, i + length(k)) } return out s }
    { s = fill($0, "__LABEL__", ENVIRON["F_LABEL"]); s = fill(s, "__PYTHON__", ENVIRON["F_PYTHON"]); s = fill(s, "__SERVE_PY__", ENVIRON["F_SERVE"])
      s = fill(s, "__PORT__", ENVIRON["F_PORT"]); s = fill(s, "__LOG__", ENVIRON["F_LOG"]); print s }' "$TEMPLATE"
}

# ── the tier's answer ─────────────────────────────────────────────────────────────────────────────────────────────
healthy() { [ "$(curl -s -m 3 "$URL/health" 2>/dev/null || true)" = ok ]; }
# What is wrong with the tier's /info; nothing when it names the pinned revision and weights. serve.py answers
# compact JSON, so each is looked for as written there: an answer in another form reads as not pinned, never as fine.
info_problem() {
  local info
  info="$(curl -s -m 5 "$URL/info" 2>/dev/null || true)"
  case "$info" in '') echo "$URL/info does not answer"; return 0 ;; esac
  case "$info" in *"\"revision\":\"$MODEL_REVISION\""*) ;; *) echo "$URL/info does not name the pinned revision $MODEL_REVISION"; return 0 ;; esac
  case "$info" in *"\"weights_sha256\":\"$WEIGHTS_SHA256\""*) ;; *) echo "$URL/info does not name the pinned weights $WEIGHTS_SHA256"; return 0 ;; esac
}
loaded() { launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; }
# The code the agent's program last exited with, when it has exited since it was loaded; nothing while it has not.
exited() { launchctl print "$DOMAIN/$LABEL" 2>/dev/null | sed -n 's/^[[:space:]]*last exit code = \([0-9][0-9]*\).*/\1/p' | head -n 1 || true; }

# ── --check ───────────────────────────────────────────────────────────────────────────────────────────────────────
if [ "$CHECK" = 1 ]; then
  bad=0
  row() { if [ -z "$2" ]; then printf '  %-12s ok       %s\n' "$1" "$3"; else printf '  %-12s DIFFERS  %s\n' "$1" "$2"; bad=1; fi; }
  say "what is installed, against what $HERE pins:"
  p="$(env_problem)"
  case "$p" in
    *"its packages are not"*) row python "" "$PYTHON_VERSION at $PY"; row packages "$p" "" ;;
    '') row python "" "$PYTHON_VERSION at $PY"; row packages "" "$(pinned_packages | wc -l | tr -d ' ') as pinned, each installed by its hash" ;;
    *) row python "$p" ""; row packages "not read: the Python above" "" ;;
  esac
  p="$(app_problem)"
  case "$p" in *contract.py*) row serve.py "" "$APP/serve.py"; row contract.py "$p" "" ;; '') row serve.py "" "$APP/serve.py"; row contract.py "" "$APP/contract.py" ;; *) row serve.py "$p" ""; row contract.py "not read: serve.py above" "" ;; esac
  if [ ! -f "$PLIST" ]; then row plist "$PLIST is not there" ""
  elif [ "$(cat "$PLIST")" = "$(rendered_plist)" ]; then row plist "" "$PLIST"
  else row plist "$PLIST is not the template filled for this checkout's pins: $(diff <(rendered_plist) "$PLIST" | grep -c '^[<>]' || true) line(s) differ" ""; fi
  if loaded; then row agent "" "$LABEL is loaded"; else row agent "$LABEL is not loaded in $DOMAIN" ""; fi
  if healthy; then row tier "$(info_problem)" "$URL answers, at the pinned revision and weights"; else row tier "$URL/health does not answer" ""; fi
  if [ "$bad" = 0 ]; then say "as pinned."; exit 0; fi
  say "not as pinned: jev/h2o/install.sh, with these options and no --check, makes it so."
  exit 1
fi

# ── install ───────────────────────────────────────────────────────────────────────────────────────────────────────
BUILDING=""   # an environment directory this run is making, removed if the run stops before it is whole
SWITCHING=0   # 1 from the moment the plist is replaced until the new tier has answered as pinned
BACKUP=""     # the copy of the plist this run replaced
MADE=0        # 1 when this run made the environment or the copies: the tier is then started again whatever the plist
NEWPLIST=""
# A name no file has yet: the base and the time, and a count when the same second already made one. Nothing an
# earlier run moved aside or copied is ever written over.
fresh() {
  local name n=1
  name="$1$(date -u +%Y%m%dT%H%M%SZ)"
  while [ -e "$name" ]; do n=$((n + 1)); name="$1$(date -u +%Y%m%dT%H%M%SZ)-$n"; done
  printf '%s\n' "$name"
}

stop_agent() {
  local end=$((SECONDS + 20))
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  while loaded; do [ "$SECONDS" -lt "$end" ] || return 1; sleep 1; done
}
# The tier answers /health within --wait seconds. It gives up at once when the agent's program has exited: launchd
# starts it again, and a program that stopped at its start stops again. EXITED holds the code then.
EXITED=""
wait_healthy() {
  local end=$((SECONDS + WAIT))
  EXITED=""
  while ! healthy; do
    EXITED="$(exited)"
    [ -z "$EXITED" ] || return 1
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep 1
  done
}
# Put back what the run replaced, and start it. Called once, with SWITCHING already 0.
restore() {
  stop_agent || warn "$LABEL would not unload."
  if [ -n "$BACKUP" ]; then
    cp -p "$BACKUP" "$PLIST"
    # Still loaded when it would not unload: then what runs is whichever plist launchd holds, and its answer is read.
    loaded || launchctl bootstrap "$DOMAIN" "$PLIST" >/dev/null 2>&1 || true
    if wait_healthy; then warn "the plist it replaced is back at $PLIST, and the tier it starts answers at $URL."
    else warn "the plist it replaced is back at $PLIST, and the tier it starts does NOT answer at $URL: see $LOG."; fi
  else
    rm -f "$PLIST"
    warn "there was no plist before this run, so none is left: nothing serves $URL."
  fi
}
finish() {
  local code=$?
  trap - EXIT
  [ -z "$NEWPLIST" ] || rm -f "$NEWPLIST"
  if [ -n "$BUILDING" ] && [ -d "$BUILDING" ]; then rm -rf "$BUILDING"; warn "removed the unfinished $BUILDING."; fi
  if [ "$SWITCHING" = 1 ]; then SWITCHING=0; warn "stopped before the new tier had answered."; restore; [ "$code" != 0 ] || code=1; fi
  exit "$code"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
fail() { warn "$*"; exit 1; }

mkdir -p "$DIR"

# 1. The environment: kept when it is as pinned, else made whole in its own directory.
p="$(env_problem)"
if [ -z "$p" ]; then say "environment: $ENV is as pinned, kept."
else
  if [ -e "$ENV" ]; then
    aside="$(fresh "$ENV.broken-")"
    mv "$ENV" "$aside"
    say "environment: $p. Moved it to $aside (remove it when you like), and making it again."
  else say "environment: making $ENV (Python $PYTHON_VERSION and $(pinned_packages | wc -l | tr -d ' ') packages; about 1.2 GB, a minute or two)."; fi
  BUILDING="$ENV"
  mkdir "$ENV"
  curl -fsSL --retry 2 -o "$ENV/python.tar.gz" \
    "https://github.com/astral-sh/python-build-standalone/releases/download/$PYTHON_BUILD/cpython-$PYTHON_VERSION%2B$PYTHON_BUILD-aarch64-apple-darwin-install_only.tar.gz" \
    || fail "the Python could not be fetched from github.com."
  got="$(sha256 < "$ENV/python.tar.gz")"
  [ "$got" = "$PYTHON_SHA256" ] || fail "the Python fetched has sha256 $got, not the pinned $PYTHON_SHA256: not unpacked."
  # From inside the directory: GNU tar reads a backslash in a path it is given as an escape.
  (cd "$ENV" && tar -xzf python.tar.gz) || fail "the Python's archive could not be unpacked."
  rm -f "$ENV/python.tar.gz"
  [ -x "$PY" ] || fail "the Python's archive holds no ${PY#"$ENV"/}."
  # --no-deps: the list is the whole environment, and one pin in it is outside another's stated range (numpy, the
  # list's own header). --require-hashes: a file that is not the one pinned is refused. --isolated: no setting or
  # index of the caller's.
  "$PY" -I -m pip install --isolated --quiet --disable-pip-version-check --no-input --no-deps --require-hashes --only-binary :all: -r "$REQUIREMENTS" \
    || fail "the packages could not be installed as pinned."
  "$PY" -I -c 'import torch, transformers, decider, fastapi, uvicorn' || fail "the environment does not import what serve.py needs."
  : > "$ENV/.complete"
  p="$(env_problem)"
  [ -z "$p" ] || fail "the environment just made is not as pinned: $p."
  BUILDING=""
  MADE=1
  say "environment: made."
fi

# 2. serve.py and contract.py, copied where no checkout moves them.
if [ -z "$(app_problem)" ]; then say "serve.py and contract.py: $APP holds this checkout's, kept."
else
  mkdir -p "$APP"
  for f in "$SERVE_PY" "$CONTRACT_PY"; do
    cp "$f" "$APP/.new.$$" && mv -f "$APP/.new.$$" "$APP/$(basename "$f")"
  done
  p="$(app_problem)"
  [ -z "$p" ] || fail "the copies just made differ: $p."
  MADE=1
  say "serve.py and contract.py: copied to $APP."
fi

# 3. The weights. The agent starts offline, so they are fetched here, by serve.py's own list of files, with the
# environment launchd gives the agent (a cache named in this shell's settings is not the agent's).
FETCH='import importlib.util, sys
spec = importlib.util.spec_from_file_location("h2o_serve", sys.argv[1]); serve = importlib.util.module_from_spec(spec); spec.loader.exec_module(serve)
print(serve.snapshot())'
snap="$(env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin HF_HUB_OFFLINE=1 "$PY" -I -c "$FETCH" "$APP/serve.py" 2>/dev/null | tail -n 1)" || snap=""
if [ -n "$snap" ] && [ -f "$snap/model.safetensors" ]; then say "weights: cached."
else
  say "weights: fetching from huggingface.co (9.1 GB the first time)."
  env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin "$PY" -I -c "$FETCH" "$APP/serve.py" >/dev/null || fail "the weights could not be fetched."
  say "weights: fetched."
fi

# 4. The plist, and the switch.
want="$(rendered_plist)"
if [ "$MADE" = 0 ] && [ -f "$PLIST" ] && [ "$(cat "$PLIST")" = "$want" ] && loaded && healthy && [ -z "$(info_problem)" ]; then
  say "agent: $PLIST is the template filled for these pins, and $URL answers at the pinned revision and weights. Nothing to do."
  exit 0
fi
mkdir -p "$AGENTS" "$(dirname "$LOG")"
NEWPLIST="$PLIST.new.$$"
printf '%s\n' "$want" > "$NEWPLIST"
chmod 644 "$NEWPLIST"
if [ -e "$PLIST" ]; then
  mkdir -p "$DIR/backups"
  BACKUP="$(fresh "$DIR/backups/$LABEL.plist.")"
  cp -p "$PLIST" "$BACKUP"
  say "agent: the plist in place is copied to $BACKUP."
fi
SWITCHING=1
mv -f "$NEWPLIST" "$PLIST"
NEWPLIST=""
give_up() { SWITCHING=0; warn "$*"; restore; exit 1; }
stop_agent || give_up "$LABEL would not unload."
healthy && give_up "with $LABEL unloaded, something still answers at $URL/health: another process holds the port."
launchctl bootstrap "$DOMAIN" "$PLIST" || give_up "launchd would not load $PLIST."
say "agent: loaded; waiting up to $WAIT s for $URL/health."
if ! wait_healthy; then
  [ -z "$EXITED" ] || give_up "the tier's program exited with code $EXITED at its start (see $LOG; launchd's code 78 means the program the plist names can't be run)."
  give_up "the tier did not answer within $WAIT s (see $LOG)."
fi
p="$(info_problem)"
[ -z "$p" ] || give_up "$p."
SWITCHING=0
say "done: $URL answers at revision $MODEL_REVISION, weights $WEIGHTS_SHA256."
for old in "$DIR"/env-* "$DIR"/app-*; do
  [ -e "$old" ] || continue
  case "$old" in "$ENV"|"$APP") ;; *) say "no longer used by this plist: $old (kept: a plist in $DIR/backups may still name it)." ;; esac
done

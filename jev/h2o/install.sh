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
#   <dir>/app-<id>/           this checkout's serve.py and ../contract.py, laid out as a checkout lays them
#                             (h2o/serve.py, contract.py); <id> names their bytes
#   <dir>/backups/            each plist an install replaced
#
# The weights are not there: they are in Hugging Face's cache, ~/.cache/huggingface, 9.1 GB, where serve.py reads
# them. --check says whether they are whole.
#
# Why a Python of its own: Homebrew's and uv's are removed by a clean-up of theirs (an uninstall, an autoremove),
# and the tier is the only thing that knows it needs one. This one goes only when its directory does.
#
# An install never changes a directory an earlier install finished, so the plist it replaces still runs what it
# ran: where a directory of these names is there and is not as pinned (its Python gone, a package moved, a copy
# edited), it is left as it is and the next name is used, env-<id>-2. If the new tier does not answer as pinned,
# the plist it replaced is put back and started again, and the script exits 1.
#
# Options:
#   --check             change nothing: one line for the Python, the packages, serve.py, contract.py, the weights,
#                       the plist, the agent and the tier's answer; exit 0 when every one is as pinned, else 1
#   --dir DIR           the tier's directory (default ~/.local/share/open-brain/h2o-tier)
#   --label NAME        the LaunchAgent's label (default com.openbrain.h2o-tier). A second tier for a trial needs
#                       a label of its own: a label launchd holds from another plist than <agents>/<label>.plist is
#                       refused, since the install would replace that agent
#   --port N            the port the tier serves (default 8022)
#   --agents DIR        where the plist goes (default ~/Library/LaunchAgents)
#   --log FILE          the tier's log (default ~/Library/Logs/ob1-h2o-tier.log; <label>.log under another label)
#   --wait SECONDS      how long a started tier has to answer (default 300: a start hashes 9.1 GB of weights); an
#                       unload is waited on for 20 s, or this when it is less
#   -h, --help          this text
#
# Exit: 0 done, or as pinned; 1 it failed, or something differs; 2 it was asked wrongly, or can't run here; 129,
# 130, 131 or 143 it was stopped by a hangup, an interrupt, a quit or a termination, the plist it had replaced put
# back first.
#
# It needs curl, tar, readlink, shasum (or sha256sum) and launchctl, and the network: github.com for the Python,
# pypi.org for the packages, and huggingface.co for the weights the first time (9.1 GB).
set -euo pipefail
# A CDPATH of the caller's would make `cd` print where it went, into the paths read from it below.
unset CDPATH
unset ENV APP PY BUILDING SWITCHING BACKUP NEWPLIST ENV_OK ENV_WHY APP_OK APP_WHY 2>/dev/null || true
unset A_LOADED A_PATH A_PROGRAM A_STATE A_EXIT A_SERVE EXITED ENV_BAD APP_BAD WHY_PY WHY_APP GAVE_UP STUCK LOCKED 2>/dev/null || true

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

# A standard stream that is closed is given /dev/null: left closed, its number goes to the next file a program
# opens (pip's, tar's, cp's), and what that program then says on "standard error" lands in the file. Closed is
# read by using the descriptor: on macOS a look at /dev/fd/N now and then says an open one is not there, and the
# run's output would go to nothing.
{ true <&0; } 2>/dev/null || exec 0</dev/null
{ true >&1; } 2>/dev/null || exec 1>/dev/null
true >&2 || exec 2>/dev/null

# What the script says can never stop it: with its output gone (a closed terminal, a pipe whose reader left) it
# must still put back a plist it replaced. Each message is written by a subshell, and a write that fails is let
# go: bash keeps what a failed write could not send, and the shell that kept it would hand it to its next $(…),
# where "ok" would no longer read as ok. A broken pipe is no signal to this shell either, for the words bash
# itself may say of a failing command.
trap '' PIPE
say() { ( printf 'h2o-tier: %s\n' "$*" ) || true; }
warn() { ( printf 'h2o-tier: %s\n' "$*" >&2 ) || true; }
refuse() { warn "$*"; exit 2; }

# ── arguments ─────────────────────────────────────────────────────────────────────────────────────────────────────
CHECK=0
DIR="${HOME:-}/.local/share/open-brain/h2o-tier"
LABEL=com.openbrain.h2o-tier
PORT=8022
AGENTS="${HOME:-}/Library/LaunchAgents"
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

[ -n "${HOME:-}" ] || refuse "HOME is not set."
whole() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "${#1}" -le 6 ]; }
whole "$PORT" && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || refuse "--port is a port number, 1 to 65535, not $PORT."
whole "$WAIT" && [ "$WAIT" -ge 1 ] || refuse "--wait is a number of seconds, 1 or more, not $WAIT."
# Read as decimal: a leading zero would make the shell's arithmetic read octal, and 08 is no number to it.
PORT=$((10#$PORT)); WAIT=$((10#$WAIT))
case "$LABEL" in ''|*[!A-Za-z0-9._-]*) refuse "--label is letters, digits, dots, hyphens and underscores, not $LABEL." ;; esac
[ -n "$LOG" ] || { if [ "$LABEL" = com.openbrain.h2o-tier ]; then LOG="$HOME/Library/Logs/ob1-h2o-tier.log"; else LOG="$HOME/Library/Logs/$LABEL.log"; fi; }
NL='
'
TAB="$(printf '\t')"
for p in "$DIR" "$AGENTS" "$LOG"; do
  case "$p" in /*) ;; *) refuse "$p is not an absolute path: launchd reads the plist with no directory of ours." ;; esac
  case "$p" in *"$NL"*) refuse "a path holds a line break." ;; esac
done
# A path is compared as text with the one launchd reports, and launchd reports the real one: links followed, a
# doubled slash and a `..` gone (read from a throwaway agent, 2026-12-29). So each directory is written that way,
# for as much of it as is there; what is not there yet is added as given, with no slash at its end.
real_dir() {
  local d="$1" rest=""
  while [ "$d" != / ] && [ "${d%/}" != "$d" ]; do d="${d%/}"; done
  while [ ! -d "$d" ]; do rest="/$(basename "$d")$rest"; d="$(dirname "$d")"; done
  d="$(cd -P "$d" && pwd -P)" || return 1
  [ "$d" != / ] || d=""
  printf '%s\n' "$d$rest"
}
DIR="$(real_dir "$DIR")" || refuse "--dir can't be read."
AGENTS="$(real_dir "$AGENTS")" || refuse "--agents can't be read."

# ── can it run here? Nothing is made before this passes ───────────────────────────────────────────────────────────
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] \
  || refuse "this makes the tier of a Mac with Apple silicon (its packages and its LaunchAgent are that machine's), and this is $(uname -s) $(uname -m). On Linux the tier is a container's (SMD-5705)."
for f in "$REQUIREMENTS" "$SERVE_PY" "$CONTRACT_PY" "$TEMPLATE"; do
  [ -f "$f" ] && [ -r "$f" ] || refuse "$f is not a readable file: run this from a checkout, where it sits beside them."
done
if command -v shasum >/dev/null 2>&1; then sha256() { shasum -a 256 | cut -c1-64; }
elif command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum | cut -c1-64; }
else refuse "neither shasum nor sha256sum is on PATH."; fi
for t in curl tar launchctl readlink; do
  command -v "$t" >/dev/null 2>&1 || refuse "$t is not on PATH."
done

ENV_ID="$({ printf '%s %s %s\n' "$PYTHON_VERSION" "$PYTHON_BUILD" "$PYTHON_SHA256"; cat "$REQUIREMENTS"; } | sha256 | cut -c1-12)"
APP_ID="$(cat "$SERVE_PY" "$CONTRACT_PY" | sha256 | cut -c1-12)"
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

# What is wrong with the environment at $ENV, in a line; nothing when it is as pinned. The line begins with what it
# is about and a bar, `python|` or `packages|`, which --check reads to place it and every use cuts off: a path may
# hold any words. It reads names and versions: the hashes were held when the packages were installed. -B: a read
# writes no bytecode into what it reads.
env_problem() {
  local got want
  [ -f "$PY" ] && [ -x "$PY" ] || { echo "python|$PY is not there"; return 0; }
  [ -f "$ENV/.complete" ] || { echo "python|$ENV is a build that did not finish"; return 0; }
  got="$("$PY" -I -B -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])' 2>/dev/null)" || { echo "python|$PY does not run"; return 0; }
  [ "$got" = "$PYTHON_VERSION" ] || { echo "python|$PY is Python $got, not the pinned $PYTHON_VERSION"; return 0; }
  got="$("$PY" -I -B -c "$INSTALLED_PROBE" 2>/dev/null | LC_ALL=C sort)" || { echo "python|$PY can't list its packages"; return 0; }
  want="$(pinned_packages)"
  [ "$got" = "$want" ] && return 0
  # The two lists are compared inside one awk, from its environment. A process substitution would be a /dev/fd
  # name, and on macOS under load such a name is now and then not there for the program handed it.
  echo "packages|the packages of $ENV are not the pinned ones: $(W="$want" G="$got" awk 'BEGIN {
    n = split(ENVIRON["W"], w, "\n"); for (i = 1; i <= n; i++) inw[w[i]] = 1
    m = split(ENVIRON["G"], g, "\n"); for (i = 1; i <= m; i++) ing[g[i]] = 1
    for (i = 1; i <= n; i++) if (w[i] != "" && !(w[i] in ing)) { printf "%s%s pinned", s, w[i]; s = "; " }
    for (i = 1; i <= m; i++) if (g[i] != "" && !(g[i] in inw)) { printf "%s%s installed", s, g[i]; s = "; " } }' | cut -c1-400)"
}

# What is wrong with the copies at $APP; nothing when they are this checkout's. They lie as a checkout lays them,
# h2o/serve.py under contract.py: serve.py reads contract.py beside itself and one directory up, and refuses two
# that differ, so nothing outside $APP is on that path. Its line begins `serve|` or `contract|`, as env_problem's.
app_problem() {
  [ -f "$APP/h2o/serve.py" ] || { echo "serve|$APP/h2o/serve.py is not there"; return 0; }
  cmp -s "$SERVE_PY" "$APP/h2o/serve.py" || { echo "serve|$APP/h2o/serve.py is not this checkout's serve.py"; return 0; }
  [ -f "$APP/contract.py" ] || { echo "contract|$APP/contract.py is not there"; return 0; }
  cmp -s "$CONTRACT_PY" "$APP/contract.py" || { echo "contract|$APP/contract.py is not this checkout's contract.py"; return 0; }
  [ ! -e "$APP/h2o/contract.py" ] || { echo "contract|$APP/h2o/contract.py is a second contract.py"; return 0; }
}

# Which directory of each kind: the first of env-<id>, env-<id>-2, env-<id>-3, … that is as pinned, and with none,
# the first name nothing has. A directory that is there and is not as pinned is never changed: a plist may run it.
# ENV_OK says which it was; ENV_WHY is what was wrong with the last one that is there, WHY_PY that one's Python,
# and ENV_BAD how many are there and not as pinned. The same for the copies.
choose_env() {
  local n=1 why
  ENV_OK=0; ENV_WHY=""; ENV_BAD=0; WHY_PY=""
  while [ "$n" -le 99 ]; do
    if [ "$n" = 1 ]; then ENV="$DIR/env-$ENV_ID"; else ENV="$DIR/env-$ENV_ID-$n"; fi
    PY="$ENV/python/bin/python${PYTHON_VERSION%.*}"
    [ -e "$ENV" ] || [ -L "$ENV" ] || return 0
    why="$(env_problem)"
    [ -n "$why" ] || { ENV_OK=1; return 0; }
    ENV_WHY="$why"; WHY_PY="$PY"; ENV_BAD=$((ENV_BAD + 1)); n=$((n + 1))
  done
  refuse "$DIR holds 99 environments for these pins and none is as pinned: remove the ones no plist runs."
}
choose_app() {
  local n=1 why
  APP_OK=0; APP_WHY=""; APP_BAD=0; WHY_APP=""
  while [ "$n" -le 99 ]; do
    if [ "$n" = 1 ]; then APP="$DIR/app-$APP_ID"; else APP="$DIR/app-$APP_ID-$n"; fi
    [ -e "$APP" ] || [ -L "$APP" ] || return 0
    why="$(app_problem)"
    [ -n "$why" ] || { APP_OK=1; return 0; }
    APP_WHY="$why"; WHY_APP="$APP"; APP_BAD=$((APP_BAD + 1)); n=$((n + 1))
  done
  refuse "$DIR holds 99 copies of this serve.py and none is whole: remove the ones no plist runs."
}

# ── the weights ───────────────────────────────────────────────────────────────────────────────────────────────────
# serve.py's own list of files, asked of Hugging Face's cache, with the environment launchd gives the agent (a
# cache named in this shell's settings is not the agent's). Offline it answers from the cache alone, and writes
# nothing; its last line is the snapshot's directory.
SNAPSHOT='import importlib.util, sys
spec = importlib.util.spec_from_file_location("h2o_serve", sys.argv[1]); serve = importlib.util.module_from_spec(spec); spec.loader.exec_module(serve)
print(serve.snapshot())'
# The snapshot's directory when the cache holds the weights whole; nothing otherwise.
weights_cached() {
  local snap
  snap="$(env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin HF_HUB_OFFLINE=1 "$PY" -I -B -c "$SNAPSHOT" "$APP/h2o/serve.py" 2>/dev/null | tail -n 1)" || return 0
  [ -n "$snap" ] && [ -f "$snap/model.safetensors" ] && printf '%s\n' "$snap"
  return 0
}

# ── the plist ─────────────────────────────────────────────────────────────────────────────────────────────────────
# The template with its five placeholders filled, each value escaped for XML. Plain text replacement, no pattern: a
# path may hold anything but a line break.
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
rendered_plist() {
  F_LABEL="$(xml "$LABEL")" F_PYTHON="$(xml "$PY")" F_SERVE="$(xml "$APP/h2o/serve.py")" F_PORT="$PORT" F_LOG="$(xml "$LOG")" awk '
    BEGIN { v["__LABEL__"] = ENVIRON["F_LABEL"]; v["__PYTHON__"] = ENVIRON["F_PYTHON"]; v["__SERVE_PY__"] = ENVIRON["F_SERVE"]; v["__PORT__"] = ENVIRON["F_PORT"]; v["__LOG__"] = ENVIRON["F_LOG"] }
    # One pass over the line: the earliest placeholder is filled and the scan goes on after its value, so a value
    # that itself holds a placeholder (a directory named __PORT__) is written as it is.
    { s = $0; out = ""
      while (1) { at = 0; which = ""; for (k in v) { i = index(s, k); if (i > 0 && (at == 0 || i < at)) { at = i; which = k } }
        if (at == 0) break
        out = out substr(s, 1, at - 1) v[which]; s = substr(s, at + length(which)) }
      print out s }' "$TEMPLATE"
}

# ── the agent and the tier's answer ───────────────────────────────────────────────────────────────────────────────
# What launchd holds under the label, read from `launchctl print`: the plist it was loaded from, the program and
# whether serve.py's copy is among its arguments, its state, and how its program last ended, when it has ended
# since it was loaded (a code, or the signal that killed it). The file at $PLIST says what launchd would load next;
# this says what it runs now.
agent_read() {
  local out line
  A_LOADED=0; A_PATH=""; A_PROGRAM=""; A_STATE=""; A_EXIT=""; A_SERVE=0
  out="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null)" || return 0
  A_LOADED=1
  while IFS= read -r line; do
    case "$line" in
      "${TAB}path = "*) A_PATH="${line#"${TAB}path = "}" ;;
      "${TAB}program = "*) A_PROGRAM="${line#"${TAB}program = "}" ;;
      "${TAB}state = "*) A_STATE="${line#"${TAB}state = "}" ;;
      "${TAB}last exit code = "[0-9]*) A_EXIT="${line#"${TAB}last exit code = "}"; A_EXIT="code ${A_EXIT%%:*}" ;;
      "${TAB}last terminating signal = "*) A_EXIT="signal ${line#"${TAB}last terminating signal = "}" ;;
      "${TAB}${TAB}$APP/h2o/serve.py") A_SERVE=1 ;;
    esac
  done <<EOF
$out
EOF
}
loaded() { agent_read; [ "$A_LOADED" = 1 ]; }
# What is wrong with the agent; nothing when launchd runs this plist's program on this copy of serve.py.
agent_problem() {
  agent_read
  [ "$A_LOADED" = 1 ] || { echo "$LABEL is not loaded in $DOMAIN"; return 0; }
  [ "$A_PATH" = "$PLIST" ] || { echo "$LABEL is loaded from $A_PATH, not $PLIST"; return 0; }
  [ "$A_PROGRAM" = "$PY" ] && [ "$A_SERVE" = 1 ] || { echo "under $LABEL launchd runs ${A_PROGRAM:-a program it does not name}, not $PY on $APP/h2o/serve.py"; return 0; }
  [ "$A_STATE" = running ] || { echo "$LABEL is loaded and not running (state: ${A_STATE:-none}${A_EXIT:+, its program last ended with $A_EXIT})"; return 0; }
}
# -q and --noproxy: the tier is on this machine, whatever proxy or settings file the caller's curl has.
healthy() { [ "$(curl -q -s --noproxy '*' -m 3 "$URL/health" 2>/dev/null || true)" = ok ]; }
# What is wrong with the tier's /info; nothing when it names the pinned revision and weights. serve.py answers
# compact JSON, so each is looked for as written there: an answer in another form reads as not pinned, never as fine.
info_problem() {
  local info
  info="$(curl -q -s --noproxy '*' -m 5 "$URL/info" 2>/dev/null || true)"
  case "$info" in '') echo "$URL/info does not answer"; return 0 ;; esac
  case "$info" in *"\"revision\":\"$MODEL_REVISION\""*) ;; *) echo "$URL/info does not name the pinned revision $MODEL_REVISION"; return 0 ;; esac
  case "$info" in *"\"weights_sha256\":\"$WEIGHTS_SHA256\""*) ;; *) echo "$URL/info does not name the pinned weights $WEIGHTS_SHA256"; return 0 ;; esac
}

choose_env
choose_app

# ── --check ───────────────────────────────────────────────────────────────────────────────────────────────────────
if [ "$CHECK" = 1 ]; then
  bad=0
  row() { if [ -z "$2" ]; then ( printf '  %-12s ok       %s\n' "$1" "$3" ) || true; else ( printf '  %-12s DIFFERS  %s\n' "$1" "$2" ) || true; bad=1; fi; }
  say "what is installed, against what $HERE pins:"
  # A row that differs names the directory the problem is in, the last of this id that is there: $ENV and $APP
  # are then the names an install would make next.
  more=""; [ "$ENV_BAD" -le 1 ] || more=" ($((ENV_BAD - 1)) more of this id in $DIR not as pinned either)"
  if [ "$ENV_OK" = 1 ]; then p=""; else p="${ENV_WHY:-python|$ENV is not there}$more"; fi
  case "$p" in
    "packages|"*) row python "" "$PYTHON_VERSION at $WHY_PY"; row packages "${p#*|}" "" ;;
    '') row python "" "$PYTHON_VERSION at $PY"; row packages "" "$(pinned_packages | wc -l | tr -d ' '), names and versions as pinned" ;;
    *) row python "${p#*|}" ""; row packages "not read: the Python above" "" ;;
  esac
  more=""; [ "$APP_BAD" -le 1 ] || more=" ($((APP_BAD - 1)) more of this id in $DIR not this checkout's either)"
  if [ "$APP_OK" = 1 ]; then p=""; else p="${APP_WHY:-serve|$APP/h2o/serve.py is not there}$more"; fi
  case "$p" in
    "contract|"*) row serve.py "" "$WHY_APP/h2o/serve.py"; row contract.py "${p#*|}" "" ;;
    '') row serve.py "" "$APP/h2o/serve.py"; row contract.py "" "$APP/contract.py" ;;
    *) row serve.py "${p#*|}" ""; row contract.py "not read: serve.py above" "" ;;
  esac
  if [ "$ENV_OK" = 1 ] && [ "$APP_OK" = 1 ]; then
    snap="$(weights_cached)"
    if [ -n "$snap" ]; then row weights "" "$snap"; else row weights "the weights are not whole in Hugging Face's cache under $HOME/.cache/huggingface: the agent starts offline, so its next start would fail" ""; fi
  else row weights "not read: the Python and serve.py above" ""; fi
  if [ ! -f "$PLIST" ]; then row plist "$PLIST is not there" ""
  elif [ ! -r "$PLIST" ]; then row plist "$PLIST can't be read" ""
  elif [ "$(cat "$PLIST")" = "$(rendered_plist)" ]; then row plist "" "$PLIST"
  else row plist "$PLIST is not the template filled for this checkout's pins: $(rendered_plist | diff - "$PLIST" | grep -c '^[<>]' || true) line(s) differ" ""; fi
  row agent "$(agent_problem)" "$LABEL is loaded from this plist and running"
  if healthy; then row tier "$(info_problem)" "$URL answers, at the pinned revision and weights"; else row tier "$URL/health does not answer" ""; fi
  if [ "$bad" = 0 ]; then say "as pinned."; exit 0; fi
  say "not as pinned: jev/h2o/install.sh, with these options and no --check, makes it so."
  exit 1
fi

# ── install ───────────────────────────────────────────────────────────────────────────────────────────────────────
# The label is this plist's to replace, or nobody's. A second tier tried with another --dir, --port or --agents
# and the first tier's label would unload the first: launchd knows a job by its label alone.
agent_read
[ "$A_LOADED" = 0 ] || [ "$A_PATH" = "$PLIST" ] \
  || refuse "$LABEL is loaded from $A_PATH, and this install would replace it with $PLIST. For a second tier, name another --label; to move that one, name the --agents directory its plist is in."

# A job launchd holds from a plist that is gone could not be put back if the new tier failed.
[ "$A_LOADED" = 0 ] || [ -f "$PLIST" ] \
  || refuse "$LABEL is loaded from $PLIST, and that file is gone: were the new tier to fail, nothing could be put back. Put the plist back, or unload the agent (launchctl bootout $DOMAIN/$LABEL), and run this again."

# A plist that is a symbolic link is somebody's arrangement: replacing it would leave a file where the link was.
[ ! -L "$PLIST" ] || refuse "$PLIST is a symbolic link: this install replaces a file. Put the plist itself there, or name another --agents."

BUILDING=""   # a directory this run made and is filling, removed if the run stops before it is whole
LOCKED=0      # 1 while this run holds $DIR/install.lock
GAVE_UP=0     # 1 when the switch was given up with its reason said
STUCK=0       # 1 when launchd would not unload the job on the way back
SWITCHING=0   # 1 from the moment the plist is replaced until the new tier has answered as pinned
BACKUP=""     # the copy of the plist this run replaced
NEWPLIST=""
# A name no file has yet: the base and the time, and a count when the same second already made one. No copy an
# earlier run made is ever written over.
fresh() {
  local name n=1
  name="$1$(date -u +%Y%m%dT%H%M%SZ)"
  while [ -e "$name" ]; do n=$((n + 1)); name="$1$(date -u +%Y%m%dT%H%M%SZ)-$n"; done
  printf '%s\n' "$name"
}

# Unload the agent and wait until launchd no longer holds it: 20 s, or --wait when that is less (launchd gives a
# program 5 s to end before it kills it).
stop_agent() {
  local end=$((SECONDS + (WAIT < 20 ? WAIT : 20)))
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  while loaded; do [ "$SECONDS" -lt "$end" ] || return 1; sleep 1; done
}
# Load $PLIST. launchd can refuse a load that follows an unload at once, so it is asked three times, a second apart.
start_agent() {
  for _ in 1 2 3; do
    launchctl bootstrap "$DOMAIN" "$PLIST" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
# The tier answers /health within --wait seconds. It gives up at once when the agent's program has ended: launchd
# starts it again, and a program that stopped at its start stops again. EXITED says how it ended then.
EXITED=""
wait_healthy() {
  local end=$((SECONDS + WAIT))
  EXITED=""
  while ! healthy; do
    agent_read
    EXITED="$A_EXIT"
    [ -z "$EXITED" ] || return 1
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep 1
  done
}
# Put back what the run replaced, and start it. finish calls it, once, with signals held off: half of it done is
# the one state worse than either plist.
restore() {
  warn "putting back what this run replaced (it can take as long as an unload and a start; a signal does not stop it)."
  stop_agent || { STUCK=1; warn "$LABEL would not unload."; }
  if [ -z "$BACKUP" ]; then
    rm -f "$PLIST"
    warn "there was no plist before this run, so none is left, and this run started nothing that still runs."
    return 0
  fi
  cp -p "$BACKUP" "$PLIST" || { warn "the plist it replaced could NOT be put back: it is at $BACKUP."; return 0; }
  if [ "$STUCK" = 1 ]; then
    # What launchd still holds is the job it would not unload, whichever plist that was: its answer is read, and
    # the plist on disk is not what runs until it is loaded.
    if healthy; then warn "the plist it replaced is back at $PLIST, launchd still holds the job it would not unload, and $URL answers. To run the plist that is back: launchctl bootout $DOMAIN/$LABEL, then launchctl bootstrap $DOMAIN $PLIST."
    else warn "the plist it replaced is back at $PLIST, launchd still holds the job it would not unload, and $URL does NOT answer. To run the plist that is back: launchctl bootout $DOMAIN/$LABEL, then launchctl bootstrap $DOMAIN $PLIST."; fi
    return 0
  fi
  if ! start_agent; then warn "the plist it replaced is back at $PLIST, and launchd would NOT load it: launchctl bootstrap $DOMAIN $PLIST says why."; return 0; fi
  if wait_healthy; then warn "the plist it replaced is back at $PLIST and loaded, and $URL answers."
  else warn "the plist it replaced is back at $PLIST and loaded, and $URL does NOT answer: see $LOG."; fi
}
# The one way out. From its first line no signal is taken and no failing command ends it: what it has to undo is
# undone whole.
finish() {
  local code=$?
  trap - EXIT
  trap '' HUP INT TERM QUIT
  set +e
  [ -z "$NEWPLIST" ] || rm -f "$NEWPLIST"
  if [ -n "$BUILDING" ] && [ -d "$BUILDING" ]; then rm -rf "$BUILDING"; warn "removed the unfinished $BUILDING."; fi
  if [ "$SWITCHING" = 1 ]; then
    SWITCHING=0
    [ "$GAVE_UP" = 1 ] || warn "stopped before the new tier had answered."
    restore
    [ "$code" != 0 ] || code=1
  fi
  # The lock is removed only while it is still this run's.
  if [ "$LOCKED" = 1 ] && [ "$(readlink "$DIR/install.lock" 2>/dev/null)" = "$$" ]; then rm -f "$DIR/install.lock"; fi
  exit "$code"
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 131' QUIT
fail() { warn "$*"; exit 1; }

mkdir -p "$DIR"

# One install at a time in a directory: two would each take the other's unfinished build for a name nothing has.
# The lock is a symbolic link whose text is the run's pid, made in one step; one whose run is gone is taken over.
LOCK="$DIR/install.lock"
if ! { ln -s "$$" "$LOCK" 2>/dev/null && [ -L "$LOCK" ]; }; then
  other="$(readlink "$LOCK" 2>/dev/null || true)"
  # A pid is digits and more than 1: 0 would ask after this run's own process group, which is always there.
  case "$other" in ''|*[!0-9]*|0|1) other="" ;; esac
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
    fail "another install is running in $DIR (pid $other). If none is, remove $LOCK."
  fi
  rm -rf "$LOCK"
  ln -s "$$" "$LOCK" 2>/dev/null && [ -L "$LOCK" ] || fail "$LOCK could not be taken: another install took it first."
fi
LOCKED=1
# With the lock held no other run is making copies, so a `.new.` directory is one a killed run left.
for d in "$DIR"/app-*.new.*; do
  [ ! -d "$d" ] || [ -L "$d" ] || { rm -rf "$d"; say "removed $d, which a run that was killed left unfinished."; }
done

# 1. The environment: one that is as pinned is kept, else one is made whole under a name nothing has.
if [ "$ENV_OK" = 1 ]; then say "environment: $ENV is as pinned, kept."
else
  [ -z "$ENV_WHY" ] || say "environment: ${ENV_WHY#*|}. It is left as it is: a plist may still run it."
  say "environment: making $ENV (Python $PYTHON_VERSION and $(pinned_packages | wc -l | tr -d ' ') packages; about 1.2 GB, a minute or two)."
  mkdir "$ENV"
  BUILDING="$ENV"
  curl -fsSL --retry 2 --connect-timeout 30 --max-time 900 -o "$ENV/python.tar.gz" \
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
  [ -z "$p" ] || fail "the environment just made is not as pinned: ${p#*|}."
  BUILDING=""
  say "environment: made."
fi

# 2. serve.py and contract.py, copied where no checkout moves them: made beside their place, then named in one move.
if [ "$APP_OK" = 1 ]; then say "serve.py and contract.py: $APP holds this checkout's, kept."
else
  [ -z "$APP_WHY" ] || say "serve.py and contract.py: ${APP_WHY#*|}. It is left as it is: a plist may still run it."
  mkdir "$APP.new.$$"
  BUILDING="$APP.new.$$"
  mkdir "$BUILDING/h2o"
  cp "$SERVE_PY" "$BUILDING/h2o/serve.py"
  cp "$CONTRACT_PY" "$BUILDING/contract.py"
  mv "$BUILDING" "$APP"
  BUILDING=""
  p="$(app_problem)"
  [ -z "$p" ] || fail "the copies just made differ: ${p#*|}."
  say "serve.py and contract.py: copied to $APP."
fi

# 3. The weights. The agent starts offline, so they are fetched here.
if [ -n "$(weights_cached)" ]; then say "weights: cached."
else
  say "weights: fetching from huggingface.co into $HOME/.cache/huggingface (9.1 GB the first time)."
  env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin "$PY" -I -B -c "$SNAPSHOT" "$APP/h2o/serve.py" >/dev/null || fail "the weights could not be fetched."
  [ -n "$(weights_cached)" ] || fail "the weights were fetched and are still not whole in the cache."
  say "weights: fetched."
fi

# 4. The plist, and the switch. Nothing to do only when launchd runs this very plist's program and it answers as
# pinned: a plist file that matches says what would be loaded next, not what runs.
want="$(rendered_plist)"
if [ -f "$PLIST" ] && [ "$(cat "$PLIST")" = "$want" ] && [ -z "$(agent_problem)" ] && healthy && [ -z "$(info_problem)" ]; then
  say "agent: $PLIST is the template filled for these pins, launchd runs it, and $URL answers at the pinned revision and weights. Nothing to do."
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
  cmp -s "$PLIST" "$BACKUP" || { BACKUP=""; fail "the plist in place could not be copied to $DIR/backups: nothing was replaced."; }
  say "agent: the plist in place is copied to $BACKUP."
fi
SWITCHING=1
mv -f "$NEWPLIST" "$PLIST"
NEWPLIST=""
# Given up, with why: finish puts back what was replaced.
give_up() { GAVE_UP=1; warn "$*"; exit 1; }
! loaded || say "agent: unloading $LABEL. Nothing serves $URL from here until the new tier has loaded the model."
stop_agent || give_up "$LABEL would not unload."
healthy && give_up "with $LABEL unloaded, something still answers at $URL/health: another process holds the port."
start_agent || give_up "launchd would not load $PLIST (launchctl bootstrap $DOMAIN $PLIST says why)."
say "agent: loaded; waiting up to $WAIT s for $URL/health."
if ! wait_healthy; then
  [ -z "$EXITED" ] || give_up "the tier's program ended at its start, with $EXITED (see $LOG; launchd's code 78 means the program the plist names can't be run)."
  give_up "the tier did not answer within $WAIT s (see $LOG)."
fi
p="$(info_problem)"
[ -z "$p" ] || give_up "$p."
p="$(agent_problem)"
[ -z "$p" ] || give_up "$URL answers as pinned, but not from this agent: $p."
SWITCHING=0
say "done: $URL answers at revision $MODEL_REVISION, weights $WEIGHTS_SHA256."
for old in "$DIR"/env-* "$DIR"/app-*; do
  [ -e "$old" ] || continue
  case "$old" in "$ENV"|"$APP") ;; *) say "no longer used by this plist: $old (kept: a plist in $DIR/backups may still name it)." ;; esac
done

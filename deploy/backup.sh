#!/usr/bin/env bash
# A brain's nightly backup: a checked dump kept on this machine, and an encrypted copy off it (SMD-5685).
#
#   deploy/backup.sh [options] run       take a backup now: dump, check, keep, prune, encrypt, upload, report
#   deploy/backup.sh [options] status    say the newest good dump and off-machine copy, and whether either is stale
#   deploy/backup.sh [options] plist     print a macOS LaunchAgent that runs `run --if-due` nightly and at login
#
#   --env-file PATH     the stack's env file (default deploy/.env beside this script; a worktree has none, so name
#                       it). Its project's postgres container is the one dumped
#   --runtime NAME      docker or podman (default: docker when it is on PATH, else podman, as canary.sh). Name podman
#                       where docker's CLI is on PATH but podman runs the stack
#   --backups DIR       the backups directory (default $XDG_DATA_HOME/open-brain/backups, or under ~/.local/share).
#                       This job's files are DIR/nightly/<project>-nightly-<UTC time>.dump, DIR/nightly/<project>.status
#                       and its own dot-files there; nothing else in DIR/nightly or DIR is read, renamed or removed
#   --config PATH       the off-machine copy's settings (default $XDG_CONFIG_HOME/open-brain/backup.conf, or under
#                       ~/.config). Read line by line as KEY=value, never run. See "The settings file" below
#   --local-only        keep the dump on this machine alone, and don't count a missing off-machine copy as stale.
#                       For a brain whose operator copies the directory off the machine some other way
#   --if-due            run: take no dump when the newest good one is under 20 hours old, but upload it if its
#                       off-machine copy is still owed; check staleness either way
#   --stale-hours N     a dump or off-machine copy older than N hours is stale (default 48)
#   --reserve-mb N      run: refuse to dump unless the disk keeps N MiB free beyond twice the dump's expected size
#                       (default 2048)
#   --step-timeout S    run: each outside command (the runtime, pg_dump, pg_restore, psql, security, age, aws) is
#                       stopped after S seconds and the run fails (default 3600)
#   --at HH:MM          plist: the local time of the nightly run (default 03:30)
#
# What `run` does, in order. Each step's failure stops the run there, leaves every earlier good dump in place,
# records the reason in the status file, raises the warning (below) and exits 1.
#   1. Takes the project's lock, DIR/nightly/.<project>.lock, a symbolic link to the run's pid made in one step.
#      Where another run holds it, this one takes no backup but checks staleness all the same (step 7). A lock whose
#      process is gone, or held over 12 hours, is set aside by a rename only one run can win, and taken. Then it
#      removes the files a killed run of this project left: its own dot-files in DIR/nightly, by their exact forms.
#   2. Finds the project's one postgres container, running, and its database (POSTGRES_DB).
#   3. Refuses to start where the disk holding DIR has less free than twice the dump's expected size (the last good
#      dump's, else the database's) plus --reserve-mb: a dump never fills the disk the database lives on.
#   4. Counts thoughts and audit events, dumps the database with `pg_dump -Fc` into a new file of this run's own
#      (mode 0600, its directory 0700), and counts again. It checks the dump twice: `pg_restore --list` must read it
#      and list the thoughts table's data, and `pg_restore` must read it to its end. Only then is it renamed into
#      place. The two counts bracket what the dump holds: thought_audit only grows, so a restore holds between them.
#   5. Prunes this job's own dumps: it keeps the newest of each of the 7 most recent days that have one, of the 4 most
#      recent ISO weeks and of the 6 most recent months, and always the newest good dump. Only regular files named in
#      exactly the form above, in DIR/nightly, are ever removed: upgrade dumps, the canary's dumps and env copies stay.
#   6. Unless --local-only: encrypts the new dump to the settings' age recipient (the public key alone: this machine
#      can't decrypt it), uploads it to <PREFIX>/<project>/daily/ in the bucket, and checks the stored size. The month's
#      first upload also goes to <PREFIX>/<project>/monthly/. The upload key is read from the Keychain or a 0600 file
#      into a credentials file of this run's own, mode 0600 in a 0700 directory, removed at exit: it is never an
#      argument, never in the environment and never printed. The aws CLI runs with an environment of this script's
#      making alone (its PATH, a proxy where one is set, and its own settings), so no profile, config, role or
#      endpoint of the caller's reaches it. Nothing remote is deleted: the bucket's rules keep the copies
#      (deploy/README.md, "Backups").
#   7. Checks staleness: where the newest good dump, or (unless --local-only) the newest off-machine copy, is older
#      than --stale-hours, or none was ever made, it raises the warning and exits 1.
# A signal stops the command in hand at once and removes this run's own files and its lock (exit 130, 143, 129). A run
# killed outright leaves them, for the next run's step 1.
#
# The warning: a line on stderr beginning `backup: WARNING`, and where osascript is on PATH (macOS) a notification.
# A run that can't start (no env file, no runtime, a project compose can't read) warns too.
#
# The settings file (KEY=value, one a line; # starts a comment line; no quotes, no spaces around =):
#   BUCKET=name              the bucket (S3 API: AWS, Backblaze B2, Cloudflare R2 and the like)
#   ENDPOINT=https://…       the provider's S3 endpoint, where it is not AWS's own (plain http on loopback alone)
#   REGION=…                 the bucket's region (default us-east-1; R2 takes auto)
#   PREFIX=open-brain        the key prefix under which <project>/daily and <project>/monthly go
#   KEY_ID=…                 the upload key's id. It needs to list, read and write the bucket
#   SECRET_KEYCHAIN=service  the macOS Keychain item holding the key's secret: service this, account KEY_ID
#   SECRET_FILE=/path        or a file holding only the secret, mode 0600 (for a machine with no Keychain)
#   AGE_RECIPIENT=age1…      the age public key copies are encrypted to (age1… or age1pq1…); its private key is kept
#                            off this machine
#
# Exit status: 0 the backup is good and nothing is stale (for status: nothing is stale; --help). 1 a step failed or
# something is stale, said above. 2 a usage error, said, with nothing done.
set -euo pipefail
unset CDPATH
# Internal names a caller's environment must not seed (bash 3.2 reads an unset one as exit 0 inside a function).
unset LOCKED TMP_DUMP TMP_ENC WORK PG DB CHILD WATCH TIMED QVAL PROJECT LOCK

HERE="$(cd "$(dirname "$0")" && pwd)"
usage() {
  if [ "${1:-2}" = 0 ]; then sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'
  else sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//' >&2
  fi
  exit "${1:-2}"
}
# shellcheck source=deploy/lib.sh
. "$HERE/lib.sh"

ENV_FILE="$HERE/.env"
RUNTIME=""
BACKUPS=""
CONFIG=""
LOCAL_ONLY=0
IF_DUE=0
STALE_HOURS=48
RESERVE_MB=2048
STEP_TIMEOUT=3600
AT="03:30"
CMD=""
PROJECT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file|--runtime|--backups|--config|--stale-hours|--reserve-mb|--step-timeout|--at)
      if [ $# -lt 2 ] || [ -z "$2" ]; then echo "$1 needs a value." >&2; exit 2; fi
      case "$1" in
        --env-file) ENV_FILE="$2" ;;
        --runtime) RUNTIME="$2" ;;
        --backups) BACKUPS="$2" ;;
        --config) CONFIG="$2" ;;
        --stale-hours) STALE_HOURS="$2" ;;
        --reserve-mb) RESERVE_MB="$2" ;;
        --step-timeout) STEP_TIMEOUT="$2" ;;
        --at) AT="$2" ;;
      esac
      shift 2 ;;
    --local-only) LOCAL_ONLY=1; shift ;;
    --if-due) IF_DUE=1; shift ;;
    -h|--help) usage 0 ;;
    run|status|plist)
      [ -z "$CMD" ] || { echo "one command at a time: $CMD, then $1." >&2; exit 2; }
      CMD="$1"; shift ;;
    *) echo "no such option or command: $1 (--help lists them)." >&2; exit 2 ;;
  esac
done
# A whole number with no leading zero (arithmetic reads 08 as a bad octal, and evaluates any other text).
num() { case "$1" in ""|*[!0-9]*|0?*) return 1 ;; esac; }
[ -n "$CMD" ] || { echo "name a command: run, status or plist (--help says what each does)." >&2; exit 2; }
if ! num "$STALE_HOURS" || [ "$STALE_HOURS" = 0 ]; then echo "--stale-hours takes a whole number of hours above 0, not $STALE_HOURS." >&2; exit 2; fi
num "$RESERVE_MB" || { echo "--reserve-mb takes a whole number of MiB, not $RESERVE_MB." >&2; exit 2; }
if ! num "$STEP_TIMEOUT" || [ "$STEP_TIMEOUT" = 0 ]; then echo "--step-timeout takes a whole number of seconds above 0, not $STEP_TIMEOUT." >&2; exit 2; fi
[[ "$AT" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || { echo "--at takes a 24-hour HH:MM, not $AT." >&2; exit 2; }
[ "$IF_DUE" = 0 ] || [ "$CMD" = run ] || { echo "--if-due is run's alone." >&2; exit 2; }

say() { printf 'backup: %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() {
  printf 'backup: WARNING %s\n' "$1" >&2
  # The text goes to AppleScript as an argument, never spliced into the script.
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title (item 2 of argv)' -e 'end run' \
      "$1" "Brain backup${PROJECT:+ ($PROJECT)}" >/dev/null 2>&1 || true
  fi
}
# A run that can't start warns as a failed one does: under a scheduler nobody reads its exit status. The other
# commands are run by hand, and say it as a usage error.
cannot() {
  if [ "$CMD" = run ]; then warn "the backup could not start: $1"; exit 1; fi
  echo "$1." >&2; exit 2
}

if [ ! -f "$ENV_FILE" ] || [ ! -r "$ENV_FILE" ]; then cannot "the env file $ENV_FILE is not a readable file: name the stack's with --env-file"; fi
if [ -z "$BACKUPS" ]; then
  if [ -n "${XDG_DATA_HOME:-}" ]; then BACKUPS="$XDG_DATA_HOME/open-brain/backups"
  elif [ -n "${HOME:-}" ]; then BACKUPS="$HOME/.local/share/open-brain/backups"
  else cannot "neither XDG_DATA_HOME nor HOME is set: name the backups directory with --backups"
  fi
fi
if [ -z "$CONFIG" ]; then
  if [ -n "${XDG_CONFIG_HOME:-}" ]; then CONFIG="$XDG_CONFIG_HOME/open-brain/backup.conf"
  elif [ -n "${HOME:-}" ]; then CONFIG="$HOME/.config/open-brain/backup.conf"
  fi
fi
# lib.sh's pick_runtime says its refusals and exits 2 itself: the same tests first, so a run warns of them.
if [ -n "$RUNTIME" ]; then command -v "$RUNTIME" >/dev/null 2>&1 || cannot "--runtime $RUNTIME is not on PATH"
elif ! command -v docker >/dev/null 2>&1 && ! command -v podman >/dev/null 2>&1; then cannot "neither docker nor podman is on PATH"
fi
pick_runtime
PROJECT="$(read_project "$ENV_FILE")" || cannot "no compose could read $ENV_FILE; $(config_quiet "$ENV_FILE") shows why"
if ! is_project_name "$PROJECT"; then p="$PROJECT"; PROJECT=""; cannot "$ENV_FILE names the project '$p', which is no compose project name"; fi
unset COMPOSE_PROJECT_NAME
DIR="$BACKUPS/nightly"
STATUS="$DIR/$PROJECT.status"
NAME_RE="^${PROJECT}-nightly-[0-9]{8}T[0-9]{6}Z\\.dump\$"
LOCK="$DIR/.$PROJECT.lock"
LOCKED=0

# The status file: KEY=value lines, read with sed and never run. Only this job writes it, whole, by rename, holding
# the project's lock.
status_get() { [ -f "$STATUS" ] || return 0; sed -n "s/^$1=//p" "$STATUS" | tail -n 1; }
status_put() {  # status_put KEY=value… : the file with those keys replaced
  local tmp k line keep
  tmp="$DIR/.$PROJECT.status.$$.tmp"
  rm -f "$tmp"
  : > "$tmp"
  if [ -f "$STATUS" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      keep=1
      for k in "$@"; do [ "${line%%=*}" != "${k%%=*}" ] || keep=0; done
      [ "$keep" = 0 ] || printf '%s\n' "$line" >> "$tmp"
    done < "$STATUS"
  fi
  for k in "$@"; do printf '%s\n' "$k" >> "$tmp"; done
  mv -f "$tmp" "$STATUS"
}

age_of() {  # age_of EPOCH: whole hours since, or nothing for no time
  num "$1" || return 0
  echo $(( ($(date -u +%s) - $1) / 3600 ))
}

# What is stale, in words, or nothing. A time in the status file that is no number counts as none.
stale_words() {
  local now limit at words=""
  now="$(date -u +%s)"; limit=$((STALE_HOURS * 3600))
  at="$(status_get dump_at)"
  if ! num "$at" || [ ! -f "$DIR/$(status_get dump)" ]; then words="no good dump of $PROJECT is on this machine"
  elif [ $((now - at)) -gt "$limit" ]; then words="the newest good dump of $PROJECT is $(age_of "$at") hours old"
  fi
  if [ "$LOCAL_ONLY" = 0 ]; then
    at="$(status_get upload_at)"
    if ! num "$at"; then words="${words:+$words; }no off-machine copy of $PROJECT was ever made"
    elif [ $((now - at)) -gt "$limit" ]; then words="${words:+$words; }the newest off-machine copy of $PROJECT is $(age_of "$at") hours old"
    fi
  fi
  printf '%s' "$words"
}

# ── status ────────────────────────────────────────────────────────────────────────────────────────────────────────
if [ "$CMD" = status ]; then
  if [ ! -f "$STATUS" ]; then echo "no backup of $PROJECT has run: $STATUS is not there."
  else
    d="$(status_get dump)"
    echo "newest good dump: ${d:-none}${d:+, $(age_of "$(status_get dump_at)") hours old, $(status_get dump_bytes) bytes, thoughts $(status_get thoughts), audit events $(status_get audit)}"
    [ -z "$d" ] || [ -f "$DIR/$d" ] || echo "  but $DIR/$d is not there"
    u="$(status_get upload)"
    echo "newest off-machine copy: ${u:-none}${u:+, $(age_of "$(status_get upload_at)") hours old, $(status_get upload_bytes) bytes}"
    echo "last run: $(status_get last_run) ($(age_of "$(status_get last_run_at)") hours ago)"
  fi
  w="$(stale_words)"
  if [ -n "$w" ]; then echo "stale: $w (over $STALE_HOURS hours counts as stale)." >&2; exit 1; fi
  echo "nothing is stale (over $STALE_HOURS hours counts as stale)."
  exit 0
fi

# ── plist ─────────────────────────────────────────────────────────────────────────────────────────────────────────
if [ "$CMD" = plist ]; then
  xml() { local s="$1"; s="${s//&/&amp;}"; s="${s//</&lt;}"; s="${s//>/&gt;}"; printf '%s' "$s"; }
  # launchd starts a job in /: every path it is handed is made absolute here.
  abspath() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$PWD" "$1" ;; esac; }
  # An agent that can't find the project's postgres fails every night: refuse to print one.
  ids="$("$RUNTIME" ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=postgres" --filter "label=com.docker.compose.oneoff=False" 2>/dev/null)" || ids=""
  [ -n "$ids" ] || { echo "$RUNTIME finds no running postgres of the project $PROJECT (from $ENV_FILE): an agent made so would fail every night. Check --runtime and --env-file." >&2; exit 2; }
  label="org.openbrain.backup.$PROJECT"
  path="/usr/bin:/bin:/usr/sbin:/sbin"
  for t in "$RUNTIME" aws age osascript; do
    p="$(command -v "$t" 2>/dev/null)" || continue
    p="$(dirname "$p")"
    case ":$path:" in *":$p:"*) ;; *) path="$p:$path" ;; esac
  done
  args=(/bin/bash "$HERE/backup.sh" --env-file "$(abspath "$ENV_FILE")" --runtime "$RUNTIME" --backups "$(abspath "$BACKUPS")")
  [ -z "$CONFIG" ] || args+=(--config "$(abspath "$CONFIG")")
  [ "$LOCAL_ONLY" = 0 ] || args+=(--local-only)
  [ "$STALE_HOURS" = 48 ] || args+=(--stale-hours "$STALE_HOURS")
  [ "$RESERVE_MB" = 2048 ] || args+=(--reserve-mb "$RESERVE_MB")
  [ "$STEP_TIMEOUT" = 3600 ] || args+=(--step-timeout "$STEP_TIMEOUT")
  args+=(--if-due run)
  log="${HOME:-/tmp}/Library/Logs/open-brain-backup-$PROJECT.log"
  echo '<?xml version="1.0" encoding="UTF-8"?>'
  echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
  echo '<plist version="1.0">'
  echo '<dict>'
  echo "  <key>Label</key><string>$(xml "$label")</string>"
  echo '  <key>ProgramArguments</key>'
  echo '  <array>'
  for a in "${args[@]}"; do echo "    <string>$(xml "$a")</string>"; done
  echo '  </array>'
  echo '  <key>EnvironmentVariables</key>'
  echo "  <dict><key>PATH</key><string>$(xml "$path")</string></dict>"
  echo '  <key>StartCalendarInterval</key>'
  echo "  <dict><key>Hour</key><integer>$((10#${AT%%:*}))</integer><key>Minute</key><integer>$((10#${AT##*:}))</integer></dict>"
  echo '  <key>RunAtLoad</key><true/>'
  echo "  <key>StandardOutPath</key><string>$(xml "$log")</string>"
  echo "  <key>StandardErrorPath</key><string>$(xml "$log")</string>"
  echo '</dict>'
  echo '</plist>'
  exit 0
fi

# ── run ───────────────────────────────────────────────────────────────────────────────────────────────────────────
TMP_DUMP=""
TMP_ENC=""
WORK=""
CHILD=""
WATCH=""
TIMED=0
QVAL=""
cleanup() {
  [ -z "$CHILD" ] || kill -TERM "$CHILD" 2>/dev/null || true
  [ -z "$WATCH" ] || kill -TERM "$WATCH" 2>/dev/null || true
  [ -z "$TMP_DUMP" ] || rm -f "$TMP_DUMP"
  [ -z "$TMP_ENC" ] || rm -f "$TMP_ENC"
  [ -z "$WORK" ] || rm -rf "$WORK"
  if [ "$LOCKED" = 1 ] && [ "$(readlink "$LOCK" 2>/dev/null || true)" = "$$" ]; then rm -f "$LOCK"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

fail() {
  local w
  # The status file is written only under the lock, and never through a directory refused as a link.
  if [ "$LOCKED" = 1 ] && [ ! -L "$DIR" ]; then status_put "last_run=failed: $1" "last_run_at=$(date -u +%s)" 2>/dev/null || true; fi
  w="$(stale_words 2>/dev/null || true)"
  warn "the backup failed: $1${w:+ ($w)}"
  exit 1
}

# run_bg CMD…: CMD in the background, so a signal to this script is handled at once (bash runs a trap only between
# commands, and waits out a foreground one), held to --step-timeout by a watchdog. Its status, or the signal's; TIMED
# says whether the limit stopped it. Its standard input is the caller's (`<&0`: an asynchronous command's would be
# /dev/null). CMD is an outside command, never a function: a function would run in a subshell the watchdog's signal
# stops without its children.
run_bg() {
  local rc=0 t0="$SECONDS"
  TIMED=0
  "$@" <&0 &
  CHILD=$!
  # The watchdog looks once a second and ends by itself once CMD has, so no sleep of its outlives the command.
  ( n=0; while [ "$n" -lt "$STEP_TIMEOUT" ]; do sleep 1; kill -0 "$CHILD" 2>/dev/null || exit 0; n=$((n + 1)); done
    kill -TERM "$CHILD" 2>/dev/null ) </dev/null >/dev/null 2>&1 &
  WATCH=$!
  wait "$CHILD" || rc=$?
  kill -TERM "$WATCH" 2>/dev/null || true
  wait "$WATCH" 2>/dev/null || true
  CHILD=""; WATCH=""
  if [ "$rc" != 0 ] && [ $((SECONDS - t0)) -ge "$STEP_TIMEOUT" ]; then TIMED=1; fi
  return "$rc"
}
why() { if [ "$TIMED" = 1 ]; then printf 'it ran past --step-timeout, %s s, and was stopped' "$STEP_TIMEOUT"; else printf 'its reason above'; fi; }

umask 077
mkdir -p "$DIR" || fail "the directory $DIR could not be made"
if [ ! -d "$DIR" ] || [ -L "$DIR" ]; then fail "$DIR is not a directory"; fi
chmod 700 "$DIR" || fail "$DIR could not be made private (mode 0700)"

# 1. The lock: a symbolic link naming this run's pid, made in one step (ln -s fails where the name is taken).
held() {
  local w
  say "another run${1:+ (pid $1)} holds $LOCK: no backup taken by this one."
  w="$(stale_words)"
  if [ -n "$w" ]; then warn "$w (another run${1:+, pid $1,} holds the lock: if it is stuck, stop it)"; exit 1; fi
  exit 0
}
if ! ln -s "$$" "$LOCK" 2>/dev/null; then
  other="$(readlink "$LOCK" 2>/dev/null || true)"
  num "$other" || other=""
  old="$(find "$LOCK" -maxdepth 0 -mmin +720 2>/dev/null || true)"
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null && [ -z "$old" ]; then held "$other"; fi
  # Gone, or over 12 hours: set the lock aside under a name of this run's own. One run wins that rename; the rest
  # find the name gone, or taken again by the winner, and are held.
  mv "$LOCK" "$LOCK.gone.$$" 2>/dev/null || held ""
  rm -f "$LOCK.gone.$$"
  ln -s "$$" "$LOCK" 2>/dev/null || held ""
  if [ -n "$old" ]; then say "took over a lock held over 12 hours${other:+ by pid $other}"; else say "took over a lock whose run${other:+ (pid $other)} is gone"; fi
fi
LOCKED=1

# What a killed run of this project left: its own dot-files, matched by their exact forms.
re_tmp="^\\.${PROJECT}-nightly-[0-9]{8}T[0-9]{6}Z\\.dump(\\.age)?\\.[A-Za-z0-9]{6}\$"
re_status="^\\.${PROJECT}\\.status\\.[0-9]+\\.tmp\$"
re_work="^\\.${PROJECT}\\.work\\.[A-Za-z0-9]{6}\$"
for f in "$DIR"/.[!.]*; do
  n="${f##*/}"
  if [ -L "$f" ]; then continue; fi
  if { [[ "$n" =~ $re_tmp ]] || [[ "$n" =~ $re_status ]]; } && [ -f "$f" ]; then rm -f -- "$f"; say "removed $n, left by a run that was killed"
  elif [[ "$n" =~ $re_work ]] && [ -d "$f" ]; then rm -rf -- "$f"; say "removed $n, left by a run that was killed"
  fi
done

# This run's own directory: the commands' answers, the secret and the credentials file.
WORK="$(mktemp -d "$DIR/.$PROJECT.work.XXXXXX")" || { WORK=""; fail "a private directory of this run's own could not be made in $DIR"; }

# 6. The encrypted copy off the machine, of the dump named.
offsite() {
  local name="$1" month have got enc_bytes daily secret perm acl v
  conf() { sed -n "s/^$1=//p" "$CONFIG" | tail -n 1 | tr -d '\r' | sed 's/[[:space:]]*$//'; }
  if [ -z "$CONFIG" ] || [ ! -f "$CONFIG" ]; then
    fail "no off-machine copy is set up: the settings file ${CONFIG:-(none: HOME is unset)} is not there (deploy/README.md, \"Backups\"), or run with --local-only"
  fi
  BUCKET="$(conf BUCKET)"; ENDPOINT="$(conf ENDPOINT)"; REGION="$(conf REGION)"; PREFIX="$(conf PREFIX)"
  KEY_ID="$(conf KEY_ID)"; SECRET_KEYCHAIN="$(conf SECRET_KEYCHAIN)"; SECRET_FILE="$(conf SECRET_FILE)"; RECIPIENT="$(conf AGE_RECIPIENT)"
  REGION="${REGION:-us-east-1}"; PREFIX="${PREFIX:-open-brain}"
  [[ "$BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || fail "the settings' BUCKET is missing or no bucket name"
  [ -z "$ENDPOINT" ] || [[ "$ENDPOINT" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/?$ ]] || [[ "$ENDPOINT" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?/?$ ]] \
    || fail "the settings' ENDPOINT must be an https:// host (or http:// on 127.0.0.1 or localhost)"
  [[ "$REGION" =~ ^[a-z0-9-]+$ ]] || fail "the settings' REGION is no region name"
  if [[ ! "$PREFIX" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] || [[ "$PREFIX" =~ (^|/)\.\.?(/|$) ]]; then
    fail "the settings' PREFIX must be path segments of letters, digits, dot, dash and underscore, none of them . or .."
  fi
  [[ "$KEY_ID" =~ ^[A-Za-z0-9]{8,128}$ ]] || fail "the settings' KEY_ID is missing or no key id"
  # An X25519 recipient is 62 characters; a post-quantum one (age-keygen's default from age 1.4) is longer.
  if [[ ! "$RECIPIENT" =~ ^age1[02-9ac-hj-np-z]{58}$ ]] && { [[ ! "$RECIPIENT" =~ ^age1pq1[02-9ac-hj-np-z]+$ ]] || [ "${#RECIPIENT}" -lt 100 ] || [ "${#RECIPIENT}" -gt 4000 ]; }; then
    fail "the settings' AGE_RECIPIENT is missing or no age public key (age1… or age1pq1…)"
  fi
  command -v age >/dev/null 2>&1 || fail "age is not on PATH (brew install age)"
  command -v aws >/dev/null 2>&1 || fail "the aws CLI is not on PATH"

  # The secret, from the Keychain or a private file, into this run's own credentials file. A builtin writes it.
  secret=""
  if [ -n "$SECRET_KEYCHAIN" ]; then
    [ -z "$SECRET_FILE" ] || fail "the settings name both SECRET_KEYCHAIN and SECRET_FILE: keep one"
    [[ "$SECRET_KEYCHAIN" =~ ^[A-Za-z0-9._-]+$ ]] || fail "the settings' SECRET_KEYCHAIN is no service name"
    run_bg security find-generic-password -s "$SECRET_KEYCHAIN" -a "$KEY_ID" -w > "$WORK/secret" 2>/dev/null \
      || { rm -f "$WORK/secret"; fail "the Keychain holds no item with service $SECRET_KEYCHAIN and account $KEY_ID, or would not hand it over ($(why))"; }
    IFS= read -r secret < "$WORK/secret" || [ -n "$secret" ] || true
    rm -f "$WORK/secret"
  elif [ -n "$SECRET_FILE" ]; then
    if [ ! -f "$SECRET_FILE" ] || [ -L "$SECRET_FILE" ]; then fail "the settings' SECRET_FILE, $SECRET_FILE, is not a file"; fi
    # Owner-only mode bits, and no access list: `+` (an ACL, as ls shows it beside them), and on macOS any entry
    # `ls -le` lists. `@` (extended attributes) and `.` (an SELinux context) grant nothing.
    # shellcheck disable=SC2012 # one named file's mode bits, read the same on macOS and Linux
    perm="$(ls -ln "$SECRET_FILE" | awk '{ print $1 }')"
    case "$perm" in -rw-------|-rw-------@|-rw-------.|-r--------|-r--------@|-r--------.) ;; *) fail "$SECRET_FILE can be read by others, or carries an access list (chmod 600 it, and remove any ACL)" ;; esac
    # shellcheck disable=SC2012 # macOS's ls -le lists a file's access list, one line an entry, after its own
    acl="$(ls -led "$SECRET_FILE" 2>/dev/null | wc -l | tr -d ' ')" || acl=0
    [ "${acl:-0}" -le 1 ] || fail "$SECRET_FILE carries an access list (chmod -N it)"
    IFS= read -r secret < "$SECRET_FILE" || [ -n "$secret" ] || fail "$SECRET_FILE holds no secret"
  else fail "the settings name neither SECRET_KEYCHAIN nor SECRET_FILE"
  fi
  [ -n "$secret" ] || fail "the upload key's secret is empty"
  case "$secret" in *[[:space:]]*) fail "the upload key's secret holds white space" ;; esac
  printf '[ob1-backup]\naws_access_key_id = %s\naws_secret_access_key = %s\n' "$KEY_ID" "$secret" > "$WORK/credentials"
  secret=""
  # The CLI's whole environment: this script's PATH, a proxy where the caller set one, and the settings below. No
  # AWS_* of the caller's (a role, a web identity, an endpoint, a profile) reaches it, and HOME is this run's own
  # directory, so no ~/.aws is read.
  AWS_ENV=(PATH="$PATH" HOME="$WORK" LANG=C AWS_PROFILE=ob1-backup AWS_SHARED_CREDENTIALS_FILE="$WORK/credentials"
    AWS_CONFIG_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true AWS_PAGER=
    AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required)
  for v in HTTPS_PROXY https_proxy HTTP_PROXY http_proxy NO_PROXY no_proxy; do
    if [ -n "${!v:-}" ]; then AWS_ENV+=("$v=${!v}"); fi
  done
  s3() { run_bg env -i "${AWS_ENV[@]}" aws --profile ob1-backup ${ENDPOINT:+--endpoint-url "$ENDPOINT"} --region "$REGION" "$@"; }

  TMP_ENC="$(mktemp "$DIR/.$name.age.XXXXXX")" || { TMP_ENC=""; fail "a file of this run's own could not be made in $DIR for the encrypted copy"; }
  run_bg age --encrypt -r "$RECIPIENT" -o "$TMP_ENC" "$DIR/$name" || fail "age could not encrypt the dump ($(why))"
  [ "$(head -c 21 "$TMP_ENC")" = "age-encryption.org/v1" ] || fail "age wrote no age file"
  enc_bytes="$(wc -c < "$TMP_ENC" | tr -d ' ')"
  put() {  # put KEY: upload the encrypted copy as KEY and check the size stored
    s3 s3 cp --only-show-errors --no-progress "$TMP_ENC" "s3://$BUCKET/$1" || fail "the upload to s3://$BUCKET/$1 failed ($(why))"
    s3 s3api head-object --bucket "$BUCKET" --key "$1" --query ContentLength --output text > "$WORK/out" \
      || fail "s3://$BUCKET/$1 could not be read back after its upload ($(why))"
    got="$(tr -d '[:space:]' < "$WORK/out")"
    [ "$got" = "$enc_bytes" ] || fail "s3://$BUCKET/$1 holds ${got:-nothing it would say} bytes where $enc_bytes were sent"
  }
  daily="$PREFIX/$PROJECT/daily/$name.age"
  put "$daily"
  status_put "upload=s3://$BUCKET/$daily" "upload_at=$(date -u +%s)" "upload_bytes=$enc_bytes"
  say "uploaded s3://$BUCKET/$daily ($enc_bytes bytes)"
  month="${name#"$PROJECT"-nightly-}"; month="${month:0:6}"
  s3 s3api list-objects-v2 --bucket "$BUCKET" --prefix "$PREFIX/$PROJECT/monthly/$PROJECT-nightly-$month" --max-items 1 --query 'Contents[].Key' --output text > "$WORK/out" \
    || fail "the monthly copies under s3://$BUCKET/$PREFIX/$PROJECT/monthly/ could not be listed ($(why))"
  have="$(tr -d '[:space:]' < "$WORK/out")"
  if [ -z "$have" ] || [ "$have" = None ]; then
    put "$PREFIX/$PROJECT/monthly/$name.age"
    say "uploaded s3://$BUCKET/$PREFIX/$PROJECT/monthly/$name.age, the month's first"
  fi
  rm -f "$TMP_ENC"; TMP_ENC=""
}
# An off-machine copy owed: the newest good dump's daily copy is not the newest recorded upload.
owed() {
  [ "$LOCAL_ONLY" = 0 ] || return 1
  case "$(status_get upload)" in */daily/"$(status_get dump)".age) return 1 ;; esac
  return 0
}

if [ "$IF_DUE" = 1 ]; then
  at="$(status_get dump_at)"
  if num "$at" && [ -f "$DIR/$(status_get dump)" ] && [ $(( $(date -u +%s) - at )) -lt $((20 * 3600)) ]; then
    say "the newest good dump, $(status_get dump), is under 20 hours old: no dump taken."
    if owed; then
      say "its off-machine copy is owed: uploading it"
      offsite "$(status_get dump)"
    fi
    status_put "last_run=ok" "last_run_at=$(date -u +%s)"
    w="$(stale_words)"
    if [ -n "$w" ]; then warn "$w"; exit 1; fi
    exit 0
  fi
fi

# 2. The project's postgres and its database. Each answer goes through a file: a command in $(…) would keep a
# signal's trap waiting until it ended.
run_bg "$RUNTIME" ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=postgres" --filter "label=com.docker.compose.oneoff=False" > "$WORK/out" \
  || fail "$RUNTIME does not answer ($(why))"
ids="$(cat "$WORK/out")"
[ -n "$ids" ] || fail "$PROJECT has no running postgres container"
[ "$(printf '%s\n' "$ids" | wc -l | tr -d ' ')" = 1 ] || fail "$PROJECT has more than one running postgres container"
PG="$ids"
run_bg "$RUNTIME" exec "$PG" printenv POSTGRES_DB > "$WORK/out" 2>/dev/null || fail "$PROJECT's postgres does not answer ($(why))"
DB="$(cat "$WORK/out")"
[[ "$DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "$PROJECT's postgres names no usable database (POSTGRES_DB)"
qval() {  # qval SQL: QVAL is psql's one answer, or nothing
  QVAL=""
  run_bg "$RUNTIME" exec "$PG" psql -U postgres -d "$DB" -X -tAc "$1" > "$WORK/q" 2>/dev/null || return 0
  IFS= read -r QVAL < "$WORK/q" || true
}
count() { qval "SELECT count(*) FROM $1"; if num "$QVAL" || [ "$QVAL" = 0 ]; then COUNT="$QVAL"; else COUNT=unread; fi; }

# 3. Room on the disk: twice the expected dump (it and its encrypted copy stand at once), plus the reserve.
expect="$(status_get dump_bytes)"
if ! num "$expect"; then qval 'SELECT pg_database_size(current_database())'; expect="$QVAL"; fi
num "$expect" || fail "neither the last dump's size nor the database's could be read, so the room needed is unknown"
# The available column is the one before the capacity's `NN%`: a device name can hold a space.
free_kb="$(df -Pk "$DIR" | awk 'NR == 2 { for (i = NF; i > 1; i--) if ($i ~ /%$/) { print $(i - 1); exit } }')"
num "$free_kb" || [ "$free_kb" = 0 ] || fail "the free space on $DIR's disk could not be read"
need_kb=$(( (2 * expect) / 1024 + RESERVE_MB * 1024 ))
[ "$free_kb" -ge "$need_kb" ] || fail "the disk holding $DIR has $((free_kb / 1024)) MiB free and a dump needs $((need_kb / 1024)) MiB (twice $((expect / 1048576)) MiB, plus a reserve of $RESERVE_MB MiB): nothing was dumped"

# 4. The dump, into a file of this run's own, checked, then renamed into place.
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="$PROJECT-nightly-$stamp.dump"
[ ! -e "$DIR/$NAME" ] || fail "$DIR/$NAME is there already"
count thoughts; thoughts_before="$COUNT"
count thought_audit; audit_before="$COUNT"
TMP_DUMP="$(mktemp "$DIR/.$NAME.XXXXXX")" || { TMP_DUMP=""; fail "a file of this run's own could not be made in $DIR"; }
say "dumping $PROJECT's database $DB"
run_bg "$RUNTIME" exec "$PG" pg_dump -U postgres -Fc "$DB" >> "$TMP_DUMP" || fail "pg_dump failed ($(why)); the partial file was removed"
[ -s "$TMP_DUMP" ] || fail "pg_dump wrote nothing; the empty file was removed"
# --list stops reading once it has the table of contents. The rest is drained in the container, so the runtime never
# meets a closed pipe (podman then logs "connection reset by peer"), and pg_restore's own status is returned.
# shellcheck disable=SC2016 # the container's shell expands $?, not this one
run_bg "$RUNTIME" exec -i "$PG" sh -c 'pg_restore --list; s=$?; cat > /dev/null; exit "$s"' < "$TMP_DUMP" > "$WORK/listing" 2>/dev/null \
  || fail "pg_restore could not read the dump ($(why)); it was removed"
grep -qE '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA public thoughts ' "$WORK/listing" || fail "the dump lists no data for the thoughts table; it was removed"
# --list reads the table of contents alone, which comes first: a dump cut short after it would pass. A whole read.
run_bg "$RUNTIME" exec -i "$PG" pg_restore -f /dev/null < "$TMP_DUMP" 2>/dev/null || fail "pg_restore could not read the dump to its end ($(why)); it was removed"
count thoughts; thoughts_after="$COUNT"
count thought_audit; audit_after="$COUNT"
mv "$TMP_DUMP" "$DIR/$NAME" || fail "the dump could not be renamed into place"
TMP_DUMP=""
bytes="$(wc -c < "$DIR/$NAME" | tr -d ' ')"
status_put "dump=$NAME" "dump_at=$(date -u +%s)" "dump_bytes=$bytes" \
  "thoughts=$thoughts_before:$thoughts_after" "audit=$audit_before:$audit_after"
say "dump $DIR/$NAME ($bytes bytes; thoughts $thoughts_before then $thoughts_after, audit events $audit_before then $audit_after)"

# 5. Retention, over this job's own names alone. The date goes to a GNU date with dashes, which BusyBox's also reads.
if date -u -d 2026-01-01 +%G >/dev/null 2>&1; then isoweek() { date -u -d "${1:0:4}-${1:4:2}-${1:6:2}" +%G-%V; }
else isoweek() { date -u -j -f %Y%m%d "$1" +%G-%V; }
fi
names=()
for f in "$DIR/$PROJECT"-nightly-*.dump; do
  if [ ! -f "$f" ] || [ -L "$f" ]; then continue; fi
  n="${f##*/}"
  [[ "$n" =~ $NAME_RE ]] || continue
  names+=("$n")
done
days="|"; weeks="|"; months="|"; nd=0; nw=0; nm=0; pruned=0
i=${#names[@]}
while [ "$i" -gt 0 ]; do
  i=$((i - 1))
  n="${names[$i]}"
  d="${n#"$PROJECT"-nightly-}"; d="${d:0:8}"
  w="$(isoweek "$d" 2>/dev/null)" || w=""
  m="${d:0:6}"
  keep=0
  [ "$n" != "$NAME" ] || keep=1
  case "$days" in *"|$d|"*) ;; *) if [ "$nd" -lt 7 ]; then keep=1; nd=$((nd + 1)); days="$days$d|"; fi ;; esac
  if [ -n "$w" ]; then case "$weeks" in *"|$w|"*) ;; *) if [ "$nw" -lt 4 ]; then keep=1; nw=$((nw + 1)); weeks="$weeks$w|"; fi ;; esac
  else keep=1  # a date this machine's date can't read is kept, never guessed at
  fi
  case "$months" in *"|$m|"*) ;; *) if [ "$nm" -lt 6 ]; then keep=1; nm=$((nm + 1)); months="$months$m|"; fi ;; esac
  if [ "$keep" = 0 ]; then rm -f -- "${DIR:?}/$n" && pruned=$((pruned + 1)) && say "pruned $n"; fi
done
say "kept $((${#names[@]} - pruned)) of ${#names[@]} dump(s)"

if [ "$LOCAL_ONLY" = 1 ]; then say "--local-only: no off-machine copy"; else offsite "$NAME"; fi

# 7. The run went well; what is stale is said all the same.
status_put "last_run=ok" "last_run_at=$(date -u +%s)"
w="$(stale_words)"
if [ -n "$w" ]; then warn "$w"; exit 1; fi
say "done: $NAME"

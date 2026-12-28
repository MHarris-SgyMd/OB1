#!/usr/bin/env bash
# A brain's nightly backup: a checked dump kept on this machine, and an encrypted copy off it (SMD-5685).
#
#   deploy/backup.sh [options] run       take a backup now: dump, check, keep, prune, encrypt, upload, report
#   deploy/backup.sh [options] status    say the newest good dump and off-machine copy, and whether either is stale
#   deploy/backup.sh [options] plist     print a macOS LaunchAgent that runs `run --if-due` nightly and at login
#
#   --env-file PATH     the stack's env file (default deploy/.env beside this script; a worktree has none, so name
#                       it). Its project's postgres container is the one dumped
#   --runtime NAME      docker or podman (default: docker when it is on PATH, else podman, as canary.sh)
#   --backups DIR       the backups directory (default $XDG_DATA_HOME/open-brain/backups, or under ~/.local/share).
#                       This job's files are DIR/nightly/<project>-nightly-<UTC time>.dump and DIR/nightly/<project>.status;
#                       nothing else there or in DIR is read, renamed or removed
#   --config PATH       the off-machine copy's settings (default $XDG_CONFIG_HOME/open-brain/backup.conf, or under
#                       ~/.config). Read line by line as KEY=value, never run. See "The settings file" below
#   --local-only        keep the dump on this machine alone, and don't count a missing off-machine copy as stale.
#                       For a brain whose operator copies the directory off the machine some other way
#   --if-due            run: take no dump when the newest good one is under 20 hours old; still check staleness
#   --stale-hours N     a dump or off-machine copy older than N hours is stale (default 48)
#   --reserve-mb N      run: refuse to dump unless the disk keeps N MiB free beyond twice the dump's expected size
#                       (default 2048)
#   --at HH:MM          plist: the local time of the nightly run (default 03:30)
#
# What `run` does, in order. Each step's failure stops the run there, leaves every earlier good dump in place,
# records the reason in the status file, raises the warning (below) and exits 1.
#   1. Takes the job's lock (DIR/nightly/.lock), so two runs never overlap; a lock whose process is gone is taken over.
#   2. Finds the project's one postgres container, running, and its database (POSTGRES_DB).
#   3. Refuses to start where the disk holding DIR has less free than twice the dump's expected size (the last good
#      dump's, else the database's) plus --reserve-mb: a dump never fills the disk the database lives on.
#   4. Counts thoughts and audit events, dumps the database with `pg_dump -Fc` into a new file of this run's own
#      (mode 0600, its directory 0700), counts again, and checks the dump: `pg_restore --list` must read it and list
#      the thoughts table's data. Only then is it renamed into place. The two counts bracket what the dump holds:
#      thought_audit only grows, so a restore holds between the two.
#   5. Prunes this job's own dumps: it keeps the newest of each of the 7 most recent days that have one, of the 4 most
#      recent ISO weeks and of the 6 most recent months, and always the newest good dump. Only names of exactly the
#      form above, in DIR/nightly, are ever removed: upgrade dumps, the canary's dumps and env copies stay.
#   6. Unless --local-only: encrypts the new dump to the settings' age recipient (the public key alone: this machine
#      can't decrypt it), uploads it to <PREFIX>/<project>/daily/ in the bucket, and checks the stored size. The month's
#      first upload also goes to <PREFIX>/<project>/monthly/. The upload key is read from the Keychain or a 0600 file
#      into a credentials file of this run's own, mode 0600, removed at exit: it is never an argument, never in the
#      environment and never printed. The CLI reads no other profile or config of the caller's. Nothing remote is
#      ever deleted: the bucket's lifecycle rules keep the copies (deploy/README.md, "Backups").
#   7. Checks staleness: where the newest good dump, or (unless --local-only) the newest off-machine copy, is older
#      than --stale-hours, or none was ever made, it raises the warning and exits 1.
#
# The warning: a line on stderr beginning `backup: WARNING`, and where osascript is on PATH (macOS) a notification.
#
# The settings file (KEY=value, one a line; # starts a comment; no quotes, no spaces around =):
#   BUCKET=name              the bucket (S3 API: AWS, Backblaze B2, Cloudflare R2 and the like)
#   ENDPOINT=https://…       the provider's S3 endpoint, where it is not AWS's own (plain http on loopback alone)
#   REGION=…                 the bucket's region (default us-east-1; R2 takes auto)
#   PREFIX=open-brain        the key prefix under which <project>/daily and <project>/monthly go
#   KEY_ID=…                 the upload key's id. Give it write, list and read, and never delete
#   SECRET_KEYCHAIN=service  the macOS Keychain item holding the key's secret: service this, account KEY_ID
#   SECRET_FILE=/path        or a file holding only the secret, mode 0600 (for a machine with no Keychain)
#   AGE_RECIPIENT=age1…      the age public key copies are encrypted to; its private key is kept off this machine
#
# Exit status: 0 the backup is good and nothing is stale (for status: nothing is stale). 1 a step failed or something
# is stale, said above. 2 a usage error, said, with nothing done.
set -euo pipefail
unset CDPATH
# Internal names a caller's environment must not seed (bash 3.2 reads an unset one as exit 0 inside a function).
unset LOCKED TMP_DUMP TMP_ENC CRED_DIR PG DB

HERE="$(cd "$(dirname "$0")" && pwd)"
usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//' >&2
  exit 2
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
AT="03:30"
CMD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file|--runtime|--backups|--config|--stale-hours|--reserve-mb|--at)
      if [ $# -lt 2 ] || [ -z "$2" ]; then echo "$1 needs a value." >&2; exit 2; fi
      case "$1" in
        --env-file) ENV_FILE="$2" ;;
        --runtime) RUNTIME="$2" ;;
        --backups) BACKUPS="$2" ;;
        --config) CONFIG="$2" ;;
        --stale-hours) STALE_HOURS="$2" ;;
        --reserve-mb) RESERVE_MB="$2" ;;
        --at) AT="$2" ;;
      esac
      shift 2 ;;
    --local-only) LOCAL_ONLY=1; shift ;;
    --if-due) IF_DUE=1; shift ;;
    -h|--help) usage ;;
    run|status|plist)
      [ -z "$CMD" ] || { echo "one command at a time: $CMD, then $1." >&2; exit 2; }
      CMD="$1"; shift ;;
    *) echo "no such option or command: $1 (--help lists them)." >&2; exit 2 ;;
  esac
done
[ -n "$CMD" ] || { echo "name a command: run, status or plist (--help says what each does)." >&2; exit 2; }
case "$STALE_HOURS" in ""|*[!0-9]*|0) echo "--stale-hours takes a whole number of hours above 0, not $STALE_HOURS." >&2; exit 2 ;; esac
case "$RESERVE_MB" in ""|*[!0-9]*) echo "--reserve-mb takes a whole number of MiB, not $RESERVE_MB." >&2; exit 2 ;; esac
[[ "$AT" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || { echo "--at takes a 24-hour HH:MM, not $AT." >&2; exit 2; }
[ "$IF_DUE" = 0 ] || [ "$CMD" = run ] || { echo "--if-due is run's alone." >&2; exit 2; }
if [ ! -f "$ENV_FILE" ] || [ ! -r "$ENV_FILE" ]; then echo "the env file $ENV_FILE is not a readable file: name the stack's with --env-file." >&2; exit 2; fi
if [ -z "$BACKUPS" ]; then
  if [ -n "${XDG_DATA_HOME:-}" ]; then BACKUPS="$XDG_DATA_HOME/open-brain/backups"
  elif [ -n "${HOME:-}" ]; then BACKUPS="$HOME/.local/share/open-brain/backups"
  else echo "neither XDG_DATA_HOME nor HOME is set: name the backups directory with --backups." >&2; exit 2
  fi
fi
if [ -z "$CONFIG" ]; then
  if [ -n "${XDG_CONFIG_HOME:-}" ]; then CONFIG="$XDG_CONFIG_HOME/open-brain/backup.conf"
  elif [ -n "${HOME:-}" ]; then CONFIG="$HOME/.config/open-brain/backup.conf"
  else CONFIG=""
  fi
fi

pick_runtime
PROJECT="$(read_project "$ENV_FILE")" || { echo "no compose could read $ENV_FILE; $(config_quiet "$ENV_FILE") shows why." >&2; exit 2; }
is_project_name "$PROJECT" || { echo "$ENV_FILE names the project '$PROJECT', which is no compose project name." >&2; exit 2; }
unset COMPOSE_PROJECT_NAME
DIR="$BACKUPS/nightly"
STATUS="$DIR/$PROJECT.status"
NAME_RE="^${PROJECT}-nightly-[0-9]{8}T[0-9]{6}Z\\.dump\$"

say() { printf 'backup: %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() {
  printf 'backup: WARNING %s\n' "$1" >&2
  # The text goes to AppleScript as an argument, never spliced into the script.
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title (item 2 of argv)' -e 'end run' \
      "$1" "Brain backup ($PROJECT)" >/dev/null 2>&1 || true
  fi
}

# The status file: KEY=value lines, read with sed and never run. Only this job writes it, whole, by rename.
status_get() { [ -f "$STATUS" ] || return 0; sed -n "s/^$1=//p" "$STATUS" | tail -n 1; }
status_put() {  # status_put KEY=value… : the file with those keys replaced
  local tmp k line keep
  tmp="$DIR/.status.$$.tmp"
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
  case "$1" in ""|*[!0-9]*) return 0 ;; esac
  echo $(( ($(date -u +%s) - $1) / 3600 ))
}

# What is stale, in words, or nothing.
stale_words() {
  local now limit at words=""
  now="$(date -u +%s)"; limit=$((STALE_HOURS * 3600))
  at="$(status_get dump_at)"
  if [ -z "$at" ] || [ ! -f "$DIR/$(status_get dump)" ]; then words="no good dump of $PROJECT is on this machine"
  elif [ $((now - at)) -gt "$limit" ]; then words="the newest good dump of $PROJECT is $(age_of "$at") hours old"
  fi
  if [ "$LOCAL_ONLY" = 0 ]; then
    at="$(status_get upload_at)"
    if [ -z "$at" ]; then words="${words:+$words; }no off-machine copy of $PROJECT was ever made"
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
  abs() { local d; d="$(cd "$(dirname "$1")" && pwd)" || return 1; printf '%s/%s' "$d" "$(basename "$1")"; }
  label="org.openbrain.backup.$PROJECT"
  path="/usr/bin:/bin:/usr/sbin:/sbin"
  for t in "$RUNTIME" aws age osascript; do
    p="$(command -v "$t" 2>/dev/null)" || continue
    p="$(dirname "$p")"
    case ":$path:" in *":$p:"*) ;; *) path="$p:$path" ;; esac
  done
  args=(/bin/bash "$(abs "$HERE/backup.sh")" --env-file "$(abs "$ENV_FILE")" --runtime "$RUNTIME" --backups "$BACKUPS")
  [ -z "$CONFIG" ] || args+=(--config "$CONFIG")
  [ "$LOCAL_ONLY" = 0 ] || args+=(--local-only)
  [ "$STALE_HOURS" = 48 ] || args+=(--stale-hours "$STALE_HOURS")
  [ "$RESERVE_MB" = 2048 ] || args+=(--reserve-mb "$RESERVE_MB")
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
LOCKED=0
TMP_DUMP=""
TMP_ENC=""
CRED_DIR=""
cleanup() {
  [ -z "$TMP_DUMP" ] || rm -f "$TMP_DUMP"
  [ -z "$TMP_ENC" ] || rm -f "$TMP_ENC"
  [ -z "$CRED_DIR" ] || rm -rf "$CRED_DIR"
  [ "$LOCKED" = 0 ] || rm -rf "$DIR/.lock"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

fail() {
  local w
  [ ! -d "$DIR" ] || status_put "last_run=failed: $1" "last_run_at=$(date -u +%s)" 2>/dev/null || true
  w="$(stale_words 2>/dev/null || true)"
  warn "the backup failed: $1${w:+ ($w)}"
  exit 1
}

umask 077
mkdir -p "$DIR" || fail "the directory $DIR could not be made"
if [ ! -d "$DIR" ] || [ -L "$DIR" ]; then fail "$DIR is not a directory"; fi
chmod 700 "$DIR" || fail "$DIR could not be made private (mode 0700)"

# 1. The lock: a directory, made or not in one step, holding the pid of its run.
if ! mkdir "$DIR/.lock" 2>/dev/null; then
  other="$(cat "$DIR/.lock/pid" 2>/dev/null || true)"
  case "$other" in ""|*[!0-9]*) other="" ;; esac
  # A lock with no pid yet is a run between its mkdir and its echo: held, unless it is over a minute old.
  if { [ -n "$other" ] && kill -0 "$other" 2>/dev/null; } || { [ -z "$other" ] && [ -n "$(find "$DIR/.lock" -maxdepth 0 -mmin -1 2>/dev/null)" ]; }; then
    # Not a failure of the backup: another run is taking it.
    say "another run${other:+ (pid $other)} holds $DIR/.lock: nothing done."
    exit 0
  fi
  rm -rf "$DIR/.lock"
  mkdir "$DIR/.lock" 2>/dev/null || fail "the lock $DIR/.lock could not be taken"
  say "took over a lock whose run${other:+ (pid $other)} is gone"
fi
LOCKED=1
echo "$$" > "$DIR/.lock/pid"

if [ "$IF_DUE" = 1 ]; then
  at="$(status_get dump_at)"
  if [ -n "$at" ] && [ -f "$DIR/$(status_get dump)" ] && [ $(( $(date -u +%s) - at )) -lt $((20 * 3600)) ]; then
    say "the newest good dump, $(status_get dump), is under 20 hours old: no dump taken."
    w="$(stale_words)"
    if [ -n "$w" ]; then warn "$w"; exit 1; fi
    exit 0
  fi
fi

# 2. The project's postgres and its database.
ids="$(containers_of "$PROJECT" postgres)" || fail "$RUNTIME does not answer (its reason above)"
[ -n "$ids" ] || fail "$PROJECT has no running postgres container"
[ "$(printf '%s\n' "$ids" | wc -l | tr -d ' ')" = 1 ] || fail "$PROJECT has more than one running postgres container"
PG="$ids"
DB="$("$RUNTIME" exec "$PG" printenv POSTGRES_DB 2>/dev/null)" || fail "$PROJECT's postgres does not answer"
[[ "$DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "$PROJECT's postgres names no usable database (POSTGRES_DB)"
q() { "$RUNTIME" exec "$PG" psql -U postgres -d "$DB" -X -tAc "$1" 2>/dev/null; }
count() { local n; n="$(q "SELECT count(*) FROM $1")" || n=""; case "$n" in ""|*[!0-9]*) echo unread ;; *) echo "$n" ;; esac; }

# 3. Room on the disk: twice the expected dump (it and its encrypted copy stand at once), plus the reserve.
expect="$(status_get dump_bytes)"
case "$expect" in ""|*[!0-9]*) expect="$(q 'SELECT pg_database_size(current_database())')" || expect="" ;; esac
case "$expect" in ""|*[!0-9]*) fail "neither the last dump's size nor the database's could be read, so the room needed is unknown" ;; esac
free_kb="$(df -Pk "$DIR" | awk 'NR == 2 { print $4 }')"
case "$free_kb" in ""|*[!0-9]*) fail "the free space on $DIR's disk could not be read" ;; esac
need_kb=$(( (2 * expect) / 1024 + RESERVE_MB * 1024 ))
[ "$free_kb" -ge "$need_kb" ] || fail "the disk holding $DIR has $((free_kb / 1024)) MiB free and a dump needs $((need_kb / 1024)) MiB (twice $((expect / 1048576)) MiB, plus a reserve of $RESERVE_MB MiB): nothing was dumped"

# 4. The dump, into a file of this run's own, checked, then renamed into place.
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="$PROJECT-nightly-$stamp.dump"
[ ! -e "$DIR/$NAME" ] || fail "$DIR/$NAME is there already"
thoughts_before="$(count thoughts)"
audit_before="$(count thought_audit)"
TMP_DUMP="$(mktemp "$DIR/.$NAME.XXXXXX")" || { TMP_DUMP=""; fail "a file of this run's own could not be made in $DIR"; }
say "dumping $PROJECT's database $DB"
"$RUNTIME" exec "$PG" pg_dump -U postgres -Fc "$DB" >> "$TMP_DUMP" || fail "pg_dump failed (its reason above); the partial file was removed"
[ -s "$TMP_DUMP" ] || fail "pg_dump wrote nothing; the empty file was removed"
listing="$("$RUNTIME" exec -i "$PG" pg_restore --list < "$TMP_DUMP" 2>/dev/null)" || fail "pg_restore could not read the dump; it was removed"
case "$listing" in *" TABLE DATA public thoughts "*) ;; *) fail "the dump lists no data for the thoughts table; it was removed" ;; esac
thoughts_after="$(count thoughts)"
audit_after="$(count thought_audit)"
mv "$TMP_DUMP" "$DIR/$NAME" || fail "the dump could not be renamed into place"
TMP_DUMP=""
bytes="$(wc -c < "$DIR/$NAME" | tr -d ' ')"
status_put "dump=$NAME" "dump_at=$(date -u +%s)" "dump_bytes=$bytes" \
  "thoughts=$thoughts_before:$thoughts_after" "audit=$audit_before:$audit_after"
say "dump $DIR/$NAME ($bytes bytes; thoughts $thoughts_before then $thoughts_after, audit events $audit_before then $audit_after)"

# 5. Retention, over this job's own names alone.
if date -u -d 2026-01-01 +%G >/dev/null 2>&1; then isoweek() { date -u -d "$1" +%G-%V; }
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

# 6. The encrypted copy off the machine.
if [ "$LOCAL_ONLY" = 1 ]; then
  say "--local-only: no off-machine copy"
else
  if [ -z "$CONFIG" ] || [ ! -f "$CONFIG" ]; then
    fail "no off-machine copy is set up: the settings file ${CONFIG:-(none: HOME is unset)} is not there (deploy/README.md, \"Backups\"), or run with --local-only"
  fi
  conf() { sed -n "s/^$1=//p" "$CONFIG" | tail -n 1; }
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
  [[ "$RECIPIENT" =~ ^age1[02-9ac-hj-np-z]{58}$ ]] || fail "the settings' AGE_RECIPIENT is missing or no age public key"
  command -v age >/dev/null 2>&1 || fail "age is not on PATH (brew install age)"
  command -v aws >/dev/null 2>&1 || fail "the aws CLI is not on PATH"

  # The secret, from the Keychain or a private file, into this run's own credentials file. A builtin writes it.
  secret=""
  if [ -n "$SECRET_KEYCHAIN" ]; then
    [ -z "$SECRET_FILE" ] || fail "the settings name both SECRET_KEYCHAIN and SECRET_FILE: keep one"
    [[ "$SECRET_KEYCHAIN" =~ ^[A-Za-z0-9._-]+$ ]] || fail "the settings' SECRET_KEYCHAIN is no service name"
    secret="$(security find-generic-password -s "$SECRET_KEYCHAIN" -a "$KEY_ID" -w 2>/dev/null)" || fail "the Keychain holds no item with service $SECRET_KEYCHAIN and account $KEY_ID, or would not hand it over"
  elif [ -n "$SECRET_FILE" ]; then
    if [ ! -f "$SECRET_FILE" ] || [ -L "$SECRET_FILE" ]; then fail "the settings' SECRET_FILE, $SECRET_FILE, is not a file"; fi
    # shellcheck disable=SC2012 # one named file's mode bits, read the same on macOS and Linux
    perm="$(ls -ln "$SECRET_FILE" | awk '{ print $1 }')"
    case "$perm" in -rw-------*|-r--------*) ;; *) fail "$SECRET_FILE can be read by others (chmod 600 it)" ;; esac
    IFS= read -r secret < "$SECRET_FILE" || [ -n "$secret" ] || fail "$SECRET_FILE holds no secret"
  else fail "the settings name neither SECRET_KEYCHAIN nor SECRET_FILE"
  fi
  [ -n "$secret" ] || fail "the upload key's secret is empty"
  case "$secret" in *[[:space:]]*) fail "the upload key's secret holds white space" ;; esac
  CRED_DIR="$(mktemp -d "$DIR/.aws.XXXXXX")" || fail "a private directory for the credentials could not be made"
  printf '[ob1-backup]\naws_access_key_id = %s\naws_secret_access_key = %s\n' "$KEY_ID" "$secret" > "$CRED_DIR/credentials"
  secret=""
  s3() {
    env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN -u AWS_DEFAULT_PROFILE -u AWS_ENDPOINT_URL \
      AWS_PROFILE=ob1-backup AWS_SHARED_CREDENTIALS_FILE="$CRED_DIR/credentials" AWS_CONFIG_FILE=/dev/null \
      AWS_EC2_METADATA_DISABLED=true AWS_PAGER="" \
      AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required \
      aws ${ENDPOINT:+--endpoint-url "$ENDPOINT"} --region "$REGION" "$@"
  }

  TMP_ENC="$(mktemp "$DIR/.$NAME.age.XXXXXX")" || { TMP_ENC=""; fail "a file of this run's own could not be made in $DIR for the encrypted copy"; }
  age --encrypt -r "$RECIPIENT" -o "$TMP_ENC" "$DIR/$NAME" || fail "age could not encrypt the dump (its reason above)"
  [ "$(head -c 21 "$TMP_ENC")" = "age-encryption.org/v1" ] || fail "age wrote no age file"
  enc_bytes="$(wc -c < "$TMP_ENC" | tr -d ' ')"
  put() {  # put KEY: upload the encrypted copy as KEY and check the size stored
    local got
    s3 s3 cp --only-show-errors --no-progress "$TMP_ENC" "s3://$BUCKET/$1" || fail "the upload to s3://$BUCKET/$1 failed (its reason above)"
    got="$(s3 s3api head-object --bucket "$BUCKET" --key "$1" --query ContentLength --output text)" || fail "s3://$BUCKET/$1 could not be read back after its upload"
    [ "$got" = "$enc_bytes" ] || fail "s3://$BUCKET/$1 holds $got bytes where $enc_bytes were sent"
  }
  daily="$PREFIX/$PROJECT/daily/$NAME.age"
  put "$daily"
  status_put "upload=s3://$BUCKET/$daily" "upload_at=$(date -u +%s)" "upload_bytes=$enc_bytes"
  say "uploaded s3://$BUCKET/$daily ($enc_bytes bytes)"
  month="${stamp:0:6}"
  have="$(s3 s3api list-objects-v2 --bucket "$BUCKET" --prefix "$PREFIX/$PROJECT/monthly/$PROJECT-nightly-$month" --max-items 1 --query 'Contents[].Key' --output text)" || fail "the monthly copies under s3://$BUCKET/$PREFIX/$PROJECT/monthly/ could not be listed"
  if [ -z "$have" ] || [ "$have" = None ]; then
    put "$PREFIX/$PROJECT/monthly/$NAME.age"
    say "uploaded s3://$BUCKET/$PREFIX/$PROJECT/monthly/$NAME.age, the month's first"
  fi
  rm -f "$TMP_ENC"; TMP_ENC=""
fi

# 7. The run went well; what is stale is said all the same.
status_put "last_run=ok" "last_run_at=$(date -u +%s)"
w="$(stale_words)"
if [ -n "$w" ]; then warn "$w"; exit 1; fi
say "done: $NAME"

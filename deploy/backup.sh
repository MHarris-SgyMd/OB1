#!/usr/bin/env bash
# A brain's nightly backup: a checked dump kept on this machine, and an encrypted copy off it (SMD-5685).
#
#   deploy/backup.sh [options] run       take a backup now: dump, check, keep, prune, encrypt, upload, report; and the
#                                        restore test once a month, where it is set up (below)
#   deploy/backup.sh [options] restore-test
#                                        restore the newest off-machine copy into a scratch postgres now, check its
#                                        counts against the dump's and run two searches in it (below)
#   deploy/backup.sh [options] status    say the newest good dump, off-machine copy and restore test, and what is stale
#   deploy/backup.sh [options] plist     print a macOS LaunchAgent that runs `run --if-due` nightly and at login
#   deploy/backup.sh [options] install   install that LaunchAgent and load it (macOS); run again to replace it
#   deploy/backup.sh [options] uninstall unload the LaunchAgent and remove its file; backups and settings stay
#
#   --env-file PATH     the stack's env file (default deploy/.env beside this script; a worktree has none, so name
#                       it). Its project's postgres container is the one dumped
#   --runtime NAME      docker or podman (default: docker when it is on PATH, else podman, as canary.sh). Name podman
#                       where docker's CLI is on PATH but podman runs the stack
#   --backups DIR       the backups directory (default $XDG_DATA_HOME/open-brain/backups, or under ~/.local/share).
#                       This job's files are DIR/nightly/<project>-nightly-<UTC time>.dump, DIR/nightly/<project>.status
#                       and its own dot-files there; nothing else in DIR/nightly or DIR is read, renamed or removed
#   --config PATH       the settings: the off-machine copy's, the restore test's and the brain's item's (default
#                       $XDG_CONFIG_HOME/open-brain/backup.conf, or under
#                       ~/.config). Read line by line as KEY=value, never run. See "The settings file" below
#   --local-only        keep the dump on this machine alone, and don't count a missing off-machine copy as stale.
#                       For a brain whose operator copies the directory off the machine some other way
#   --if-due            run: take no dump when the newest good one is under 20 hours old, but upload it if its
#                       off-machine copy is still owed; check staleness either way
#   --stale-hours N     a dump or off-machine copy older than N hours is stale (default 48)
#   --reserve-mb N      run: refuse to dump, and restore-test to download or restore, unless the disk keeps N MiB
#                       free beyond the room needed (default 2048)
#   --step-timeout S    run, restore-test: each command the run waits on (the runtime and, inside the container,
#                       pg_dump, pg_restore and psql; security, age, aws) is stopped after S seconds, and the run
#                       fails (default 3600)
#   --wait-runtime S    run: where compose can't read the project, the runtime does not answer, or the project's
#                       postgres is not up or takes no connections yet (a run at login, before the runtime has
#                       started), wait up to S seconds by the clock for it before failing (default 600)
#   --at HH:MM          plist: the local time of the nightly run (default 03:30)
#
# What `run` does, in order. Each step's failure stops the run there, leaves every earlier good dump in place,
# records the reason in the status file (once the run holds the lock), raises the warning (below) and exits 1.
#   1. Takes the project's lock: an flock on DIR/nightly/.<project>.lock, held for the run's life. The kernel lets it go
#      when the run ends, however it ends, so no lock outlives its run and no two runs hold it. Where another run holds
#      it, it asks again a second later; still held, this one takes no backup but checks the dump's and the copy's
#      staleness all the same (step 8), never the restore test's (the other run may be one). Then it removes the files
#      a killed run of this project left: its own dot-files in DIR/nightly, by their exact forms.
#   2. Finds the project's one postgres container, running, and its database (POSTGRES_DB).
#   3. Refuses to dump where the disk holding DIR has less free than the room a dump needs plus --reserve-mb: twice the
#      last good dump (it and its encrypted copy stand at once), or on a first run the database's size (a dump holds no
#      index, so the dump and its copy together are rarely bigger). The reserve is there so a dump does not fill the
#      disk the database lives on.
#   4. Counts audit events and thoughts, dumps the database with `pg_dump -Fc` into a new file of this run's own (mode
#      0600, its directory 0700), and checks the dump twice: `pg_restore --list` must read it and list the thoughts
#      table's data, and `pg_restore` must read it to its end. Then it counts again, and only then is the dump renamed
#      into place. The two counts bracket what the dump holds (the audit events counted first before the dump, last
#      after it): thought_audit only grows, and every change to a thought appends an event, so the restore test can
#      bound a restore's thoughts by them.
#   5. Prunes this job's own dumps: it keeps the newest of each of the 7 most recent days that have one, of the 4 most
#      recent ISO weeks and of the 6 most recent months, and always the newest good dump. Only regular files named in
#      exactly the form above, in DIR/nightly, are ever removed: upgrade dumps, the canary's dumps and env copies stay.
#   6. Unless --local-only: encrypts the new dump to the settings' age recipient (the public key: unless the restore
#      test is set up with the private key, this machine can't decrypt it), uploads it to <PREFIX>/<project>/daily/
#      in the bucket with a checksum (CRC32 unless the settings say otherwise; a bucket under Object Lock requires
#      one), and checks the stored size. The month's first upload also goes to <PREFIX>/<project>/monthly/. The upload
#      key is read from the Keychain or a 0600 file into a credentials file of this run's own, mode 0600 in a 0700
#      directory, removed at exit: it is never an argument, never in the environment and never printed. The aws CLI
#      runs with an environment of this script's making alone (its PATH, a proxy where one is set, and its own
#      settings), so no profile, config, role or endpoint of the caller's reaches it. Nothing remote is deleted: the
#      bucket's rules keep the copies (deploy/README.md, "Backups"). Each upload carries the dump's two counts as its
#      metadata (thoughts, audit), so a copy says what a restore of it must hold without this machine's status file.
#      Only counts taken in step 4's order go (counts_order names the dump so counted): a dump counted the older way,
#      uploaded late, carries none.
#   7. Where the settings name the age private key (AGE_IDENTITY_KEYCHAIN or AGE_IDENTITY_FILE) and no restore test has
#      passed in 30 days, or the last test failed, runs the restore test (below). A test that failed is tried again a
#      day later, whatever the last pass's age, not at every login (one stopped by a signal, or killed, is no failure).
#      Its failure warns and exits 1; the backup itself is recorded as good first.
#   8. Checks staleness: where the newest good dump, or (unless --local-only) the newest off-machine copy, is older
#      than --stale-hours, or none was ever made, it raises the warning and exits 1. So it does where the restore test
#      is set up and none has passed in 35 days. A time in the status file that is no plain number, or is in the
#      future, counts as none.
#
# What `restore-test` does (and `run`, monthly), under the same lock, so never beside a backup:
# Where another run holds the lock, restore-test takes no test and exits 1.
#   - Records the attempt in the status file, naming no copy yet (a test that stops unforeseen is then tried again a
#     day later too), and checks the age private key is there: the Keychain item (AGE_IDENTITY_KEYCHAIN, account
#     `age`), asked without its secret, or a 0600 file (AGE_IDENTITY_FILE).
#   - Lists the copies under <PREFIX>/<project>/daily/, takes the newest by its name and records it in the status file.
#   - Finds the counts the dump recorded: the copy's own metadata, which must agree with the status file's where that
#     names the same dump; for a copy uploaded before uploads carried them, the status file's. A copy with neither is
#     refused, as a restore of it can't be checked.
#   - Downloads it (the stored checksum checked where the provider gives one for the whole object) into this run's own
#     directory, and checks its size against the listing's. Before that it needs room on this machine's disk for the
#     copy, its decrypted dump and the restored database at once, plus --reserve-mb (on a Mac the runtime's storage is
#     the podman machine's disk, a file on this disk that grows as the restore writes). The restored database is taken
#     as four times the copy, or the live database's size where that is larger and the brain's postgres says it within
#     30 seconds.
#   - Decrypts it: a key from the Keychain is read only now, into a file of mode 0600 in this run's own 0700 directory,
#     removed as soon as age is done with it. The key is never an argument, never in the environment and never
#     printed. age authenticates what it decrypts, so a copy cut short or changed fails here.
#   - Starts a scratch postgres: a container named <project>-restore-test-<UTC time>, from the image id of the project's
#     running postgres (exactly what runs, nothing to pull; or, the brain down, the image its compose file names; two
#     running postgres are refused), on no network, with the stack's 1g of /dev/shm, its data on an anonymous volume.
#     It is never the live brain. Ready is postgres taking connections over TCP, as the stack's healthcheck asks: the
#     image's setup runs a temporary server on the socket alone.
#   - Refuses to restore where the runtime's storage, which the live brain's data shares, has less free than the
#     restored database (as above) plus --reserve-mb.
#   - Restores the dump into it with `pg_restore --no-owner --no-privileges --exit-on-error`, so any error fails it. A
#     failure is said by pg_restore's own last error line alone, cut at its first quote or parenthesis: the lines after
#     it (a COPY's context) and the error itself can quote a row's text raw.
#   - Counts there: the audit events must lie within the two counts the dump recorded. The thoughts may differ from the
#     count before by no more than the audit events the dump holds beyond that count's, and from the count after by no
#     more than those written after the dump: every change to a thought through the brain's functions or a row write
#     appends an event in its own transaction. Writes that don't (a TRUNCATE, the audit trigger turned off, an owner's
#     replay) can only fail a good copy, never pass a bad one. A copy uploaded before uploads carried counts was counted
#     thoughts first at the start, so only the count after bounds its thoughts.
#   - Runs two searches there: the vector search (match_thoughts), given the embedding of a thought it returns, must
#     find a hit at similarity 1 (by similarity, as a twin can come first), and the keyword search
#     (search_thoughts_keyword) must find a word of that thought's.
#   - Removes the container and its volume by name. The exit trap ignores further signals, records a test still
#     `started` as failed, removes the secrets and the decrypted dump first, then the container: its rm inherits the
#     ignored TERM, so it is killed at 30 seconds, and a container left is said. It rewrites only a `started` this run
#     wrote: a failure before the test recorded its start names no copy. A run killed outright leaves its container for
#     the next run of either command, which removes every container that carries the test's two labels (this project,
#     these backups as resolved) and its name. In a backup's run that sweep is held to a minute a call, and a failure
#     of it is said and passed over. `status` says a test left `started` with the lock free was stopped before it could
#     record an end.
# Each command the run waits on runs in the background, so a signal is handled at once (exit 130, 143, 129 for INT,
# TERM, HUP): the command is sent TERM, this run's own files are removed, and a command that ignores TERM is sent KILL a
# second on. At --step-timeout a command is sent TERM, and KILL ten seconds later. pg_dump, pg_restore and psql run
# under the container's own `timeout` (INT for pg_dump and psql, which cancel their query), and pg_dump and psql wait on
# a lock a minute at most: stopping the runtime's client does not stop the command in the container, which ends when its
# output breaks or at its own limit. A log pipe that closes stops nothing. A run killed outright leaves its files for
# the next run's step 1.
#
# The warning: a notification where osascript is on PATH (macOS), and a line on stderr beginning `backup: WARNING`.
# A run that can't start (no env file, no runtime, a project compose can't read) warns, and so does a run that stops
# on anything else unforeseen, saying its exit status.
# Where the settings name a brain (BRAIN_URL and its key, below), a run or restore-test that warns while it holds the
# lock also opens an item in that brain, in its exit trap: one item at a time, due now (so the agenda reads it
# overdue), its id kept in the status file. A later run that warns asks whether the item is still open (an update of
# its owner, which writes nothing while the item stands as opened) and gives it this warning's words; where the
# operator closed, dropped or edited it, or it is gone, the brain answers that it is no longer this key's, and the run
# opens another: the one changed is the operator's to close. A run that exits 0 closes the item as done once nothing
# is failing or stale, by the status file, whatever the brain heard, and by the order of its records, never the
# clock: a failed step, or a run stopped unforeseen, sets backup_failed_at, which a backup taken (a dump and its copy,
# the copy not counted under --local-only, or an owed copy uploaded) clears; a failed test, or one stopped unforeseen,
# sets test_failed_at, which a test passed clears, and the test counts where one is set up (a test stopped by a signal,
# or killed, sets and clears nothing, so a failure before it stands). Every such run asks
# again, so a close the brain didn't take is taken by the next. The brain down, a refused key or an answer it can't
# read is said in the log and changes nothing else: the notification is the warning, and the next run tries again. A
# run stopped by a signal, one that can't take the lock, and one whose own directory can't be made or written (a full
# disk) neither open nor close one. The key is a capture-scope key of its own
# (`bun server-portable/keygen.ts --name backup-<project> --scope capture`), which opens items and changes only those
# it opened; it goes to curl in a config file of this run's own, mode 0600, never as an argument, and is never
# printed. A run killed outright leaves that file for the next run's step 1, as it leaves the upload's credentials.
#
# The settings file (KEY=value, one a line; # starts a comment line; no quotes, no spaces around =):
#   BUCKET=name              the bucket (S3 API: AWS, Backblaze B2, Cloudflare R2 and the like)
#   ENDPOINT=https://…       the provider's S3 endpoint, where it is not AWS's own (plain http on loopback alone)
#   REGION=…                 the bucket's region (default us-east-1; R2 takes auto)
#   PREFIX=open-brain        the key prefix under which <project>/daily and <project>/monthly go
#   KEY_ID=…                 the upload key's id. It needs to list, read and write the bucket
#   SECRET_KEYCHAIN=service  the macOS Keychain item holding the key's secret: service this, account KEY_ID
#   SECRET_FILE=/path        or a file holding only the secret, mode 0600 (for a machine with no Keychain)
#   AGE_RECIPIENT=age1…      the age public key copies are encrypted to (age1pq1… or age1…); its private key is kept
#                            off this machine, but for the restore test's (below)
#   UPLOAD_CHECKSUM=CRC32    the checksum each upload carries (CRC32 by default; CRC32C, SHA1, SHA256, or none for a
#                            provider that refuses it: a bucket under Object Lock on AWS needs one)
#   AGE_IDENTITY_KEYCHAIN=service  for the restore test alone: the Keychain item holding the age private key (the line
#                            AGE-SECRET-KEY-…), service this, account `age`. Without it or the next, no restore test
#                            runs monthly and none counts as stale. With it, any process of this user can read the
#                            key (the item trusts `security`), and with the upload key, every copy the bucket keeps
#   AGE_IDENTITY_FILE=/path  or a file holding the private key, mode 0600, no access list
#   BRAIN_URL=http://127.0.0.1:8000/api  the brain's REST core, for the item above: the stack's proxy with
#                            compose.api-public.yaml named, its /api (plain http on loopback alone)
#   BRAIN_KEY_KEYCHAIN=service  the Keychain item holding that brain's capture key: service this, account `brain`
#   BRAIN_KEY_FILE=/path     or a file holding only the key, mode 0600, no access list
#
# Needs bash, perl (the lock), the runtime, cksum, and for the copy off the machine age, the aws CLI and, on macOS,
# security; for the brain's item, curl and perl's JSON::PP and Encode (core on macOS; perl-JSON-PP and perl-Encode on
# Fedora).
#
# Exit status: 0 the backup is good and nothing is stale (for restore-test: the test passed; for status: nothing is
# stale; for plist: the agent was printed; for install: loaded, its run at load exited 0 or still going; for uninstall:
# nothing left loaded; --help). 1 a step or the test failed, or something is stale, said above. 2 a usage error, said,
# with nothing done.
set -euo pipefail
unset CDPATH
# Internal names a caller's environment must not seed (bash 3.2 reads an unset one as exit 0 inside a function).
unset LOCKED TMP_DUMP TMP_ENC STATUS_TMP WORK PG DB CHILD WATCH TIMED QVAL QWHY PROJECT LOCK WARNED SIGNALLED RT RT_CONTAINER
unset WARN_TEXT BRAIN_BASE BRAIN_CODE BRAIN_ERR BRAIN_ID BRAIN_STATE BRAIN_NOTE UNFORESEEN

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
WAIT_RUNTIME=600
AT="03:30"
CMD=""
PROJECT=""
WARNED=0
WARN_TEXT=""
UNFORESEEN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --env-file|--runtime|--backups|--config|--stale-hours|--reserve-mb|--step-timeout|--wait-runtime|--at)
      if [ $# -lt 2 ] || [ -z "$2" ]; then echo "$1 needs a value." >&2; exit 2; fi
      case "$1" in
        --env-file) ENV_FILE="$2" ;;
        --runtime) RUNTIME="$2" ;;
        --backups) BACKUPS="$2" ;;
        --config) CONFIG="$2" ;;
        --stale-hours) STALE_HOURS="$2" ;;
        --reserve-mb) RESERVE_MB="$2" ;;
        --step-timeout) STEP_TIMEOUT="$2" ;;
        --wait-runtime) WAIT_RUNTIME="$2" ;;
        --at) AT="$2" ;;
      esac
      shift 2 ;;
    --local-only) LOCAL_ONLY=1; shift ;;
    --if-due) IF_DUE=1; shift ;;
    -h|--help) usage 0 ;;
    run|restore-test|status|plist|install|uninstall)
      [ -z "$CMD" ] || { echo "one command at a time: $CMD, then $1." >&2; exit 2; }
      CMD="$1"; shift ;;
    *) echo "no such option or command: $1 (--help lists them)." >&2; exit 2 ;;
  esac
done
# A whole number with no leading zero and at most 15 digits: arithmetic reads 08 as a bad octal, evaluates any other
# text, and wraps a number too long for it.
num() { case "$1" in ""|*[!0-9]*|0?*) return 1 ;; esac; [ "${#1}" -le 15 ]; }
# An option's number: at most 7 digits.
opt() { num "$1" && [ "${#1}" -le 7 ]; }
[ -n "$CMD" ] || { echo "name a command: run, restore-test, status, plist, install or uninstall (--help says what each does)." >&2; exit 2; }
if ! opt "$STALE_HOURS" || [ "$STALE_HOURS" = 0 ]; then echo "--stale-hours takes a whole number of hours from 1 to 9999999, not $STALE_HOURS." >&2; exit 2; fi
opt "$RESERVE_MB" || { echo "--reserve-mb takes a whole number of MiB up to 9999999, not $RESERVE_MB." >&2; exit 2; }
if ! opt "$STEP_TIMEOUT" || [ "$STEP_TIMEOUT" = 0 ]; then echo "--step-timeout takes a whole number of seconds from 1 to 9999999, not $STEP_TIMEOUT." >&2; exit 2; fi
opt "$WAIT_RUNTIME" || { echo "--wait-runtime takes a whole number of seconds up to 9999999, not $WAIT_RUNTIME." >&2; exit 2; }
[[ "$AT" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || { echo "--at takes a 24-hour HH:MM, not $AT." >&2; exit 2; }
[ "$IF_DUE" = 0 ] || [ "$CMD" = run ] || { echo "--if-due is run's alone." >&2; exit 2; }
[ "$LOCAL_ONLY" = 0 ] || [ "$CMD" != restore-test ] || { echo "--local-only keeps no off-machine copy, so there is none for restore-test to restore." >&2; exit 2; }

# A line of the log. A log that can't be written (a full disk) never stops the run.
say() { printf 'backup: %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" 2>/dev/null || true; }
# The warning: the notification first, so a log that can't be written doesn't keep it from being sent.
warn() {
  WARNED=1
  WARN_TEXT="$1"
  # The text goes to AppleScript as an argument, never spliced into the script.
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'display notification (item 1 of argv) with title (item 2 of argv)' -e 'end run' \
      "$1" "Brain backup${PROJECT:+ ($PROJECT)}" >/dev/null 2>&1 || true
  fi
  printf 'backup: WARNING %s\n' "$1" >&2 2>/dev/null || true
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
# A run at login can come before the runtime: podman's compose refuses while its machine is stopped. So a run reads
# the project again, every 15 s, up to --wait-runtime.
t_start="$(date -u +%s)"
until PROJECT="$(read_project "$ENV_FILE")"; do
  left=$(( WAIT_RUNTIME - ($(date -u +%s) - t_start) ))
  if [ "$CMD" != run ] || [ "$left" -le 0 ]; then cannot "no compose could read $ENV_FILE; $(config_quiet "$ENV_FILE") shows why"; fi
  s=15; [ "$left" -ge "$s" ] || s="$left"
  sleep "$s"
done
if ! is_project_name "$PROJECT"; then p="$PROJECT"; PROJECT=""; cannot "$ENV_FILE names the project '$p', which is no compose project name"; fi
unset COMPOSE_PROJECT_NAME
DIR="$BACKUPS/nightly"
DIRTAG=""
STATUS="$DIR/$PROJECT.status"
NAME_RE="^${PROJECT}-nightly-[0-9]{8}T[0-9]{6}Z\\.dump\$"
LOCK="$DIR/.$PROJECT.lock"
LOCKED=0
STATUS_TMP=""

# The status file: KEY=value lines, read with sed and never run. Only this job writes it, whole, in one write to a
# file of its own renamed into place, holding the project's lock. A write that fails leaves the file as it was.
# Read under the C locale: a tool's error text recorded there can hold bytes that are no UTF-8, which a UTF-8 sed
# refuses.
status_get() { [ -f "$STATUS" ] || return 0; LC_ALL=C sed -n "s/^$1=//p" "$STATUS" | tail -n 1; }
status_put() {  # status_put KEY=value… : the file with those keys replaced; 1 where it could not be written
  local k line keep out=""
  # A file there that can't be read is left as it is: rewritten from nothing it would lose the last good dump.
  if [ -e "$STATUS" ] && [ ! -r "$STATUS" ]; then return 1; fi
  if [ -f "$STATUS" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      keep=1
      for k in "$@"; do [ "${line%%=*}" != "${k%%=*}" ] || keep=0; done
      [ "$keep" = 0 ] || out="$out$line"$'\n'
    done < "$STATUS"
  fi
  for k in "$@"; do out="$out$k"$'\n'; done
  STATUS_TMP="$DIR/.$PROJECT.status.$$.tmp"
  rm -f "$STATUS_TMP"
  if ! printf '%s' "$out" > "$STATUS_TMP" || ! mv -f "$STATUS_TMP" "$STATUS"; then rm -f "$STATUS_TMP"; STATUS_TMP=""; return 1; fi
  STATUS_TMP=""
}
# A time from the status file: a plain number not in the future (five minutes' grace), or nothing. A clock that once
# ran ahead must not make a backup look fresh.
tval() {
  local v
  v="$(status_get "$1")"
  num "$v" || return 0
  [ "$v" -le $(( $(date -u +%s) + 300 )) ] || return 0
  printf '%s' "$v"
}
age_of() {  # age_of EPOCH: whole hours since, or nothing for no time
  num "$1" || return 0
  echo $(( ($(date -u +%s) - $1) / 3600 ))
}
ago() {  # ago EPOCH: "N hours old", or that no age can be read
  local h
  h="$(age_of "$1")"
  if [ -n "$h" ]; then printf '%s hours old' "$h"; else printf 'of no readable age'; fi
}

# A setting's value: its last KEY= line in the settings file, CR and trailing white space cut. Nothing for a file
# that is not there or can't be read.
confv() {
  [ -n "$CONFIG" ] && [ -f "$CONFIG" ] && [ -r "$CONFIG" ] || return 0
  LC_ALL=C sed -n "s/^$1=//p" "$CONFIG" | tail -n 1 | LC_ALL=C tr -d '\r' | LC_ALL=C sed 's/[[:space:]]*$//'
}
# private_why PATH WHAT: why PATH is not such a file, naming WHAT, or nothing where it is. It never fails the run: the
# exit trap asks it too (brain_ready).
private_why() {
  local perm acl
  if [ ! -f "$1" ] || [ -L "$1" ]; then printf "the settings' %s, %s, is not a file" "$2" "$1"; return 0; fi
  # shellcheck disable=SC2012 # one named file's mode bits, read the same on macOS and Linux
  perm="$(ls -ln "$1" | awk '{ print $1 }')"
  case "$perm" in -rw-------|-rw-------@|-rw-------.|-r--------|-r--------@|-r--------.) ;; *) printf '%s can be read by others, or carries an access list (chmod 600 it, and remove any ACL)' "$1"; return 0 ;; esac
  # shellcheck disable=SC2012 # macOS's ls -le lists a file's access list, one line an entry, after its own
  acl="$(ls -led "$1" 2>/dev/null | wc -l | tr -d ' ')" || acl=0
  [ "${acl:-0}" -le 1 ] || printf '%s carries an access list (chmod -N it)' "$1"
}
# Whether the settings name the age private key, so the restore test is set up: read as the test reads them. Never
# under --local-only.
identity_set() {
  [ "$LOCAL_ONLY" = 0 ] || return 1
  [ -n "$(confv AGE_IDENTITY_KEYCHAIN)" ] || [ -n "$(confv AGE_IDENTITY_FILE)" ]
}
# brain_set: whether the settings name a brain at all (any of its three settings). Here, before `status`, which asks it
# and the rest below.
brain_set() { [ -n "$(confv BRAIN_URL)$(confv BRAIN_KEY_KEYCHAIN)$(confv BRAIN_KEY_FILE)" ]; }
# brain_settings_why: what is wrong with the brain's settings, or nothing: everything brain_ready checks short of
# reading the key (the key file's own checks included; `status` asks the Keychain item apart).
brain_settings_why() {
  local url svc file
  url="$(confv BRAIN_URL)"; svc="$(confv BRAIN_KEY_KEYCHAIN)"; file="$(confv BRAIN_KEY_FILE)"
  if [ -z "$url" ]; then printf "the settings name a brain's key but no BRAIN_URL"
  elif [[ ! "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~-]+)*/?$ ]] && [[ ! "$url" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/[A-Za-z0-9._~-]+)*/?$ ]]; then
    printf "the settings' BRAIN_URL must be an https:// URL (or http:// on 127.0.0.1 or localhost)"
  elif [ -n "$svc" ] && [ -n "$file" ]; then printf 'the settings name both BRAIN_KEY_KEYCHAIN and BRAIN_KEY_FILE: keep one'
  elif [ -z "$svc$file" ]; then printf 'the settings name BRAIN_URL but neither BRAIN_KEY_KEYCHAIN nor BRAIN_KEY_FILE'
  elif [ -n "$svc" ] && [[ ! "$svc" =~ ^[A-Za-z0-9._-]+$ ]]; then printf "the settings' BRAIN_KEY_KEYCHAIN is no service name"
  elif [ -n "$file" ] && [ -n "$(private_why "$file" BRAIN_KEY_FILE)" ]; then private_why "$file" BRAIN_KEY_FILE
  elif ! command -v curl >/dev/null 2>&1; then printf 'curl is not on PATH'
  elif ! bperl -MJSON::PP -MEncode -e 1 >/dev/null 2>&1; then printf "perl's JSON::PP or Encode is not installed (perl-JSON-PP and perl-Encode on Fedora)"
  fi
}
# perl as the brain's item asks it: bytes in and out (-C0), whatever PERL_UNICODE or PERL5OPT the caller set.
bperl() { PERL5OPT="" PERL_UNICODE="" perl -C0 "$@"; }
# brain_failing: what is failing now, by the status file, in words; nothing when nothing is. By the order of the records,
# never the clock: a failure sets backup_failed_at (a failed step, or a run stopped unforeseen) or test_failed_at (a
# failed test, or one stopped unforeseen); a backup taken (a dump and its copy, or an owed copy uploaded) clears the
# first, a test passed the second. A test stopped by a signal, or killed, sets and clears nothing, so a failure before
# it stands. The restore test counts where one is set up.
brain_failing() {
  local f=""
  num "$(status_get backup_failed_at)" && f="the backup"
  if identity_set && test_failing; then f="${f:+$f and }the restore test"; fi
  printf '%s' "$f"
}
status_has() { [ -f "$STATUS" ] && LC_ALL=C grep -q "^$1=" "$STATUS"; }
# test_failing: test_failed_at is set; or, in a status file from before it was kept, the last test failed (not by a
# signal).
test_failing() {
  num "$(status_get test_failed_at)" && return 0
  status_has test_failed_at && return 1
  case "$(status_get restore_test)" in "failed: stopped by a signal"*) return 1 ;; failed*) return 0 ;; esac
  return 1
}
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# What is stale, in words, or nothing. `stale_words backup`: the dump and the copy alone, not the restore test.
stale_words() {
  local now limit at words=""
  now="$(date -u +%s)"; limit=$((STALE_HOURS * 3600))
  at="$(tval dump_at)"
  if [ -z "$at" ] || [ ! -f "$DIR/$(status_get dump)" ]; then words="no good dump of $PROJECT is on this machine"
  elif [ $((now - at)) -gt "$limit" ]; then words="the newest good dump of $PROJECT is $(age_of "$at") hours old"
  fi
  if [ "$LOCAL_ONLY" = 0 ]; then
    at="$(tval upload_at)"
    if [ -z "$at" ]; then words="${words:+$words; }no off-machine copy of $PROJECT was ever made"
    elif [ $((now - at)) -gt "$limit" ]; then words="${words:+$words; }the newest off-machine copy of $PROJECT is $(age_of "$at") hours old"
    fi
  fi
  if [ "${1:-}" != backup ] && identity_set; then
    at="$(tval restore_test_ok_at)"
    if [ -z "$at" ]; then words="${words:+$words; }no restore test of $PROJECT has passed"
    elif [ $((now - at)) -gt $((35 * 86400)) ]; then words="${words:+$words; }the last restore test of $PROJECT to pass is $(( (now - at) / 86400 )) days old"
    fi
  fi
  printf '%s' "$words"
}

# ── status ────────────────────────────────────────────────────────────────────────────────────────────────────────
if [ "$CMD" = status ]; then
  if [ ! -f "$STATUS" ]; then echo "no backup of $PROJECT has run: $STATUS is not there."
  else
    d="$(status_get dump)"
    echo "newest good dump: ${d:-none}${d:+, $(ago "$(tval dump_at)"), $(status_get dump_bytes) bytes, thoughts $(status_get thoughts), audit events $(status_get audit)}"
    [ -z "$d" ] || [ -f "$DIR/$d" ] || echo "  but $DIR/$d is not there"
    u="$(status_get upload)"
    echo "newest off-machine copy: ${u:-none}${u:+, $(ago "$(tval upload_at)"), $(status_get upload_bytes) bytes}"
    [ -z "$(status_get last_run)" ] || echo "last run: $(status_get last_run) ($(ago "$(tval last_run_at)"))"
    r="$(status_get restore_test)"
    if [ -n "$r" ]; then
      c="$(status_get restore_test_copy)"
      # `started` with the lock free: no run holds it, so the test was stopped before it could record an end.
      if [ "$r" = started ] && [ -f "$LOCK" ] && perl -MFcntl=:flock -e 'open(my $f, "<", $ARGV[0]) or exit 2; flock($f, LOCK_EX | LOCK_NB) or exit 1; exit 0' "$LOCK" 2>/dev/null; then
        r="started, then stopped before it could record an end (killed, or the machine went down)"
      fi
      echo "last restore test: $r ($(ago "$(tval restore_test_at)"))${c:+, of $c}"
      [ "$r" != ok ] || echo "  it held $(status_get restore_test_counts); $(status_get restore_test_searches)"
      [ "$r" = ok ] || [ -z "$(status_get restore_test_ok_at)" ] || echo "  the last to pass: $(ago "$(tval restore_test_ok_at)")"
      w="$(status_get test_failed_why)"
      if test_failing && [ -n "$w" ] && [ "$r" != "failed: $w" ]; then echo "  its last failure: $w"; fi
    elif identity_set; then echo "last restore test: none yet"
    elif [ "$LOCAL_ONLY" = 1 ]; then echo "restore test: none under --local-only (no off-machine copy to restore)"
    else echo "restore test: not set up (AGE_IDENTITY_KEYCHAIN or AGE_IDENTITY_FILE in $CONFIG; deploy/README.md, \"Backups\")"
    fi
    if [ -n "$r" ] && [ "$LOCAL_ONLY" = 1 ]; then echo "  no restore test runs under --local-only"
    elif [ -n "$r" ] && ! identity_set; then echo "  the restore test is no longer set up${CONFIG:+ in $CONFIG}: no monthly test runs"
    fi
    i="$(status_get item)"
    ks="$(confv BRAIN_KEY_KEYCHAIN)"
    if [ -n "$i" ] && brain_set && [ -z "$(brain_settings_why)" ] && [ -n "$ks" ] && ! security find-generic-password -s "$ks" -a brain >/dev/null 2>&1; then
      echo "the brain's item: $i, opened by a run that warned; no run can close it until this is put right: the Keychain holds no item with service $ks and account brain"
    elif [ -n "$i" ] && brain_set && [ -z "$(brain_settings_why)" ]; then
      f="$(brain_failing)"
      echo "the brain's item: $i, opened by a run that warned; failing now: ${f:-nothing}. A run that exits 0 with nothing failing or stale closes it"
    elif [ -n "$i" ] && brain_set; then echo "the brain's item: $i, opened by a run that warned; no run can close it until this is put right: $(brain_settings_why)"
    elif [ -n "$i" ]; then echo "the brain's item: $i, opened by a run that warned; the settings no longer name the brain, so no run closes it: close it there by hand"
    fi
  fi
  w="$(stale_words)"
  if [ -n "$w" ]; then
    if identity_set; then echo "stale: $w (over $STALE_HOURS hours counts as stale for a dump or a copy, over 35 days for the restore test)." >&2
    else echo "stale: $w (over $STALE_HOURS hours counts as stale)." >&2
    fi
    exit 1
  fi
  echo "nothing is stale (over $STALE_HOURS hours counts as stale)."
  exit 0
fi

# ── plist, install, uninstall ─────────────────────────────────────────────────────────────────────────────────────
if [ "$CMD" = plist ] || [ "$CMD" = install ] || [ "$CMD" = uninstall ]; then
  label="org.openbrain.backup.$PROJECT"
  log="${HOME:-/tmp}/Library/Logs/open-brain-backup-$PROJECT.log"
  # emit_plist: the LaunchAgent on stdout; 2, said, where the project's postgres can't be found.
  emit_plist() {
    # sed, not ${s//&/…}: bash 5.2 reads & in a substitution's replacement as the text matched.
    xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
    # launchd starts a job in /: every path it is handed is made absolute here.
    abspath() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$PWD" "$1" ;; esac; }
    # An agent that can't find the project's postgres fails every night: refuse to print one.
    ids="$("$RUNTIME" ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=postgres" --filter "label=com.docker.compose.oneoff=False" 2>/dev/null)" || ids=""
    [ -n "$ids" ] || { echo "$RUNTIME finds no running postgres of the project $PROJECT (from $ENV_FILE): an agent made so would fail every night. Check --runtime and --env-file." >&2; return 2; }
    path="/usr/bin:/bin:/usr/sbin:/sbin"
    for t in "$RUNTIME" aws age osascript perl curl; do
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
    [ "$WAIT_RUNTIME" = 600 ] || args+=(--wait-runtime "$WAIT_RUNTIME")
    args+=(--if-due run)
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
  }
  if [ "$CMD" = plist ]; then emit_plist; exit $?; fi

  # install and uninstall: launchd's, so macOS's. Elsewhere cron or a systemd timer runs `--if-due run`.
  command -v launchctl >/dev/null 2>&1 || { echo "launchctl is not on PATH: install and uninstall load a macOS LaunchAgent. Elsewhere, cron or a systemd timer runs \`--if-due run\` (deploy/README.md, \"Backups\")." >&2; exit 2; }
  [ -n "${HOME:-}" ] || { echo "HOME is not set, so ~/Library/LaunchAgents can't be found." >&2; exit 2; }
  agent_dir="$HOME/Library/LaunchAgents"
  agent="$agent_dir/$label.plist"
  domain="gui/$(id -u)"
  loaded() { launchctl print "$domain/$label" >/dev/null 2>&1; }
  # unload: bootout, then wait (ten seconds at most) for launchd to let the label go.
  unload() {
    local i=0
    launchctl bootout "$domain/$label" 2>/dev/null || true
    while loaded && [ "$i" -lt 10 ]; do sleep 1; i=$((i + 1)); done
    if loaded; then echo "launchd still holds $label ten seconds after its bootout." >&2; return 1; fi
  }
  if [ -L "$agent" ] || { [ -e "$agent" ] && [ ! -f "$agent" ]; }; then echo "$agent is not a plain file: remove it by hand." >&2; exit 2; fi

  if [ "$CMD" = uninstall ]; then
    did=""
    if loaded; then unload || exit 1; echo "unloaded $label"; did=1; fi
    if [ -f "$agent" ]; then rm -f -- "$agent"; echo "removed $agent"; did=1; fi
    [ -n "$did" ] || echo "no backup agent of $PROJECT is installed: nothing done."
    echo "the backups, the status file and the settings are left as they are."
    exit 0
  fi

  # install: the agent is written to a file of its own, checked, and only then put in place and loaded. A refused or
  # broken agent leaves the one installed before as it was, loaded.
  mkdir -p "$agent_dir" || { echo "$agent_dir could not be made." >&2; exit 1; }
  tmp="$(mktemp "$agent_dir/.$label.plist.XXXXXX")" || { echo "a file could not be made in $agent_dir." >&2; exit 1; }
  trap 'rm -f "$tmp"' EXIT
  rc=0; emit_plist > "$tmp" || rc=$?
  [ "$rc" = 0 ] || exit "$rc"
  chmod 644 "$tmp"
  if command -v plutil >/dev/null 2>&1; then plutil -lint -s "$tmp" || { echo "plutil does not read the agent written: nothing installed." >&2; exit 1; }; fi
  # The agent runs this script by its path: a git worktree removed later takes the nightly runs with it.
  if command -v git >/dev/null 2>&1 && gd="$(git -C "$HERE" rev-parse --absolute-git-dir 2>/dev/null)" \
    && gc="$(cd "$HERE" && cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)" && [ -n "$gc" ] && [ "$(cd "$gd" && pwd -P)" != "$gc" ]; then
    echo "note: $HERE is in a linked git worktree, and the agent runs the script from there: if that worktree is removed, the nightly runs stop. Install from the checkout the stack runs from." >&2
  fi
  if loaded; then unload || exit 1; echo "unloaded the agent installed before"; fi
  mv -f "$tmp" "$agent" || { echo "the agent could not be put at $agent." >&2; exit 1; }
  launchctl bootstrap "$domain" "$agent" || { echo "launchctl could not load $agent (its reason above). The file is in place: run install again once the reason is mended." >&2; exit 1; }
  echo "installed $agent and loaded it: \`run --if-due\` at $AT, at each login, and once now"
  # The run at load: its exit, read from launchd for up to 30 s. A dump due now takes longer, and is left to finish.
  code=""; i=0
  while [ "$i" -lt 30 ]; do
    out="$(launchctl print "$domain/$label" 2>/dev/null)" || out=""
    st="$(printf '%s\n' "$out" | sed -n 's/^[[:space:]]*state = //p' | head -n 1)"
    code="$(printf '%s\n' "$out" | sed -n 's/^[[:space:]]*last exit code = //p' | head -n 1)"
    case "$code" in ""|*[!0-9]*) ;; *) [ "$st" = running ] || break ;; esac
    sleep 1; i=$((i + 1))
  done
  case "$code" in
    0) echo "its run at load exited 0." ;;
    ""|*[!0-9]*) echo "its run at load is still going (a dump takes minutes): \`status\` says when it is done, and $log what it did." ;;
    *) echo "its run at load exited $code: $log says why. The agent stays loaded and runs again at $AT." >&2
       if [ -r "$log" ]; then tail -n 3 "$log" | sed 's/^/  /' >&2; fi
       exit 1 ;;
  esac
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
SIGNALLED=""
# restore-test is the test's from its start: a failure before the test itself (the lock, the work directory) is the
# test's, never the backup's.
RT=0; [ "$CMD" != restore-test ] || RT=1
RT_CONTAINER=""
RT_STARTED=""
cleanup() {
  local rc=$? child
  # Nothing here may end the trap early: set -e is off, a second signal is ignored, and the warning comes before
  # anything that can fail.
  set +e
  trap '' INT TERM HUP
  # A run that stops on anything unforeseen (set -e, a write that fails) warns all the same; a signal is the
  # operator's or the scheduler's, and a warned failure has said itself.
  if [ "$rc" != 0 ] && [ -z "$SIGNALLED" ] && [ "$WARNED" = 0 ]; then
    UNFORESEEN=1
    if [ "$RT" = 1 ]; then warn "the restore test stopped unexpectedly (exit $rc): its log says where"
    else warn "the backup stopped unexpectedly (exit $rc): its log says where"
    fi
  fi
  child="$CHILD"
  if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null; fi
  # KILL, as in run_bg; the wait takes bash's notice of it, which would go to the log.
  if [ -n "$WATCH" ]; then kill -KILL "$WATCH" 2>/dev/null; wait "$WATCH" 2>/dev/null; fi
  CHILD=""; WATCH=""
  # The secrets and the plaintext first, before anything that waits: the age key, the upload key's credentials file and
  # the decrypted dump.
  [ -z "$WORK" ] || rm -f "$WORK/identity" "$WORK/credentials" "$WORK/copy.dump" "$WORK/copy.age"
  # A test that stopped on a signal or anything unforeseen, still recorded as started, is recorded as failed.
  if [ "$RT" = 1 ] && [ "$LOCKED" = 1 ] && [ "$RT_STARTED" = 1 ] && [ "$(status_get restore_test 2>/dev/null)" = started ]; then
    if [ -n "$SIGNALLED" ]; then status_put "restore_test=failed: stopped by a signal (exit $rc)" 2>/dev/null
    else status_put "restore_test=failed: stopped unexpectedly (exit $rc): the log says where" "test_failed_at=$(date -u +%s)" "test_failed_why=stopped unexpectedly (exit $rc)" 2>/dev/null
    fi
  # One stopped unforeseen before it recorded its start is a failure all the same; the test's record (another run's,
  # perhaps) is left as it is.
  elif [ "$RT" = 1 ] && [ "$LOCKED" = 1 ] && [ "$UNFORESEEN" = 1 ] && [ "$RT_STARTED" != 1 ]; then
    status_put "test_failed_at=$(date -u +%s)" "test_failed_why=stopped unexpectedly before it began (exit $rc)" 2>/dev/null
  fi
  # A backup's run stopped unforeseen is recorded as failed, as a failed step is.
  if [ "$UNFORESEEN" = 1 ] && [ "$RT" != 1 ] && [ "$LOCKED" = 1 ]; then
    status_put "last_run=failed: stopped unexpectedly (exit $rc): the log says where" "last_run_at=$(date -u +%s)" "backup_failed_at=$(date -u +%s)" 2>/dev/null
  fi
  # The restore test's scratch postgres and its volume, by name. The rm inherits this trap's ignored TERM, so the
  # watchdog's TERM at 20 s does nothing and its KILL ends it at 30 s; the next run removes what this one leaves.
  if [ -n "$RT_CONTAINER" ] && [ -n "$WORK" ]; then
    STEP_TIMEOUT=20
    { run_bg "$RUNTIME" rm -f -v "$RT_CONTAINER" >/dev/null || say "the scratch postgres $RT_CONTAINER was not removed ($(why)): the next run removes it"; } 2>/dev/null
  fi
  [ -z "$TMP_DUMP" ] || rm -f "$TMP_DUMP"
  [ -z "$TMP_ENC" ] || rm -f "$TMP_ENC"
  [ -z "$STATUS_TMP" ] || rm -f "$STATUS_TMP"
  # The brain's item, last of what waits: a run that warned holding the lock opens one, a run that exits 0 with nothing
  # failing or stale closes it. curl stops itself at 20 s; security, under this trap's ignored TERM, is killed at 40. A run
  # stopped by a signal neither warned nor exits 0, so it changes nothing. WORK is made only once the lock is held.
  if [ "$LOCKED" = 1 ] && [ -n "$WORK" ] && brain_set; then
    STEP_TIMEOUT=30
    if [ "$WARNED" = 1 ]; then brain_note "$WARN_TEXT"
    elif [ "$rc" = 0 ]; then brain_clear
    fi
    rm -f "$WORK/brain.curl" "$WORK/brainkey"
  fi
  [ -z "$WORK" ] || rm -rf "$WORK"
  # A command that ignores TERM is killed a second on.
  if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then sleep 1 9>&-; kill -KILL "$child" 2>/dev/null; fi
}
trap cleanup EXIT
trap 'SIGNALLED=1; exit 130' INT
trap 'SIGNALLED=1; exit 143' TERM
trap 'SIGNALLED=1; exit 129' HUP
# A log pipe that closes (`run | head`) is no signal to stop: the write fails, and say and warn carry on.
trap '' PIPE

fail() {
  local w
  # The status file is written only under the lock. A restore test's failure is the test's: the backup's own record
  # stands.
  if [ "$LOCKED" = 1 ]; then
    if [ "$RT" = 1 ] && [ "$RT_STARTED" = 1 ]; then status_put "restore_test=failed: $1" "restore_test_at=$(date -u +%s)" "test_failed_at=$(date -u +%s)" "test_failed_why=$1" 2>/dev/null || true
    # A failure before this test recorded its start names no copy: the last test's is not this one's.
    elif [ "$RT" = 1 ]; then status_put "restore_test=failed: $1" "restore_test_at=$(date -u +%s)" "test_failed_at=$(date -u +%s)" "test_failed_why=$1" "restore_test_copy=" "restore_test_counts=" "restore_test_searches=" 2>/dev/null || true
    else status_put "last_run=failed: $1" "last_run_at=$(date -u +%s)" "backup_failed_at=$(date -u +%s)" 2>/dev/null || true
    fi
  fi
  w="$(stale_words 2>/dev/null || true)"
  if [ "$RT" = 1 ]; then warn "the restore test failed: $1${w:+ ($w)}"; else warn "the backup failed: $1${w:+ ($w)}"; fi
  exit 1
}

# run_bg CMD…: CMD in the background, so a signal to this script is handled at once (bash runs a trap only between
# commands, and waits out a foreground one), held to --step-timeout by a watchdog: TERM at the limit, KILL ten seconds
# on. Its status, or the signal's; TIMED is 1 where the limit stopped it: the watchdog, as its mark in WORK says, or the
# container's own `timeout` (exit 124, below). Its standard input is the caller's (`<&0`: an asynchronous command's
# would be /dev/null), its standard error goes to WORK/err for why(), and it holds no copy of the lock's descriptor, so
# a command that outlives the run holds no lock. CMD is an outside command, never a function: a function would run in a
# subshell the watchdog's signal stops without its children.
run_bg() {
  local rc=0
  TIMED=0
  rm -f "$WORK/timed"
  "$@" <&0 2>"$WORK/err" 9>&- &
  CHILD=$!
  # The watchdog sleeps a second at a time and ends by itself once CMD has: its sleep outlives CMD by a second at most.
  ( n=0; while [ "$n" -lt "$STEP_TIMEOUT" ]; do sleep 1; kill -0 "$CHILD" 2>/dev/null || exit 0; n=$((n + 1)); done
    : > "$WORK/timed"; kill -TERM "$CHILD" 2>/dev/null
    n=0; while [ "$n" -lt 10 ]; do sleep 1; kill -0 "$CHILD" 2>/dev/null || exit 0; n=$((n + 1)); done
    kill -KILL "$CHILD" 2>/dev/null ) </dev/null >/dev/null 2>&1 9>&- &
  WATCH=$!
  wait "$CHILD" || rc=$?
  # KILL, not TERM (SMD-5748): the watchdog is a copy of this shell, and a quick CMD ends before the copy has put this
  # shell's traps aside. A TERM then ran them in it: `cleanup` took WORK from under the run, which failed on its next
  # step. Seen on bash 5.2, in up to 1 kill in 10 on a busy machine; not on macOS's 3.2. Not an `if` on the shell's
  # pid in the trap: in that state bash took its wrong branch.
  kill -KILL "$WATCH" 2>/dev/null || true
  wait "$WATCH" 2>/dev/null || true
  CHILD=""; WATCH=""
  # The container's own `timeout` fires at the limit itself, before the watchdog, and exits 124.
  if [ -e "$WORK/timed" ] || [ "$rc" = 124 ]; then TIMED=1; fi
  return "$rc"
}
# Why the last command failed: the limit, or the last line it wrote to its standard error. age ends every error with
# a line asking for reports of unhelpful ones, after the error itself: that line is passed over.
why() {
  local l=""
  if [ "$TIMED" = 1 ]; then printf 'it ran past --step-timeout, %s s, and was stopped' "$STEP_TIMEOUT"; return 0; fi
  [ ! -s "$WORK/err" ] || l="$(tail -c 4096 "$WORK/err" | LC_ALL=C tr -d '\r' | LC_ALL=C sed -e '/^[[:space:]]*$/d' -e '/^age: report unexpected or unhelpful errors/d' | tail -n 1 | LC_ALL=C cut -c 1-300)"
  printf '%s' "${l:-it said nothing}"
}

# ── the brain's item (the header's "The warning") ──────────────────────────────────────────────────────────────────
# Only the exit trap calls these, holding the lock, with WORK there. None of them fails the run or warns: each says what
# went wrong and returns, and the status file keeps the item's id for the next run.
# brain_ready: the settings checked whole, BRAIN_BASE set, and the key in WORK/brain.curl; 1, said, where not.
brain_ready() {
  local url svc file key="" w=""
  url="$(confv BRAIN_URL)"; svc="$(confv BRAIN_KEY_KEYCHAIN)"; file="$(confv BRAIN_KEY_FILE)"
  w="$(brain_settings_why)"
  if [ -n "$w" ]; then :
  elif [ -n "$svc" ]; then
    if run_bg security find-generic-password -s "$svc" -a brain -w > "$WORK/brainkey"; then IFS= read -r key < "$WORK/brainkey" || true
    else w="the Keychain holds no item with service $svc and account brain, or would not hand it over ($(why))"
    fi
    rm -f "$WORK/brainkey"
  else IFS= read -r key < "$file" || true
  fi
  if [ -z "$w" ] && [[ ! "$key" =~ ^[0-9a-f]{64}$ ]]; then w="the brain's key is not one keygen makes (64 lowercase hex digits on one line, nothing after them)"; fi
  if [ -z "$w" ] && ! printf 'header = "x-brain-key: %s"\n' "$key" > "$WORK/brain.curl"; then w="the key could not be written for curl in $WORK"; fi
  key=""
  if [ -n "$w" ]; then say "no item in the brain: $w"; return 1; fi
  BRAIN_BASE="${url%/}"
}
# brain_call METHOD PATH BODY: BRAIN_CODE is the HTTP status (000 where none came back), BRAIN_ERR the refusal's code,
# BRAIN_ID and BRAIN_STATE the item's id and status, each nothing where the answer has none. 1 where curl failed.
# curl reads no .curlrc (-q), follows no redirect, goes through no proxy to this machine's own brain, and takes an
# answer of 1 MiB at most: the item's answer is a few KB at most, and a larger one is read as none.
brain_call() {
  BRAIN_CODE=000; BRAIN_ERR=""; BRAIN_ID=""; BRAIN_STATE=""; BRAIN_NOTE=""
  printf '%s' "$3" > "$WORK/brain.body" || { BRAIN_NOTE="the request could not be written in $WORK"; return 1; }
  rm -f "$WORK/brain.out"
  run_bg curl -q -sS --max-time 20 --connect-timeout 5 --max-filesize 1048576 --proto =http,https --noproxy 127.0.0.1,localhost \
    -K "$WORK/brain.curl" -X "$1" -H "content-type: application/json" --data-binary "@$WORK/brain.body" \
    -o "$WORK/brain.out" -w "%{http_code}" "$BRAIN_BASE$2" > "$WORK/brain.code" || return 1
  IFS= read -r BRAIN_CODE < "$WORK/brain.code" || true
  [[ "$BRAIN_CODE" =~ ^[0-9]{3}$ ]] || BRAIN_CODE=000
  [ -s "$WORK/brain.out" ] || return 0
  [ "$(wc -c < "$WORK/brain.out" | tr -d ' ')" -le 1048576 ] || return 0
  # The answer's fields, each cut to its shape, so nothing of a body's own reaches the log but a code, an id or a status.
  # shellcheck disable=SC2016 # perl's own variables, not the shell's
  bperl -MJSON::PP -e 'my $j = eval { decode_json(do { local $/; <STDIN> }) }; ref $j eq "HASH" or exit 0;
    my $c = $j->{code} // "";
    my $i = ref $j->{item} eq "HASH" ? $j->{item} : {};
    my ($id, $st) = ($i->{id} // "", $i->{status} // "");
    $c = "" unless $c =~ /\A[A-Z_]{1,64}\z/; $id = "" unless $id =~ /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/;
    $st = "" unless $st =~ /\A(open|proposed|done|dropped)\z/;
    print "$c\n$id\n$st\n"' < "$WORK/brain.out" > "$WORK/brain.fields" 2>/dev/null || return 0
  { IFS= read -r BRAIN_ERR; IFS= read -r BRAIN_ID; IFS= read -r BRAIN_STATE; } < "$WORK/brain.fields" || true
}
brain_json() {  # brain_json KEY VALUE…: one JSON object of those strings
  bperl -MJSON::PP -e 'my %h = @ARGV; print JSON::PP->new->canonical->encode(\%h)' "$@"
}
# What a call that went wrong says: its refusal's code, the HTTP status, or curl's own last line.
brain_why() {
  if [ -n "$BRAIN_NOTE" ]; then printf '%s' "$BRAIN_NOTE"
  elif [ "$BRAIN_CODE" = 000 ]; then why
  elif [ "$BRAIN_CODE" = 200 ]; then printf 'HTTP 200, its answer not the one asked for'
  elif [ "$BRAIN_CODE" = 404 ] && [ -z "$BRAIN_ERR" ]; then printf 'HTTP 404: is the REST core on BRAIN_URL? Its /api needs compose.api-public.yaml'
  else printf 'HTTP %s%s' "$BRAIN_CODE" "${BRAIN_ERR:+, $BRAIN_ERR}"
  fi
}
# brain_cmd: the status command as this job runs it, each path absolute and quoted (brain_q), so it can be pasted from
# the item as the brain holds it.
# Quoted as $'…' where a path needs it: an ASCII byte other than a letter, a digit or / . _ - is written \xHH, and so
# is a character the brain's text cleaning changes (white space, a control or format character, the soft hyphen, the
# zero-width marks) and a byte that is no UTF-8; any other character stays as it is, so the 1000 characters last.
brain_q() {
  # shellcheck disable=SC2016 # perl's own variables, not the shell's
  bperl -MEncode -e 'my $b = shift; my ($o, $q) = ("", 0);
    while ($b =~ /\G(?:([A-Za-z0-9\/._-])|([\xC2-\xDF][\x80-\xBF]|[\xE0-\xEF][\x80-\xBF]{2}|[\xF0-\xF4][\x80-\xBF]{3})|(.))/gs) {
      if (defined $1) { $o .= $1; next }
      $q = 1;
      my $u = defined $2 ? $2 : $3;
      my $c = defined $2 ? decode("UTF-8", $2) : "";
      if (defined $2 && $c !~ /[\s\p{Cc}\p{Cf}\x{AD}\x{A0}\x{1680}\x{2000}-\x{200B}\x{2028}\x{2029}\x{202F}\x{205F}\x{2060}\x{3000}\x{FEFF}]/) { $o .= $u }
      else { $o .= join "", map { sprintf "\\x%02x", ord } split //, $u }
    }
    print $q ? "\$\x27$o\x27" : $o' "$1"
}
brain_abs() { case "$1" in /*) brain_q "$1" ;; *) brain_q "$PWD/$1" ;; esac; }
brain_cmd() {
  local c
  c="bash $(brain_q "$HERE/backup.sh") --env-file $(brain_abs "$ENV_FILE") --runtime $(brain_q "$RUNTIME") --backups $(brain_abs "$BACKUPS")"
  [ -z "$CONFIG" ] || c="$c --config $(brain_abs "$CONFIG")"
  [ "$LOCAL_ONLY" = 0 ] || c="$c --local-only"
  [ "$STALE_HOURS" = 48 ] || c="$c --stale-hours $STALE_HOURS"
  printf '%s status' "$c"
}
# brain_note WORDS: the brain holds an open item saying the backup needs its operator, in this warning's words: the one
# this job opened, still open, or a new one. A capture key is told ITEM_NOT_YOURS of an item another key has changed
# since (closed, dropped or edited by the operator) or one that is not there: that item is theirs, and another opened.
brain_note() {
  local id text
  brain_ready || return 0
  text="The nightly backup of $PROJECT needs you. \`$(brain_cmd)\` says what is failing or stale; the job's log says why (under launchd, ~/Library/Logs/open-brain-backup-$PROJECT.log). The job closes this item once a run finds nothing failing or stale. It warned: $1."
  # No control characters, and 1000 characters at most, which 117 takes, cut by character (never inside one); bytes
  # that are no UTF-8 become U+FFFD. The warning's own words come last, so a cut takes them first.
  # shellcheck disable=SC2016 # perl's own variables, not the shell's
  text="$(printf '%s' "$text" | bperl -MEncode -e 'local $/; my $t = decode("UTF-8", scalar <STDIN>); $t =~ s/[\x00-\x1f\x7f]//g; print encode("UTF-8", substr($t, 0, 1000))')"
  id="$(status_get item)"
  if [ -n "$id" ] && [[ ! "$id" =~ $UUID_RE ]]; then say "the status file's item is no item's id: opening another"; id=""; fi
  if [ -n "$id" ]; then
    if brain_call PATCH "/v1/items/$id" "$(brain_json owner "the operator")" && [ "$BRAIN_CODE" = 200 ] && [ "$BRAIN_ID" = "$id" ] && [ -n "$BRAIN_STATE" ]; then
      if [ "$BRAIN_STATE" = open ]; then
        if brain_call PATCH "/v1/items/$id" "$(brain_json text "$text")" && [ "$BRAIN_CODE" = 200 ] && [ "$BRAIN_ID" = "$id" ]; then say "the brain's item $id, opened earlier, is still open: its words are this warning's"
        else say "the brain's item $id, opened earlier, is still open; its words could not be changed ($(brain_why))"
        fi
        return 0
      fi
      say "the brain's item $id is $BRAIN_STATE: opening another"
    elif [ "$BRAIN_ERR" = ITEM_NOT_YOURS ] || [ "$BRAIN_ERR" = ITEM_NOT_FOUND ]; then
      say "the brain's item $id was closed, dropped or changed by another key, or is gone ($BRAIN_ERR): it is theirs now; opening another"
    else say "the brain could not be asked about its item $id ($(brain_why)): the next run asks again"; return 0
    fi
  fi
  if brain_call POST /v1/items "$(brain_json text "$text" owner "the operator" due_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)")" && [ "$BRAIN_CODE" = 200 ] && [ -n "$BRAIN_ID" ]; then
    if status_put "item=$BRAIN_ID"; then say "opened the brain's item $BRAIN_ID"
    else say "opened the brain's item $BRAIN_ID, but the status file could not be written: the next failing run opens another"
    fi
  else say "the brain could not be told: no item was opened ($(brain_why))"
  fi
}
# brain_clear: on a run that exits 0, the item this job opened, closed as done and forgotten once nothing is failing
# (brain_failing) and nothing is stale; else it stands, and the log says why. Every such run asks again, so a close the
# brain didn't take is taken by the next.
brain_clear() {
  local id f
  id="$(status_get item)"
  [ -n "$id" ] || return 0
  if [[ ! "$id" =~ $UUID_RE ]]; then
    if status_put "item="; then say "the status file's item is no item's id: forgotten"; else say "the status file's item is no item's id, and the status file could not be written"; fi
    return 0
  fi
  f="$(brain_failing)"; [ -n "$f" ] || f="$(stale_words)"
  if [ -n "$f" ]; then say "the brain's item $id stands: failing or stale: $f"; return 0; fi
  brain_ready || return 0
  if brain_call POST "/v1/items/$id/status" "$(brain_json status "done" reason "a run at $(date -u +%Y-%m-%dT%H:%M:%SZ) found nothing failing or stale")" && [ "$BRAIN_CODE" = 200 ] && [ "$BRAIN_ID" = "$id" ] && [ "$BRAIN_STATE" = "done" ]; then
    if status_put "item="; then say "closed the brain's item $id: nothing is failing or stale"
    else say "closed the brain's item $id, but the status file could not be written: the next clean run closes it again"
    fi
  elif [ "$BRAIN_ERR" = ITEM_NOT_YOURS ] || [ "$BRAIN_ERR" = ITEM_NOT_FOUND ]; then
    if status_put "item="; then say "the brain's item $id was closed, dropped or changed by another key, or is gone ($BRAIN_ERR): it is theirs"
    else say "the brain's item $id is another key's now ($BRAIN_ERR), and the status file could not be written"
    fi
  else say "the brain's item $id could not be closed ($(brain_why)): the next run that exits 0 tries again"
  fi
}

umask 077
mkdir -p "$DIR" || fail "the directory $DIR could not be made"
if [ ! -d "$DIR" ] || [ -L "$DIR" ]; then fail "$DIR is not a directory"; fi
chmod 700 "$DIR" || fail "$DIR could not be made private (mode 0700)"
# The restore test's containers carry this, so a test of one backups directory never removes another's: the directory
# as resolved, so every way of naming it (a trailing slash, a relative path, a link) gives the same.
DIRTAG="$(cd "$DIR" && pwd -P | cksum | awk '{ print $1 }')" || DIRTAG=""
num "$DIRTAG" || fail "the backups directory's tag could not be made (cksum is not on PATH?)"

# 1. The lock: an flock on the project's lock file, through descriptor 9, which this shell holds open for the run's
# life. perl takes it, as macOS has no flock(1); the lock belongs to the open file, so it outlives perl and ends with
# this run's last copy of the descriptor. Only plain files: a link or a directory there is refused.
command -v perl >/dev/null 2>&1 || fail "perl is not on PATH: it takes the lock"
if [ -L "$LOCK" ] || { [ -e "$LOCK" ] && [ ! -f "$LOCK" ]; }; then fail "$LOCK is not a plain file: remove it"; fi
exec 9>>"$LOCK" || fail "the lock file $LOCK could not be opened"
lock_rc=0
# Exit 1 is another holder alone (EWOULDBLOCK); 3, a filesystem that can't lock (some network mounts); 4, a lock file
# removed or replaced between the open and the lock, so this run would hold a file no other run opens.
take_lock() { perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or exit 2; flock($f, LOCK_EX | LOCK_NB) or exit($!{EWOULDBLOCK} ? 1 : 3); my @a = stat($f); my @b = stat($ARGV[0]); exit 4 unless @b && $a[0] == $b[0] && $a[1] == $b[1]; exit 0' "$LOCK"; }
take_lock || lock_rc=$?
# Held: asked again a second on, so a moment's hold (status reading whether a test still runs) never costs a night.
if [ "$lock_rc" = 1 ]; then sleep 1 9>&-; lock_rc=0; take_lock || lock_rc=$?; fi
if [ "$lock_rc" = 1 ] && [ "$CMD" = restore-test ]; then
  echo "another run holds $LOCK: no restore test was taken. Run it again once that run has ended." >&2
  WARNED=1  # said; no unforeseen-stop warning from the exit trap
  exit 1
fi
if [ "$lock_rc" = 1 ]; then
  say "another run holds $LOCK: no backup taken by this one."
  # The dump and the copy alone, never the restore test's: the other run may be one (the header's step 1).
  w="$(stale_words backup)"
  if [ -n "$w" ]; then warn "$w (another run holds the lock: if it is stuck, stop it)"; exit 1; fi
  exit 0
fi
[ "$lock_rc" != 3 ] || fail "the lock on $LOCK could not be taken: its filesystem does not lock files (keep the backups on a local disk)"
[ "$lock_rc" != 4 ] || fail "the lock file $LOCK was replaced as this run took it"
[ "$lock_rc" = 0 ] || fail "perl could not take the lock on $LOCK (exit $lock_rc)"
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

# This run's own directory: the commands' answers and errors, the secret and the credentials file.
WORK="$(mktemp -d "$DIR/.$PROJECT.work.XXXXXX")" || { WORK=""; fail "a private directory of this run's own could not be made in $DIR"; }

# A file holding a secret: a regular file, owner-only mode bits, and no access list (no `+`, an ACL as ls shows it
# beside the mode bits, and on macOS no entry `ls -le` lists). `@` (extended attributes) and `.` (an SELinux context)
# grant nothing.
# private_file PATH WHAT: fails naming WHAT where PATH is not such a file.
private_file() {
  local w
  w="$(private_why "$1" "$2")"
  [ -z "$w" ] || fail "$w"
}

# The off-machine copy's settings, checked whole, and the aws CLI set up to use them: BUCKET, ENDPOINT, REGION, PREFIX,
# KEY_ID, RECIPIENT and CHECKSUM, the credentials file in WORK, and s3, which runs the CLI.
settings() {
  local secret v
  if [ -z "$CONFIG" ] || [ ! -f "$CONFIG" ]; then
    fail "no off-machine copy is set up: the settings file ${CONFIG:-(none: HOME is unset)} is not there (deploy/README.md, \"Backups\"), or run with --local-only"
  fi
  [ -r "$CONFIG" ] || fail "the settings file $CONFIG can't be read"
  BUCKET="$(confv BUCKET)"; ENDPOINT="$(confv ENDPOINT)"; REGION="$(confv REGION)"; PREFIX="$(confv PREFIX)"
  KEY_ID="$(confv KEY_ID)"; SECRET_KEYCHAIN="$(confv SECRET_KEYCHAIN)"; SECRET_FILE="$(confv SECRET_FILE)"; RECIPIENT="$(confv AGE_RECIPIENT)"
  CHECKSUM="$(confv UPLOAD_CHECKSUM)"
  REGION="${REGION:-us-east-1}"; PREFIX="${PREFIX:-open-brain}"; CHECKSUM="${CHECKSUM:-CRC32}"
  case "$CHECKSUM" in CRC32|CRC32C|SHA1|SHA256|none) ;; *) fail "the settings' UPLOAD_CHECKSUM is CRC32, CRC32C, SHA1, SHA256 or none" ;; esac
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
    fail "the settings' AGE_RECIPIENT is missing or no age public key (age1pq1… or age1…)"
  fi
  command -v age >/dev/null 2>&1 || fail "age is not on PATH (brew install age)"
  command -v aws >/dev/null 2>&1 || fail "the aws CLI is not on PATH (brew install awscli)"

  # The secret, from the Keychain or a private file, into this run's own credentials file. A builtin writes it.
  secret=""
  if [ -n "$SECRET_KEYCHAIN" ]; then
    [ -z "$SECRET_FILE" ] || fail "the settings name both SECRET_KEYCHAIN and SECRET_FILE: keep one"
    [[ "$SECRET_KEYCHAIN" =~ ^[A-Za-z0-9._-]+$ ]] || fail "the settings' SECRET_KEYCHAIN is no service name"
    run_bg security find-generic-password -s "$SECRET_KEYCHAIN" -a "$KEY_ID" -w > "$WORK/secret" \
      || { rm -f "$WORK/secret"; fail "the Keychain holds no item with service $SECRET_KEYCHAIN and account $KEY_ID, or would not hand it over ($(why))"; }
    IFS= read -r secret < "$WORK/secret" || [ -n "$secret" ] || true
    rm -f "$WORK/secret"
  elif [ -n "$SECRET_FILE" ]; then
    private_file "$SECRET_FILE" SECRET_FILE
    IFS= read -r secret < "$SECRET_FILE" || [ -n "$secret" ] || fail "$SECRET_FILE holds no secret"
  else fail "the settings name neither SECRET_KEYCHAIN nor SECRET_FILE"
  fi
  [ -n "$secret" ] || fail "the upload key's secret is empty"
  case "$secret" in *[[:space:]]*) fail "the upload key's secret holds white space" ;; esac
  printf '[ob1-backup]\naws_access_key_id = %s\naws_secret_access_key = %s\n' "$KEY_ID" "$secret" > "$WORK/credentials" \
    || { secret=""; fail "the credentials file could not be written in $WORK"; }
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
}

# 6. The encrypted copy off the machine, of the dump named: the status file's newest good dump.
offsite() {
  local name="$1" month have got enc_bytes daily ck meta t a
  settings
  # The dump's two counts go with each upload, so the copy says what a restore of it must hold.
  meta=""; t="$(status_get thoughts)"; a="$(status_get audit)"
  # Only counts taken audit events first (counts_order): a dump counted before that order carries none, and the test
  # bounds it by the count after alone.
  if [ "$name" = "$(status_get dump)" ] && [ "$(status_get counts_order)" = "audit-first:$name" ] && [[ "$t" =~ ^[0-9]+:[0-9]+$ ]] && [[ "$a" =~ ^[0-9]+:[0-9]+$ ]]; then meta="thoughts=$t,audit=$a"; fi
  TMP_ENC="$(mktemp "$DIR/.$name.age.XXXXXX")" || { TMP_ENC=""; fail "a file of this run's own could not be made in $DIR for the encrypted copy"; }
  run_bg age --encrypt -r "$RECIPIENT" -o "$TMP_ENC" "$DIR/$name" || fail "age could not encrypt the dump ($(why))"
  [ "$(head -c 21 "$TMP_ENC")" = "age-encryption.org/v1" ] || fail "age wrote no age file"
  enc_bytes="$(wc -c < "$TMP_ENC" | tr -d ' ')"
  ck="$CHECKSUM"; [ "$ck" != none ] || ck=""
  put() {  # put KEY: upload the encrypted copy as KEY, with the settings' checksum, and check the size stored
    s3 s3 cp --only-show-errors --no-progress ${ck:+--checksum-algorithm "$ck"} ${meta:+--metadata "$meta"} "$TMP_ENC" "s3://$BUCKET/$1" || fail "the upload to s3://$BUCKET/$1 failed ($(why))"
    s3 s3api head-object --bucket "$BUCKET" --key "$1" --query ContentLength --output text > "$WORK/out" \
      || fail "s3://$BUCKET/$1 could not be read back after its upload ($(why))"
    got="$(tr -d '[:space:]' < "$WORK/out")"
    [ "$got" = "$enc_bytes" ] || fail "s3://$BUCKET/$1 holds ${got:-nothing it would say} bytes where $enc_bytes were sent"
  }
  daily="$PREFIX/$PROJECT/daily/$name.age"
  put "$daily"
  status_put "upload=s3://$BUCKET/$daily" "upload_at=$(date -u +%s)" "upload_bytes=$enc_bytes" || fail "the status file could not be written"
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

# 2. The project's postgres and its database. Each answer goes through a file: a command in $(…) would keep a signal's
# trap waiting until it ended. A runtime not up yet (a run at login), or a postgres not running or not yet taking
# connections (`pg_isready`: one still starting or recovering takes none), is waited for, up to --wait-runtime. The wait
# is by the clock from the run's start, the project read's wait included, so slow answers count against it.
find_pg() {
  local t0="$t_start" said=0 ids="" why_not="" left s
  while :; do
    if run_bg "$RUNTIME" ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=postgres" --filter "label=com.docker.compose.oneoff=False" > "$WORK/out"; then
      ids="$(cat "$WORK/out")"
      if [ -z "$ids" ]; then why_not="$PROJECT has no running postgres container"
      elif [ "$(printf '%s\n' "$ids" | wc -l | tr -d ' ')" != 1 ]; then break
      elif run_bg "$RUNTIME" exec "$ids" pg_isready -q -U postgres; then break
      else why_not="$PROJECT's postgres takes no connections yet ($(why))"
      fi
    else
      why_not="$RUNTIME does not answer ($(why))"
    fi
    left=$(( WAIT_RUNTIME - ($(date -u +%s) - t0) ))
    [ "$left" -gt 0 ] || fail "$why_not"
    [ "$said" = 1 ] || { say "$why_not: waiting up to $WAIT_RUNTIME s"; said=1; }
    s=15; [ "$left" -ge "$s" ] || s="$left"
    sleep "$s" 9>&- &
    CHILD=$!; wait "$CHILD" || true; CHILD=""
  done
  [ "$(printf '%s\n' "$ids" | wc -l | tr -d ' ')" = 1 ] || fail "$PROJECT has more than one running postgres container"
  PG="$ids"
  run_bg "$RUNTIME" exec "$PG" printenv POSTGRES_DB > "$WORK/out" || fail "$PROJECT's postgres does not answer ($(why))"
  DB="$(cat "$WORK/out")"
  [[ "$DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || fail "$PROJECT's postgres names no usable database (POSTGRES_DB)"
}

# A restore test is due: it is set up, none has passed in 30 days or the last one failed (test_failing), and none was
# tried in the last 20 hours (a test that failed is tried again a day later, not at every login).
test_due() {
  local now ok_at at
  identity_set || return 1
  now="$(date -u +%s)"; ok_at="$(tval restore_test_ok_at)"; at="$(tval restore_test_at)"
  # Due a month after the last pass, or, after a failure, a day later (below) whatever the last pass's age.
  test_failing || [ -z "$ok_at" ] || [ $((now - ok_at)) -ge $((30 * 86400)) ] || return 1
  [ -z "$at" ] || [ $((now - at)) -ge $((20 * 3600)) ] || return 1
  return 0
}

# tq SQL WHAT: TVAL is psql's one answer in the scratch postgres, or the test fails naming WHAT.
tq() {
  TVAL=""
  run_bg "$RUNTIME" exec "$RT_CONTAINER" timeout -s INT "$STEP_TIMEOUT" psql -U postgres -d restore -X -tAc "$1" > "$WORK/q" \
    || fail "$2 could not be read in the scratch postgres ($(why))"
  IFS= read -r TVAL < "$WORK/q" || true
}

# The image the scratch postgres runs: the image id of the project's running postgres, so exactly what runs and with
# nothing to pull; or, with none running (the brain down), the one its compose file names. IMG is the answer, and
# LIVE_BYTES the running database's size where it can be read (a restore of it takes about as much), else nothing.
rt_image() {
  local ids n line st
  IMG=""; LIVE_BYTES=""
  if run_bg "$RUNTIME" ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=postgres" --filter "label=com.docker.compose.oneoff=False" > "$WORK/out"; then
    ids="$(sed '/^[[:space:]]*$/d' "$WORK/out")"
  else fail "$RUNTIME does not answer ($(why))"
  fi
  n=0; [ -z "$ids" ] || n="$(printf '%s\n' "$ids" | wc -l | tr -d ' ')"
  [ "$n" -le 1 ] || fail "$PROJECT has more than one running postgres container"
  if [ "$n" = 1 ]; then
    run_bg "$RUNTIME" inspect --format '{{.Image}}' "$ids" > "$WORK/out" || fail "the image of $PROJECT's postgres could not be read ($(why))"
    line="$(sed '/^[[:space:]]*$/d' "$WORK/out")"
    # Read on the live brain, so held to 30 seconds inside its container and 60 outside; unread, four times the copy.
    st="$STEP_TIMEOUT"; STEP_TIMEOUT=60
    # shellcheck disable=SC2016 # the container's shell expands $POSTGRES_DB, not this one
    if run_bg "$RUNTIME" exec "$ids" sh -c 'timeout -s INT 30 psql -U postgres -d "$POSTGRES_DB" -X -tAc "SELECT pg_database_size(current_database())"' > "$WORK/live" 2>/dev/null; then
      LIVE_BYTES="$(tr -d '[:space:]' < "$WORK/live")"; num "$LIVE_BYTES" || LIVE_BYTES=""
    fi
    STEP_TIMEOUT="$st"
  else
    # compose's error text can quote a value of the env file: it stays in this run's own directory, never in the log.
    run_bg "$RUNTIME" compose --env-file "$ENV_FILE" -f "$HERE/compose.yaml" config --images postgres < /dev/null > "$WORK/out" \
      || fail "$PROJECT's postgres is not running, and compose could not name its image: $(config_quiet "$ENV_FILE") shows why"
    line="$(sed '/^[[:space:]]*$/d' "$WORK/out")"
  fi
  # One line, the image, its own white space trimmed: anything more is refused, never joined into a name.
  if [ -z "$line" ] || [ "$(printf '%s\n' "$line" | wc -l | tr -d ' ')" != 1 ]; then fail "$RUNTIME named no single image for $PROJECT's postgres"; fi
  IMG="$(printf '%s' "$line" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  [[ "$IMG" =~ ^[A-Za-z0-9][A-Za-z0-9._/:@-]*$ ]] || fail "$PROJECT's postgres names no image the test can run"
}

# What a killed test left: containers carrying the test's labels (this project, these backups) and its names, alone,
# removed with their volumes. `sweep_left soft`, in a backup's run: a failure is said, and the backup goes on.
sweep_left() {
  local n st="$STEP_TIMEOUT"
  # In a backup's run, a minute for each call: a runtime slow to list must not hold the backup back an hour.
  [ "${1:-}" != soft ] || STEP_TIMEOUT=60
  if ! run_bg "$RUNTIME" ps -a --filter "label=org.openbrain.backup.restore-test=$PROJECT" --filter "label=org.openbrain.backup.dir=$DIRTAG" --format '{{.Names}}' > "$WORK/left"; then
    if [ "${1:-}" = soft ]; then say "the containers a killed restore test left could not be listed ($(why))"; STEP_TIMEOUT="$st"; return 0; fi
    fail "$RUNTIME could not list the containers an earlier test left ($(why))"
  fi
  while IFS= read -r n <&3 || [ -n "$n" ]; do
    [[ "$n" =~ ^${PROJECT}-restore-test-[0-9]{8}T[0-9]{6}Z$ ]] || continue
    if run_bg "$RUNTIME" rm -f -v "$n" > /dev/null; then say "removed $n, left by a restore test that was killed"
    elif [ "${1:-}" = soft ]; then say "$n, left by a restore test that was killed, could not be removed ($(why))"
    else fail "$n, left by an earlier test, could not be removed ($(why))"
    fi
  done 3< "$WORK/left"
  STEP_TIMEOUT="$st"
}

# Free KiB on the filesystem holding a path, from df's available column: the one before the capacity's `NN%`, as a
# device name can hold a space. Reads df's answer on stdin; prints nothing it can't read.
df_free() { awk 'NR == 2 { for (i = NF; i > 1; i--) if ($i ~ /%$/) { print $(i - 1); exit } }'; }

# Why pg_restore failed, without a thought's text: its own last `error:` line alone (a COPY's CONTEXT and DETAIL lines
# quote the row's values raw, quotes inside them unescaped), cut at the first quote or parenthesis, since the error can
# quote a value too; or the time limit.
restore_why() {
  local l=""
  if [ "$TIMED" = 1 ]; then why; return 0; fi
  [ ! -s "$WORK/err" ] || l="$(LC_ALL=C grep -a '^pg_restore: error:' "$WORK/err" | tail -n 1 | LC_ALL=C sed -E "s/[\"'(].*$/…/" | LC_ALL=C cut -c 1-200)"
  printf '%s' "${l:-pg_restore gave no error line}"
}

# The restore test (the header says each step). RT marks what follows as the test's, for fail() and the exit trap.
restore_test() {
  local svc file key size best="" bsize="" bkey t a mt ma tl th al ah got i n free_kb need_kb stamp nearest hits from t0 st rdb_kb rdb_from IDENTITY
  RT=1
  say "restore test of $PROJECT: the newest off-machine copy into a scratch postgres"
  # The attempt, recorded first, with no copy yet: a failure before one is chosen names none, and a test that stops on
  # anything unforeseen is tried again a day later too.
  status_put "restore_test=started" "restore_test_at=$(date -u +%s)" "restore_test_copy=" "restore_test_counts=" "restore_test_searches=" \
    || fail "the status file could not be written"
  RT_STARTED=1
  settings
  # The age private key: that it is there, checked now; read only just before age needs it (below).
  svc="$(confv AGE_IDENTITY_KEYCHAIN)"; file="$(confv AGE_IDENTITY_FILE)"
  if [ -n "$svc" ]; then
    [ -z "$file" ] || fail "the settings name both AGE_IDENTITY_KEYCHAIN and AGE_IDENTITY_FILE: keep one"
    [[ "$svc" =~ ^[A-Za-z0-9._-]+$ ]] || fail "the settings' AGE_IDENTITY_KEYCHAIN is no service name"
    # Without -w, security prints the item's attributes and not its secret.
    run_bg security find-generic-password -s "$svc" -a age > /dev/null \
      || fail "the Keychain holds no item with service $svc and account age, or would not hand it over ($(why))"
  elif [ -n "$file" ]; then
    private_file "$file" AGE_IDENTITY_FILE
    grep -q '^AGE-SECRET-KEY-' "$file" || fail "the age private key from the settings holds no line AGE-SECRET-KEY-…"
  else fail "the settings name neither AGE_IDENTITY_KEYCHAIN nor AGE_IDENTITY_FILE: the restore test needs the age private key (deploy/README.md, \"Backups\")"
  fi

  rt_image
  sweep_left

  # The newest daily copy, by its name: the names carry their UTC time.
  s3 s3api list-objects-v2 --bucket "$BUCKET" --prefix "$PREFIX/$PROJECT/daily/$PROJECT-nightly-" --query 'Contents[].[Key,Size]' --output text > "$WORK/list" \
    || fail "the copies under s3://$BUCKET/$PREFIX/$PROJECT/daily/ could not be listed ($(why))"
  while IFS=$'\t' read -r key size || [ -n "$key" ]; do
    [ "${key%/*}" = "$PREFIX/$PROJECT/daily" ] || continue
    n="${key##*/}"
    [[ "$n" =~ ^${PROJECT}-nightly-[0-9]{8}T[0-9]{6}Z\.dump\.age$ ]] || continue
    num "$size" || continue
    if [ -z "$best" ] || [[ "$n" > "$best" ]]; then best="$n"; bkey="$key"; bsize="$size"; fi
  done < "$WORK/list"
  [ -n "$best" ] || fail "no off-machine copy of $PROJECT is under s3://$BUCKET/$PREFIX/$PROJECT/daily/"
  # The copy, recorded as soon as it is chosen, so status names the copy a failure was about.
  status_put "restore_test_copy=s3://$BUCKET/$bkey" || fail "the status file could not be written"

  # The counts the dump recorded: the copy's own metadata, which must agree with the status file's where that names the
  # same dump; a copy uploaded before uploads carried them, the status file's alone.
  s3 s3api head-object --bucket "$BUCKET" --key "$bkey" --query '[Metadata.thoughts,Metadata.audit]' --output text > "$WORK/out" \
    || fail "s3://$BUCKET/$bkey could not be read ($(why))"
  IFS=$'\t' read -r mt ma < "$WORK/out" || true
  t=""; a=""
  if [ "$best" = "$(status_get dump).age" ]; then t="$(status_get thoughts)"; a="$(status_get audit)"; fi
  if [[ "$mt" =~ ^[0-9]+:[0-9]+$ ]] && [[ "$ma" =~ ^[0-9]+:[0-9]+$ ]]; then
    if [ -n "$t" ] && { [ "$t" != "$mt" ] || [ "$a" != "$ma" ]; }; then
      fail "s3://$BUCKET/$bkey says it holds thoughts $mt and audit events $ma, where the status file recorded $t and $a for that dump"
    fi
    t="$mt"; a="$ma"; from="its own metadata"
  else from="the status file (the copy carries none)"
  fi
  [ -n "$t$a" ] || fail "no counts are recorded for $best (not on the copy, nor in the status file), so a restore of it can't be checked"
  # A count the dump's run could not read is recorded as `unread`; a copy with one can't be checked.
  if [[ ! "$t" =~ ^([0-9]+):([0-9]+)$ ]] || ! num "${BASH_REMATCH[1]}" || ! num "${BASH_REMATCH[2]}"; then
    fail "the thoughts' counts recorded for $best are not two numbers (${t:-none}): the dump's run could not read them, so a restore of it can't be checked"
  fi
  tl="${BASH_REMATCH[1]}"; th="${BASH_REMATCH[2]}"
  if [[ ! "$a" =~ ^([0-9]+):([0-9]+)$ ]] || ! num "${BASH_REMATCH[1]}" || ! num "${BASH_REMATCH[2]}"; then
    fail "the audit events' counts recorded for $best are not two numbers (${a:-none}): the dump's run could not read them, so a restore of it can't be checked"
  fi
  al="${BASH_REMATCH[1]}"; ah="${BASH_REMATCH[2]}"

  # Room on this machine's disk for the copy and its decrypted dump at once, and for the restored database (four times
  # the copy, or the live database's size where rt_image read a larger one): on a Mac the runtime's storage is the
  # podman machine's disk, a file on this disk that grows as the restore writes. Plus the reserve.
  free_kb="$(df -Pk "$DIR" 2>/dev/null | df_free)" || free_kb=""
  num "$free_kb" || fail "the free space on $DIR's disk could not be read"
  rdb_kb=$(( 4 * bsize / 1024 )); rdb_from="four times the copy"
  if [ -n "$LIVE_BYTES" ] && [ $(( LIVE_BYTES / 1024 )) -gt "$rdb_kb" ]; then rdb_kb=$(( LIVE_BYTES / 1024 )); rdb_from="the live database's size"; fi
  need_kb=$(( 2 * bsize / 1024 + rdb_kb + RESERVE_MB * 1024 ))
  [ "$free_kb" -ge "$need_kb" ] || fail "the disk holding $DIR has $((free_kb / 1024)) MiB free and the test needs $((need_kb / 1024)) MiB (the copy, its decrypted dump and the restored database at $rdb_from, plus a reserve of $RESERVE_MB MiB)"

  # Download, with the stored checksum checked where the provider gives one for the whole object.
  s3 s3api get-object --bucket "$BUCKET" --key "$bkey" --checksum-mode ENABLED "$WORK/copy.age" > "$WORK/out" \
    || fail "s3://$BUCKET/$bkey could not be downloaded ($(why))"
  got="$(wc -c < "$WORK/copy.age" | tr -d ' ')"
  [ "$got" = "$bsize" ] || fail "s3://$BUCKET/$bkey downloaded as $got bytes where the listing says $bsize"
  [ "$(head -c 21 "$WORK/copy.age")" = "age-encryption.org/v1" ] || fail "s3://$BUCKET/$bkey is no age file"

  # Decrypt. age authenticates what it decrypts, so a copy cut short or changed fails here. A key from the Keychain is
  # written to a file of this run's own for age, and removed as soon as age is done with it.
  if [ -n "$svc" ]; then
    IDENTITY="$WORK/identity"
    run_bg security find-generic-password -s "$svc" -a age -w > "$IDENTITY" \
      || fail "the Keychain holds no item with service $svc and account age, or would not hand it over ($(why))"
    grep -q '^AGE-SECRET-KEY-' "$IDENTITY" || fail "the age private key from the settings holds no line AGE-SECRET-KEY-…"
  else IDENTITY="$file"
  fi
  i=0; run_bg age --decrypt -i "$IDENTITY" -o "$WORK/copy.dump" "$WORK/copy.age" || i=$?
  [ "$IDENTITY" != "$WORK/identity" ] || rm -f "$IDENTITY"
  IDENTITY=""
  [ "$i" = 0 ] || fail "age could not decrypt s3://$BUCKET/$bkey with the settings' private key ($(why)): is it the private key of AGE_RECIPIENT?"
  rm -f "$WORK/copy.age"

  # The scratch postgres, on no network, with the stack's own /dev/shm (an HNSW index is rebuilt in it). Its data is an
  # anonymous volume, removed with it (rm -v).
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  RT_CONTAINER="$PROJECT-restore-test-$stamp"
  run_bg "$RUNTIME" run -d --name "$RT_CONTAINER" --network none --shm-size 1g --label "org.openbrain.backup.restore-test=$PROJECT" --label "org.openbrain.backup.dir=$DIRTAG" \
    -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=restore "$IMG" > "$WORK/out" \
    || fail "a scratch postgres could not be started from $IMG ($(why))"
  # Ready is postgres taking connections over TCP, as the stack's own healthcheck asks: while the image sets the
  # database up, it runs a temporary server on the socket alone. Asks a second apart, each held to 10 seconds, for two
  # minutes by the clock.
  i=0; t0="$(date -u +%s)"; st="$STEP_TIMEOUT"; STEP_TIMEOUT=10
  until run_bg "$RUNTIME" exec "$RT_CONTAINER" pg_isready -q -h 127.0.0.1 -U postgres -d restore; do
    i=$((i + 1))
    if [ $(( $(date -u +%s) - t0 )) -ge 120 ]; then
      n="$(why)"; STEP_TIMEOUT="$st"; fail "the scratch postgres took no connections in two minutes ($i asks; $n)"
    fi
    sleep 1 9>&- &
    CHILD=$!; wait "$CHILD" || true; CHILD=""
  done
  STEP_TIMEOUT="$st"
  # Room in the runtime's own storage, which the live brain's data shares, for the restored database (as reckoned
  # above): a test must never fill the disk the live brain writes to.
  run_bg "$RUNTIME" exec "$RT_CONTAINER" df -Pk /var/lib/postgresql/data > "$WORK/out" || fail "the free space in $RUNTIME's storage could not be read ($(why))"
  free_kb="$(df_free < "$WORK/out")"
  num "$free_kb" || fail "the free space in $RUNTIME's storage could not be read"
  need_kb=$(( rdb_kb + RESERVE_MB * 1024 ))
  [ "$free_kb" -ge "$need_kb" ] || fail "$RUNTIME's storage, which the live brain's data shares, has $((free_kb / 1024)) MiB free and the restore needs $((need_kb / 1024)) MiB ($rdb_from, plus a reserve of $RESERVE_MB MiB)"
  say "restoring $best into $RT_CONTAINER (the counts from $from)"
  run_bg "$RUNTIME" exec -i "$RT_CONTAINER" timeout "$STEP_TIMEOUT" pg_restore -U postgres -d restore --no-owner --no-privileges --exit-on-error < "$WORK/copy.dump" \
    || fail "pg_restore could not restore $best ($(restore_why))"
  rm -f "$WORK/copy.dump"

  # The counts. thought_audit only grows, so the dump's lies within the two recorded. A thought can be added or removed
  # during the dump, but every change to one appends an audit event in the same transaction
  # (docs/event-log-as-truth.md), so the thoughts can differ from the count before by no more than the events the dump
  # holds beyond that count's, and from the count after by no more than the events written after the dump. The audit
  # events were counted before the thoughts at the start, and after them at the end, so a write between two counts only
  # widens the room.
  tq "SELECT count(*) FROM thought_audit" "the audit events' count"
  num "$TVAL" || fail "the audit events' count in the restore is no number (${TVAL:-nothing})"
  if [ "$TVAL" -lt "$al" ] || [ "$TVAL" -gt "$ah" ]; then fail "the restore holds $TVAL audit events, where the dump recorded $al, then $ah"; fi
  a="$TVAL"
  tq "SELECT count(*) FROM thoughts" "the thoughts' count"
  num "$TVAL" || fail "the thoughts' count in the restore is no number (${TVAL:-nothing})"
  t="$TVAL"
  # A copy that carries no counts was uploaded before this test was added, by a run that counted the thoughts before
  # the audit events at the start: a write between those two counts is in the audit count alone, so only the count
  # after bounds its thoughts.
  if { [ "$from" != "the status file (the copy carries none)" ] && [ $(( t > tl ? t - tl : tl - t )) -gt $(( a - al )) ]; } \
    || [ $(( t > th ? t - th : th - t )) -gt $(( ah - a )) ]; then
    fail "the restore holds $t thoughts, where the dump recorded $tl, then $th, and $((a - al)) audit events were written between the first count and the dump, $((ah - a)) after it"
  fi

  # The searches. Y is a thought the vector search returns; searched for by its own embedding, it must come first, and
  # the keyword search must find a word of it. A brain with no embedded thought has nothing to search.
  tq "SELECT count(*) FROM thoughts WHERE embedding IS NOT NULL" "the embedded thoughts' count"
  if [ "$TVAL" = 0 ]; then
    say "the restore holds no thought with an embedding: no search to run"
    hits="no search ran: no thought holds an embedding"
  else
    tq "WITH y AS (SELECT id FROM match_thoughts((SELECT embedding FROM thoughts WHERE embedding IS NOT NULL ORDER BY created_at DESC LIMIT 1), 0.0, 1)) SELECT coalesce((SELECT (m.similarity > 0.9999)::text FROM match_thoughts((SELECT embedding FROM thoughts WHERE id = (SELECT id FROM y)), 0.0, 1) m), 'none')" "the vector search"
    nearest="$TVAL"
    # By similarity, not id: a thought whose embedding another shares can come second to its twin.
    [ "$nearest" = true ] || fail "the vector search (match_thoughts) did not find a thought's own embedding at similarity 1 (it answered ${nearest:-nothing})"
    tq "WITH y AS (SELECT id FROM match_thoughts((SELECT embedding FROM thoughts WHERE embedding IS NOT NULL ORDER BY created_at DESC LIMIT 1), 0.0, 1)), w AS (SELECT x AS word FROM y JOIN thoughts t ON t.id = y.id, regexp_split_to_table(lower(t.content), '[^a-z]+') x WHERE length(x) >= 5 LIMIT 1) SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM w) THEN 'noword' ELSE (SELECT count(*) FROM w, search_thoughts_keyword(w.word))::text END" "the keyword search"
    hits="$TVAL"
    if [ "$hits" = noword ]; then
      say "the thought searched for holds no word of five letters: no keyword search"
      hits="the vector search found a thought's own embedding at similarity 1; no keyword search ran (that thought holds no word of five letters)"
    elif ! num "$hits" || [ "$hits" = 0 ]; then fail "the keyword search (search_thoughts_keyword) found nothing for a word of the thought the vector search returned"
    else hits="the vector search found a thought's own embedding at similarity 1, and the keyword search $hits for a word of it"
    fi
  fi

  run_bg "$RUNTIME" rm -f -v "$RT_CONTAINER" > /dev/null || fail "the scratch postgres $RT_CONTAINER could not be removed ($(why))"
  RT_CONTAINER=""
  status_put "restore_test=ok" "restore_test_at=$(date -u +%s)" "restore_test_ok_at=$(date -u +%s)" "test_failed_at=" "test_failed_why=" \
    "restore_test_counts=thoughts $t (recorded $tl:$th), audit events $a ($al:$ah), counts from $from" "restore_test_searches=$hits" \
    || fail "the status file could not be written"
  say "restore test passed: s3://$BUCKET/$bkey restored, thoughts $t (recorded $tl then $th), audit events $a ($al then $ah); $hits"
  RT=0
}

# restore-test: the test alone, under the lock.
if [ "$CMD" = restore-test ]; then restore_test; exit 0; fi

if [ "$IF_DUE" = 1 ]; then
  at="$(tval dump_at)"
  if [ -n "$at" ] && [ -f "$DIR/$(status_get dump)" ] && [ $(( $(date -u +%s) - at )) -lt $((20 * 3600)) ]; then
    say "the newest good dump, $(status_get dump), is under 20 hours old: no dump taken."
    if owed; then
      say "its off-machine copy is owed: uploading it"
      offsite "$(status_get dump)"
      status_put "backup_ok_at=$(date -u +%s)" "backup_failed_at=" || fail "the status file could not be written"
    fi
    sweep_left soft
    status_put "last_run=ok" "last_run_at=$(date -u +%s)" || fail "the status file could not be written"
    if test_due; then restore_test; fi
    w="$(stale_words)"
    if [ -n "$w" ]; then warn "$w"; exit 1; fi
    exit 0
  fi
fi

# 2. (find_pg, defined above, called here.) Then what a killed restore test left, so no scratch postgres outlives it
# until the next test, a month on.
find_pg
sweep_left soft
qval() {  # qval SQL: QVAL is psql's one answer, or nothing, and QWHY the reason for nothing
  QVAL=""; QWHY=""
  # INT, so psql cancels its query as it ends; a lock is waited on a minute at most, and psql says so. The limit goes in
  # PGOPTIONS, not a SET before the query: psql 15 and later prints each statement's result, so the answer would follow
  # a line "SET".
  if ! run_bg "$RUNTIME" exec -e "PGOPTIONS=-c lock_timeout=60s" "$PG" timeout -s INT "$STEP_TIMEOUT" psql -U postgres -d "$DB" -X -tAc "$1" > "$WORK/q"; then
    [ "$TIMED" = 0 ] || fail "psql ran past --step-timeout, $STEP_TIMEOUT s, and was stopped"
    QWHY="$(why)"
    return 0
  fi
  IFS= read -r QVAL < "$WORK/q" || true
}
count() { qval "SELECT count(*) FROM $1"; if num "$QVAL"; then COUNT="$QVAL"; else COUNT=unread; fi; }

# 3. Room on the disk: twice the last good dump (it and its encrypted copy stand at once), or on a first run the
# database's size, plus the reserve.
expect="$(status_get dump_bytes)"
if num "$expect"; then need_bytes=$((2 * expect)); room="twice the last dump's $((expect / 1048576)) MiB"
else
  qval 'SELECT pg_database_size(current_database())'
  num "$QVAL" || fail "neither the last dump's size nor the database's could be read (${QWHY:-psql gave no number}), so the room needed is unknown"
  need_bytes="$QVAL"; room="the database's $((QVAL / 1048576)) MiB, on a first run"
fi
free_kb="$(df -Pk "$DIR" 2>/dev/null | df_free)" || free_kb=""
num "$free_kb" || fail "the free space on $DIR's disk could not be read"
need_kb=$(( need_bytes / 1024 + RESERVE_MB * 1024 ))
[ "$free_kb" -ge "$need_kb" ] || fail "the disk holding $DIR has $((free_kb / 1024)) MiB free and a dump needs $((need_kb / 1024)) MiB ($room, plus a reserve of $RESERVE_MB MiB): nothing was dumped"

# 4. The dump, into a file of this run's own, checked, then renamed into place.
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="$PROJECT-nightly-$stamp.dump"
[ ! -e "$DIR/$NAME" ] || fail "$DIR/$NAME is there already"
# The audit events first, then the thoughts; after the dump the other way round. Every change to a thought appends an
# event in its transaction, so a write between two counts only widens the room the restore test allows (restore_test).
count thought_audit; audit_before="$COUNT"
count thoughts; thoughts_before="$COUNT"
TMP_DUMP="$(mktemp "$DIR/.$NAME.XXXXXX")" || { TMP_DUMP=""; fail "a file of this run's own could not be made in $DIR"; }
say "dumping $PROJECT's database $DB"
# INT, so pg_dump cancels its query as it ends; its locks are waited on a minute at most.
run_bg "$RUNTIME" exec "$PG" timeout -s INT "$STEP_TIMEOUT" pg_dump --lock-wait-timeout=60s -U postgres -Fc "$DB" >> "$TMP_DUMP" || fail "pg_dump failed ($(why)); the partial file was removed"
[ -s "$TMP_DUMP" ] || fail "pg_dump wrote nothing; the empty file was removed"
# --list stops reading once it has the table of contents. The rest is drained in the container, so the runtime never
# meets a closed pipe (podman then logs "connection reset by peer"), and pg_restore's own status is returned.
# shellcheck disable=SC2016 # the container's shell expands $?, not this one
run_bg "$RUNTIME" exec -i "$PG" timeout "$STEP_TIMEOUT" sh -c 'pg_restore --list; s=$?; cat > /dev/null; exit "$s"' < "$TMP_DUMP" > "$WORK/listing" \
  || fail "pg_restore could not read the dump ($(why)); it was removed"
grep -qE '^[0-9]+; [0-9]+ [0-9]+ TABLE DATA public thoughts ' "$WORK/listing" || fail "the dump lists no data for the thoughts table; it was removed"
# --list reads the table of contents alone, which comes first: a dump cut short after it would pass. A whole read.
run_bg "$RUNTIME" exec -i "$PG" timeout "$STEP_TIMEOUT" pg_restore -f /dev/null < "$TMP_DUMP" || fail "pg_restore could not read the dump to its end ($(why)); it was removed"
count thoughts; thoughts_after="$COUNT"
count thought_audit; audit_after="$COUNT"
mv "$TMP_DUMP" "$DIR/$NAME" || fail "the dump could not be renamed into place"
TMP_DUMP=""
bytes="$(wc -c < "$DIR/$NAME" | tr -d ' ')"
status_put "dump=$NAME" "dump_at=$(date -u +%s)" "dump_bytes=$bytes" \
  "thoughts=$thoughts_before:$thoughts_after" "audit=$audit_before:$audit_after" "counts_order=audit-first:$NAME" || fail "the status file could not be written, so the new dump $NAME is not recorded"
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
# A backup taken, for the brain's item: the dump, and its copy unless --local-only (which counts no copy).
status_put "backup_ok_at=$(date -u +%s)" "backup_failed_at=" || fail "the status file could not be written"

# 7. The run went well: recorded, then the restore test where one is due. 8. What is stale is said all the same.
status_put "last_run=ok" "last_run_at=$(date -u +%s)" || fail "the status file could not be written"
if test_due; then restore_test; fi
w="$(stale_words)"
if [ -n "$w" ]; then warn "$w"; exit 1; fi
say "done: $NAME"

#!/usr/bin/env bash
# Upgrade a standing canary in place to a commit of main, keeping its database (SMD-4605).
#
# `canary.sh up` brings a canary level with the checkout it is run from (SMD-3155). This is what goes around that
# call when the checkout is to be a newer commit of main: the guards before it, the tree it is run from, a dump of
# the canary's database, and the checks after it.
#
#   deploy/canary-upgrade.sh [options] TARGET
#
#   TARGET              a commit of main (a sha, full or short, or any name git resolves in this checkout), or `main`
#                       for main's head as fetched now
#   --plan              read and say only: what the canary runs, what TARGET brings (the first-parent commits, the
#                       migrations it adds, how much changed under deploy/), and the first refusal of steps 1 to 3,
#                       where there is one. It fetches main's remote and reads the canary's database; it starts, stops
#                       and makes nothing, and runs no census
#   --from LIVE         what the canary is expected to run now: its commit (a sha, full or short, or a tag on it) or
#                       its whole stamp. For a command written at one time and run at another: refused when the
#                       canary runs another. A canary whose api already runs a clean build of TARGET is taken for
#                       this command's own work, in whole or in part, and is not held to it
#   --redo              run the tree's `canary.sh up` again though every service already runs TARGET: for a
#                       `canary.sh up` that failed at its end (a held pass), once its cause is mended. The tree is
#                       checked and the database dumped again first. Where a service does not run TARGET yet it adds
#                       nothing: the upgrade goes on without it
#   --sql FILE          a census: FILE is run on the canary's database before the upgrade and after it, its output
#                       shown, in a session that is read-only unless FILE itself says otherwise
#                       (default_transaction_read_only). One that fails says so and stops nothing. None is run
#                       for a plan, or of a canary already there
#   --sql-var N=V       a psql variable for --sql's file (psql -v), as often as needed
#   --env-file PATH     the running stack's env file, stable's (default deploy/.env beside this script; a worktree
#                       has none, so name it), handed to canary.sh, which finds the canary by it
#   --canary-env-file PATH, --stable-project NAME
#                       canary.sh's own, handed to it as given, for a canary that was stood up with them
#   --runtime NAME      docker or podman (default: docker when it is on PATH, else podman, as canary.sh)
#   --trees DIR         where the tree the canary is built from is made, as DIR/canary-<first 7 of TARGET> (default:
#                       beside the tree the canary runs from now)
#   --backups DIR       where the dump goes (default $XDG_DATA_HOME/open-brain/backups, or under ~/.local/share)
#   --main REF          the branch a target must be on (default origin/main); its remote is fetched first
#
# In order. Steps 1 to 3 fetch main's remote, and otherwise make nothing and change nothing: "nothing was changed"
# in a refusal there means the canary, the trees and the dumps. A refusal there is exit 2.
#   1. Finds the canary as canary.sh names it for the env file, reads what it runs (its api's commit stamp), fetches
#      main's remote and resolves TARGET. Where its api, MCP server, coordinator and GUI (where there is one) all
#      run TARGET from a clean tree, there is nothing to upgrade: step 7's checks are made, and that is all (--redo
#      goes on all the same).
#   2. Refuses a TARGET that does not contain the commit the api's stamp names, or any other service's (a
#      rollback; a service other than the api whose stamp names no commit here is not held), or that main does
#      not contain; and, with --from, a canary that runs something else.
#   3. Says what TARGET brings, and reads what the upgrade needs: a tree already there for TARGET must be this
#      repository's worktree at it, without changes, and readable by others in all that git does not ignore; the
#      canary's Postgres must answer, and its ledger must not be past TARGET's last migration (a database an
#      upgrade to a newer commit migrated before it failed: the older tree would run on the newer schema).
#      --plan ends here, at the first refusal or with none.
#   4. Makes the tree, a detached worktree at TARGET, under umask 022 whatever the caller's: the images copy its
#      modes and their processes read it as another user.
#   5. Dumps the canary's database (pg_dump -Fc, mode 0600, its directory 0700 where this makes it). The canary
#      still serves then: what it writes between the dump and canary.sh's stopping its writers is not in the dump.
#      Then the canary's stamp is read again: one another session moved meanwhile is left alone.
#   6. Runs that tree's `deploy/canary.sh up --no-refresh` with the env file, under umask 022: the canary's rows are
#      kept, never replaced by stable's. The shell's OB1_GIT_SHA is not handed on: the stamp is the tree's own.
#   7. Checks: api, mcp, coordinator and the GUI (app, where there is one) are each in the running state, each
#      built from TARGET's clean tree; the ledger's highest migration is TARGET's last; no fewer thoughts than
#      before; and the coordinator has stamped its row (heartbeat:coordinator) as this container, saying, where it
#      holds a relay to the host's slot broker, that the broker answers. The row is one not ended and under
#      three minutes old (past that the brain itself calls it stale), read up to thirty times two seconds apart,
#      and once where the canary was already there or the up failed. A canary already there has no count of
#      thoughts from before to compare.
# The tree the canary ran from before is left where it is.
#
# Left to each upgrade, when it applies: the census for --sql, and a look at deploy/.env.example between the two
# commits for a setting the canary's own env file should gain (step 3 says whether deploy/ changed).
#
# Exit status: 0 done, nothing to do, or a plan. 2 a usage error, or a refusal in steps 1 to 3: nothing was changed.
# 1 a later step failed or a check of step 7 did not hold, of a canary already there too, with --plan or without:
# a stop before the up says what this run left (the tree, the dump); a check's message names the check, and the
# tree and the dump are in the lines above it. A failed `canary.sh up` is 1 whatever its own status (130 aside),
# which is said; its lines say how to go on, and where they say to re-run up, that is this command again with
# --redo and the same commit as TARGET (it needs the canary's api container still there and its Postgres up), or
# the tree's own `canary.sh up --no-refresh`. 130 a Ctrl-C (or a TERM or HUP, each once the command in hand has
# ended: sent to this script alone, not to its process group, that is the end of a whole `canary.sh up`, and the
# message says whether that up ended well). Before the up this run has changed nothing of the canary's, and a
# dump half written is removed; during the up, canary.sh's own lines say what it left; after it, the checks are
# cut short.
set -euo pipefail
unset CDPATH
# canary.sh stamps the build with the shell's OB1_GIT_SHA where one is set: an upgrade's stamp is its tree's.
unset OB1_GIT_SHA
# git is asked of the repository this script sits in and of the tree it makes, whatever the caller's shell names.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_NAMESPACE GIT_OBJECT_DIRECTORY

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//' >&2
  exit 2
}

ENV_FILE="$HERE/.env"
RUNTIME=""
TREES=""
BACKUPS=""
MAIN="origin/main"
PLAN=0
REDO=0
FROM=""
SQL=""
SQL_VARS=()
# canary.sh's own options, handed on as given.
PASS=()
TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from|--sql|--sql-var|--env-file|--canary-env-file|--stable-project|--runtime|--trees|--backups|--main)
      [ $# -ge 2 ] && [ -n "${2//[[:space:]]/}" ] && [ "${2#--}" = "$2" ] || { echo "$1 takes a value." >&2; exit 2; }
      case "$1" in
        --from) FROM="$2" ;;
        --sql) SQL="$2" ;;
        --sql-var) SQL_VARS+=(-v "$2") ;;
        --env-file) ENV_FILE="$2" ;;
        --canary-env-file|--stable-project) PASS+=("$1" "$2") ;;
        --runtime) RUNTIME="$2" ;;
        --trees) TREES="$2" ;;
        --backups) BACKUPS="$2" ;;
        --main) MAIN="$2" ;;
      esac
      shift 2 ;;
    --plan) PLAN=1; shift ;;
    --redo) REDO=1; shift ;;
    -h|--help) usage ;;
    -*) echo "unknown argument: $1" >&2; usage ;;
    *) [ -z "$TARGET" ] || { echo "one TARGET: $TARGET, or $1." >&2; exit 2; }; TARGET="$1"; shift ;;
  esac
done
[ -n "$TARGET" ] || usage
[ "$PLAN" = 0 ] || [ "$REDO" = 0 ] || { echo "--plan changes nothing and --redo runs the up: one or the other." >&2; exit 2; }
[ -z "$SQL" ] || { [ -f "$SQL" ] && [ -r "$SQL" ]; } || { echo "--sql: $SQL is not a file this can read." >&2; exit 2; }
[ -z "$SQL" ] || SQL="$(cd "$(dirname "$SQL")" && pwd)/$(basename "$SQL")"
[ "${#SQL_VARS[@]}" -eq 0 ] || [ -n "$SQL" ] || { echo "--sql-var goes with --sql." >&2; exit 2; }
case "$MAIN" in ?*/?*) ;; *) echo "--main takes a remote's branch, as origin/main: $MAIN" >&2; exit 2 ;; esac
[ -f "$ENV_FILE" ] || { echo "no env file at $ENV_FILE — name the running stack's with --env-file (deploy/.env is gitignored, so a worktree has none)." >&2; exit 2; }
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"
if [ -z "$BACKUPS" ]; then
  if [ -n "${XDG_DATA_HOME:-}" ]; then BACKUPS="$XDG_DATA_HOME/open-brain/backups"
  elif [ -n "${HOME:-}" ]; then BACKUPS="$HOME/.local/share/open-brain/backups"
  else echo "neither XDG_DATA_HOME nor HOME is set: name the dump's directory with --backups." >&2; exit 2
  fi
fi
# lib.sh's runtime pick, shared with canary.sh and tier.sh (SMD-4335), tested for once the arguments are read, so
# --help and a usage error answer without it: the file is tested for, and parsed by this bash, before it is
# sourced, as those two test for it, since a `.` that fails says only the shell's words.
if ! { [ -f "$HERE/lib.sh" ] && [ -r "$HERE/lib.sh" ] && "$BASH" -n "$HERE/lib.sh"; }; then
  echo "deploy/lib.sh is not beside canary-upgrade.sh (in $HERE), or this bash cannot parse it (its line above): this checkout is not whole." >&2
  exit 2
fi
# shellcheck source=deploy/lib.sh
. "$HERE/lib.sh"
pick_runtime
# The services that carry the build. The GUI is checked where the canary has one.
SERVICES="api mcp coordinator app"

say() { printf '▸ %s\n' "$*"; }
# A refusal in steps 1 to 3, where nothing has been made and nothing of the canary's touched.
refuse() { echo "$1; nothing was changed." >&2; exit 2; }
# What this run made and left, for a stop from step 4 on.
MADE_TREE=0
TREE=""
DUMP=""
left() {
  local l=""
  [ "$MADE_TREE" = 0 ] || l=" the tree $TREE, which this run made;"
  [ -z "$DUMP" ] || [ ! -e "$DUMP" ] || l="$l the dump $DUMP;"
  [ -z "$l" ] || printf ' Left:%s.' "${l%;}"
}
# A stop from step 4 on, before the up: this run changed nothing of the canary's, and what it made is named.
halt() { echo "$1. This run changed nothing of the canary's.$(left)" >&2; exit 1; }
# A Ctrl-C, a TERM or a HUP: said, with what was left, and 130. STEP says where; a dump half written is removed.
STEP="steps 1 to 3"
DUMPING=0
# How canary.sh's up is run again, for each message that points there.
SHORT=""
rerun() { echo "this command again with --redo and $SHORT as TARGET runs canary.sh up from the target's tree again, making the tree where it is not there; it needs the canary's api container still there and its Postgres up. Without them, the way is that tree's own \`canary.sh up --no-refresh\`, with the same --env-file, under umask 022"; }
# $1 is the status of the command that had just ended when the signal was answered.
interrupted() {
  # A second signal while this one is answered would leave the dump half written and nothing said.
  trap "" INT TERM HUP
  [ "$DUMPING" = 0 ] || [ -z "$DUMP" ] || rm -f "$DUMP"
  # A tree git had made by the time it was interrupted is this run's.
  [ "$STEP" != "step 4, the tree" ] || [ ! -e "$TREE" ] || MADE_TREE=1
  case "$STEP" in
    "the up")
      # A signal sent to this script alone does not reach canary.sh, and is answered once its up has ended: the
      # last status is then the up's. `up` holds a failed one's from the line after it on, where the last status
      # is another command's.
      if [ "${1:-1}" = 0 ] && [ "$up" = 0 ]; then echo "a signal reached this script during canary.sh's up, which went on and ended well: the canary is upgraded, and the checks after it were not made. The tree is $TREE and the dump is $DUMP. This command again makes the checks." >&2
      else echo "interrupted during canary.sh's up: its lines above, where it wrote any, say what it left. The tree is $TREE and the dump is $DUMP. Once it is clear what was left, $(rerun)." >&2
      fi ;;
    "the checks of a canary already there") echo "interrupted during the checks of a canary already there: they were cut short. This run changed nothing." >&2 ;;
    "the checks after the up") echo "interrupted after canary.sh's up had ended well, during the checks or the census after them: they were cut short. This command again makes the checks." >&2 ;;
    "the checks after a failed up") echo "interrupted after canary.sh's up had failed (above), during the checks or the census after them: they were cut short. Once the cause is mended, $(rerun)." >&2 ;;
    *) echo "interrupted during $STEP. This run changed nothing of the canary's.$(left)" >&2 ;;
  esac
  exit 130
}
trap 'interrupted $?' INT TERM HUP
# The first line of what a command prints, or nothing where it fails. Read whole, then cut: under pipefail a `head`
# that stops early can fail the pipe that feeds it.
first() { local all; all="$("$@")" || return 0; printf '%s\n' "${all%%$'\n'*}"; }
# The canary's container for a service, by the two labels canary.sh's container_of filters on; unlike it, a stopped
# one too (a canary a failed up left stopped is still the canary), and never a one-off `compose run`, which carries
# the same two (Compose v2 labels it oneoff=True).
box() { first "$RUNTIME" ps -aq --filter "label=com.docker.compose.project=$CANARY" --filter "label=com.docker.compose.service=$1" --filter "label=com.docker.compose.oneoff=False"; }
# docker calls a container between two restarts Running too: its status is asked, as canary.sh asks it.
status_of() { [ -z "$1" ] || "$RUNTIME" inspect --format '{{.State.Status}}' "$1" 2>/dev/null || true; }
running() { [ "$(status_of "$1")" = running ]; }
# NAME's value in a container's environment, or nothing. The environment goes through a pipe that keeps the one
# name: nothing of it is printed but what the caller prints, and the callers print the commit stamp alone.
environment() { "$RUNTIME" inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | sed -n "s/^$2=//p"; }
setting() { [ -n "$1" ] || return 0; first environment "$1" "$2"; }
# The commit a stamp names, or a failure. A stamp is what `git describe --always --dirty` gives: a sha, or a tag, or
# tag-N-gSHA, each with -dirty or without. So a sha is read as one, a tag-N-gSHA by its sha, and anything else as a
# tag alone: a branch's name, or HEAD, is no stamp, though git would resolve it.
commit_of() {
  local s="${1%-dirty}"
  [ -n "$s" ] || return 1
  if [[ "$s" =~ ^[0-9a-f]{4,40}$ ]]; then git -C "$REPO" rev-parse --verify --quiet "$s^{commit}" 2>/dev/null && return 0; fi
  if [[ "$s" =~ -[0-9]+-g([0-9a-f]{4,40})$ ]]; then git -C "$REPO" rev-parse --verify --quiet "${BASH_REMATCH[1]}^{commit}" 2>/dev/null && return 0; fi
  git -C "$REPO" rev-parse --verify --quiet "refs/tags/$s^{commit}" 2>/dev/null
}
# The directory a checkout's objects and refs are kept in, which every worktree of one repository shares. git gives
# it relative to the checkout for a main one.
store_of() { local d; d="$(git -C "$1" rev-parse --git-common-dir 2>/dev/null)" || return 0; case "$d" in /*) printf '%s\n' "$d" ;; *) printf '%s\n' "$1/$d" ;; esac; }
# What is wrong with the tree for TARGET, or nothing. It must be this repository's worktree, rooted where it is
# looked for: git asked in a plain directory answers for whatever checkout encloses it.
tree_problem() {
  local top at changes private kept unread
  top="$(git -C "$TREE" rev-parse --show-toplevel 2>/dev/null)" || { echo "$TREE is there and is no tree of this repository's"; return 0; }
  [ "$top" -ef "$TREE" ] && [ "$(store_of "$TREE")" -ef "$(store_of "$REPO")" ] || { echo "$TREE is there and is no tree of this repository's"; return 0; }
  at="$(git -C "$TREE" rev-parse HEAD 2>/dev/null)" || { echo "$TREE is there and git cannot read its commit"; return 0; }
  [ "$at" = "$TO" ] || { echo "$TREE is not at $TO"; return 0; }
  changes="$(git -C "$TREE" status --porcelain --untracked-files=all 2>/dev/null)" || { echo "$TREE is there and git cannot read its state"; return 0; }
  [ -z "$changes" ] || { echo "$TREE has changes"; return 0; }
  # Readable by others, in all that git does not ignore: an ignored file is not the build's, and may be private.
  # What others cannot read, walked from inside the tree, so that one reached by a link is walked too.
  private="$(cd "$TREE" 2>/dev/null && find . -name .git -prune -o -type d ! -perm -005 -print -o -type f ! -perm -004 -print 2>/dev/null)" || true
  [ -n "$private" ] || return 0
  # git is asked once of them all: with -v -n it prints each path, one it does not ignore after "::" and a tab.
  # Its status is 1 where it ignores none of them.
  kept="$(printf '%s\n' "$private" | git -C "$TREE" check-ignore --stdin -v -n 2>/dev/null)" || [ $? = 1 ] || { echo "$TREE is there and git cannot say what it ignores in it"; return 0; }
  unread="$(printf '%s\n' "$kept" | sed -n $'s/^::\t//p' | sed -n '1p')"
  unread="${unread#./}"
  [ -n "$unread" ] || return 0
  if [ "$unread" = . ]; then unread="the directory itself"; else unread="$TREE/$unread"; fi
  echo "$TREE is not readable by others ($unread, for one), and the containers read it as another user: remove it with \`git worktree remove\` and run this again, which makes it readable"
}

# 1. The canary, as canary.sh names it for this env file, what it runs, and the target.
names="$(bash "$HERE/canary.sh" --env-file "$ENV_FILE" --runtime "$RUNTIME" ${PASS[@]+"${PASS[@]}"} names)" || refuse "canary.sh could not name the canary for $ENV_FILE (its reason above)"
CANARY="$(printf '%s\n' "$names" | sed -n 's/^canary  *//p')"
[ -n "$CANARY" ] || refuse "canary.sh names printed no canary for $ENV_FILE"
"$RUNTIME" ps -aq --filter "label=com.docker.compose.project=$CANARY" > /dev/null || refuse "$RUNTIME does not answer (its reason above)"
api="$(box api)"
[ -n "$api" ] || refuse "$CANARY has no api container, running or stopped: there is no canary to upgrade (deploy/canary.sh up stands one up)"
live="$(setting "$api" OB1_GIT_SHA)"
[ -n "$live" ] || refuse "$CANARY's api carries no commit stamp (OB1_GIT_SHA)"
git -C "$REPO" fetch --quiet "${MAIN%%/*}" || refuse "${MAIN%%/*} could not be fetched (git's reason above)"
[ "$TARGET" != main ] || TARGET="$MAIN"
TO="$(git -C "$REPO" rev-parse --verify --quiet "$TARGET^{commit}")" || refuse "$TARGET names no commit in $REPO, or more than one"
LIVE="$(commit_of "$live")" || refuse "$CANARY's stamp, $live, names no commit in $REPO"
SHORT="${TO:0:9}"
want_top="$(git -C "$REPO" ls-tree --name-only "$TO" db/migrations/ | sed -n 's|^db/migrations/\(.*\.sql\)$|\1|p' | sort | tail -n 1)" || refuse "$SHORT's migrations could not be listed (git's reason above)"
[ -n "$want_top" ] || refuse "$SHORT holds no migration under db/migrations"

pg=""
db=""
q() { "$RUNTIME" exec "$pg" psql -U postgres -d "$db" -tAc "$1"; }
# Step 7's checks, also made of a canary that is already there. `bad` is 1 where one does not hold, or the up failed.
bad=0
checks() {  # checks <thoughts before, or nothing to compare with> [once: the coordinator's row is read one time]
  local s b st after top version host beat tries
  pg="$(box postgres)"
  db="$([ -z "$pg" ] || "$RUNTIME" exec "$pg" printenv POSTGRES_DB 2>/dev/null || true)"
  after="$([ -z "$db" ] || q 'SELECT count(*) FROM thoughts' 2>/dev/null || true)"
  top="$([ -z "$db" ] || q 'SELECT max(name) FROM schema_migrations' 2>/dev/null || true)"
  version="$([ -z "$db" ] || q "SELECT value FROM ob1_config WHERE key = 'schema_version'" 2>/dev/null || true)"
  say "thoughts ${1:+$1 before, }${after:-unread}${1:+ after}; highest migration ${top_before:+$top_before before, }${top:-unread}${top_before:+ after}; schema_version ${version_before:+$version_before before, }${version:-unread}${version_before:+ after}"
  for s in $SERVICES; do
    b="$(box "$s")"; st="$(setting "$b" OB1_GIT_SHA)"
    if [ -z "$b" ]; then [ "$s" = app ] || { echo "$CANARY has no $s container: look before using the canary." >&2; bad=1; }
    elif [ "$(commit_of "$st" || true)" != "$TO" ]; then echo "$CANARY's $s does not run $SHORT (its stamp: ${st:-none}): look before using the canary." >&2; bad=1
    elif [ "$st" != "${st%-dirty}" ]; then echo "$CANARY's $s is no clean build of $SHORT (its stamp: $st): look before using the canary." >&2; bad=1
    elif ! running "$b"; then echo "$CANARY's $s is built from $SHORT and is not running (its state: $(status_of "$b")): look before using the canary." >&2; bad=1
    else say "$s runs $st"
    fi
  done
  [ "$top" = "$want_top" ] || { echo "the ledger's highest migration is ${top:-unread} and the target's last is $want_top: look before using the canary." >&2; bad=1; }
  case "$after" in ""|*[!0-9]*) echo "the canary's thoughts could not be counted: look${DUMP:+, the dump is $DUMP}." >&2; bad=1 ;;
    *) [ -z "$1" ] || [ "$after" -ge "$1" ] || { echo "the canary has fewer thoughts than before ($1 -> $after), which a thought deleted while this ran would also show: look, the dump is $DUMP." >&2; bad=1; } ;;
  esac
  # The coordinator's own word that it is up: its row, stamped as this container (a recreated one has a new host
  # name) and not ended. It says there, where it holds a relay to the host's slot broker, whether the broker answers.
  b="$(box coordinator)"
  host="$([ -z "$b" ] || "$RUNTIME" inspect --format '{{.Config.Hostname}}' "$b" 2>/dev/null || true)"
  running "$b" && [ -n "$db" ] || return 0
  case "$host" in ""|*[!A-Za-z0-9._-]*) echo "the coordinator's container gives no host name its row can be asked by: its row is unchecked. Look at its log." >&2; bad=1; return 0 ;; esac
  beat=""
  tries=30; [ "${2:-}" != once ] || tries=1
  while [ "$tries" -gt 0 ]; do
    beat="$(q "SELECT coalesce(value::jsonb #>> '{relay,broker}', 'none') FROM ob1_config WHERE key = 'heartbeat:coordinator' AND value IS JSON OBJECT AND value::jsonb ->> 'host' = '$host' AND NOT (value::jsonb ? 'ended') AND updated_at > now() - interval '3 minutes'" 2>/dev/null || true)"
    case "$beat" in up|none) break ;; esac
    tries=$((tries - 1))
    [ "$tries" = 0 ] || sleep 2
  done
  case "$beat" in
    up) say "the coordinator has stamped its row, and the host's slot broker answers its relay" ;;
    none) say "the coordinator has stamped its row (it holds no relay to a slot broker)" ;;
    down) echo "the coordinator's row says the host's slot broker does not answer its relay: the canary's model calls run on its own share meanwhile. Look at the coordinator's \`slot relay:\` lines and at the broker." >&2; bad=1 ;;
    *) echo "the coordinator has not stamped its row (heartbeat:coordinator) as this container: look at its log. A row an earlier coordinator left unended (one that was killed, not stopped) is taken over only once it is stale, some minutes on: this command again then makes the checks." >&2; bad=1 ;;
  esac
}

# Already there: every service that carries the build is in the running state, built from TARGET's clean tree. An
# api at TARGET beside a stopped coordinator is an upgrade that did not finish, and is gone on with.
behind=""
for s in $SERVICES; do
  b="$(box "$s")"; st="$(setting "$b" OB1_GIT_SHA)"
  [ -n "$b" ] || [ "$s" != app ] || continue
  if running "$b" && [ -n "$st" ] && [ "$st" = "${st%-dirty}" ] && [ "$(commit_of "$st" || true)" = "$TO" ]; then :; else behind="$behind $s"; fi
done
if [ -z "$behind" ] && [ "$REDO" = 0 ]; then
  echo "$CANARY already runs $live: nothing to upgrade."
  STEP="the checks of a canary already there"
  top_before=""; version_before=""
  checks "" once
  [ "$bad" = 0 ] || { echo "$CANARY runs $SHORT, and a check on it does not hold (above). Where canary.sh's up is what would mend it, $([ "$PLAN" = 0 ] || echo "without --plan, ")$(rerun)." >&2; exit 1; }
  exit 0
fi

# 2. The canary this command was written for; no rollback; nothing that is not main's.
if [ -n "$FROM" ] && { [ "$LIVE" != "$TO" ] || [ "$live" != "${live%-dirty}" ]; }; then
  from="$(commit_of "$FROM" || true)"
  [ -n "$from" ] || refuse "--from: $FROM is neither $CANARY's stamp ($live) nor a sha or a tag in $REPO"
  [ "$from" = "$LIVE" ] || refuse "$CANARY runs $live, not $FROM: it moved since this command was written"
fi
git -C "$REPO" merge-base --is-ancestor "$LIVE" "$TO" || refuse "$SHORT does not contain $CANARY's commit, ${LIVE:0:9}: that would be a rollback, or the canary runs a commit that is not main's"
# …nor for a service that runs another commit than the api. canary.sh recreates the api first, so no one failed
# up leaves a service ahead of it; whatever did (a service recreated from another tree) is not taken back.
for s in $SERVICES; do
  [ "$s" != api ] || continue
  st="$(setting "$(box "$s")" OB1_GIT_SHA)"
  c="$(commit_of "$st" || true)"
  [ -n "$c" ] || continue
  git -C "$REPO" merge-base --is-ancestor "$c" "$TO" || refuse "$SHORT does not contain the commit $CANARY's $s runs, ${c:0:9} (its stamp: $st): that would be a rollback for it"
done
git -C "$REPO" merge-base --is-ancestor "$TO" "$MAIN" || refuse "$SHORT is not on $MAIN"

# 3. What it brings, and what the upgrade needs, read before anything is made.
was_dir="$("$RUNTIME" inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$api" 2>/dev/null || true)"
was_tree="${was_dir%/deploy}"
if [ -z "$TREES" ]; then
  [ -n "$was_tree" ] || refuse "$CANARY's api does not say which tree it runs from, so there is no place beside it: name one with --trees"
  TREES="$(dirname "$was_tree")"
  [ -d "$TREES" ] || refuse "no directory $TREES, beside the tree the canary runs from: name one with --trees"
fi
[ -d "$TREES" ] || refuse "--trees: no directory $TREES"
trees="$(cd "$TREES" 2>/dev/null && pwd)" || refuse "--trees: $TREES cannot be entered"
TREE="$trees/canary-${TO:0:7}"
commits="$(git -C "$REPO" log --first-parent --oneline --no-decorate "$LIVE..$TO")" || refuse "main's commits between the two could not be listed (git's reason above)"
added="$(git -C "$REPO" diff --no-renames --name-only --diff-filter=A "$LIVE" "$TO" -- db/migrations)" || refuse "the migrations between the two could not be listed (git's reason above)"
deploy="$(git -C "$REPO" diff --shortstat "$LIVE" "$TO" -- deploy)" || refuse "deploy/'s changes between the two could not be counted (git's reason above)"
count="$(printf '%s' "$commits" | grep -c . || true)"
say "$CANARY runs $live; the target is $SHORT, built from $TREE"
[ "$live" = "${live%-dirty}" ] || say "its stamp ends -dirty: it was built from a tree with changes, which this upgrade does not carry"
[ "$REDO" = 0 ] || [ -z "$behind" ] || say "--redo adds nothing here: not every service runs the target yet"
if [ -z "$behind" ]; then say "every service runs the target already: the tree's canary.sh up is run again (--redo)"
elif [ "$LIVE" = "$TO" ] && [ "$live" = "${live%-dirty}" ]; then say "not every service runs the target yet (to go:$behind): an upgrade that did not finish$([ "$PLAN" = 1 ] || echo " is gone on with")"
fi
say "first-parent commits between them, $count:"
[ "$count" = 0 ] || printf '%s\n' "$commits" | sed -n '1,40p' | sed 's/^/    /'
[ "$count" -le 40 ] || echo "    … and $((count - 40)) more"
if [ -n "$added" ]; then say "migrations it adds:"; printf '%s\n' "$added" | sed 's|^db/migrations/|    |'; else say "no migration added between the two: the target's last is $want_top"; fi
say "deploy/ between the two:${deploy:- no change}"
TREE_THERE=0
if [ -e "$TREE" ] || [ -L "$TREE" ]; then
  TREE_THERE=1
  problem="$(tree_problem)"
  [ -z "$problem" ] || refuse "$problem"
fi
pg="$(box postgres)"
[ -n "$pg" ] || refuse "$CANARY has no postgres container"
db="$("$RUNTIME" exec "$pg" printenv POSTGRES_DB)" || refuse "$CANARY's Postgres does not answer"
[ -n "$db" ] || refuse "$CANARY's Postgres names no database (POSTGRES_DB)"
before="$(q 'SELECT count(*) FROM thoughts')" || refuse "$CANARY's database could not be read"
case "$before" in ""|*[!0-9]*) refuse "$CANARY's thoughts could not be counted (psql answered: ${before:-nothing})" ;; esac
top_before="$(q 'SELECT max(name) FROM schema_migrations')" || refuse "$CANARY's ledger could not be read"
version_before="$(q "SELECT value FROM ob1_config WHERE key = 'schema_version'")" || refuse "$CANARY's schema_version could not be read"
# The api's stamp is where an up got to, not where the database did: canary.sh migrates before it recreates the api.
[[ ! "$top_before" > "$want_top" ]] || refuse "$CANARY's ledger is at $top_before, past $SHORT's last migration, $want_top: its database was migrated by a newer commit than its api runs, as an upgrade that failed after its migration leaves it, and $SHORT's tree would run on that newer schema. Give that newer commit as TARGET"
say "now: $before thoughts, highest migration $top_before, schema_version $version_before; the dump would go to $BACKUPS"
if [ "$PLAN" = 1 ]; then say "a plan only: nothing was changed"; exit 0; fi

# 4. The tree the canary is built from, where it is not there already.
if [ "$TREE_THERE" = 0 ]; then
  STEP="step 4, the tree"
  # The umask is set step by step in this shell, never in a subshell around a command: a subshell would die of a
  # TERM or HUP at once, where this shell waits for the command to end and then says what was left.
  umask 022
  git -C "$REPO" worktree add --detach "$TREE" "$TO" || {
    # git can fail after it has made the tree (a hook that fails): what is there then is this run's.
    [ ! -e "$TREE" ] || MADE_TREE=1
    halt "git could not make $TREE (its reason above; \`git worktree prune\` forgets a tree removed by hand)"
  }
  MADE_TREE=1
  say "made $TREE at $SHORT"
  problem="$(tree_problem)"
  [ -z "$problem" ] || halt "$problem"
fi

# 5. A dump of the canary's database, private whatever the caller's umask, and the census before.
STEP="step 5, the dump"
umask 077
mkdir -p "$BACKUPS" || halt "the dump's directory, $BACKUPS, could not be made"
dumps="$(cd "$BACKUPS" 2>/dev/null && pwd)" || halt "the dump's directory, $BACKUPS, cannot be entered"
DUMP="$dumps/$CANARY-before-${TO:0:7}-$(date -u +%Y%m%dT%H%M%SZ).dump"
DUMPING=1
if ! "$RUNTIME" exec "$pg" pg_dump -U postgres -Fc "$db" > "$DUMP" || [ ! -s "$DUMP" ]; then
  rm -f "$DUMP"
  halt "the dump failed or came out empty, and was removed"
fi
DUMPING=0
say "dump $DUMP ($(wc -c < "$DUMP" | tr -d ' ') bytes)"
census() {
  [ -n "$SQL" ] || return 0
  say "$SQL, $1:"
  "$RUNTIME" exec -i -e PGOPTIONS=-cdefault_transaction_read_only=on "$pg" psql -U postgres -d "$db" -X -tA -v ON_ERROR_STOP=1 ${SQL_VARS[@]+"${SQL_VARS[@]}"} -f - < "$SQL" 2>&1 | sed 's/^/    /' || echo "    not read"
}
census before
# The canary, read again: the tree and the dump can take minutes, and another session may have moved it meanwhile.
now="$(setting "$(box api)" OB1_GIT_SHA)"
[ "$now" = "$live" ] || halt "$CANARY ran $live when this began and runs ${now:-nothing} now: it moved while this ran"

# 6. The upgrade, in place: canary.sh's own up from the target's tree, which keeps the canary's rows.
up=0
umask 022
# The handler reads the status of the last command, and `up`, to tell an up that ended well: until the up has
# ended, the last status is this line's, which is not 0.
STEP="the up"; ! true
bash "$TREE/deploy/canary.sh" --env-file "$ENV_FILE" --runtime "$RUNTIME" ${PASS[@]+"${PASS[@]}"} up --no-refresh || up=$?
# canary.sh answers a Ctrl-C itself, with 130: the signal was this script's too.
[ "$up" != 130 ] || interrupted 130
if [ "$up" != 0 ]; then
  echo "canary.sh up exited $up: its lines above say what it left and how to go on. The tree is $TREE and the dump is $DUMP; the checks below say where the canary stands. Once the cause is mended, $(rerun)." >&2
  bad=1
fi

# 7. After. The containers are found again: up recreated them. A read that fails leaves its value empty, which the
#    check on it names.
if [ "$up" = 0 ]; then STEP="the checks after the up"; checks "$before"; else STEP="the checks after a failed up"; checks "$before" once; fi
census after
[ "$up" != 0 ] || case "$was_tree" in ""|"$TREE") ;; *) say "the tree it ran from before, $was_tree, is left where it is: where it is a worktree made for the canary, \`git worktree remove\` it once nothing uses it" ;; esac
[ "$bad" = 0 ] || exit 1
say "done: $CANARY runs $SHORT"

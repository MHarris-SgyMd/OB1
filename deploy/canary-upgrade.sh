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
#   --plan              read and say only: what the canary runs, what TARGET brings (main's first-parent commits, the
#                       migrations it adds, how much changed under deploy/), and every refusal steps 1 to 3 would make.
#                       It fetches main's remote and reads the canary's database; it starts, stops and makes nothing
#   --from LIVE         what the canary is expected to run now: its commit (a sha, full or short) or its whole stamp.
#                       For a command written at one time and run at another: refused when the canary runs another
#   --sql FILE          a census: FILE is run on the canary's database before the upgrade and after it, its output
#                       shown, in a session that is read-only unless FILE itself says otherwise
#                       (default_transaction_read_only). One that fails says so and stops nothing
#   --sql-var N=V       a psql variable for --sql's file (psql -v), as often as needed
#   --env-file PATH     the running stack's env file, stable's (default deploy/.env beside this script; a worktree
#                       has none, so name it), handed to canary.sh, which finds the canary by it
#   --runtime NAME      docker or podman (default: docker when it is on PATH, else podman, as canary.sh)
#   --trees DIR         where the tree the canary is built from is made, as DIR/canary-<first 7 of TARGET> (default:
#                       beside the tree the canary runs from now)
#   --backups DIR       where the dump goes (default $XDG_DATA_HOME/open-brain/backups, or under ~/.local/share)
#   --main REF          the branch a target must be on (default origin/main); its remote is fetched first
#
# In order. Steps 1 to 3 change nothing of the canary's and make nothing; a refusal there is exit 2.
#   1. Finds the canary as canary.sh names it for the env file, reads what it runs (its api's commit stamp), fetches
#      main's remote and resolves TARGET. Where its api, MCP server and coordinator all run TARGET from a clean tree,
#      there is nothing to do: exit 0.
#   2. Refuses a TARGET that does not contain the canary's commit (a rollback: its database may hold migrations the
#      older tree lacks) or is not on main; and, with --from, a canary that runs something else.
#   3. Says what TARGET brings, and reads what the upgrade needs: a tree already there for TARGET must be at it,
#      without changes and readable by others; the canary's Postgres must answer. --plan ends here.
#   4. Makes the tree, a detached worktree at TARGET, under umask 022 whatever the caller's: the images copy its
#      modes and their processes read it as another user.
#   5. Dumps the canary's database (pg_dump -Fc, mode 0600, its directory 0700 where this makes it). The canary
#      still serves then: what it writes between the dump and canary.sh's stopping its writers is not in the dump.
#   6. Runs that tree's `deploy/canary.sh up --no-refresh` with the env file, under umask 022: the canary's rows are
#      kept, never replaced by stable's. The shell's OB1_GIT_SHA is not handed on: the stamp is the tree's own.
#   7. Checks: api, mcp and coordinator each run, and each from TARGET; the ledger's highest migration is TARGET's
#      last; no fewer thoughts than before; and, where the coordinator holds the slot broker's URL and key and has a
#      pass to run or an api to listen for, that the host's broker answers its relay again.
# The tree the canary ran from before is left where it is.
#
# Left to each upgrade, when it applies: the census for --sql, and a look at deploy/.env.example between the two
# commits for a setting the canary's own env file should gain (step 3 says whether deploy/ changed).
#
# Exit status: 0 done, or nothing to do. 2 a usage error, or a refusal in steps 1 to 3: nothing was changed. 1 a
# later step failed or a check after the upgrade did not hold: the message says where the canary stands and what
# this run left (the tree, the dump). A failed `canary.sh up` is 1 whatever its own status, which is said; its
# lines say how to go on, and running this again finishes the upgrade from the same tree. A Ctrl-C ends it at the
# step in hand.
set -euo pipefail
unset CDPATH
# canary.sh stamps the build with the shell's OB1_GIT_SHA where one is set: an upgrade's stamp is its tree's.
unset OB1_GIT_SHA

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
FROM=""
SQL=""
SQL_VARS=()
TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --from|--sql|--sql-var|--env-file|--runtime|--trees|--backups|--main)
      [ $# -ge 2 ] && [ -n "${2//[[:space:]]/}" ] && [ "${2#--}" = "$2" ] || { echo "$1 takes a value." >&2; exit 2; }
      case "$1" in
        --from) FROM="$2" ;;
        --sql) SQL="$2" ;;
        --sql-var) SQL_VARS+=(-v "$2") ;;
        --env-file) ENV_FILE="$2" ;;
        --runtime) RUNTIME="$2" ;;
        --trees) TREES="$2" ;;
        --backups) BACKUPS="$2" ;;
        --main) MAIN="$2" ;;
      esac
      shift 2 ;;
    --plan) PLAN=1; shift ;;
    -h|--help) usage ;;
    -*) echo "unknown argument: $1" >&2; usage ;;
    *) [ -z "$TARGET" ] || { echo "one TARGET: $TARGET, or $1." >&2; exit 2; }; TARGET="$1"; shift ;;
  esac
done
[ -n "$TARGET" ] || usage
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
if [ -z "$RUNTIME" ]; then
  if command -v docker >/dev/null 2>&1; then RUNTIME=docker
  elif command -v podman >/dev/null 2>&1; then RUNTIME=podman
  else echo "neither docker nor podman is on PATH." >&2; exit 2
  fi
fi
command -v "$RUNTIME" >/dev/null 2>&1 || { echo "--runtime $RUNTIME is not on PATH." >&2; exit 2; }

say() { printf '▸ %s\n' "$*"; }
# A refusal in steps 1 to 3, where nothing has been made and nothing of the canary's touched.
refuse() { echo "$1; nothing was changed." >&2; exit 2; }
# A stop from step 4 on, before the up: the canary is as it was, and what this run made is named.
MADE_TREE=0
DUMP=""
halt() {
  local left=""
  [ "$MADE_TREE" = 0 ] || left=" the tree $TREE, which this run made;"
  [ -z "$DUMP" ] || [ ! -e "$DUMP" ] || left="$left the dump $DUMP;"
  echo "$1. The canary is as it was.${left:+ Left:${left%;}.}" >&2
  exit 1
}
# The first line of what a command prints, or nothing where it fails. Read whole, then cut: under pipefail a `head`
# that stops early can fail the pipe that feeds it.
first() { local all; all="$("$@")" || return 0; printf '%s\n' "${all%%$'\n'*}"; }
# The canary's container for a service, running or stopped, by compose's labels as canary.sh finds one, and never a
# one-off `compose run`, which carries the same two.
box() { first "$RUNTIME" ps -aq --filter "label=com.docker.compose.project=$CANARY" --filter "label=com.docker.compose.service=$1" --filter "label=com.docker.compose.oneoff=False"; }
running() { [ -n "$1" ] && [ "$("$RUNTIME" inspect --format '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }
# NAME's value in a container's environment, or nothing. The environment goes through a pipe that keeps the one
# name: nothing of it is printed but what the caller prints, and the callers print the commit stamp alone.
environment() { "$RUNTIME" inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | sed -n "s/^$2=//p"; }
setting() { [ -n "$1" ] || return 0; first environment "$1" "$2"; }
# The commit a service's image was built from, as canary.sh stamped it (`git describe --always --dirty`).
stamp() { setting "$(box "$1")" OB1_GIT_SHA; }
# The commit a stamp names, or a failure: the stamp as git reads it (a sha, a tag, describe's tag-N-gSHA), else the
# sha after describe's -g. A -dirty is taken off first.
commit_of() {
  local s="${1%-dirty}"
  [ -n "$s" ] || return 1
  git -C "$REPO" rev-parse --verify --quiet "$s^{commit}" 2>/dev/null && return 0
  [[ "$s" =~ -[0-9]+-g([0-9a-f]+)$ ]] || return 1
  git -C "$REPO" rev-parse --verify --quiet "${BASH_REMATCH[1]}^{commit}" 2>/dev/null
}
# What is wrong with the tree for TARGET, or nothing.
tree_problem() {
  local at unread
  at="$(git -C "$TREE" rev-parse HEAD 2>/dev/null)" || { echo "$TREE is there and is no tree of this repository's"; return 0; }
  [ "$at" = "$TO" ] || { echo "$TREE is not at $TO"; return 0; }
  [ -z "$(git -C "$TREE" status --porcelain 2>/dev/null)" ] || { echo "$TREE has changes"; return 0; }
  unread="$(find "$TREE" -name .git -prune -o -type d ! -perm -005 -print -o -type f ! -perm -004 -print 2>/dev/null | sed -n '1p')"
  [ -z "$unread" ] || echo "$TREE is not readable by others ($unread, for one), and the containers read it as another user: chmod -R u+rwX,go+rX it, then run this again"
}

# 1. The canary, as canary.sh names it for this env file, what it runs, and the target.
names="$(bash "$HERE/canary.sh" --env-file "$ENV_FILE" --runtime "$RUNTIME" names)" || refuse "canary.sh could not name the canary for $ENV_FILE (its reason above)"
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
# Already there: every service that carries the build runs, and runs TARGET from a clean tree. An api at TARGET
# beside a stopped coordinator is an upgrade that did not finish, and is gone on with.
behind=""
for s in api mcp coordinator; do
  b="$(box "$s")"; st="$(setting "$b" OB1_GIT_SHA)"
  if running "$b" && [ -n "$st" ] && [ "$st" = "${st%-dirty}" ] && [ "$(commit_of "$st" || true)" = "$TO" ]; then :; else behind="$behind $s"; fi
done
if [ -z "$behind" ]; then echo "$CANARY already runs $live: nothing to upgrade."; exit 0; fi

# 2. The canary this command was written for; no rollback; nothing that is not main's.
if [ -n "$FROM" ] && [ "$FROM" != "$live" ]; then
  from="$(commit_of "$FROM" || true)"
  [ -n "$from" ] || refuse "--from: $FROM is neither $CANARY's stamp ($live) nor a commit in $REPO"
  [ "$from" = "$LIVE" ] || refuse "$CANARY runs $live, not $FROM: it moved since this command was written"
fi
git -C "$REPO" merge-base --is-ancestor "$LIVE" "$TO" || refuse "$SHORT does not contain $CANARY's commit, ${LIVE:0:9}: that would be a rollback, or the canary runs a commit that is not main's"
git -C "$REPO" merge-base --is-ancestor "$TO" "$MAIN" || refuse "$SHORT is not on $MAIN"

# 3. What it brings, and what the upgrade needs, read before anything is made.
was_dir="$("$RUNTIME" inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$api" 2>/dev/null || true)"
was_tree="${was_dir%/deploy}"
if [ -z "$TREES" ]; then
  [ -n "$was_tree" ] || refuse "$CANARY's api does not say which tree it runs from, so there is no place beside it: name one with --trees"
  TREES="$(dirname "$was_tree")"
fi
[ -d "$TREES" ] || refuse "--trees: no directory $TREES"
TREE="$(cd "$TREES" && pwd)/canary-${TO:0:7}"
commits="$(git -C "$REPO" log --first-parent --oneline --no-decorate "$LIVE..$TO")" || refuse "main's commits between the two could not be listed (git's reason above)"
added="$(git -C "$REPO" diff --no-renames --name-only --diff-filter=A "$LIVE" "$TO" -- db/migrations)"
deploy="$(git -C "$REPO" diff --shortstat "$LIVE" "$TO" -- deploy)"
want_top="$(git -C "$REPO" ls-tree --name-only "$TO" db/migrations/ | sed -n 's|^db/migrations/\(.*\.sql\)$|\1|p' | sort | tail -n 1)"
[ -n "$want_top" ] || refuse "$SHORT holds no migration under db/migrations"
count="$(printf '%s' "$commits" | grep -c . || true)"
say "$CANARY runs $live; the target is $SHORT, built from $TREE"
[ "$live" = "${live%-dirty}" ] || say "its stamp ends -dirty: it was built from a tree with changes, which this upgrade does not carry"
case "$behind" in " api mcp coordinator") ;; *) say "not every service runs the target yet (to go:$behind): an upgrade that did not finish is gone on with" ;; esac
say "main's first-parent commits between them, $count:"
[ "$count" = 0 ] || printf '%s\n' "$commits" | sed -n '1,40p' | sed 's/^/    /'
[ "$count" -le 40 ] || echo "    … and $((count - 40)) more"
if [ -n "$added" ]; then say "migrations it adds:"; printf '%s\n' "$added" | sed 's|^db/migrations/|    |'; else say "no migration added: the ledger's highest stays $want_top"; fi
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
q() { "$RUNTIME" exec "$pg" psql -U postgres -d "$db" -tAc "$1"; }
before="$(q 'SELECT count(*) FROM thoughts')" || refuse "$CANARY's database could not be read"
top_before="$(q 'SELECT max(name) FROM schema_migrations')" || refuse "$CANARY's ledger could not be read"
version_before="$(q "SELECT value FROM ob1_config WHERE key = 'schema_version'")" || refuse "$CANARY's schema_version could not be read"
say "now: $before thoughts, highest migration $top_before, schema_version $version_before; the dump would go to $BACKUPS"
if [ "$PLAN" = 1 ]; then say "a plan only: nothing was changed"; exit 0; fi

# 4. The tree the canary is built from.
if [ "$TREE_THERE" = 0 ]; then
  ( umask 022; git -C "$REPO" worktree add --detach "$TREE" "$TO" ) || halt "git could not make $TREE (its reason above; \`git worktree prune\` forgets a tree removed by hand)"
  MADE_TREE=1
  say "made $TREE at $SHORT"
  problem="$(tree_problem)"
  [ -z "$problem" ] || halt "$problem"
fi

# 5. A dump of the canary's database, private whatever the caller's umask, and the census before.
( umask 077; mkdir -p "$BACKUPS" ) || halt "the dump's directory, $BACKUPS, could not be made"
DUMP="$(cd "$BACKUPS" && pwd)/$CANARY-before-${TO:0:7}-$(date -u +%Y%m%dT%H%M%SZ).dump"
if ! ( umask 077; "$RUNTIME" exec "$pg" pg_dump -U postgres -Fc "$db" > "$DUMP" ) || [ ! -s "$DUMP" ]; then
  rm -f "$DUMP"
  halt "the dump failed or came out empty, and was removed"
fi
say "dump $DUMP ($(wc -c < "$DUMP" | tr -d ' ') bytes)"
census() {
  [ -n "$SQL" ] || return 0
  say "$SQL, $1:"
  "$RUNTIME" exec -i -e PGOPTIONS=-cdefault_transaction_read_only=on "$pg" psql -U postgres -d "$db" -X -tA -v ON_ERROR_STOP=1 ${SQL_VARS[@]+"${SQL_VARS[@]}"} -f - < "$SQL" 2>&1 | sed 's/^/    /' || echo "    not read"
}
census before
# The canary, read again: the tree and the dump can take minutes, and another session may have moved it meanwhile.
now="$(stamp api)"
[ "$now" = "$live" ] || halt "$CANARY ran $live when this began and runs ${now:-nothing} now: it moved while this ran"

# 6. The upgrade, in place: canary.sh's own up from the target's tree, which keeps the canary's rows.
bad=0
up=0
( umask 022; bash "$TREE/deploy/canary.sh" --env-file "$ENV_FILE" --runtime "$RUNTIME" up --no-refresh ) || up=$?
if [ "$up" != 0 ]; then
  echo "canary.sh up exited $up: its lines above say what it left and how to go on. The tree is $TREE and the dump is $DUMP; the checks below say where the canary stands. Once the cause is mended, running this again finishes the upgrade from the same tree." >&2
  bad=1
fi

# 7. After. The containers are found again: up recreated them. A read that fails leaves its value empty, which the
#    check on it names.
pg="$(box postgres)"
after="$(q 'SELECT count(*) FROM thoughts' 2>/dev/null || true)"
top="$(q 'SELECT max(name) FROM schema_migrations' 2>/dev/null || true)"
version="$(q "SELECT value FROM ob1_config WHERE key = 'schema_version'" 2>/dev/null || true)"
say "thoughts $before before, ${after:-unread} after; highest migration $top_before before, ${top:-unread} after; schema_version $version_before before, ${version:-unread} after"
for s in api mcp coordinator; do
  b="$(box "$s")"; st="$(setting "$b" OB1_GIT_SHA)"
  if [ -z "$b" ]; then echo "$CANARY has no $s container: look before using the canary." >&2; bad=1
  elif [ "$(commit_of "$st" || true)" != "$TO" ] || [ "$st" != "${st%-dirty}" ]; then echo "$CANARY's $s does not run $SHORT (its stamp: ${st:-none}): look before using the canary." >&2; bad=1
  elif ! running "$b"; then echo "$CANARY's $s is built from $SHORT and is not running: look before using the canary." >&2; bad=1
  else say "$s runs $st"
  fi
done
[ "$top" = "$want_top" ] || { echo "the ledger's highest migration is ${top:-unread} and the target's last is $want_top: look before using the canary." >&2; bad=1; }
case "$after" in ""|*[!0-9]*) echo "the canary's thoughts could not be counted after the upgrade: look, the dump is $DUMP." >&2; bad=1 ;;
  *) [ "$after" -ge "$before" ] || { echo "the canary has fewer thoughts than before ($before -> $after): look, the dump is $DUMP." >&2; bad=1; } ;;
esac
coordinator="$(box coordinator)"
if running "$coordinator" && [ -n "$(setting "$coordinator" OB1_SLOT_BROKER_URL)" ] && [ -n "$(setting "$coordinator" OB1_SLOT_BROKER_KEY)" ] \
  && { [ -n "$(setting "$coordinator" OB1_SLOT_RELAY_KEY)" ] || [ -n "$(setting "$coordinator" OB1_PASSES)" ]; }; then
  relay=""
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    # The log is read whole, then searched: under pipefail a grep that stops at its first match fails the pipe.
    log="$("$RUNTIME" logs "$coordinator" 2>&1 || true)"
    relay="$(grep -m 1 -o 'slot relay: the broker answers[^;]*' <<< "$log" || true)"
    [ -z "$relay" ] || break
    sleep 2
  done
  if [ -n "$relay" ]; then say "the host's slot broker: $relay"
  else echo "the host's slot broker has not answered the coordinator's relay in a minute: the canary's model calls run on its own share meanwhile. Look at the coordinator's \`slot relay:\` lines and at the broker; a coordinator whose passes are all held, with no api to listen for, holds no relay and says so." >&2; bad=1; fi
fi
census after
case "$was_tree" in ""|"$TREE") ;; *) say "the tree it ran from before, $was_tree, is left where it is: where it is a worktree made for the canary, \`git worktree remove\` it once nothing uses it" ;; esac
[ "$bad" = 0 ] || exit 1
say "done: $CANARY runs $SHORT"

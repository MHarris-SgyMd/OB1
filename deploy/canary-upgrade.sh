#!/usr/bin/env bash
# Upgrade a standing canary in place to a commit of main, keeping its database (SMD-4605).
#
# `canary.sh up` brings a canary level with the checkout it is run from (SMD-3155). This is what goes around that
# call when the checkout is to be a newer commit of main: the guards before it, the tree it is run from, a dump of
# the canary's database, and the checks after it. Until it, each upgrade was a script written for its two commits.
#
#   deploy/canary-upgrade.sh [options] TARGET
#
#   TARGET              a commit of main (full or short), or `main` for main's head as fetched now
#   --plan              read and say only: what the canary runs, what TARGET brings (the merges, the migrations it
#                       adds, what changed under deploy/) and whether the upgrade would be refused. Nothing is
#                       started, stopped, made or written but a fetch
#   --from LIVE         what the canary is expected to run now: any part of its commit stamp (9ba376633). For a
#                       command written at one time and run at another: refused when the canary has moved since
#   --sql FILE          a read run on the canary's database before the upgrade and after it, its output shown: a
#                       census of the rows this upgrade's migration or pass touches. A read that fails says so and
#                       stops nothing
#   --sql-var N=V       a psql variable for --sql's read (psql -v), as often as needed
#   --env-file PATH     the running stack's env file, stable's (default deploy/.env beside this script; a worktree
#                       has none, so name it), handed to canary.sh, which finds the canary by it
#   --runtime NAME      docker or podman (default: docker when it is on PATH, else podman, as canary.sh)
#   --trees DIR         where the tree the canary is built from is made, as DIR/canary-<first 7 of TARGET> (default:
#                       beside the tree the canary runs from now)
#   --backups DIR       where the dump goes (default ${XDG_DATA_HOME:-~/.local/share}/open-brain/backups)
#   --main REF          the branch a target must be on (default origin/main); its remote is fetched first
#
# In order, and nothing is changed before step 4:
#   1. reads what the canary runs, its api's commit stamp, and resolves TARGET. Already there: exit 0.
#   2. refuses a TARGET that does not contain the canary's commit (a rollback: its database may hold migrations the
#      older tree lacks) or is not on main; and, with --from, a canary that runs something else.
#   3. says what TARGET brings. --plan ends here.
#   4. makes the tree, a detached worktree at TARGET, under umask 022 whatever the caller's: the images copy its
#      modes and their processes read it as another user. A tree already there must be at TARGET, without changes
#      and readable by others.
#   5. dumps the canary's database (pg_dump -Fc, mode 0600).
#   6. runs that tree's `deploy/canary.sh up --no-refresh` with the env file: the canary's rows are kept, never
#      replaced by stable's.
#   7. checks: api, mcp and coordinator each say TARGET; the ledger's highest migration is the tree's last; no fewer
#      thoughts than before; and, where the coordinator holds OB1_SLOT_BROKER_URL, that the host's slot broker
#      answers its relay again.
# The tree the canary ran from before is left where it is: remove it once nothing uses it.
#
# Left to each upgrade, when it applies: the census for --sql, and a look at deploy/.env.example between the two
# commits for a setting the canary's own env file should gain (step 3 says whether deploy/ changed).
#
# Exit status, as canary.sh's: 0 done, or nothing to do; 1 a step failed, or a check after the upgrade did not
# hold; 2 a usage error, or a refusal before anything changed.
set -euo pipefail
unset CDPATH

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//' >&2
  exit 2
}

ENV_FILE="$HERE/.env"
RUNTIME=""
TREES=""
BACKUPS="${XDG_DATA_HOME:-$HOME/.local/share}/open-brain/backups"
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
[ -z "$SQL" ] || [ -r "$SQL" ] || { echo "--sql: $SQL is not a file this can read." >&2; exit 2; }
[ -z "$SQL" ] || SQL="$(cd "$(dirname "$SQL")" && pwd)/$(basename "$SQL")"
[ "${#SQL_VARS[@]}" -eq 0 ] || [ -n "$SQL" ] || { echo "--sql-var goes with --sql." >&2; exit 2; }
case "$MAIN" in */*) ;; *) echo "--main takes a remote's branch, as origin/main: $MAIN" >&2; exit 2 ;; esac
[ -f "$ENV_FILE" ] || { echo "no env file at $ENV_FILE — name the running stack's with --env-file (deploy/.env is gitignored, so a worktree has none)." >&2; exit 2; }
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"
if [ -z "$RUNTIME" ]; then
  if command -v docker >/dev/null 2>&1; then RUNTIME=docker
  elif command -v podman >/dev/null 2>&1; then RUNTIME=podman
  else echo "neither docker nor podman is on PATH." >&2; exit 2
  fi
fi
command -v "$RUNTIME" >/dev/null 2>&1 || { echo "--runtime $RUNTIME is not on PATH." >&2; exit 2; }

say() { printf '▸ %s\n' "$*"; }
# A refusal before anything changed.
refuse() { echo "$1; nothing was changed." >&2; exit 2; }
# The first line of what a command prints. Read whole, then cut: under pipefail a `head` that stops early can fail
# the pipe that feeds it.
first() { local all; all="$("$@")" || return 0; printf '%s\n' "${all%%$'\n'*}"; }
# The canary's container for a service, by compose's labels as canary.sh finds one, or nothing.
box() { first "$RUNTIME" ps -q --filter "label=com.docker.compose.project=$CANARY" --filter "label=com.docker.compose.service=$1"; }
# NAME's value in a container's environment, or nothing: no other setting is read, and none is printed whole.
environment() { "$RUNTIME" inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null | sed -n "s/^$2=//p"; }
setting() { [ -n "$1" ] || return 0; first environment "$1" "$2"; }
# The commit a service's image was built from, as canary.sh stamped it (`git describe --always --dirty`).
stamp() { setting "$(box "$1")" OB1_GIT_SHA; }

# 1. The canary, as canary.sh names it for this env file, what it runs, and the target.
names="$(bash "$HERE/canary.sh" --env-file "$ENV_FILE" --runtime "$RUNTIME" names)" || refuse "canary.sh could not name the canary for $ENV_FILE (its reason above)"
CANARY="$(printf '%s\n' "$names" | sed -n 's/^canary  *//p')"
[ -n "$CANARY" ] || refuse "canary.sh names printed no canary for $ENV_FILE"
api="$(box api)"
[ -n "$api" ] || refuse "$CANARY has no api container: there is no canary to upgrade (deploy/canary.sh up stands one up)"
live="$(stamp api)"
[ -n "$live" ] || refuse "$CANARY's api carries no commit stamp (OB1_GIT_SHA)"
if [ -n "$FROM" ]; then case "$live" in *"$FROM"*) ;; *) refuse "$CANARY runs $live, not $FROM: it moved since this command was written" ;; esac; fi
git -C "$REPO" fetch --quiet "${MAIN%%/*}"
[ "$TARGET" != main ] || TARGET="$MAIN"
TO="$(git -C "$REPO" rev-parse --verify --quiet "$TARGET^{commit}")" || refuse "$TARGET names no commit in $REPO"
built="${live%-dirty}"
LIVE="$(git -C "$REPO" rev-parse --verify --quiet "${built##*-g}^{commit}")" || refuse "$CANARY's stamp, $live, names no commit in $REPO"
if [ "$LIVE" = "$TO" ] && [ "$built" = "$live" ]; then echo "$CANARY already runs $live: nothing to upgrade."; exit 0; fi

# 2. No rollback, and nothing that is not main's.
git -C "$REPO" merge-base --is-ancestor "$LIVE" "$TO" || refuse "${TO:0:9} does not contain $CANARY's commit, ${LIVE:0:9}: that would be a rollback"
git -C "$REPO" merge-base --is-ancestor "$TO" "$MAIN" || refuse "${TO:0:9} is not on $MAIN"

# 3. What it brings.
SHORT="${TO:0:9}"
was_dir="$("$RUNTIME" inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$api" 2>/dev/null || true)"
was_tree="${was_dir%/deploy}"
if [ -z "$TREES" ]; then
  [ -n "$was_tree" ] || refuse "$CANARY's api does not say which tree it runs from, so there is no place beside it: name one with --trees"
  TREES="$(dirname "$was_tree")"
fi
[ -d "$TREES" ] || refuse "--trees: no directory $TREES"
TREE="$(cd "$TREES" && pwd)/canary-${TO:0:7}"
merges="$(git -C "$REPO" log --first-parent --oneline "$LIVE..$TO")"
added="$(git -C "$REPO" diff --name-only --diff-filter=A "$LIVE" "$TO" -- db/migrations)"
deploy="$(git -C "$REPO" diff --shortstat "$LIVE" "$TO" -- deploy)"
count="$(printf '%s\n' "$merges" | grep -c . || true)"
say "$CANARY runs $live; the target is $SHORT, built from $TREE"
[ "$built" = "$live" ] || say "its stamp ends -dirty: it was built from a tree with changes, which this upgrade does not carry"
say "main's first-parent line between them, $count commit(s):"
printf '%s\n' "$merges" | sed -n '1,40p' | cut -c1-150 | sed 's/^/    /'
[ "$count" -le 40 ] || echo "    … and $((count - 40)) more"
if [ -n "$added" ]; then say "migrations it adds:"; printf '%s\n' "$added" | sed 's|^db/migrations/|    |'; else say "no migration: the ledger stays where it is"; fi
say "deploy/ between the two:${deploy:- no change}"
if [ "$PLAN" = 1 ]; then say "a plan only: nothing was changed"; exit 0; fi

# 4. The tree the canary is built from.
umask 022
if [ ! -e "$TREE" ]; then
  git -C "$REPO" worktree add --detach "$TREE" "$TO"
  say "made $TREE at $SHORT"
fi
[ "$(git -C "$TREE" rev-parse HEAD)" = "$TO" ] || refuse "$TREE is not at $TO"
[ -z "$(git -C "$TREE" status --porcelain)" ] || refuse "$TREE has changes"
[ -n "$(find "$TREE/db/migrate.ts" -perm -004)" ] && [ -n "$(find "$TREE/db" -maxdepth 0 -perm -005)" ] \
  || refuse "$TREE is not readable by others, and the containers read it as another user: chmod -R u+rwX,go+rX it, then run this again"
want_top="$(find "$TREE/db/migrations" -maxdepth 1 -name '*.sql' | sed 's|.*/||' | sort | tail -n 1)"
[ -n "$want_top" ] || refuse "$TREE/db/migrations holds no migration"

# 5. A dump of the canary's database, and what it holds before.
pg="$(box postgres)"
[ -n "$pg" ] || refuse "$CANARY has no postgres container"
db="$("$RUNTIME" exec "$pg" printenv POSTGRES_DB)" || refuse "$CANARY's Postgres does not answer"
[ -n "$db" ] || refuse "$CANARY's Postgres names no database (POSTGRES_DB)"
q() { "$RUNTIME" exec "$pg" psql -U postgres -d "$db" -tAc "$1"; }
before="$(q 'SELECT count(*) FROM thoughts')" || refuse "$CANARY's database could not be read"
top_before="$(q 'SELECT max(name) FROM schema_migrations')"
version_before="$(q "SELECT value FROM ob1_config WHERE key = 'schema_version'")"
mkdir -p "$BACKUPS"
dump="$BACKUPS/$CANARY-before-${TO:0:7}-$(date -u +%Y%m%dT%H%M%SZ).dump"
( umask 077; "$RUNTIME" exec "$pg" pg_dump -U postgres -Fc "$db" > "$dump" ) || { echo "the dump failed: stopping before the upgrade, the canary as it was." >&2; exit 1; }
[ -s "$dump" ] || { echo "the dump is empty: stopping before the upgrade, the canary as it was." >&2; exit 1; }
say "dump $dump ($(wc -c < "$dump" | tr -d ' ') bytes)"
census() {
  [ -n "$SQL" ] || return 0
  say "$SQL, $1:"
  "$RUNTIME" exec -i "$pg" psql -U postgres -d "$db" -X -tA -v ON_ERROR_STOP=1 ${SQL_VARS[@]+"${SQL_VARS[@]}"} -f - < "$SQL" 2>&1 | sed 's/^/    /' || echo "    not read"
}
census before

# 6. The upgrade, in place: canary.sh's own up from the target's tree, which keeps the canary's rows.
bash "$TREE/deploy/canary.sh" --env-file "$ENV_FILE" --runtime "$RUNTIME" up --no-refresh

# 7. After. The containers are found again: up recreated them. A service that is not there reads as no stamp.
bad=0
pg="$(box postgres)"
# A read that fails here leaves its value empty, which the checks below name: the upgrade has run, so this goes on.
after="$(q 'SELECT count(*) FROM thoughts' || true)"
top="$(q 'SELECT max(name) FROM schema_migrations' || true)"
version="$(q "SELECT value FROM ob1_config WHERE key = 'schema_version'" || true)"
say "thoughts $before before, $after after; highest migration $top_before before, $top after; schema_version $version_before before, $version after"
for s in api mcp coordinator; do
  now="$(stamp "$s")"
  case "$now" in *"$SHORT"*) say "$s runs $now" ;; *) echo "$CANARY's $s does not say $SHORT (it says: ${now:-nothing}): look before using the canary." >&2; bad=1 ;; esac
done
[ "$top" = "$want_top" ] || { echo "the ledger's highest migration is ${top:-none} and the tree's last is $want_top: look before using the canary." >&2; bad=1; }
[ "${after:-0}" -ge "$before" ] || { echo "the canary has fewer thoughts than before ($before -> ${after:-none}): look, the dump is $dump." >&2; bad=1; }
coordinator="$(box coordinator)"
if [ -n "$(setting "$coordinator" OB1_SLOT_BROKER_URL)" ]; then
  relay=""
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    # The log is read whole, then searched: under pipefail a grep that stops at its first match fails the pipe.
    log="$("$RUNTIME" logs "$coordinator" 2>&1 || true)"
    relay="$(grep -m 1 -o 'slot relay: the broker answers[^;]*' <<< "$log" || true)"
    [ -z "$relay" ] || break
    sleep 2
  done
  if [ -n "$relay" ]; then say "the host's slot broker: $relay"
  else echo "the canary is upgraded, and the host's slot broker has not answered its relay in a minute: its model calls run on its own share meanwhile. Look at the coordinator's \`slot relay:\` lines and at the broker." >&2; bad=1; fi
fi
census after
case "$was_tree" in ""|"$TREE") ;; *) say "the tree it ran from before, $was_tree, is left where it is: remove it once nothing uses it" ;; esac
[ "$bad" = 0 ] || exit 1
say "done: $CANARY runs $SHORT"

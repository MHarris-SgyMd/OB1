#!/usr/bin/env bash
# ci-parity.sh — run what .github/workflows/brain-checks.yml runs, the way CI does:
# the data-layer job's database-backed suites in CI's order against ONE shared
# Postgres; beside them, all from the start, test-live.ts's twelve shards, each
# on a Postgres of its own as in CI's db-live cells (SMD-3688, SMD-5762), test-upgrade
# beside test-preflight's first shard on a Postgres of their own and its rest
# shard on one of its own as CI's are (SMD-4717), test-replay and test-schema's
# two widths in a lane of their own, on a Postgres of its own (SMD-3715,
# SMD-5549), and in two more by default
# (OB1_PARITY_FREE_WORKERS sets 1 to 9) the suites and self-checks that need no
# database and every directory's typecheck, each row taken by whichever reaches
# it first (SMD-1932, SMD-1870, SMD-2903, SMD-3638, SMD-4440).
# Each row says how long it took, and one still running at its time limit, 600 s
# unless OB1_PARITY_ROW_LIMIT says otherwise, is stopped and fails (SMD-3647);
# a suite's row then says the section it was in and what it had passed
# (SMD-4366).
#
# One run at a time on a machine (SMD-4712): a run takes a lock, one per user,
# (db/parity-lock.sh) before it starts its Postgres or any lane, and gives it
# back when it ends, however it ends. A run that finds it held waits, naming
# the run it waits on, and the waiting counts toward no row's limit; a Ctrl-C
# while it waits leaves no lock behind. The shell holding the lock runs the
# rest as its child: a signal sent to it reaches the run's main as a TERM, and
# one killed with kill -9 leaves its run going, which the next run waits for
# (parity-lock.sh's header). A lane run by hand (--live, --pair,
# --preflight-rest, --schema) takes no lock. OB1_PARITY_LOCK=off runs at
# once, as before, and its summary says it ran unlocked. The summary prints the
# load average at the start and the end, so a flake report carries the load it
# ran under.
#
# This exists because running the suites individually cannot catch a whole class
# of bug. `with-postgres.sh` starts a fresh container per invocation, so state one
# suite leaves behind is invisible; CI reuses a single Postgres service across
# every step, so it is not. That difference hid a real failure for eight commits:
# `DROP TABLE thoughts CASCADE` removes the foreign-key constraint on
# thought_chunks, not the table, so a stale chunk table survived at the previous
# suite's vector width and the next suite failed on a dimension mismatch.
#
#   ./db/ci-parity.sh
#
# Check 35 in scripts/check-consistency.ts holds this list to the workflow:
# every script a brain-checks.yml step runs is a `run` or `nodb` line here, from
# the same directory, with the same flags and the same environment (a step that
# sets DATABASE_URL is `run`, one that does not is `nodb`), and every directory
# CI runs `bunx tsc --noEmit` in a `typecheck` line, whether by a step of its
# own or one .github/ci/typecheck.sh step names (SMD-3202), as is every
# directory a step runs `bun run check` in (a SvelteKit app, SMD-2280) — or its
# job or script is excused there with why. Not here, so: the full stack and the
# authorization POC (built images and a compose stack), the landing check (a
# pull request's commit range) and the codemod's round-trip (it rewrites tracked
# files). Nor is db/test-bench-reuse.ts, three minutes of 150,000-row builds and
# exact passes (check 34 excuses it; it would run here — it drops its marker on
# exit).
set -u
cd "$(dirname "$0")/.." || exit 1
ROOT="$PWD"
# The lock, one per user: parity_locked, parity_lock_held (SMD-4712).
# shellcheck source-path=SCRIPTDIR source=parity-lock.sh
. "$ROOT/db/parity-lock.sh" || exit 1
# A run is every shard of each suite, so a shard named in the caller's shell
# applies to none of its rows. Left set, it would drop that shard from a row's
# name, and a live lane is held to its row's name (SMD-3688 review pass 4).
# CLAIMS, WALKED and RAN are the database-free workers' own (claimed): one
# exported by the caller would send the database lane's first row into claimed,
# where an unset WALKED ends the script with exit 0 and nothing reported, the
# lanes already started running on unseen (SMD-4440 review pass 1).
unset OB1_LIVE_SHARD OB1_PREFLIGHT_SHARD CLAIMS WALKED RAN
# The suites run with the background slots off, as CI's suite jobs do: the
# defaults (SMD-3379 PR 2b-2b) would hold every local stub's background calls in
# each process a suite spawns, a connection per slot; the rows that test them
# set their own (the maintainer, 2026-11-08).
export OB1_BACKGROUND_SLOTS=off

# One row per suite or typecheck: ✓ or ✗, the name, the verdict and its seconds.
# The lane keeps the last one in LAST_ROW, which at_row writes for wait_lane.
# A row that passed in nine tenths of ROW_LIMIT or more ("· N s" ending its
# verdict) is also written to the file PARITY_NEAR names, which main() makes
# and every lane writes to, so the run's last lines name it (near_limit,
# SMD-4788). Only while that file is there: a lane left running after main
# has gone (a hangup) writes nothing, bar a row that finds the file an
# instant before main removes it, whose write then makes the file again and
# leaves it behind in PARITY_TMP.
row() {
  local name="$2" verdict="$3" colour=32 mark=✓ secs what
  [ "$1" = ok ] || colour=31 mark=✗
  printf "  \033[%sm%s\033[0m %-48s %s\n" "$colour" "$mark" "$name" "$verdict"
  LAST_ROW="$name $mark"
  secs=${verdict##* · }
  secs=${secs% s}
  if [ "$1" = ok ] && [ -n "${PARITY_NEAR:-}" ] && [ -f "$PARITY_NEAR" ] \
    && [[ "$secs" =~ ^[0-9]+$ ]] && [ $((secs * 10)) -ge $((ROW_LIMIT * 9)) ]; then
    # What the row ran, where its name alone does not say: a typecheck's
    # "tsc --noEmit", or "bun run check" for a SvelteKit directory, beside
    # its directory; a suite's tally, or its "exit 0", is left off.
    what=${verdict% · *}
    case "$what" in *" assertions: "* | "exit 0") what='' ;; esac
    printf '%s%s, %s s\n' "$name" "${what:+ ($what)}" "$secs" >> "$PARITY_NEAR"
  fi
  return 0
}
# near_limit: the rows that passed within a tenth of ROW_LIMIT, one line each,
# sorted, so the shard or suite to shorten or split next is seen before the
# limit stops it, which would fail the run with no failed assertion
# (SMD-4788).
near_limit() {
  [ -s "${PARITY_NEAR:-}" ] || return 0
  echo "  … these rows passed within a tenth of the $ROW_LIMIT s limit, which would stop them with no failed assertion; shorten or split each before it does (a test-live shard: move sections between shards in test-live.ts's SHARDS):"
  LC_ALL=C sort "$PARITY_NEAR" | sed 's/^/      /'
}

# Every row has a time limit (SMD-3647): ROW_LIMIT seconds, CI's 600 for its
# pair legs. The slowest honest row here under the lanes' load, the longest
# test-live shard, took 501-556 s in SMD-4440's runs, so it was near the limit
# (SMD-4472), until SMD-4882 moved sections so that every shard ended in
# 405-434 s here at a load of 5; OB1_PARITY_ROW_LIMIT sets another. A
# test-live shard that nears it is cut or its sections moved, in
# test-live.ts's SHARDS, rather than the
# limit raised, which would hide the next growth: the rest ran 515-578 s and
# was stopped in seven runs of twenty before claims took [10] from it
# (SMD-4366). A row that passes within a tenth of the limit is named in the
# run's last lines (near_limit), so the next to outgrow it is seen first
# (SMD-4788).
# Scratch files go in PARITY_TMP, macOS's TMPDIR without its closing slash.
ROW_LIMIT=${OB1_PARITY_ROW_LIMIT:-600}
case "$ROW_LIMIT" in
  *[!0-9]* | 0*) echo "OB1_PARITY_ROW_LIMIT must be a whole number of seconds over 0 with no leading zero, not '$ROW_LIMIT'" >&2; exit 2 ;;
esac
# The database-free lane's workers (SMD-4440): FREE_WORKERS of them,
# OB1_PARITY_FREE_WORKERS sets another, from 1 (the lane's rows one after
# another, as before) to 9. Two, as measured: with two, each worker's rows
# ended at about 370 s, inside the longest test-live shard, which set the run's
# length; a third ended each at about 260 s but slowed the pair lane, then its
# three rows one after another, past that shard, so the run ended no sooner.
# With that shard setting the run's length, a third would end it no sooner now
# either (SMD-4717). Each worker more is more load on every lane's timing rows.
FREE_WORKERS=${OB1_PARITY_FREE_WORKERS:-2}
case "$FREE_WORKERS" in
  [1-9]) ;;
  *) echo "OB1_PARITY_FREE_WORKERS must be a whole number from 1 to 9, not '$FREE_WORKERS'" >&2; exit 2 ;;
esac
PARITY_TMP="${TMPDIR:-/tmp}"
PARITY_TMP="${PARITY_TMP%/}"
# end_group PGID: TERM to a row's process group, and KILL to what is left of
# it 10 s on (CI's --kill-after); nothing to wait for when it is already gone.
end_group() {
  local n=0
  [ -n "$1" ] && kill -s TERM -- -"$1" 2>/dev/null || return 0
  while [ "$n" -lt 10 ] && kill -0 -- -"$1" 2>/dev/null; do sleep 1; n=$((n + 1)); done
  kill -s KILL -- -"$1" 2>/dev/null
  return 0
}
# limit SECS CMD... runs CMD as timeout(1) would. CMD runs in a process group
# of its own (set -m), so ending the group ends what CMD started too, even what
# outlived its parent (not what left the group, as a setsid does); its stdin is
# /dev/null, as in CI. Past SECS a watchdog ends the group and limit returns
# 124, whatever CMD's exit, even where timeout(1) would give 137 for a KILL.
# When CMD exits first, what it left in the group is ended, so nothing of it
# holds the substitution's output open. Outside the terminal's group CMD gets
# no Ctrl-C, ^\ or hangup, so limit's trap ends the group; nor a ^Z, which
# stops the shells and not the rows, whose limits run on. Called only inside a
# command substitution, whose subshell confines the set -m limit leaves on, and
# with 2>&1: with stderr a terminal, bash 3.2's set -m would take the terminal
# from the shell that ran this script.
limit() {
  local secs="$1" armed='' pid='' dog='' rc; shift
  # Set before CMD starts, so no signal falls between. A signal that lands
  # after a fork and before its pid is kept takes it from $!: the row's, or
  # the watchdog's, whose group ending as well is no harm (set +u around it:
  # bash 3.2 calls an unset $! unbound even with a default).
  trap 'set +u; pid=${pid:-$!} dog=${dog:-$!}; set -u; [ -z "$dog" ] || kill -s TERM -- -"$dog" 2>/dev/null; end_group "$pid"; rm -f "$armed"; exit 130' HUP INT QUIT TERM
  # There while the watchdog has not fired.
  armed=$(mktemp "$PARITY_TMP/ci-parity-limit.XXXXXX") || { trap - HUP INT QUIT TERM; return 1; }
  set -m
  "$@" < /dev/null &
  pid=$!
  ( sleep "$secs"; rm -f "$armed"; end_group "$pid" ) > /dev/null 2>&1 &
  dog=$!
  wait "$pid"; rc=$?
  if [ -e "$armed" ]; then
    kill -s TERM -- -"$dog" 2>/dev/null; rm -f "$armed"
    end_group "$pid"
  else
    rc=124
  fi
  # A watchdog that fired ends once the group is gone, KILLed or not.
  wait "$dog" 2>/dev/null
  trap - HUP INT QUIT TERM
  return "$rc"
}

# at_row NAME: the row a lane has in hand and since when, with the one before,
# in the file wait_lane reads (none in the database lane), whole or not at all;
# an empty NAME once the lane's rows are done.
at_row() {
  [ -n "${NOW_FILE:-}" ] && printf '%s\n%s\n%s\n' "$(date +%s)" "$1" "${LAST_ROW:-}" > "$NOW_FILE.new" && mv "$NOW_FILE.new" "$NOW_FILE"
  return 0
}
# cut_off RC: what a failing row's verdict adds when limit stopped it.
cut_off() { [ "$1" -eq 124 ] && printf ', stopped at its %s s limit' "$ROW_LIMIT"; return 0; }
# marked MARK OUT: how many assertion rows OUT printed under MARK, a ✓ or a ✗
# after the line's indent, as db/test-support.ts's createAssert prints them
# and the self-checks do; not a "(doc)" row, which createAssert counts apart.
marked() { printf '%s\n' "$2" | grep -E "^[[:space:]]*$1[[:space:]]" | grep -cvE "^[[:space:]]*$1[[:space:]]+\(doc\)[[:space:]]"; }
# reached RC OUT: how far a suite got when limit stopped it (SMD-4366), after
# cut_off's words. A stopped suite prints no tally, so its row said only that
# it stopped: a shard 30 assertions from its end and one hung at its first
# read alike. This adds the section it was in, by the last header it printed
# ("[16] …", a bracketed id beginning a line, as scripts/suite-sections.ts
# reads one; a long name cut at 40 characters), and the assertions it had
# passed and failed by then, by the rows it printed. Every row counts, so two
# that failed under one label are two: test-live's rest has labels that
# repeat, one seven times, and createAssert prints a failed row on stderr
# alone, so there is no second copy to drop as excerpt drops one. A suite
# that printed no ✓ row says what failed alone, never "0 passed": a suite
# that keeps counters of its own may print nothing for an assertion that
# held, as deploy's test-tier-sh, test-forwarding-sh, test-canary-upgrade and
# test-backup-sh do (db/'s suites and federated/test-broker count through createAssert,
# SMD-4719), so none printed is not none passed. A suite that
# printed no header says its counts alone, one that printed no row its
# section alone, and one that printed neither adds nothing. A raw line that
# begins as a header does, a dumped "[0,1,0]" or a child's "[stub]
# listening", printed after the section's own would be named in its place:
# test-live prints none today, and suite-sections.ts would read it as a
# section too.
reached() {
  [ "$1" -eq 124 ] || return 0
  local at passed failed said=''
  at=$(printf '%s\n' "$2" | grep -E '^\[[^][:space:]][^]]*\]([[:space:]]|$)' | tail -1)
  at=${at%%]*}
  [ "${#at}" -le 40 ] || at="$(printf '%s' "$at" | cut -c1-40)…"
  passed=$(marked ✓ "$2") failed=$(marked ✗ "$2")
  if [ "$passed" -gt 0 ]; then said=", $passed passed and $failed failed by then"
  elif [ "$failed" -gt 0 ]; then said=", $failed failed by then"; fi
  printf '%s%s' "${at:+ in $at]}" "$said"
}

# keep_output NAME OUT: a failing row's whole output, kept in a file of its own
# in PARITY_TMP, outside the lanes' directory the exit removes, its path
# printed under the row's excerpt, so a flake that does not come back can
# still be read (SMD-3607). The files stay until the system clears its
# temporary directory; clear them by hand as ci-parity-failed.*, never
# ci-parity-*, which takes a running run's limit markers too and stops every
# row in hand.
keep_output() {
  local slug file
  slug=$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-120)
  file=$(mktemp "$PARITY_TMP/ci-parity-failed.$slug.XXXXXX") && printf '%s\n' "$2" > "$file" && echo "        full output: $file"
}
# excerpt OUT [no-tally|stopped]: the lines that say what failed, at most
# three, then how many more. A failed assertion as the suites print it — a ✗
# or FAIL beginning the line after its indent, then a space or the line's end
# (createAssert's "  ✗  label", deploy's own-counter suites' "  ✗ label", the
# self-checks' "FAIL name") — and not a line that only quotes one: a passing
# "  ✓  … (✗ …)" row of test-preflight's took the excerpt twice (SMD-3607).
# Not a closing summary either, a bare "FAIL" or the checker's "FAIL — N
# violation(s):", which name no failure. A line repeated, as a check printed
# on stdout and again on stderr, counts once. Else a crash's errors, as Bun
# prints them from the line's start ("error: …", "TypeError: …",
# "PostgresError: …", "ENOENT: …"), the last three, since Bun prints its own
# last; else the last three lines that are not blank or Bun's version
# trailer. no-tally, for a failing suite that printed no assertion tally
# (a crash, or a script with a tally of its own), adds its last crash line
# under its failure lines (SMD-3607 review pass 2: a failed row then a throw
# showed the row alone). stopped, for a row its limit cut off, reads no crash
# line: an error a suite logged and lived through, as test-jev's "error:
# connection reset", would pass for the cause; its failure lines show, else
# its tail, where it stopped.
excerpt() {
  local mode="${2:-}" lines crash= n
  [ "$mode" = stopped ] || crash=$(printf '%s\n' "$1" | grep -E '^([A-Z][A-Za-z]*Error|E[A-Z]+|error): ')
  lines=$(printf '%s\n' "$1" | grep -E '^[[:space:]]*(✗|FAIL)([[:space:]]|$)' | grep -Ev '^[[:space:]]*FAIL[[:space:]]*(—.*)?$' | awk '!seen[$0]++')
  if [ -n "$lines" ]; then
    printf '%s\n' "$lines" | head -3 | sed 's/^/        /'
    n=$(printf '%s\n' "$lines" | grep -c .)
    [ "$n" -le 3 ] || echo "        … and $((n - 3)) more"
    [ "$mode" != no-tally ] || [ -z "$crash" ] || printf '%s\n' "$crash" | tail -1 | sed 's/^/        /'
  elif [ -n "$crash" ]; then
    printf '%s\n' "$crash" | tail -3 | sed 's/^/        /'
  else
    printf '%s\n' "$1" | grep -Ev '^[[:space:]]*$|^Bun v[0-9]' | tail -3 | sed 's/^/        /'
  fi
}

# Each directory CI installs, once, from its lockfile. A lockfile out of step
# with package.json is reported here, apart from anything that then fails.
install() {
  local dir="$1" out rc
  out=$(cd "$ROOT/$dir" && limit "$ROW_LIMIT" bun install --frozen-lockfile 2>&1); rc=$?
  if [ "$rc" -ne 0 ]; then
    row bad "$dir" "bun install --frozen-lockfile$(cut_off "$rc")"
    printf '%s\n' "$out" | grep -Ev '^\s*$' | tail -3 | sed 's/^/        /'
    keep_output "install $dir" "$out"
    FAILED=1
  fi
}

# claimed: whether the row about to run is this lane's (SMD-4440). The
# database-free lane's workers walk one list of rows, and the first to reach a
# row takes it, by a mkdir only one can make; so a worker that is free sooner
# takes the next row, and the lane stays balanced as its rows' times change,
# where a fixed split drifted (SMD-3715, then SMD-4440). WALKED counts the
# rows a worker reached and RAN those it took, for free_count. Outside
# that lane CLAIMS is unset and every row is the caller's.
#
# A worker whose claims' directory has gone stops at once, writing nothing: the
# exit renamed it away (drop_lanes) and is removing the lanes' directory, where
# a worker walking on would write its .now and count files under the rm and
# leave the directory behind; or someone removed it mid-run, and the missing
# count fails the run (SMD-4440 review pass 3).
claimed() {
  [ -n "${CLAIMS:-}" ] || return 0
  WALKED=$((WALKED + 1))
  if ! mkdir "$CLAIMS/$WALKED" 2>/dev/null; then
    [ -d "$CLAIMS" ] || exit 1
    return 1
  fi
  RAN=$((RAN + 1))
}

# suite MODE DIR SCRIPT [FLAG...]: one suite or self-check, run from DIR as its
# CI step runs it. The exit code is the verdict, as it is CI's; a suite that
# prints the house tally (`N assertions: N passed, N failed`) shows it, and a
# tally with failures fails even on exit 0. Judge the tally, not the prose:
# assertion labels legitimately contain the word "error" (a suite that tests
# error messages says so), and grepping for it once marked test-update-delete
# failed while it reported 27/27.
suite() {
  local mode="$1" dir="$2" script="$3"; shift 3
  local name out rc res given
  claimed || return 0
  # What the line set before its verb (OB1_EMBEDDING_DIM=768 …): what is
  # exported now and was not when main() began, so two runs of one suite read
  # apart.
  given=$(LC_ALL=C comm -13 <(printf '%s\n' "$BASE_ENV") <(env | LC_ALL=C sort) | tr '\n' ' ')
  name="${given}$([ "$dir" = . ] || printf '%s/' "$dir")$script${1:+ $*}"
  at_row "$name"
  local t0=$SECONDS
  if [ "$mode" = nodb ]; then
    out=$(cd "$ROOT/$dir" && limit "$ROW_LIMIT" env -u DATABASE_URL bun "$script" "$@" 2>&1); rc=$?
  else
    out=$(cd "$ROOT/$dir" && limit "$ROW_LIMIT" bun "$script" "$@" 2>&1); rc=$?
  fi
  local took="$((SECONDS - t0)) s"
  res=$(printf '%s' "$out" | grep -oE '[0-9]+ assertions: [0-9]+ passed, [0-9]+ failed' | tail -1)
  if [ "$rc" -ne 0 ] || printf '%s' "$res" | grep -qE ', [1-9][0-9]* failed$'; then
    row bad "$name" "${res:+$res, }exit $rc$(cut_off "$rc")$(reached "$rc" "$out") · $took"
    excerpt "$out" "$([ "$rc" -eq 124 ] && echo stopped || { [ -z "$res" ] && echo no-tally; })"
    keep_output "$name" "$out"
    FAILED=1
  else
    row ok "$name" "${res:-exit 0} · $took"
  fi
}
# A step that sets DATABASE_URL: the shared Postgres this script started.
run() { suite db "$@"; }
# A step of a job with no database: DATABASE_URL unset, so a suite that reads
# it (test-cli, test-connect) sees what CI's does.
nodb() { suite nodb "$@"; }

# CI's typechecks, one line per directory with a tsconfig.json, run one after
# another here where CI runs most side by side (.github/ci/typecheck.sh): no
# tally to parse, so the exit code is the verdict. db/ and evals/ resolve their
# ../server-portable imports through that directory's install (SMD-1932). A
# SvelteKit directory (svelte.config.js) is checked as CI checks it, `bun run
# check` — svelte-kit sync, then svelte-check — since its tsconfig extends the
# one sync generates (SMD-2280 PR 2b; check 35 reads CI's step as its typecheck).
typecheck() {
  local dir="$1" out how="tsc --noEmit" t0=$SECONDS rc took
  claimed || return 0
  [ -f "$ROOT/$dir/svelte.config.js" ] && how="bun run check"
  at_row "$dir"
  out=$(cd "$ROOT/$dir" && if [ "$how" = "bun run check" ]; then limit "$ROW_LIMIT" bun run check; else limit "$ROW_LIMIT" bunx tsc --noEmit; fi 2>&1); rc=$?
  took="$((SECONDS - t0)) s"
  if [ "$rc" -eq 0 ]; then
    row ok "$dir" "$how · $took"
  else
    row bad "$dir" "$how$(cut_off "$rc") · $took"
    # The first type errors — tsc's `error TS` lines, svelte-check's `ERROR`
    # ones; or, when neither ran (a bunx resolution failure has no such line),
    # the tail of what did print.
    if printf '%s\n' "$out" | grep -qE 'error TS| ERROR "'; then
      printf '%s\n' "$out" | grep -E 'error TS| ERROR "' | head -3 | sed 's/^/        /'
    else
      printf '%s\n' "$out" | grep -Ev '^\s*$' | tail -3 | sed 's/^/        /'
    fi
    keep_output "typecheck $dir" "$out"
    FAILED=1
  fi
}

# The schema lane (SMD-3715): the replay gate, then the schema suite at the
# default width and at 768, as CI's replay-gate and db-schema jobs run them, on
# a Postgres of its own (SMD-5549; on PGlite, in this lane with no database,
# until then). A role is a server's, and each run creates and drops its own,
# so the three run one after another where CI gives each width a server. The
# widths had been the database-free lane's longest rows, and that lane set a
# run's length; apart, this lane ends inside the longest test-live shard. Not
# CI's: a row that dies before its end (an uncaught throw, its time limit)
# leaves the roles its sections made, and the rows after it on this server are
# refused at suite-database.ts's guard, saying so, before they run. The script
# runs itself again under with-postgres.sh with --schema, as the pair lane
# does. schema_rows NOWFILE: at_row's file.
schema_rows() {
  FAILED=0 NOW_FILE="$1" LAST_ROW=''
  BASE_ENV=$(env | LC_ALL=C sort)
  run db                 test-replay.ts
  ran_row "db/test-replay.ts"
  run db                 test-schema.ts
  ran_row "db/test-schema.ts"
  OB1_EMBEDDING_DIM=768 OB1_EMBEDDING_MODEL=nomic-embed-text run db test-schema.ts
  ran_row "OB1_EMBEDDING_DIM=768 OB1_EMBEDDING_MODEL=nomic-embed-text db/test-schema.ts"
  at_row ''
  return "$FAILED"
}

# The database-free lane (SMD-3638): every other row with no DATABASE_URL and
# every typecheck, beside the database suites, its rows printed when the
# database lane is done. None of these reads the shared Postgres, so the
# database suites see no other client; what they share is the CPU, and with it
# the timing rows of every lane (test-server's probe windows, test-live's
# polls) run under more load than in series.
# Its rows one after another came to set a run's length twice: SMD-3715 took
# test-schema out, and by SMD-4440 the rest summed to ~730 s against ~520 s
# for the longest test-live shard. So FREE_WORKERS background subshells each
# walk this whole list, and each row runs in the first to reach it (claimed).
# Slowest first, so the long rows start at once and the short ones fill the
# workers' ends: a new slow row goes near the top, or a worker may start it
# when the others are nearly done and run it alone. Each worker's FAILED is
# its own, so it returns its verdict, which its lane records for main() to
# read (lane, SMD-5095); it writes WALKED and RAN beside its at_row file, and
# main() holds them to every row run once (free_count).
# free_rows NOWFILE CLAIMS: at_row's file, and the directory the workers claim
# rows in.
free_rows() {
  FAILED=0 NOW_FILE="$1" LAST_ROW='' CLAIMS="$2" WALKED=0 RAN=0
  # Suites and self-checks that need no database, and the typechecks, slowest
  # first by their median times in nine runs before SMD-4440. They are here
  # because CI runs them and this script exists to be CI's local equivalent —
  # leaving them out let two stale tool-count assertions reach a pull request
  # while this reported all green.
  nodb .                 deploy/federated/test-broker.ts
  nodb db                 test-slot-relay.ts
  nodb db                 test-dispatch.ts
  nodb .                 recipes/session-capture-hook/test-session-capture.mjs
  nodb server-portable    test-server.ts
  nodb .                 deploy/test-canary-upgrade.ts
  nodb .                 deploy/test-backup-sh.ts
  nodb .                 deploy/operator-key.ts --self-check
  nodb mcp-server         test-mcp.ts
  nodb server-portable    test-thoughts.ts
  nodb db                 test-connect.ts
  nodb .                 scripts/agent-runner/run-check.ts --self-check
  nodb db                 test-engines.ts
  nodb server-portable    test-rest.ts
  nodb .                 scripts/podman-forwarding.ts --self-check
  typecheck db
  nodb deploy/orchestration   runner.ts --self-check
  nodb .                 scripts/agent-runner/gate-check.ts --self-check
  nodb .                 scripts/check-consistency.ts
  nodb .                 scripts/check-migration-edits.ts
  nodb db                 test-coordinator.ts
  nodb db                 test-outage-notice.ts
  typecheck server-portable
  nodb .                 scripts/agent-runner/probes.ts --self-check
  nodb .                 scripts/agent-runner/setup.ts --self-check
  nodb deploy/auth        provision.ts --self-check
  typecheck rest-client
  typecheck mcp-server
  typecheck evals
  typecheck dashboard
  nodb server-portable    test-plugins.ts
  nodb .                 deploy/test-tier-sh.ts
  nodb .                 deploy/instance.ts --self-check
  nodb .                 scripts/agent-runner/live-run.ts --self-check
  nodb .                 scripts/agent-runner/github-check.ts --self-check
  nodb jev                test-jev.ts
  nodb jev                test-h2o-install.ts
  nodb db                 test-cli.ts
  typecheck scripts
  nodb .                 scripts/check-unused.ts
  nodb .                 scripts/check-copies.ts
  nodb .                 deploy/forwarder.ts --self-check
  nodb .                 scripts/agent-runner/bundle-check.ts --self-check
  nodb rest-client        test-client.ts
  nodb deploy/auth        target.ts --self-check
  nodb integrations       test-auth.ts
  nodb db                 bench-brains.ts --self-check
  nodb db                 test-brain-compare.ts
  nodb db                 test-worker-bootstrap.ts
  typecheck jev
  typecheck deploy/auth
  nodb dashboard          test-oauth.ts
  nodb dashboard          test-parts-page.ts
  nodb dashboard          test-approvals-page.ts
  nodb dashboard          test-window-marks.ts
  nodb .                 deploy/edge/edge.ts --self-check
  nodb .                 deploy/federated/broker.ts --self-check
  nodb .                 deploy/federated/federated.ts --self-check
  nodb .                 scripts/ci-step-times.ts --self-check
  nodb .                 scripts/suite-sections.ts --self-check
  nodb .                 scripts/assemble-release.ts --self-check
  nodb .                 scripts/agent-runner/dry-run.ts --self-check
  nodb .                 scripts/agent-runner/start-flags-check.ts --self-check
  nodb .                 scripts/agent-runner/install-packages-check.ts --self-check
  nodb .                 scripts/agent-runner/run-machine-check.ts --self-check
  nodb .                 scripts/agent-runner/brief-check.ts --self-check
  nodb .                 scripts/agent-runner/claims-check.ts --self-check
  nodb .                 scripts/agent-runner/text-provenance-check.ts --self-check
  nodb .                 scripts/agent-runner/board-check.ts --self-check
  nodb .                 scripts/agent-runner/live-check.ts --self-check
  nodb .                 scripts/agent-runner/publish-check.ts --self-check
  nodb .                 scripts/agent-runner/precheck-check.ts --self-check
  nodb .                 scripts/agent-runner/reconcile-check.ts --self-check
  nodb .                 scripts/agent-runner/gates-check.ts --self-check
  nodb .                 scripts/agent-runner/tick-check.ts --self-check
  nodb .                 scripts/agent-runner/schedule-check.ts --self-check
  nodb .                 scripts/agent-runner/report-check.ts --self-check
  nodb .                 scripts/agent-runner/reading-check.ts --self-check
  nodb .                 scripts/agent-runner/rework-check.ts --self-check
  nodb .                 scripts/agent-runner/round-check.ts --self-check
  nodb .                 scripts/agent-runner/feedback-html-check.ts --self-check
  nodb .                 scripts/agent-runner/round-run-check.ts --self-check
  nodb .                 scripts/agent-runner/round-push-check.ts --self-check
  nodb .                 scripts/agent-runner/live-round-check.ts --self-check
  nodb .                 scripts/agent-runner/approve.ts --self-check
  nodb .                 .github/ci/test-counts-page.ts --self-check
  nodb .                 deploy/test-forwarding-sh.ts
  nodb server-portable    test-auth.ts
  nodb server-portable    test-jobs.ts
  nodb evals              eval-lib.ts --self-check
  nodb evals              eval-thought-kinds.ts --self-check
  nodb evals              eval-calibration.ts --self-check
  nodb evals              eval-write-path.ts --self-check
  nodb evals              eval-judge.ts --self-check
  nodb evals              eval-judge-decide.ts --self-check
  nodb evals              eval-judge-propose.ts --self-check
  nodb evals              eval-mediated-pairs.ts --self-check
  nodb evals              eval-projection-replay.ts --self-check
  nodb evals              eval-jev-gate.ts --self-check
  nodb evals              eval-transitive-freshness.ts --self-check
  nodb evals              eval-stated-status.ts --self-check
  nodb evals              eval-priority.ts --self-check
  nodb evals              eval-priority-gates.ts --self-check
  nodb evals              eval-inferred-priority.ts --self-check
  nodb evals              eval-claim-validity.ts --self-check
  nodb evals              board-replay.ts --self-check
  nodb evals              eval-plan-context.ts --self-check
  nodb evals              eval-little.ts --self-check
  nodb evals              compaction-census.ts --self-check
  nodb deploy/orchestration   provision.ts --self-check
  nodb evals              eval-orchestration.ts --self-check
  nodb evals              n8n-round-trip.ts --self-check
  nodb evals              eval-auth.ts --self-check
  nodb deploy/auth        store.ts --self-check
  nodb deploy/auth        limits.ts --self-check
  nodb deploy/auth        admin.ts --self-check
  nodb db                 sync-linear.ts --self-check
  nodb db                 ingest-linear.ts --self-check
  nodb db                 ingest-markdown.ts --self-check
  nodb db                 ingest-items.ts --self-check
  nodb db                 ingest-records.ts --self-check
  nodb db                 bench-live.ts --self-check
  nodb db                 claim-report.ts --self-check
  nodb db                 test-board-findings.ts
  nodb db                 test-weekly-digest.ts
  nodb db                 test-parity-lock.ts
  nodb db                 test-parity-lanes.ts
  nodb .                 recipes/_shared/test-atomize-text.mjs
  nodb .                 recipes/_shared/test-gmail.mjs
  at_row ''
  printf '%s %s\n' "$WALKED" "$RAN" > "$NOW_FILE.rows"
  return "$FAILED"
}
# free_count: every database-free row ran once (SMD-4440). The rows are
# FREE_ROWS, free_rows' row lines as the run began; each worker wrote how many
# it walked and how many it took. A worker with no count was cut short or could
# not write it; one that walked fewer rows skipped a claim, as a row run
# without claimed would (every worker then runs that row), and one that walked
# more met a row FREE_ROWS did not count; and, when every
# worker's own count held, taken rows summing to other than the rows mean a
# claim let two workers run one row, or none run it. Each fails the run, under
# a heading of its own after the workers' blocks.
free_count() {
  local rows=$FREE_ROWS w took=0 a b said=''
  for w in $FREE_IDS; do
    # stderr first, so a count file that is not there says nothing of its own
    if ! read -r a b 2>/dev/null < "$LANES/free-$w.now.rows"; then
      said="$said  ✗ worker $w left no count of its rows: cut short, its claims' directory gone, or its file not written
"
    elif [ "$a" != "$rows" ]; then
      said="$said  ✗ worker $w reached $a of the lane's $rows rows by their claims
"
    else
      took=$((took + b))
    fi
  done
  if [ -z "$said" ] && [ "$took" != "$rows" ]; then
    said="  ✗ the workers ran $took rows between them, of the lane's $rows
"
  fi
  [ -z "$said" ] && return 0
  printf '\n  The database-free lane, its workers counted:\n%s' "$said"
  FAILED=1
}

# test-upgrade.ts and test-preflight.ts's two shards, as CI runs them
# (SMD-3638, SMD-4717). CI's data-layer job runs test-upgrade beside the first
# shard on pair-postgres, a Postgres of their own, each in a database of its
# own, in the background from the job's start (SMD-2219, SMD-3195, SMD-3468);
# the rest shard runs in a job of its own, preflight-rest, on a runner and a
# Postgres of its own (SMD-3691). So here two lanes:
# - the pair lane: test-upgrade on its Postgres's own database, beside the
#   first shard in an ob1preflight made beside it, as CI's step makes one. What
#   the cluster shares (a role and its settings, pg_locks, pg_stat_activity),
#   the two share here as on CI, where both suites' headers scope it to their
#   own database or name it for the suite;
# - the preflight-rest lane: the rest shard on a Postgres of its own.
# Until SMD-4717 the three rows ran one after another on one Postgres, 418-650 s
# in SMD-4440's runs, against 501-534 s for the longest test-live shard, and set
# a run's length in some (all three runs with three database-free workers).
# Each lane runs the script again under a with-postgres.sh of its own, with
# --pair or --preflight-rest, and that run does only its rows — so a run needs
# podman or docker even when DATABASE_URL is given, and without one these lanes
# fail with with-postgres.sh's "No working container runtime found". To run one
# alone, as when a row of its fails, from the repository's root:
# `db/with-postgres.sh db/ci-parity.sh --pair` (or `--preflight-rest`).
# pair_rows DIR: the pair lane, its files in DIR (the lanes' directory, or one
# of its own when run by hand): at_row's pair.now for test-upgrade's row, and
# pair-first.now and pair-first.out for the first shard's, which this prints
# after test-upgrade's row. The first shard is a lane within the lane (lane),
# so its verdict too is the status it recorded, not bash's wait's (SMD-5095).
pair_rows() {
  FAILED=0 NOW_FILE="$1/pair.now" LAST_ROW=''
  local out rc first t0=$SECONDS
  # The first shard's database, made as CI's step makes it: the URL read from
  # the environment, so it is on no command line. It is the row in hand while
  # it runs, so a wait_lane names it (SMD-4717 review pass 2).
  at_row "CREATE DATABASE ob1preflight"
  out=$(cd "$ROOT/db" && limit "$ROW_LIMIT" bun --eval 'const s = new Bun.SQL(process.env.DATABASE_URL); await s.unsafe("CREATE DATABASE ob1preflight"); await s.close()' 2>&1); rc=$?
  if [ "$rc" -ne 0 ]; then
    row bad "CREATE DATABASE ob1preflight" "exit $rc$(cut_off "$rc"), so neither row ran · $((SECONDS - t0)) s"
    excerpt "$out" "$([ "$rc" -eq 124 ] && echo stopped)"
    keep_output "CREATE DATABASE ob1preflight" "$out"
    at_row ''
    return 1
  fi
  BASE_ENV=$(env | LC_ALL=C sort)
  lane "$1" pair-first pair_first "$1/pair-first.now"
  first=$!
  run db                 test-upgrade.ts
  ran_row db/test-upgrade.ts
  # Done, so a wait_lane now names only the first shard's row in hand.
  at_row ''
  wait "$first" 2>/dev/null
  cat "$1/pair-first.out"
  lane_status "$1" pair-first "$first" || FAILED=1
  return "$FAILED"
}
# pair_first NOWFILE: the first shard, in pair_rows' background, on
# ob1preflight, or it fails: nothing else would tell the two suites on one
# database apart from a flake (SMD-4717 review pass 1). Its DATABASE_URL is in
# its BASE_ENV, so its row's name, like the rest shard's, names only its shard.
pair_first() {
  FAILED=0 NOW_FILE="$1" LAST_ROW=''
  export DATABASE_URL="${DATABASE_URL%/*}/ob1preflight"
  case "$DATABASE_URL" in
    */ob1preflight) ;;
    *) echo "ci-parity.sh would run the first shard on ${DATABASE_URL##*/}, not ob1preflight" >&2; return 1 ;;
  esac
  BASE_ENV=$(env | LC_ALL=C sort)
  OB1_PREFLIGHT_SHARD=first run server-portable test-preflight.ts
  ran_row "OB1_PREFLIGHT_SHARD=first server-portable/test-preflight.ts"
  at_row ''
  return "$FAILED"
}
# rest_rows NOWFILE: the preflight-rest lane; at_row's file.
rest_rows() {
  FAILED=0 NOW_FILE="$1" LAST_ROW=''
  BASE_ENV=$(env | LC_ALL=C sort)
  OB1_PREFLIGHT_SHARD=rest run server-portable test-preflight.ts
  ran_row "OB1_PREFLIGHT_SHARD=rest server-portable/test-preflight.ts"
  at_row ''
  return "$FAILED"
}
# ran_row NAME: the row just run was NAME's, or the lane fails, as live_rows
# holds its shard's: check 35 reads lines, and a row bash never reaches (dead
# code, after a return) would pass it and run nothing (SMD-4717 review pass 1).
ran_row() {
  case "${LAST_ROW:-}" in
    "$1 "*) ;;
    *) echo "ci-parity.sh ran no $1 row here (its last: ${LAST_ROW:-none})" >&2; FAILED=1 ;;
  esac
}

# The live lanes (SMD-3688): test-live.ts's twelve shards side by side, each on
# a Postgres of its own, as CI's db-live matrix runs them, four a cell (SMD-3048,
# SMD-3169, SMD-5762, SMD-5765).
# The script runs itself again under a with-postgres.sh per shard with --live,
# and that run does only its shard's row. One Postgres per shard, not one with
# twelve databases: roles and backends are the cluster's, and the suite makes
# roles and counts connections. [2] edits a copy of the migrations, never the
# tracked tree (SMD-3639), so no shard reads another's edit. Like the pair and
# preflight-rest lanes, the live lanes need podman or docker even when
# DATABASE_URL is given: test-live runs on their Postgres, never on that one.
# live_rows SHARD NOWFILE: one shard's row; at_row's file.
live_rows() {
  FAILED=0 NOW_FILE="$2" LAST_ROW=''
  BASE_ENV=$(env | LC_ALL=C sort)
  # Each row a line of its own, as check 35 reads them.
  if [ "$1" = rest ]; then
    OB1_LIVE_SHARD=rest run db test-live.ts
  elif [ "$1" = restb ]; then
    OB1_LIVE_SHARD=restb run db test-live.ts
  elif [ "$1" = sleep ]; then
    OB1_LIVE_SHARD=sleep run db test-live.ts
  elif [ "$1" = sleepb ]; then
    OB1_LIVE_SHARD=sleepb run db test-live.ts
  elif [ "$1" = long ]; then
    OB1_LIVE_SHARD=long run db test-live.ts
  elif [ "$1" = longb ]; then
    OB1_LIVE_SHARD=longb run db test-live.ts
  elif [ "$1" = extract ]; then
    OB1_LIVE_SHARD=extract run db test-live.ts
  elif [ "$1" = extractb ]; then
    OB1_LIVE_SHARD=extractb run db test-live.ts
  elif [ "$1" = sweep ]; then
    OB1_LIVE_SHARD=sweep run db test-live.ts
  elif [ "$1" = sweepb ]; then
    OB1_LIVE_SHARD=sweepb run db test-live.ts
  elif [ "$1" = claims ]; then
    OB1_LIVE_SHARD=claims run db test-live.ts
  elif [ "$1" = claimsb ]; then
    OB1_LIVE_SHARD=claimsb run db test-live.ts
  else
    echo "ci-parity.sh --live takes rest, sleep, long, extract, sweep or claims, or one of them with a b, not '$1'" >&2; return 2
  fi
  # The lane ran its own shard's row, or it fails: check 35 and the sed below
  # read lines, and a row bash never reaches (dead code, after an exit, in a
  # heredoc) or reaches in another shard's branch would pass them both and run
  # nothing, or the wrong shard (SMD-3688 review pass 3).
  case "${LAST_ROW:-}" in
    "OB1_LIVE_SHARD=$1 db/test-live.ts "*) ;;
    *) echo "ci-parity.sh --live $1 ran no OB1_LIVE_SHARD=$1 row (its last: ${LAST_ROW:-none})" >&2; FAILED=1 ;;
  esac
  at_row ''
  return "$FAILED"
}
# The live lanes' shards, in the order they are printed: read from the file's
# test-live rows, which check 35 holds to the workflow, to this sed's shape and
# each shard once, and holds this line to its text as the only assignment of
# LIVE_SHARDS (SMD-3688).
LIVE_SHARDS=$(sed -n 's/^ *OB1_LIVE_SHARD=\([a-z][a-z]*\) run db test-live\.ts$/\1/p' "$ROOT/db/${0##*/}" | tr '\n' ' ')
[ -n "$LIVE_SHARDS" ] || { echo "ci-parity.sh reads no OB1_LIVE_SHARD row in live_rows, so would start no test-live shard" >&2; exit 2; }
# The database-free rows free_count holds the workers to: free_rows' row lines,
# read here at the start as bash read the function, so an edit of this file
# during a run cannot fail it (SMD-4440 review pass 1). A row line is one check
# 35 reads as one (its PARITY_VERB_LINE): any indent, assignments before the
# verb, each value bare or quoted whole, then run, nodb or typecheck (SMD-4440
# review passes 2, 3). A row bash never reaches (dead code, an if not taken)
# still counts, so its run fails: every worker reached one row fewer.
FREE_ROWS=$(sed -n '/^free_rows() {$/,/^}$/p' "$ROOT/db/${0##*/}" | grep -cE '^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'\''[^'\'']*'\''|[^[:space:]]*)[[:space:]]+)*(run|nodb|typecheck)([[:space:]]|$)')
[ "$FREE_ROWS" -gt 0 ] || { echo "ci-parity.sh reads no row in free_rows, so could hold its workers to none" >&2; exit 2; }

# lane DIR NAME CMD...: CMD in the background, its output in DIR/NAME.out and,
# as it ends, its exit status in DIR/NAME.status, from which lane_status takes
# the lane's verdict. bash's own wait once lost a finished lane's status and
# failed a run whose rows had all passed ("wait: pid … is not a child of this
# shell"), and neither bash 3.2's source nor a probe showed how, so no verdict
# rests on it (SMD-5095). A command that is not a shell function runs as a
# child of the lane's subshell, which waits for it through a TERM (its trap
# runs once the command has ended), so stop_lanes, waiting for the lane's pid,
# still waits out with-postgres.sh's container removal. A TERM that comes
# before the command starts stops the lane there, with no status. Held, it
# would be lost, and the command would run a whole lane unreported (SMD-5095
# review pass 1). A function runs in the subshell itself, and a TERM ends it
# there at once, as before: a trap would have a database-free worker claim its
# next row.
lane() {
  local dir="$1" name="$2"; shift 2
  {
    lane_stopped=''
    # A builtin, not a $(type -t …): a substitution is a child a stop could
    # TERM, leaving its answer empty and a function lane with the trap.
    declare -F "$1" > /dev/null || trap 'lane_stopped=1' TERM
    [ -z "$lane_stopped" ] || exit 143
    "$@"
    printf '%s\n' "$?" > "$dir/$name.status"
  } < /dev/null > "$dir/$name.out" 2>&1 &
}
# lane_status DIR NAME PID: whether the lane NAME recorded a status of 0. One
# that recorded none, killed or ended by an exit (a function lane's exit, or a
# set -u abort), fails, and says so in words of its own, not a row's: its rows
# may all have passed.
lane_status() {
  local status=''
  [ -f "$1/$2.status" ] && read -r status < "$1/$2.status"
  case "$status" in
    0) return 0 ;;
    ''|*[!0-9]*) echo "      no exit status from this lane: it (pid $3) ended without recording one, killed or exited before it could, so the run fails on it (SMD-5095)" ;;
  esac
  return 1
}

# The lanes beside the database lane: each writes to a file, printed when the
# database lane is done, one block each, so no lane's rows interleave with
# another's. A Ctrl-C stops them whole through stop_lanes, since a
# non-interactive shell's background job ignores SIGINT and their suites would
# otherwise run on after the script has gone (each lane's with-postgres.sh
# removes its container as it exits, and stop_lanes waits for that). A TERM to
# this script alone does too, once the database lane's row in hand ends: bash
# runs a trap only between commands. A closed terminal's hangup reaches them
# itself (main()). Their files are in one directory, printed as the lanes start
# so `tail -f` can follow a lane: NAME.out its rows so far, NAME.now the row in
# hand, since when, and the row before (SMD-3647), and NAME.status its exit
# status once it has ended (lane, SMD-5095).
start_lanes() {
  local shard w
  LANES=$(mktemp -d "$PARITY_TMP/ci-parity-lanes.XXXXXX")
  LANES_AT=$SECONDS
  echo "  … the other lanes write to $LANES: live-<shard>.out each test-live shard's row, pair.out test-upgrade's and test-preflight's first shard's (pair-first.out that shard's as it runs), preflight-rest.out test-preflight's rest shard's, schema.out test-replay's and test-schema's, free-<n>.out the rows each database-free worker took; each lane's .status its exit status once it ends"
  for shard in $LIVE_SHARDS; do
    lane "$LANES" "live-$shard" "$ROOT/db/with-postgres.sh" "$ROOT/db/${0##*/}" --live "$shard" "$LANES/live-$shard.now"
    LIVE_PIDS="$LIVE_PIDS $!" LANE_NAMES="$LANE_NAMES $!:live-$shard"
    # Half a second apart: each lane's first podman call is a new ssh login to
    # the podman machine, whose sshd refuses some past ten at once
    # (MaxStartups 10:30), and a refused lane fails with no Postgres. Sixteen
    # lanes at once lost one so (SMD-5762); the ten before them did not.
    sleep 0.5
  done
  lane "$LANES" pair "$ROOT/db/with-postgres.sh" "$ROOT/db/${0##*/}" --pair "$LANES"
  PAIR_PID=$! LANE_NAMES="$LANE_NAMES $!:pair"
  lane "$LANES" preflight-rest "$ROOT/db/with-postgres.sh" "$ROOT/db/${0##*/}" --preflight-rest "$LANES/preflight-rest.now"
  REST_PID=$! LANE_NAMES="$LANE_NAMES $!:preflight-rest"
  lane "$LANES" schema "$ROOT/db/with-postgres.sh" "$ROOT/db/${0##*/}" --schema "$LANES/schema.now"
  SCHEMA_PID=$! LANE_NAMES="$LANE_NAMES $!:schema"
  mkdir "$LANES/free-claims"
  for w in $FREE_IDS; do
    lane "$LANES" "free-$w" free_rows "$LANES/free-$w.now" "$LANES/free-claims"
    FREE_PIDS="$FREE_PIDS $!" LANE_NAMES="$LANE_NAMES $!:database-free-$w"
  done
}
stop_tree() {
  local child
  for child in $(pgrep -P "$1"); do stop_tree "$child"; done
  kill "$1" 2>/dev/null
}
# The database-free workers' claims' directory is renamed away first, in one
# step, so a worker still walking finds no directory to claim a row in: an
# rm -rf alone could empty it, a worker then claim in it again a row another
# had taken, and run on, so that row ran twice (SMD-4440 review pass 2).
#
# A worker that claimed its row an instant before the rename writes that row's
# .now file as the rm runs, and the rm then finds the directory not empty: so a
# failed rm is tried once more a second on, when every worker has stopped at
# its next claim or is inside a row, writing no new file (SMD-4440 review
# pass 3).
drop_lanes() {
  # The near-limit rows' file too (row), by NEAR_MADE, the name main() keeps
  # it under and does not export; not by PARITY_NEAR, which a suite a row
  # runs inherits: when this removed it by that name, test-parity-lanes.ts's
  # stop_lanes cases, which run this, removed the run's file mid-run, so no
  # row after them was named (SMD-4788, a real run).
  [ -z "${NEAR_MADE:-}" ] || rm -f "$NEAR_MADE"
  [ -n "$LANES" ] || return 0
  mv "$LANES/free-claims" "$LANES/free-claims.gone" 2>/dev/null
  rm -rf "$LANES" 2>/dev/null || { sleep 1; rm -rf "$LANES"; }
}
stop_lanes() {
  local pid seen child
  # Each lane is stopped as stop_tree stops it (its children listed and
  # stopped, then the lane TERMed), done here by hand to keep that listing. A
  # lane whose command is a script holds a TERM while it runs (lane), so a
  # command it starts after that listing and before its own TERM gets none,
  # and would run its whole lane unreported. So each lane's children are
  # listed again after its TERM, and one not there before is stopped whole.
  # Only a new one: one listed before has had its TERM, and another would only
  # cut short the retried removal of a with-postgres.sh in its cleanup
  # (discard, SMD-4774). A new one has had no TERM, so it is in no cleanup
  # (SMD-5095 review pass 2). A function's lane dies at its TERM, so a row it
  # started meanwhile has left it, and the second listing does not find it,
  # as before.
  for pid in $FREE_PIDS $SCHEMA_PID $REST_PID $PAIR_PID $LIVE_PIDS; do
    seen=" $(pgrep -P "$pid" | tr '\n' ' ')"
    for child in $seen; do stop_tree "$child"; done
    kill "$pid" 2>/dev/null
    for child in $(pgrep -P "$pid"); do
      case "$seen" in *" $child "*) ;; *) stop_tree "$child" ;; esac
    done
  done
  # Each with-postgres.sh removes its container as it exits, ignoring signals
  # while it does and trying the removal again if the TERM above cuts its
  # runtime's client short, which once left the container running
  # (SMD-4774); all are waited for within one 30 s deadline, so none
  # outlives the script and a stuck removal cannot hold the prompt (SMD-3688).
  # bash reaps an exited lane itself, so ps no longer shows it and wait
  # returns at once.
  local deadline=$((SECONDS + 30)) name
  for pid in $FREE_PIDS $SCHEMA_PID $REST_PID $PAIR_PID $LIVE_PIDS; do
    while ps -p "$pid" > /dev/null 2>&1 && [ "$SECONDS" -lt "$deadline" ]; do sleep 1; done
    if ps -p "$pid" > /dev/null 2>&1; then
      name=lane
      case "$LANE_NAMES " in
        *" $pid:"*) name=${LANE_NAMES##* $pid:}; name="${name%% *} lane" ;;
      esac
      echo "  … the $name (pid $pid) is still ending after 30 s; a container it holds, if any, shows in podman ps or docker ps" >&2
    else
      wait "$pid" 2>/dev/null
    fi
  done
  drop_lanes
}
# wait_lane PID NAME TITLE [SIDE]: wait for a lane, read its verdict, print its
# rows. A lane still going says, for NAME's rows and then any SIDE's (rows it
# runs beside them, as the pair lane's first shard), which row it has in hand,
# for how long, and the row before it; or that its rows are done, or none
# begun. SIDE's line says it is beside them, and a lane with SIDE says its own
# rows done, not every row, while those run on (SMD-4717 review pass 2).
wait_lane() {
  local at row last now side='' finished='every row done'
  [ -z "${4:-}" ] || finished='its own rows done'
  if kill -0 "$1" 2>/dev/null; then
    printf '  … %s, beside the database lane since %s s in, is still going:\n' "$3" "$LANES_AT"
    for now in "$2" ${4:-}; do
      at='' row='' last=''
      [ -f "$LANES/$now.now" ] && { read -r at; read -r row; read -r last; } < "$LANES/$now.now"
      if [ -n "$row" ]; then
        printf '      %s%s, %s s into its %s s limit%s\n' "$side" "$row" "$(($(date +%s) - at))" "$ROW_LIMIT" "${last:+, after $last}"
      elif [ -n "$last" ]; then
        echo "      ${side}$finished, the last $last"
      else
        echo "      ${side}no row begun yet"
      fi
      side='beside it: ' finished='its rows done'
    done
  fi
  # The wait only reaps the lane: its verdict is the status it recorded
  # (lane_status), and bash's complaint at a status it lost would read as a
  # failure where there was none (SMD-5095).
  wait "$1" 2>/dev/null
  echo
  echo "  $3, beside the database lane from $LANES_AT s in:"
  cat "$LANES/$2.out"
  lane_status "$LANES" "$2" "$1" || FAILED=1
  # A database-free worker the others left nothing to, by its own count: one
  # cut short has none, and free_count says so (SMD-4440 review passes 2, 3).
  local ran
  case "$2" in
    free-*) read -r _ ran 2>/dev/null < "$LANES/$2.now.rows" && [ "$ran" = 0 ] && echo "      no row: the other workers took them all" ;;
  esac
  return 0
}

# load_now: the load average over 1, 5 and 15 minutes, as uptime prints it
# on macOS ("load averages: 1.2 1.3 1.4") and Linux ("load average: 1.2,
# 1.3, 1.4"); empty when it prints neither. In the C locale, so a decimal
# comma cannot read as a separator dropped.
load_now() { LC_ALL=C uptime 2>/dev/null | sed -n 's/.*load averages*: *//p' | tr -d ','; }

main() {
  FAILED=0
  LOAD_AT_START=$(load_now)
  echo "  … load average (1, 5, 15 min) at the start: ${LOAD_AT_START:-not read}"
  # NEAR_MADE empty until the near-limit file is made (below), so an exit
  # before then removes nothing, whatever the caller's shell set it to.
  FREE_PIDS='' SCHEMA_PID='' PAIR_PID='' REST_PID='' LIVE_PIDS='' LANE_NAMES='' LANES='' NEAR_MADE=''
  FREE_IDS=$(seq 1 "$FREE_WORKERS" | tr '\n' ' ')
  # A closed terminal's hangup reaches every process of this script's group,
  # the lanes and their with-postgres.sh runs among them, and limit's trap
  # ends each row's own group; so main() only exits, since stopping the lanes
  # too could cut their with-postgres.sh's container removals short. A HUP
  # sent to this script alone exits once the database lane's row in hand ends,
  # leaving the lanes to run on unreported, each row within its limit and each
  # container removed as its lane ends, bar the database-free workers: the exit
  # renames their claims' directory away (drop_lanes), so no worker can claim
  # another row, and each starts none after the one in hand. The lanes' rows go
  # with the lanes' directory, which the exit removes, and a row of theirs that
  # fails keeps its output in PARITY_TMP all the same, its path printed only to
  # that directory.
  trap 'exit 129' HUP
  trap 'stop_lanes; exit 130' INT QUIT TERM
  trap drop_lanes EXIT
  # The file of the rows near their limit, from every lane (row, near_limit):
  # made once the traps are set, so any exit removes it, and exported before
  # BASE_ENV is read, so no row's name carries it as a setting. NEAR_MADE,
  # the name drop_lanes removes it by, is not exported, even when the
  # caller's shell exported the name.
  PARITY_NEAR=$(mktemp "$PARITY_TMP/ci-parity-near.XXXXXX") || PARITY_NEAR=''
  NEAR_MADE=$PARITY_NEAR
  export -n NEAR_MADE
  export PARITY_NEAR
  BASE_ENV=$(env | LC_ALL=C sort)
  for dir in server-portable rest-client mcp-server db evals jev deploy/auth integrations scripts dashboard; do install "$dir"; done

  # Every other lane starts now, beside this one (SMD-3688): the twelve test-live
  # shards (live_rows), test-upgrade beside test-preflight's first shard
  # (pair_rows), its rest shard (rest_rows), test-replay and test-schema
  # (schema_rows), and the database-free rows (free_rows). Until SMD-3639 test-live's rest shard's [2]
  # appended a line to the tracked db/migrations/002 for a moment, which the
  # checker (17c hashes the frozen migrations), test-engines, test-schema,
  # test-upgrade and test-preflight read, so they waited for it; it edits a copy
  # now.
  start_lanes

  # Against the shared Postgres, in CI's order: the data-layer job's suites,
  # which share CI's one Postgres service too, so state one leaves behind is
  # caught here (the header's story).
  run db                 test-search-path.ts
  run server-portable    test-store-sql.ts
  run server-portable    test-e2e-sql.ts
  run server-portable    test-rest-sql.ts
  run server-portable    test-plugins-sql.ts
  run server-portable    test-plugin-ports.ts
  # CI runs this one as a leg on a Postgres of its own (SMD-5764); here it stays
  # among them, so what one leaves for another is caught.
  run server-portable    test-local-provider.ts
  run evals              eval-write-path.ts --gate
  # The check drops the schema and refuses a database holding thoughts unless
  # told; this one is the throwaway with-postgres.sh started, as CI's is.
  OB1_FIXTURE_RESET=1 run evals eval-projection-replay.ts --fixture-check
  OB1_FIXTURE_RESET=1 run evals eval-priority.ts --seeded
  OB1_FIXTURE_RESET=1 run evals eval-priority-gates.ts --seeded
  run server-portable    test-egress.ts
  run server-portable    test-audit.ts
  run server-portable    test-update-delete.ts
  run server-portable    test-agents.ts
  run server-portable    test-chunking.ts
  run server-portable    test-chunk-context.ts
  run server-portable    test-embedding-dimensions.ts
  # The vendored writers of a thought's content or vector (change 69), as CI's
  # data-layer job runs them: the files that cannot run, read (the last writer
  # it drove, the auditor, is a REST client since SMD-3320 PR 3). (The
  # extension tools' suite, test-tools.ts, retired with the last extension
  # server: SMD-2311.)
  run integrations       test-writes.ts

  # Each pid cleared once waited, so a trap after cannot signal a reused one.
  local shard pid
  set -- $LIVE_PIDS
  for shard in $LIVE_SHARDS; do
    pid=$1; shift
    wait_lane "$pid" "live-$shard" "test-live.ts's $shard shard, on a Postgres of its own"
    LIVE_PIDS=${LIVE_PIDS# "$pid"}
  done
  wait_lane "$PAIR_PID" pair "test-upgrade beside test-preflight's first shard (on ob1preflight), on a Postgres of their own" pair-first
  PAIR_PID=''
  wait_lane "$REST_PID" preflight-rest "test-preflight's rest shard, on a Postgres of its own"
  REST_PID=''
  wait_lane "$SCHEMA_PID" schema "test-replay and test-schema at its two widths, on a Postgres of its own"
  SCHEMA_PID=''
  local w
  set -- $FREE_PIDS
  for w in $FREE_IDS; do
    pid=$1; shift
    wait_lane "$pid" "free-$w" "The database-free lane's worker $w of $FREE_WORKERS"
    FREE_PIDS=${FREE_PIDS# "$pid"}
  done
  free_count
  echo
  [ "$FAILED" -eq 0 ] && echo "  all suites passed in $SECONDS s" || echo "  FAILURES above ($SECONDS s), a failing row's full output in the file named under it"
  near_limit
  # The load the run ran under, and whether other runs were held off it
  # (SMD-4712).
  LOAD_AT_END=$(load_now)
  echo "  load average (1, 5, 15 min): ${LOAD_AT_START:-not read} at the start, ${LOAD_AT_END:-not read} at the end"
  [ "${OB1_PARITY_LOCK:-on}" != off ] || echo "  ran unlocked (OB1_PARITY_LOCK=off): another session's run may have shared the machine"
  return "$FAILED"
}

if [ "${1:-}" = --pair ]; then
  [ -n "${DATABASE_URL:-}" ] || { echo "ci-parity.sh --pair runs under with-postgres.sh, as main() starts it" >&2; exit 2; }
  if [ -n "${2:-}" ]; then
    [ -d "$2" ] || { echo "ci-parity.sh --pair takes the lanes' directory, as main() gives it, or none" >&2; exit 2; }
    pair_rows "$2"
  else
    # Run by hand: the side row's files in a directory of its own, gone after.
    PAIR_DIR=$(mktemp -d "$PARITY_TMP/ci-parity-pair.XXXXXX") || exit 1
    pair_rows "$PAIR_DIR"; rc=$?
    rm -rf "$PAIR_DIR"
    exit "$rc"
  fi
elif [ "${1:-}" = --preflight-rest ]; then
  [ -n "${DATABASE_URL:-}" ] || { echo "ci-parity.sh --preflight-rest runs under with-postgres.sh, as main() starts it" >&2; exit 2; }
  rest_rows "${2:-}"
elif [ "${1:-}" = --schema ]; then
  [ -n "${DATABASE_URL:-}" ] || { echo "ci-parity.sh --schema runs under with-postgres.sh, as main() starts it" >&2; exit 2; }
  schema_rows "${2:-}"
elif [ "${1:-}" = --live ]; then
  [ -n "${DATABASE_URL:-}" ] || { echo "ci-parity.sh --live runs under with-postgres.sh, as main() starts it" >&2; exit 2; }
  live_rows "${2:-}" "${3:-}"
# A run of its own, not a lane's (SMD-4712): it takes the lock first, before
# with-postgres.sh starts its Postgres, and runs it as a child, not by exec,
# so the shell holding the lock lives as long as the run. That run, with a
# DATABASE_URL now, finds its caller's lock held for it (parity_lock_held). One
# given a DATABASE_URL by its caller takes the lock and runs this script again
# as its command, which finds the lock held for it the same way. Unlocked
# (OB1_PARITY_LOCK=off), a run with a DATABASE_URL runs main at once.
# The script by its path from the root, which with-postgres.sh runs from: $0
# as given would not be found from there when the run began in db/. The run
# beneath a holder names its main process (parity_lock_note_main), so a signal
# to the holder reaches it through with-postgres.sh.
elif [ -z "${DATABASE_URL:-}" ]; then parity_locked "$ROOT/db/with-postgres.sh" "$ROOT/db/${0##*/}"
elif parity_lock_held; then parity_lock_note_main; main
elif [ "${OB1_PARITY_LOCK:-on}" = off ]; then main
else parity_locked "$ROOT/db/${0##*/}"; fi

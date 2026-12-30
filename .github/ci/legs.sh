#!/bin/bash
# The background legs of a Brain Checks job (SMD-4722): suites started early
# and run beside the job's other steps, then waited on and printed by a later
# step, or by the same one. Portable-server, db-schema and data-layer each
# kept a copy of this harness, and a guard added in one job's review never
# reached the others; data-layer's (SMD-3195, SMD-3468) is the one kept here.
#
#   legs.sh start [--stamp] GROUP LIMIT_S NAME -- COMMAND...
#   legs.sh collect GROUP TITLE
#   legs.sh --self-check
#
# start runs COMMAND as one leg, in a subshell that outlives the step (the
# runner ends a job's leftover processes only at its end), under timeout's
# LIMIT_S and the 10 s kill after it: a hang ends as 124, or 137 when TERM is
# ignored. Its output, stdout and stderr together, goes to
# $RUNNER_TEMP/NAME.log, then its exit code to NAME.rc by a rename, so collect
# never reads half of one. The subshell turns -e off, so a failing suite does
# not end it before it writes the code. The leg is a line of
# $RUNNER_TEMP/GROUP.legs: its name, the epoch second it started and its
# limit. A leg is one call: its name, its registration and its command are on
# one line, so no edit to one line can part a leg from its name. A name is a
# file name in $RUNNER_TEMP, so one shaped as a path is refused. So is a name
# any group has used, since two legs under one name would share a log and a
# code. --stamp opens each line of the log with +<seconds>s since the leg
# started, to a tenth, so a leg's sections can be timed from its log
# (SMD-3468); the code is then the suite's, not the stamp's (PIPESTATUS).
# Assignments before the call reach COMMAND, as any child's environment does.
# Each suite is written out on its call (`-- bun test-x.ts`), which is how
# checks 34 and 35 read what a step runs. Check 34 counts a suite started
# here as run only where a step of its job collects GROUP after it. It
# reports a suite that its step sends to the background any other way, and
# it does not see a suite passed to a function that backgrounds it.
#
# collect waits on each of GROUP's legs up to its limit, the kill after it and
# 20 s for its subshell to write the code; prints each leg's log, folded when
# it passed and open when it failed; then one summary line a leg, read from
# the line db/test-support.ts's report() prints (`N assertions: …`, behind a
# stamp or not), or else from its last `N passed, M failed`. It fails when
# GROUP has no leg; when a leg failed, wrote no code, or wrote a code and no
# log; and when a test-*.log in $RUNNER_TEMP is no leg's: a background suite
# started outside this script, whose code nobody reads.
# TITLE names the job in its ::error lines.
set -euo pipefail

# A leg's or a group's name: a file name in $RUNNER_TEMP, and one word of a
# .legs line.
NAME_RE='^[A-Za-z0-9][A-Za-z0-9._-]*$'

usage() {
  echo "usage: legs.sh start [--stamp] GROUP LIMIT_S NAME -- COMMAND... | collect GROUP TITLE | --self-check" >&2
  exit 2
}

# refuse TITLE MESSAGE: an annotation, then exit 1.
refuse() {
  echo "::error title=$1::$2"
  exit 1
}

# temp_dir TITLE: refuse, under TITLE, unless $RUNNER_TEMP is a directory.
temp_dir() {
  if [ -z "${RUNNER_TEMP:-}" ] || [ ! -d "$RUNNER_TEMP" ]; then
    refuse "$1" "RUNNER_TEMP is ${RUNNER_TEMP:+not a directory: }${RUNNER_TEMP:-unset}, where the legs keep their logs and codes"
  fi
}

# used NAME: whether any group's .legs file names a leg NAME.
used() {
  local f n _
  for f in "$RUNNER_TEMP"/*.legs; do
    [ -f "$f" ] || continue
    while read -r n _; do [ "$n" = "$1" ] && return 0; done < "$f"
  done
  return 1
}

start() {
  local stamp=0
  if [ "${1:-}" = --stamp ]; then stamp=1; shift; fi
  { [ "$#" -ge 5 ] && [ "$4" = -- ]; } || usage
  local group=$1 limit_s=$2 name=$3
  shift 4
  temp_dir "$group"
  [[ $group =~ $NAME_RE ]] || refuse legs.sh "a group named \"$group\": a group is a file name in \$RUNNER_TEMP, of letters, digits, '.', '_' and '-'"
  [[ $name =~ $NAME_RE ]] || refuse "$group" "a leg named \"$name\": a name is a file name in \$RUNNER_TEMP, of letters, digits, '.', '_' and '-'"
  [[ $limit_s =~ ^[1-9][0-9]*$ ]] || refuse "$group" "leg $name's limit \"$limit_s\": a limit is a whole number of seconds"
  if used "$name"; then refuse "$group" "two legs named $name: each needs a name of its own"; fi
  local log="$RUNNER_TEMP/$name.log" rc="$RUNNER_TEMP/$name.rc"
  if [ -e "$log" ] || [ -e "$rc" ]; then refuse "$group" "leg $name: $RUNNER_TEMP already holds a $name.log or $name.rc that no leg wrote"; fi
  echo "$name $EPOCHSECONDS $limit_s" >> "$RUNNER_TEMP/$group.legs"
  local started_us=${EPOCHREALTIME//[!0-9]/}
  (
    set +e
    if [ "$stamp" = 1 ]; then
      timeout --kill-after=10s "${limit_s}s" "$@" 2>&1 | stamp_lines "$started_us" > "$log"
      code=${PIPESTATUS[0]}
    else
      timeout --kill-after=10s "${limit_s}s" "$@" > "$log" 2>&1
      code=$?
    fi
    echo "$code" > "$rc.part" && mv "$rc.part" "$rc"
  ) < /dev/null > /dev/null 2>&1 &
}

# stamp_lines STARTED_US: prints each line of stdin behind +<seconds>s since
# STARTED_US, to a tenth (bash's own clock, in microseconds).
stamp_lines() {
  local line t
  while IFS= read -r line || [ -n "$line" ]; do
    t=$(( (${EPOCHREALTIME//[!0-9]/} - $1) / 100000 ))
    printf '+%d.%ds %s\n' $((t / 10)) $((t % 10)) "$line"
  done
}

collect() {
  [ "$#" -eq 2 ] || usage
  local group=$1 title=$2
  temp_dir "$title"
  local names=() starts=() limits=() n s l
  if [ -f "$RUNNER_TEMP/$group.legs" ]; then
    while read -r n s l; do names+=("$n"); starts+=("$s"); limits+=("$l"); done < "$RUNNER_TEMP/$group.legs"
  fi
  [ "${#names[@]}" -gt 0 ] || refuse "$title" "no leg of $group was started: its start step did not run (an earlier step failed: read that one), or failed before its first leg"
  # Wait until each leg has written its code or is past its deadline: its
  # limit, the 10 s kill after it and 20 s for its subshell to write the code.
  local i
  while :; do
    for i in "${!names[@]}"; do
      [ -f "$RUNNER_TEMP/${names[i]}.rc" ] || [ "$EPOCHSECONDS" -ge $((starts[i] + limits[i] + 30)) ] || { sleep 1; continue 2; }
    done
    break
  done
  local failed=0 summaries="" log base rc summary
  # A suite's log no leg wrote is a background suite started outside this
  # script (a raw `( … ) &`, as data-layer's legs were before its review pass
  # 3), whose code nobody reads.
  for log in "$RUNNER_TEMP"/test-*.log; do
    [ -e "$log" ] || continue
    base=${log##*/}
    used "${base%.log}" && continue
    echo "::error title=$title::$log is no leg's: a background suite started outside .github/ci/legs.sh runs with nobody reading its code — start it with legs.sh start"
    failed=1
  done
  for i in "${!names[@]}"; do
    n=${names[i]}
    l=${limits[i]}
    log="$RUNNER_TEMP/$n.log"
    rc=$(cat "$RUNNER_TEMP/$n.rc" 2> /dev/null) || rc="none, its subshell wrote no code by ${l} s and 30 s"
    # A code with no log is not a pass: the failing branch says so, and the loop goes on to the others.
    [ -f "$log" ] || rc="$rc, and no log"
    [ "$rc" = 0 ] || failed=1
    case $rc in
      124) rc="124, over the ${l} s limit" ;;
      137) rc="137, killed: over the ${l} s limit with TERM ignored, or out of memory" ;;
    esac
    if [ "$rc" = 0 ]; then
      echo "::group::$n — passed"
      cat "$log"
      echo "::endgroup::"
    else
      echo "::error title=$title::$n failed (exit $rc) — its log follows"
      cat "$log" 2> /dev/null || true
    fi
    summary=$(grep -aE '^(\+[0-9.]+s )?[0-9]+ assertions: ' "$log" 2> /dev/null | tail -n 1 || true)
    # A suite that has no such line may end on `N passed, M failed`, its name
    # before it or not (SMD-5748); and one that passed with neither is not said
    # to have stopped.
    [ -n "$summary" ] || summary=$(grep -aE '^(\+[0-9.]+s )?([A-Za-z0-9._-]+: )?[0-9]+ passed, [0-9]+ failed$' "$log" 2> /dev/null | tail -n 1 || true)
    if [ -z "$summary" ] && [ "$rc" = 0 ]; then summary="passed, with no count of its rows"; fi
    summaries+="  $n: ${summary:-no summary line — the run stopped before its report} (exit $rc)"$'\n'
  done
  printf '\n%s' "$summaries"
  [ "$failed" = 0 ]
}

# The cases, in scratch $RUNNER_TEMPs: a leg that passes, four that count
# their rows another way or not at all, a stamped one, one that fails, stamped
# or not, one over its limit and one killed 10 s after it, and an assignment
# reaching its command. Then each refusal: a name used twice (in another group
# too), a name or a group shaped as a path, a limit that is no number, a start
# with no `--`, a name whose log is already there, a suite's log no leg wrote,
# a code with no log, a leg that wrote no code by its deadline, and a collect
# with no legs. A refused start records no leg.
self_check() {
  local self=$0 fails=0 out code
  # A global, as the EXIT trap runs after this function has returned.
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  # verdict NAME WANT_CODE WANT_TEXT GOT_CODE GOT_TEXT: ok when GOT_CODE is WANT_CODE and GOT_TEXT holds WANT_TEXT, else FAIL, counted in $fails.
  verdict() {
    if [ "$4" = "$2" ] && [[ $5 == *"$3"* ]]; then
      echo "ok   $1"
    else
      echo "FAIL $1: wanted exit $2 and the text \"$3\", got exit $4:"
      printf '%s\n' "$5" | sed 's/^/       /'
      fails=$((fails + 1))
    fi
  }
  # run_in TEMP ARGS...: the script under RUNNER_TEMP=TEMP, its exit code in $code and its output in $out.
  run_in() {
    local t=$1
    shift
    code=0
    out=$(RUNNER_TEMP=$t bash "$self" "$@" 2>&1) || code=$?
  }
  # legs_held WHAT FILE N: after a refused start, FILE still holds N legs (no file counts as none).
  legs_held() {
    local n=0
    if [ -f "$2" ]; then n=$(wc -l < "$2"); n=$((n)); fi
    if [ "$n" = "$3" ]; then
      echo "ok   a refused start records no leg: $1"
    else
      echo "FAIL a refused start records no leg: $1: $2 holds $n, wanted $3"
      fails=$((fails + 1))
    fi
  }
  # fresh NAME: a new scratch $RUNNER_TEMP, its path in $t.
  fresh() { t="$scratch/$1"; mkdir "$t"; }
  local t report='printf "%s\n" "a line" "3 assertions: 3 passed, 0 failed"'

  fresh pass
  run_in "$t" start g 20 test-a -- bash -c "$report"
  run_in "$t" collect g T
  verdict "a leg that passes is folded, its summary last" 0 $'::group::test-a — passed\na line\n3 assertions: 3 passed, 0 failed\n::endgroup::\n\n  test-a: 3 assertions: 3 passed, 0 failed (exit 0)' "$code" "$out"

  fresh uncounted
  run_in "$t" start g 20 test-a -- bash -c 'echo "x-y: 3 passed, 2 failed"; exit 1'
  run_in "$t" start g 20 test-b -- bash -c 'echo "4 passed, 0 failed"'
  run_in "$t" start g 20 test-c -- echo ended
  run_in "$t" start g 20 test-d -- bash -c 'echo "row 1 of 4 passed, 0 failed so far"; exit 1'
  run_in "$t" collect g T
  verdict "a leg's \"N passed, M failed\" is its summary, failed or not, and one that stops with no count is said to" 1 $'  test-a: x-y: 3 passed, 2 failed (exit 1)\n  test-b: 4 passed, 0 failed (exit 0)\n  test-c: passed, with no count of its rows (exit 0)\n  test-d: no summary line — the run stopped before its report (exit 1)' "$code" "$out"

  fresh stamp
  run_in "$t" start --stamp g 20 test-a -- bash -c "$report"
  run_in "$t" collect g T
  verdict "a stamped leg's lines open with +<s>s, and its summary is read behind the stamp" 0 "s 3 assertions: 3 passed, 0 failed (exit 0)" "$code" "$out"
  if [[ $(head -n 1 "$t/test-a.log") =~ ^\+[0-9]+\.[0-9]s\ a\ line$ ]]; then
    echo "ok   a stamped line reads +<s>.<tenth>s"
  else
    echo "FAIL a stamped line reads +<s>.<tenth>s: $(head -n 1 "$t/test-a.log")"
    fails=$((fails + 1))
  fi

  fresh fail
  run_in "$t" start g 20 test-a -- bash -c "$report"
  run_in "$t" start g 20 test-b -- bash -c 'echo "1 assertions: 0 passed, 1 failed"; exit 3'
  run_in "$t" collect g T
  verdict "a failing leg fails the collect, its log open, the other leg still printed" 1 $'::error title=T::test-b failed (exit 3) — its log follows\n1 assertions: 0 passed, 1 failed' "$code" "$out"
  verdict "a failing leg's summary line" 1 "  test-b: 1 assertions: 0 passed, 1 failed (exit 3)" "$code" "$out"
  verdict "the passing leg beside it" 1 "::group::test-a — passed" "$code" "$out"
  fresh fail-stamped
  run_in "$t" start --stamp g 20 test-c -- bash -c 'echo "1 assertions: 0 passed, 1 failed"; exit 4'
  run_in "$t" collect g T
  verdict "a stamped leg's code is the suite's, not the stamp's" 1 "::error title=T::test-c failed (exit 4) — its log follows" "$code" "$out"

  fresh hang
  run_in "$t" start g 1 test-a -- sleep 30
  # shellcheck disable=SC2016 # the leg's own shell reads it
  run_in "$t" start g 1 test-b -- bash -c 'trap "" TERM; sleep 30'
  run_in "$t" collect g T
  verdict "a leg over its limit" 1 "test-a failed (exit 124, over the 1 s limit)" "$code" "$out"
  verdict "a leg over its limit has no summary" 1 "  test-a: no summary line — the run stopped before its report (exit 124, over the 1 s limit)" "$code" "$out"
  verdict "a leg over its limit that ignores TERM, killed 10 s later" 1 "test-b failed (exit 137, killed: over the 1 s limit with TERM ignored, or out of memory)" "$code" "$out"

  fresh env
  # shellcheck disable=SC2016 # the leg's own shell expands it
  OB1_LEG_PROBE=reached run_in "$t" start g 20 test-a -- bash -c 'echo "probe $OB1_LEG_PROBE"'
  run_in "$t" collect g T
  verdict "an assignment before the call reaches the command" 0 "probe reached" "$code" "$out"

  fresh twice
  run_in "$t" start g 20 test-a -- true
  run_in "$t" start h 20 test-a -- true
  verdict "a name another group used" 1 "::error title=h::two legs named test-a" "$code" "$out"
  run_in "$t" start g 20 test-a -- true
  verdict "a name used twice in one group" 1 "::error title=g::two legs named test-a" "$code" "$out"
  legs_held "a name used twice" "$t/g.legs" 1
  legs_held "a name another group used" "$t/h.legs" 0

  fresh path
  run_in "$t" start g 20 ../test-a -- true
  verdict "a name shaped as a path" 1 "a leg named \"../test-a\"" "$code" "$out"
  run_in "$t" start g/h 20 test-a -- true
  verdict "a group shaped as a path" 1 "a group named \"g/h\"" "$code" "$out"
  run_in "$t" start g 5m test-a -- true
  verdict "a limit that is no number of seconds" 1 "limit \"5m\"" "$code" "$out"
  run_in "$t" start g 20 test-a true
  verdict "a start with no --" 2 "usage:" "$code" "$out"
  legs_held "a name, group or limit refused, or no --" "$t/g.legs" 0

  fresh orphan
  run_in "$t" start g 20 test-a -- bash -c "$report"
  # A raw `( … ) &` leg, as portable-server's were: its log, and its code, which no step reads.
  (bash -c 'echo "1 assertions: 0 passed, 1 failed"' > "$t/test-raw.log" 2>&1; echo 1 > "$t/test-raw.rc") &
  wait
  run_in "$t" collect g T
  verdict "a suite's log no leg wrote" 1 "::error title=T::$t/test-raw.log is no leg's" "$code" "$out"
  run_in "$t" start g 20 test-raw -- true
  verdict "a leg whose log is already there" 1 "already holds a test-raw.log or test-raw.rc" "$code" "$out"
  legs_held "a leg whose log is already there" "$t/g.legs" 1

  fresh nolog
  run_in "$t" start g 20 test-a -- true
  run_in "$t" collect g T
  rm -- "$t/test-a.log"
  run_in "$t" collect g T
  verdict "a code with no log" 1 "test-a failed (exit 0, and no log)" "$code" "$out"

  fresh nocode
  echo "test-a $((EPOCHSECONDS - 100)) 20" > "$t/g.legs"
  : > "$t/test-a.log"
  run_in "$t" collect g T
  verdict "a leg that wrote no code by its deadline" 1 "test-a failed (exit none, its subshell wrote no code by 20 s and 30 s)" "$code" "$out"

  fresh none
  run_in "$t" collect g T
  verdict "a collect with no legs" 1 "::error title=T::no leg of g was started: its start step did not run (an earlier step failed: read that one)" "$code" "$out"

  [ "$fails" = 0 ] || { echo "$fails case(s) failed"; exit 1; }
  echo "every case held"
}

case "${1:-}" in
  --self-check) self_check ;;
  start) shift; start "$@" ;;
  collect) shift; collect "$@" ;;
  *) usage ;;
esac

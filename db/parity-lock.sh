# shellcheck shell=bash
# parity-lock.sh — the lock db/ci-parity.sh's runs take, one per user (under
# $HOME), so two sessions' runs on one machine go one after the other
# (SMD-4712). Sourced by
# ci-parity.sh, and by db/test-parity-lock.ts, which drives it; bash 3.2.
#
# Why: one run's lanes alone hold a load of about 14 on an 18-core Mac, and
# runs that overlapped ran at loads of 25 to 54. Every run at 25 or more failed
# a timing row that then passed alone, and about thirty flake tickets say
# "under load". The script holds its own lanes' load down (the schema widths
# run one after the other); this holds it down across runs.
#
# The lock is the kernel's: flock(2) on the lock directory's `lock` file,
# through perl (macOS has no flock(1); perl is in its base system, as on
# Linux). The lock belongs to the file description bash opens on fd 9, so it
# holds while the shell that took it lives and is released by the kernel when
# that shell ends, however it ends: a kill -9 leaves no lock, and a pid reused
# after a reboot cannot hold one. A mkdir lock checked with kill -0 needs both
# handled, and two waiters that both judge one stale lock dead can each
# reclaim it.
#
# The command runs as a child of the shell that holds the lock, with fd 9
# closed, so nothing it starts holds the lock: a process a suite leaves
# running after the run would otherwise keep it, and every later run would
# wait on a run that has ended. The holder waits on it. A HUP, INT, QUIT or
# TERM sent to the holder is passed on as one TERM, to the run's main process
# once it has named itself (parity_lock_note_main), else to the command: a
# TERM is the one signal both stop cleanly on, ci-parity.sh's main stopping its
# lanes and with-postgres.sh removing its container, where a HUP ends main
# with its lanes left running and kills with-postgres.sh outright. main, not
# the command, because ci-parity.sh run with no DATABASE_URL has
# with-postgres.sh as the command, which holds a TERM until its own command
# ends; and nothing else, since the command's other children are the run's
# lanes, whose rows a signal of their own would orphan. A Ctrl-C from a
# terminal reaches the whole group too, so main may see it and the TERM both,
# which its trap bears. The holder exits with the signal's status once the
# command has ended, so the lock is given back after the command's own
# cleanup (its lanes stopped, its containers removed). A background child of a script
# ignores SIGINT and SIGQUIT, and could not trap them back, so the command
# starts through perl, which restores them before it runs the command; its
# stdin is /dev/null, as a background child's is.
#
# The `holder` file beside the lock names who holds it, for a run that waits:
# a token, the holder's pid, its worktree, and when it took the lock (seconds
# since the epoch, then as a time); then, once the command runs, the
# command's pid and its start time as ps prints it. It is written once the
# lock is taken and removed before the lock is given back, so a holder file
# found by the run that takes the lock is a holder's that ended without giving
# it back: killed, or its machine stopped. A holder killed with kill -9 leaves
# its command running, and its run with it, so while that command lives (the
# same pid with the same start time: not a pid reused since; with no start
# time recorded, no command is taken for alive) the run that
# took the lock waits for it, holding the lock meanwhile. Then it says it took
# the lock over, and runs.
#
#   OB1_PARITY_LOCK=off   run at once, without the lock, as before SMD-4712
#   OB1_PARITY_LOCK_DIR   the lock's directory; ~/.cache/ob1-ci-parity, one per user
#   OB1_PARITY_LOCK_EVERY seconds between a waiting run's lines; 60

# The lock's directory, one per user and outside every worktree: a lock inside a
# worktree would hold only that worktree's runs apart.
parity_lock_dir() { printf '%s' "${OB1_PARITY_LOCK_DIR:-$HOME/.cache/ob1-ci-parity}"; }

# parity_lock_try: take the lock on fd 9 without waiting; 0 taken, 1 held by
# another, anything else an error: fd 9 not open (3), or flock failing for
# another reason than the lock being held (4), as on a file system that has
# no flock, which would otherwise read as a holder never ending.
parity_lock_try() {
  perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or exit 3; flock($f, LOCK_EX | LOCK_NB) and exit 0; exit($!{EWOULDBLOCK} || $!{EAGAIN} ? 1 : 4)'
}

# parity_lock_started PID: when PID started, as ps prints it less the spaces
# it pads with, which read would strip from a file's line; empty when it is
# gone or ps cannot say.
parity_lock_started() { LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'; }

# parity_lock_said FILE: the holder FILE names, in words; empty when there is
# none, or it is not whole.
parity_lock_said() {
  local tok pid tree at when run='' main pids
  { read -r tok && read -r pid && read -r tree && read -r at && read -r when; } 2>/dev/null < "$1" || return 0
  run=$(sed -n 6p "$1" 2>/dev/null)
  # The run's main pid, when it named itself under this holder's token: the
  # pid to stop the run by once its holder is gone (with-postgres.sh, the run
  # pid, holds a TERM).
  main=''
  [ "$(sed -n 1p "$(dirname "$1")/main" 2>/dev/null)" = "$tok" ] && main=$(sed -n 2p "$(dirname "$1")/main" 2>/dev/null)
  pids=''
  [ -z "$run" ] || pids=" (its run pid $run${main:+, its main pid $main})"
  printf 'pid %s%s from %s, which took the lock at %s (%s s ago)' "$pid" "$pids" "$tree" "$when" "$(($(date +%s) - at))"
}

# parity_lock_run_alive FILE: whether the command the holder FILE names still
# runs: its pid alive and not a zombie, with the start time the file gives.
parity_lock_run_alive() {
  local run start
  run=$(sed -n 6p "$1" 2>/dev/null) start=$(sed -n 7p "$1" 2>/dev/null)
  [ -n "$run" ] && [ -n "$start" ] && kill -0 "$run" 2>/dev/null || return 1
  # A zombie answers kill -0 and ps alike, and has ended: no parent reaped it.
  case "$(LC_ALL=C ps -o stat= -p "$run" 2>/dev/null)" in *Z*) return 1 ;; esac
  [ "$(parity_lock_started "$run")" = "$start" ]
}

# parity_lock_write FILE LINE...: FILE holding LINEs, whole or not at all.
parity_lock_write() {
  local file="$1"; shift
  printf '%s\n' "$@" > "$file.$$" && mv -f "$file.$$" "$file" && return 0
  rm -f "$file.$$"
  return 1
}

# parity_lock_held: whether the run that started this one holds the lock for it.
# ci-parity.sh takes the lock, then runs itself again (under with-postgres.sh,
# with no DATABASE_URL given); that run is handed the holder's token in
# OB1_PARITY_LOCK_HELD and must not wait on its own caller. A token that is
# not the holder file's (an exported leftover, a run since) is no lock held.
parity_lock_held() {
  local tok
  [ -n "${OB1_PARITY_LOCK_HELD:-}" ] || return 1
  read -r tok 2>/dev/null < "$(parity_lock_dir)/holder" || return 1
  [ "$tok" = "$OB1_PARITY_LOCK_HELD" ]
}

# parity_lock_note_main: name this process as the run's main process, in the
# `main` file beside the holder file, with the holder's token and its start
# time, so a signal to the holder reaches it (parity_lock_relay). Called by a
# run that finds the lock held for it. Then, if the holder was signalled
# before this (its `signalled` file), stop: that signal went to the command
# while main had not named itself, and with-postgres.sh holds a TERM, so it
# reached nothing. The holder writes `signalled` before it reads `main`, and
# this writes `main` before it reads `signalled`, so one of the two sees the
# other's.
parity_lock_note_main() {
  local dir tok
  [ -n "${OB1_PARITY_LOCK_HELD:-}" ] || return 0
  dir=$(parity_lock_dir)
  parity_lock_write "$dir/main" "$OB1_PARITY_LOCK_HELD" "$$" "$(parity_lock_started "$$")" || return 0
  if read -r tok 2>/dev/null < "$dir/signalled" && [ "$tok" = "$OB1_PARITY_LOCK_HELD" ]; then
    echo "  … the lock's holder was signalled before this run's main began: stopping"
    exit 143
  fi
}

# parity_lock_relay: a signal to the holder, passed on as one TERM: to the
# run's main process when it named itself under this holder's token and still
# has the start time it named (not a pid reused since), else to the command.
parity_lock_relay() {
  local tok pid start
  [ -n "${PARITY_LOCK_RUN:-}" ] || return 0
  if { read -r tok && read -r pid && read -r start; } 2>/dev/null < "$(parity_lock_dir)/main" \
    && [ "$tok" = "${PARITY_LOCK_TOKEN:-}" ] && [ -n "$start" ] && [ "$(parity_lock_started "$pid")" = "$start" ]; then
    kill -s TERM "$pid" 2>/dev/null
  else
    kill -s TERM "$PARITY_LOCK_RUN" 2>/dev/null
  fi
  return 0
}

# parity_lock_release: give the lock back. The holder and main files go first,
# and only if they are still this run's; then fd 9 closes, which releases the
# lock.
parity_lock_release() {
  local tok file
  [ -n "${PARITY_LOCK_TOKEN:-}" ] || return 0
  for file in "$(parity_lock_dir)/signalled" "$(parity_lock_dir)/main" "$(parity_lock_dir)/holder"; do
    read -r tok 2>/dev/null < "$file" && [ "$tok" = "$PARITY_LOCK_TOKEN" ] && rm -f "$file"
  done
  exec 9>&-
  PARITY_LOCK_TOKEN=''
  return 0
}

# parity_lock_signal STATUS: a signal to the holder while it holds the lock:
# written down in the `signalled` file first, for a main yet to name itself
# (parity_lock_note_main), then passed on (parity_lock_relay), counted, and
# kept, so the holder exits with STATUS once its command has ended.
parity_lock_signal() {
  PARITY_LOCK_SIGNALLED=$1 PARITY_LOCK_SIGNALS=$((PARITY_LOCK_SIGNALS + 1))
  [ -z "${PARITY_LOCK_TOKEN:-}" ] || parity_lock_write "$(parity_lock_dir)/signalled" "$PARITY_LOCK_TOKEN" || :
  parity_lock_relay
}

# parity_locked CMD...: run the command CMD holding the lock, and return its
# status, or exit with a signal's (parity_lock_signal). Unlocked
# (OB1_PARITY_LOCK=off) CMD takes the shell's place, as ci-parity.sh's exec of
# with-postgres.sh did before the lock: a signal to the shell is CMD's. A run that finds the
# lock held waits for it, saying whose it is, and again every
# OB1_PARITY_LOCK_EVERY seconds and whenever another run takes it first.
# Nothing is held while it waits, so a Ctrl-C then leaves no lock behind.
parity_locked() {
  local mode="${OB1_PARITY_LOCK:-on}" every="${OB1_PARITY_LOCK_EVERY:-60}" dir rc n holder gone said last='' next=0 t0=$SECONDS
  case "$mode" in
    off) exec "$@" ;;
    on) ;;
    *) echo "OB1_PARITY_LOCK must be on or off, not '$mode'" >&2; return 2 ;;
  esac
  case "$every" in
    *[!0-9]* | 0*) echo "OB1_PARITY_LOCK_EVERY must be a whole number of seconds over 0 with no leading zero, not '$every'" >&2; return 2 ;;
  esac
  command -v perl > /dev/null 2>&1 || { echo "ci-parity.sh's lock takes perl, which is not on PATH; OB1_PARITY_LOCK=off runs without the lock" >&2; return 2; }
  dir=$(parity_lock_dir)
  (umask 077; mkdir -p "$dir") || { echo "ci-parity.sh could not make its lock's directory, $dir; OB1_PARITY_LOCK_DIR=<a local directory> keeps the lock there, and OB1_PARITY_LOCK=off runs without it" >&2; return 2; }
  exec 9>> "$dir/lock" || { echo "ci-parity.sh could not open its lock, $dir/lock; OB1_PARITY_LOCK_DIR=<a local directory> keeps the lock there, and OB1_PARITY_LOCK=off runs without it" >&2; return 2; }
  while :; do
    parity_lock_try; rc=$?
    [ "$rc" -eq 0 ] && break
    if [ "$rc" -ne 1 ]; then
      exec 9>&-
      echo "ci-parity.sh could not lock $dir/lock (perl exited $rc), on a file system with no flock, say; OB1_PARITY_LOCK_DIR=<a local directory> keeps the lock there, and OB1_PARITY_LOCK=off runs without it" >&2
      return 2
    fi
    holder=$(sed -n 1p "$dir/holder" 2>/dev/null)
    said=$(parity_lock_said "$dir/holder")
    # A holder file naming a pid that is gone, while the lock is held: the run
    # that took the lock over waits for that holder's run, and has not named
    # itself yet.
    gone=$(sed -n 2p "$dir/holder" 2>/dev/null)
    [ -z "$said" ] || [ -z "$gone" ] || kill -0 "$gone" 2>/dev/null \
      || said="a run that took the lock over from one that ended without giving it back, and waits for that one's run to end: $said"
    # A holder stopped (a Ctrl-Z in its terminal) holds the lock until it is
    # resumed, which no waiting ends: say so.
    case "$(LC_ALL=C ps -o stat= -p "${gone:-0}" 2>/dev/null)" in
      *T*) said="$said; it is stopped (a Ctrl-Z, say): resume it with fg in its terminal, or end it with kill -CONT and kill" ;;
    esac

    if [ "$holder" != "$last" ] || [ "$next" -eq 0 ]; then
      echo "  … waiting for another ci-parity run to end: ${said:-one that has not named itself yet}. The lock is $dir/lock; OB1_PARITY_LOCK=off runs without waiting"
      last=$holder next=$((SECONDS + every))
    elif [ "$SECONDS" -ge "$next" ]; then
      echo "  … still waiting, $((SECONDS - t0)) s so far, for ${said:-a run that has not named itself yet}"
      next=$((SECONDS + every))
    fi
    sleep 2
  done
  # Taken. A holder file left behind is a holder's that ended without giving
  # the lock back; its command may still run, and its run with it.
  said=$(parity_lock_said "$dir/holder")
  if [ -n "$said" ] && parity_lock_run_alive "$dir/holder"; then
    echo "  … waiting for a ci-parity run whose holder ended without giving the lock back, but whose run still goes: $said"
    next=$((SECONDS + every))
    while parity_lock_run_alive "$dir/holder"; do
      if [ "$SECONDS" -ge "$next" ]; then
        echo "  … still waiting, $((SECONDS - t0)) s so far, for that run to end"
        next=$((SECONDS + every))
      fi
      sleep 2
    done
  fi
  [ -z "$said" ] || echo "  … took ci-parity's lock over from a run that ended without giving it back: $said"
  [ "$next" -eq 0 ] || echo "  … the lock is this run's after $((SECONDS - t0)) s waiting"
  # Traps first, then the holder file, so no signal falls between them; one
  # that lands before the traps ends the shell, and the kernel releases the
  # lock with it.
  PARITY_LOCK_SIGNALLED='' PARITY_LOCK_SIGNALS=0 PARITY_LOCK_RUN=''
  trap parity_lock_release EXIT
  trap 'parity_lock_signal 129' HUP
  trap 'parity_lock_signal 130' INT
  trap 'parity_lock_signal 131' QUIT
  trap 'parity_lock_signal 143' TERM
  PARITY_LOCK_TOKEN=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
  # Unwritten, the holder file would not hand the command its token, and the
  # run it starts (ci-parity.sh again) would wait on this holder for ever.
  if [ -z "$PARITY_LOCK_TOKEN" ] || ! parity_lock_write "$dir/holder" "$PARITY_LOCK_TOKEN" "$$" "$PWD" "$(date +%s)" "$(date '+%Y-%m-%d %H:%M:%S')"; then
    echo "ci-parity.sh could not write its lock's holder file, $dir/holder; OB1_PARITY_LOCK_DIR=<a local directory> keeps the lock there, and OB1_PARITY_LOCK=off runs without it" >&2
    PARITY_LOCK_TOKEN=x
    parity_lock_release
    trap - EXIT HUP INT QUIT TERM
    return 2
  fi
  export OB1_PARITY_LOCK_HELD="$PARITY_LOCK_TOKEN"
  [ -z "$PARITY_LOCK_SIGNALLED" ] || exit "$PARITY_LOCK_SIGNALLED"
  perl -e '$SIG{INT} = $SIG{QUIT} = "DEFAULT"; exec { $ARGV[0] } @ARGV or do { print STDERR "ci-parity.sh could not run $ARGV[0]: $!\n"; exit 127 }' -- "$@" 9>&- &
  PARITY_LOCK_RUN=$!
  # A signal that came after the check above and before the pid was known.
  [ -z "$PARITY_LOCK_SIGNALLED" ] || parity_lock_relay
  # The command's pid and start time, so a run that takes the lock over from a
  # holder killed meanwhile waits for the command to end. Unwritten, that run
  # would not wait for it; the lock still holds while this holder lives.
  parity_lock_write "$dir/holder" "$PARITY_LOCK_TOKEN" "$$" "$PWD" "$(sed -n 4p "$dir/holder")" "$(sed -n 5p "$dir/holder")" "$PARITY_LOCK_RUN" "$(parity_lock_started "$PARITY_LOCK_RUN")" \
    || echo "  … ci-parity.sh could not name its run in $dir/holder: a run taking the lock over if this holder is killed would not wait for it" >&2
  # A trapped signal ends a wait at once, so a wait a signal cut short is
  # waited again; one no signal cut short is the command's end. Not kill -0:
  # once the command is reaped its pid may be another process's, which no
  # wait would ever end. A command already reaped waits 127, and the loop ends.
  rc=0
  while :; do
    n=$PARITY_LOCK_SIGNALS
    wait "$PARITY_LOCK_RUN" 2>/dev/null; rc=$?
    [ "$rc" -gt 128 ] && [ "$PARITY_LOCK_SIGNALS" != "$n" ] || break
  done
  PARITY_LOCK_RUN=''
  parity_lock_release
  trap - EXIT HUP INT QUIT TERM
  [ -z "$PARITY_LOCK_SIGNALLED" ] || exit "$PARITY_LOCK_SIGNALLED"
  return "$rc"
}

# shellcheck shell=bash
# parity-lock.sh — the host-wide lock db/ci-parity.sh's runs take, so two
# sessions' runs on one machine go one after the other (SMD-4712). Sourced by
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
# The command runs with fd 9 closed, so nothing it starts holds the lock: a
# process a suite leaves running after the run would otherwise keep it, and
# every later run would wait on a run that has ended.
#
# The `holder` file beside it names who holds the lock, for a run that waits:
# a token, the pid, the worktree, and when it took the lock (seconds since the
# epoch, then as a time). It is written once the lock is taken and removed
# before the lock is given back, so a holder file found by the run that takes
# the lock is a holder's that ended without giving it back: killed, or its
# machine stopped. That run says so, and takes the lock as any other would.
#
#   OB1_PARITY_LOCK=off   run at once, without the lock, as before SMD-4712
#   OB1_PARITY_LOCK_DIR   the lock's directory; ~/.cache/ob1-ci-parity, one per user
#   OB1_PARITY_LOCK_EVERY seconds between a waiting run's lines; 60

# The lock's directory, one per user and outside every worktree: a lock inside a
# worktree would hold only that worktree's runs apart.
parity_lock_dir() { printf '%s' "${OB1_PARITY_LOCK_DIR:-$HOME/.cache/ob1-ci-parity}"; }

# parity_lock_try: take the lock on fd 9 without waiting; 0 taken, 1 held by
# another, anything else an error (fd 9 not open, perl failing).
parity_lock_try() {
  perl -MFcntl=:flock -e 'open(my $f, ">&=", 9) or exit 3; flock($f, LOCK_EX | LOCK_NB) or exit 1; exit 0'
}

# parity_lock_said FILE: the holder FILE names, in words; empty when there is
# none, or it is not whole.
parity_lock_said() {
  local tok pid tree at when
  { read -r tok && read -r pid && read -r tree && read -r at && read -r when; } 2>/dev/null < "$1" || return 0
  printf 'pid %s from %s, which took the lock at %s (%s s ago)' "$pid" "$tree" "$when" "$(($(date +%s) - at))"
}

# parity_lock_held: whether the run that started this one holds the lock for it.
# ci-parity.sh run with no DATABASE_URL takes the lock, then runs itself again
# under with-postgres.sh, which sets one; that run is handed the holder's token
# in OB1_PARITY_LOCK_HELD and must not wait on its own caller. A token that is
# not the holder file's (an exported leftover, a run since) is no lock held.
parity_lock_held() {
  local tok
  [ -n "${OB1_PARITY_LOCK_HELD:-}" ] || return 1
  read -r tok 2>/dev/null < "$(parity_lock_dir)/holder" || return 1
  [ "$tok" = "$OB1_PARITY_LOCK_HELD" ]
}

# parity_lock_release: give the lock back. The holder file goes first, and only
# if it is still this run's; then fd 9 closes, which releases the lock.
parity_lock_release() {
  local tok file
  [ -n "${PARITY_LOCK_TOKEN:-}" ] || return 0
  file="$(parity_lock_dir)/holder"
  read -r tok 2>/dev/null < "$file" && [ "$tok" = "$PARITY_LOCK_TOKEN" ] && rm -f "$file"
  exec 9>&-
  PARITY_LOCK_TOKEN=''
  return 0
}

# parity_locked CMD...: run CMD (a command or a function) holding the lock, and
# return its status. A run that finds the lock held waits for it, saying whose
# it is, and again every OB1_PARITY_LOCK_EVERY seconds and whenever another run
# takes it first. Nothing is held while it waits, so a Ctrl-C then leaves no
# lock behind. Once it holds the lock, a HUP, INT, QUIT or TERM exits with the
# signal's status and the EXIT trap gives the lock back; one that arrives while
# CMD runs is acted on when CMD ends, as bash runs a trap only between commands
# (a Ctrl-C reaches CMD too, as the terminal sends it to the whole group).
parity_locked() {
  local mode="${OB1_PARITY_LOCK:-on}" every="${OB1_PARITY_LOCK_EVERY:-60}" dir rc holder said last='' next=0 t0=$SECONDS
  case "$mode" in
    off) "$@"; return ;;
    on) ;;
    *) echo "OB1_PARITY_LOCK must be on or off, not '$mode'" >&2; return 2 ;;
  esac
  case "$every" in
    *[!0-9]* | 0*) echo "OB1_PARITY_LOCK_EVERY must be a whole number of seconds over 0 with no leading zero, not '$every'" >&2; return 2 ;;
  esac
  command -v perl > /dev/null 2>&1 || { echo "ci-parity.sh's lock takes perl, which is not on PATH; OB1_PARITY_LOCK=off runs without the lock" >&2; return 2; }
  dir=$(parity_lock_dir)
  (umask 077; mkdir -p "$dir") || { echo "ci-parity.sh could not make its lock's directory, $dir; OB1_PARITY_LOCK=off runs without the lock" >&2; return 2; }
  exec 9>> "$dir/lock" || { echo "ci-parity.sh could not open its lock, $dir/lock; OB1_PARITY_LOCK=off runs without the lock" >&2; return 2; }
  while :; do
    parity_lock_try; rc=$?
    [ "$rc" -eq 0 ] && break
    if [ "$rc" -ne 1 ]; then
      exec 9>&-
      echo "ci-parity.sh could not lock $dir/lock (perl exited $rc); OB1_PARITY_LOCK=off runs without the lock" >&2
      return 2
    fi
    holder=$(cat "$dir/holder" 2>/dev/null)
    said=$(parity_lock_said "$dir/holder")
    if [ "$holder" != "$last" ] || [ "$next" -eq 0 ]; then
      echo "  … waiting for another ci-parity run to end: ${said:-one that has not named itself yet}. The lock is $dir/lock; OB1_PARITY_LOCK=off runs without waiting"
      last=$holder next=$((SECONDS + every))
    elif [ "$SECONDS" -ge "$next" ]; then
      echo "  … still waiting, $((SECONDS - t0)) s so far, for ${said:-a run that has not named itself yet}"
      next=$((SECONDS + every))
    fi
    sleep 2
  done
  # Taken. Traps first, then the holder file, so no signal falls between them;
  # one that lands before the traps ends the shell, and the kernel releases the
  # lock with it.
  trap parity_lock_release EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 131' QUIT
  trap 'exit 143' TERM
  said=$(parity_lock_said "$dir/holder")
  [ -z "$said" ] || echo "  … took ci-parity's lock over from a run that ended without giving it back: $said"
  [ "$next" -eq 0 ] || echo "  … the lock is this run's after $((SECONDS - t0)) s waiting"
  PARITY_LOCK_TOKEN=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
  printf '%s\n%s\n%s\n%s\n%s\n' "$PARITY_LOCK_TOKEN" "$$" "$PWD" "$(date +%s)" "$(date '+%Y-%m-%d %H:%M:%S')" > "$dir/holder.$$" && mv -f "$dir/holder.$$" "$dir/holder"
  export OB1_PARITY_LOCK_HELD="$PARITY_LOCK_TOKEN"
  ( "$@" ) 9>&-
  rc=$?
  parity_lock_release
  trap - EXIT HUP INT QUIT TERM
  return "$rc"
}

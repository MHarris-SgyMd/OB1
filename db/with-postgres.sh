#!/usr/bin/env bash
# Run a command against a throwaway Postgres + pgvector container.
#
#   ./with-postgres.sh bun test-live.ts
#   ./with-postgres.sh psql "$DATABASE_URL"
#
# Works with podman or docker, whichever is available — podman first, since that
# is what this project's authors run. The container is named distinctly and removed
# on exit, so it will not collide with or outlive anything else you have running.
#
# The host port is picked at random in 10000–19999, below the kernels' default
# ranges for port 0, and a start that loses it anyway is retried on another, up
# to five starts (SMD-3592); OB1_PG_PORT=<port> names the port instead, without
# a retry.
#
#   OB1_PG_KEEP=<name> ./with-postgres.sh bun bench-hnsw.ts
#
# keeps the database instead: the container's data directory is a NAMED volume,
# ob1-pg-keep-<name>, which the removal on exit leaves in place (`rm -v` removes
# anonymous volumes only, on both runtimes). Running again with the same
# OB1_PG_KEEP starts a fresh container on that volume — the image, shared memory
# and port given now apply, as on any run — and hands the command the same
# database, which is how bench-hnsw.ts reuses a ten-million-row corpus it built
# on an earlier pass instead of spending half an hour rebuilding it (SMD-1493).
# The container is named after <name> too, so a second invocation under a name
# whose database is in use is refused rather than sharing it. What was kept is
# the operator's to remove, and the exit line prints the command. Without the
# variable nothing survives a run, as before.
#
# In CI this script is not used: GitHub Actions provides the database as a service
# container and sets DATABASE_URL directly.
set -euo pipefail

IMAGE="${OB1_PG_IMAGE:-pgvector/pgvector:0.8.6-pg16}"
KEEP="${OB1_PG_KEEP:-}"
if [ -n "$KEEP" ] && ! [[ "$KEEP" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  echo "OB1_PG_KEEP must be a name (letters, digits, '_', '.', '-'), got: $KEEP" >&2
  exit 2
fi
if [ -n "$KEEP" ]; then NAME="ob1-pg-keep-$KEEP"; else NAME="ob1-test-pg-$$"; fi
# Pick a free port rather than a fixed one: a leftover container from an
# interrupted run would otherwise fail every later run with "address already in
# use", and two suites cannot run at once.
#
# The pick is in 10000–19999: below the kernels' default ranges for port 0
# (Linux 32768–60999, macOS 49152–65535), and apart from the suites' quietPort
# (20000–29999, SMD-3296), whose ports must refuse while a suite runs. The
# runtime binds the port only at `start`, and until then any process binding
# port 0 could be handed it — macOS hands port 0 out from one cursor every
# process shares — so a start on a port picked inside macOS's range, as this
# script once picked (49152–64151), failed "address already in use" in 5 of 20
# runs under load (SMD-3592). The number comes from /dev/urandom, not $RANDOM:
# bash 3.2 seeds $RANDOM from the time and the pid, and two runs launched
# together picked the same port in 3 of 20 pairs.
#
# A port is free when a connect to 127.0.0.1 at it, the address DATABASE_URL
# dials, is refused: on macOS podman's bind on every address succeeds beside a
# listener on 127.0.0.1 or 0.0.0.0 alone, which would then take DATABASE_URL's
# connections (reproduced: the command's connect timed out on it). Such a
# listener bound after the pick, before the start or during the run, is
# neither seen nor fails the start; below the port-0 ranges only a process
# binding that port by number can be one. A listener on :: does fail the start
# — one bound after the pick, or one no 127.0.0.1 connect reaches — and the
# start is retried on a new pick (below). 11434 is never picked: it is
# Ollama's, the provider db/config.mjs defaults to, and a connect finds it only
# while Ollama runs. Fifty picks all answered end the run with a message: any
# port handed out then would be answered too.
pick_port() {
  if [ -n "${OB1_PG_PORT:-}" ]; then echo "$OB1_PG_PORT"; return; fi
  for _ in $(seq 1 50); do
    p=$(( 10000 + $(od -An -N2 -tu2 /dev/urandom) % 10000 ))
    case "$p" in 11434) continue ;; esac
    if ! (exec 3<>/dev/tcp/127.0.0.1/$p) 2>/dev/null; then echo "$p"; return; fi
  done
  echo "No free port in 10000–19999: 50 picks were all answered on 127.0.0.1. Name one with OB1_PG_PORT=<port>." >&2
  return 2
}
PORT="$(pick_port)"
PASSWORD="ob1test"
DB="ob1test"

if command -v podman >/dev/null 2>&1; then
  RUNTIME=podman
elif [ -x /opt/podman/bin/podman ]; then
  RUNTIME=/opt/podman/bin/podman   # macOS installer location, often not on PATH
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  RUNTIME=docker
else
  echo "No working container runtime found." >&2
  echo "  podman:  podman machine start" >&2
  echo "  docker:  start Docker Desktop, or point DOCKER_HOST at podman's socket" >&2
  exit 2
fi

# -v: the postgres image declares a VOLUME for its data directory, so `rm`
# alone leaves an anonymous volume behind every run — 776 of them, 79 GB, had
# accumulated on one machine before the podman VM ran out of disk mid-bench
# (SMD-945 review pass). Both runtimes take -v.
#
# Under OB1_PG_KEEP the same removal runs after a `stop` with time for Postgres
# to checkpoint a large database cleanly (the runtimes' default of 10 s would
# SIGKILL it into crash recovery on the next start); the named volume is not an
# anonymous one, so `rm -v` leaves it, and the exit line says how to remove it.
# Only the container THIS invocation created is touched, and only by the ID
# `create` returned — never by name: under OB1_PG_KEEP the name is shared
# across invocations, so a refusal below must not stop the container another
# owns, and a removal by name could take a container another invocation
# created after ours went. The container is created and started as two steps
# so the ID is known even when the start fails (a port taken between the pick
# and the bind): a created-but-never-started container still holds an
# anonymous volume without OB1_PG_KEEP — the leak the -v is for. A `create`
# that fails leaves nothing, and nothing is cleaned. The removal hint names
# the runtime as this script found it: `/opt/podman/bin/podman` is chosen
# exactly when `podman` is not on PATH, so its basename would not paste.
# Seconds a kept container gets to checkpoint on stop, here and on the
# container itself (an operator's own `stop` then checkpoints as cleanly).
STOP_TIMEOUT=120
CID=""
STARTED=0
# Remove a container and its anonymous volumes, by ID or by name; a failure
# (already gone) is not an error anywhere this is called. A removal that
# fails is tried again, up to three tries, and a container still there after
# the third is reported with the command that removes it (SMD-4774).
#
# The shell ignores INT and TERM in cleanup, but its runtime client need not:
# podman's remote client, a Go program, keeps an inherited ignore of INT but
# not of TERM; podman's local runtime (Linux) handles both itself; docker's
# keeps neither. So a TERM sent to this script's children, as ci-parity.sh's
# stop_lanes sends one under each lane, killed the `rm` mid-removal and left
# the container running, in 6 of 12 tries on the maintainer's Mac; a second
# `rm` by the same ID removed it every time. A try is retried whatever its
# status says: a client killed mid-removal exits 128 plus the signal on
# podman's remote client and docker, but on podman's local runtime 1 once its
# handler is in place (143 in its first few tens of milliseconds), the status
# podman's `rm` without -f also gives for a container not there; and asking
# the runtime in between was one more client a signal could end, and an
# ended one's answer was no easier to read (SMD-4774 review passes 1 to 3). A
# retry costs little: podman's `rm -f` of a container not there succeeds at
# once.
# A Ctrl-C's INT and stop_lanes' one TERM can each end one try, and each try
# is a new process, so the third outlives both.
discard() {
  for _ in 1 2 3; do
    "$RUNTIME" rm -fv "$1" >/dev/null 2>&1 && return 0
  done
  if "$RUNTIME" container inspect "$1" >/dev/null 2>&1; then
    echo "▸ the container $1 is still there after three tries to remove it; remove it with: $RUNTIME rm -fv $1" >&2 || true
  fi
  return 0
}
cleanup() {
  # A Ctrl-C during the stop below must not abort the removal and the hint:
  # ignored, not reset — the default disposition would let a second Ctrl-C
  # kill the shell mid-stop, and podman's client with it. docker's takes no
  # inherited ignore and dies of a Ctrl-C either way: discard tries its
  # removal again, but the `stop` under OB1_PG_KEEP is not tried again, and
  # docker's `rm -f` then kills Postgres without the stop's checkpoint.
  trap '' INT TERM
  if [ -z "$CID" ]; then
    # No ID reached the shell. Under OB1_PG_KEEP the name may be another
    # invocation's and nothing is touched; otherwise the per-process name is
    # ours alone, and a `create` the runtime finished after an interrupt cut
    # the substitution short would leave a container and its anonymous volume.
    [ -n "$KEEP" ] || discard "$NAME"
    return 0
  fi
  if [ -n "$KEEP" ]; then
    # The hint only for a container that started: a start that failed (the
    # port taken between the pick and the bind; a namesake removed under it)
    # kept nothing Postgres wrote, and the volume may be empty or another
    # invocation's.
    if [ "$STARTED" = 1 ]; then
      echo
      echo "▸ kept the database in volume $NAME. Reuse: OB1_PG_KEEP=$KEEP ./with-postgres.sh …"
      echo "  Remove: $RUNTIME volume rm $NAME"
      echo -n "  stopping $NAME (a checkpoint; up to $STOP_TIMEOUT s) "
    fi
    "$RUNTIME" stop -t "$STOP_TIMEOUT" "$CID" >/dev/null 2>&1 || true
    discard "$CID"
    # An `if`, not `&&`: as cleanup's last command a false test would make
    # the EXIT trap, under `set -e`, exit 1 in place of the status given to
    # `exit` (review pass, reproduced: a failed start under OB1_PG_KEEP).
    if [ "$STARTED" = 1 ]; then echo "— done"; fi
  else
    discard "$CID"
  fi
}
trap cleanup EXIT
# Until the command runs there is no child to see a signal, so an interrupt
# here ends the script through the EXIT trap — once, with the signal's status
# (a trap that also ran cleanup would run it twice on bash 3.2). While the
# command runs the trap changes (below) so that the command, which sees the
# terminal's signal itself, decides the outcome.
trap 'exit 130' INT
trap 'exit 143' TERM

# /dev/shm: both runtimes give a container 64 MB, and Postgres puts its dynamic
# shared memory there — a parallel HNSW build keeps the whole graph in it, sized
# by maintenance_work_mem, so a build under more than 64 MB fails with "could
# not resize shared memory segment ... No space left on device". bench-hnsw.ts
# builds under 256 MB at its default scales and under gigabytes at a million
# rows and up (SMD-1018). The size is a tmpfs cap, backed only as it is used,
# so 1 GB by default costs nothing the tests notice; a large bench sets
# OB1_PG_SHM_SIZE at least as large as the maintenance_work_mem it builds with
# (the README's commands say how much). It is a cap, not a reservation: the
# pages the build fills are the VM's RAM, so the podman machine or Docker
# Desktop VM must have more memory than the size named here (the published
# ten-million-row run used a 14.8 GB VM; `podman machine init` gives 2 GB).
# Where the VM cannot grow, OB1_BENCH_BUILD_WORKERS=0 builds serially in
# ordinary backend memory and needs no /dev/shm at all.
SHM_SIZE="${OB1_PG_SHM_SIZE:-1g}"

# Server settings for the run, as the postgres command line takes them:
#   OB1_PG_ARGS="-c shared_buffers=4GB -c work_mem=64MB" ./with-postgres.sh bun bench-hnsw.ts
# so a bench can measure the server sized for the table beside the image's
# defaults (SMD-1499). Only `-c name=value` pairs, each checked: a name of
# letters, digits, '_' and '.', a value of letters, digits, '_', '.' and '-'.
# Under OB1_PG_KEEP the container is a fresh one on the kept volume, so a run
# takes the settings named now, whatever an earlier run was given.
PG_ARGS=()
PG_WORDS=()
if [ -n "${OB1_PG_ARGS:-}" ]; then
  read -r -a PG_WORDS <<< "$OB1_PG_ARGS"
fi
if [ ${#PG_WORDS[@]} -gt 0 ]; then
  if [ $(( ${#PG_WORDS[@]} % 2 )) -ne 0 ]; then
    echo "OB1_PG_ARGS must be '-c name=value' pairs, got: $OB1_PG_ARGS" >&2
    exit 2
  fi
  for ((i = 0; i < ${#PG_WORDS[@]}; i += 2)); do
    if [ "${PG_WORDS[i]}" != "-c" ] || ! [[ "${PG_WORDS[i + 1]}" =~ ^[A-Za-z_][A-Za-z0-9_.]*=[A-Za-z0-9_.-]+$ ]]; then
      echo "OB1_PG_ARGS must be '-c name=value' pairs (name: letters, digits, '_', '.'; value: letters, digits, '_', '.', '-'), got: $OB1_PG_ARGS" >&2
      exit 2
    fi
  done
  PG_ARGS=(postgres "${PG_WORDS[@]}")
fi

MOUNT_ARGS=()
VOLUME_NOTE=""
if [ -n "$KEEP" ]; then
  # A container of this name still present is one of two things: EXITED or
  # CREATED-and-never-started, the shell an interrupted run left behind, whose
  # data is in the volume — removed by its ID, and the run goes on; or alive —
  # running, paused, STOPPING (another invocation's exit checkpointing the
  # database, which reads as not running) — refused, since sharing a database
  # would let whichever exits first stop it under the other; the refusal
  # names the removal for the operator to judge.
  # One inspect, one snapshot: the status and the ID come from the same read,
  # and the removal goes by that ID — a forced removal by name would take
  # whatever holds the name at that instant, another invocation's freshly
  # created container included. A name that vanished between the two reads
  # (another invocation's removal) is no container at all, and `create`
  # decides who has the name.
  STALE="$("$RUNTIME" container inspect -f '{{.State.Status}} {{.Id}}' "$NAME" 2>/dev/null || true)"
  if [ -n "$STALE" ]; then
    STATUS="${STALE%% *}"
    case "$STATUS" in
      # Exited, or created and never started — the latter an interrupt that
      # landed between the runtime accepting `create` and the ID reaching the
      # shell (tens of milliseconds, reproduced), which cleanup could not
      # know about and every later run would refuse for ever. Another
      # invocation between its own two steps looks the same for about as
      # long; it loses its start with a clear error and nothing else, the
      # volume being shared and untouched. Removed by the inspected ID.
      exited|stopped|dead|created) discard "${STALE#* }" ;;
      *)
        echo "$NAME is $STATUS: another with-postgres.sh under OB1_PG_KEEP=$KEEP owns that database. Wait for it, use another name, or — if nothing else is running under this name — remove it: $RUNTIME rm -fv $NAME" >&2
        exit 2
        ;;
    esac
  fi
  # The data directory is PINNED, not discovered: PGDATA is set on the
  # container to the path the volume is mounted at, which the official
  # entrypoint honours on every major (the pg18 images moved their default to
  # /var/lib/postgresql/<major>/docker under a VOLUME at /var/lib/postgresql;
  # that one becomes an anonymous volume the removal takes). A discovered path
  # needs a default when the image names none, and a wrong default would keep
  # an empty volume while the corpus went into the anonymous one.
  PGDATA_PATH=/var/lib/postgresql/data
  MOUNT_ARGS=(-e "PGDATA=$PGDATA_PATH" -v "$NAME:$PGDATA_PATH")
  # The stop timeout the exit uses, on the container too, so an operator's own
  # `stop` checkpoints as cleanly. Only here: podman's `rm -f` honours it, and
  # a throwaway container should go at once, as before.
  MOUNT_ARGS+=(--stop-timeout "$STOP_TIMEOUT")
  if "$RUNTIME" volume inspect "$NAME" >/dev/null 2>&1; then VOLUME_NOTE=", on the kept volume $NAME"; KEPT_VOLUME_EXISTS=1; else VOLUME_NOTE=", new volume $NAME kept"; KEPT_VOLUME_EXISTS=0; fi
fi

# A start that loses its port is retried on a new pick, up to START_TRIES
# starts in all: between the pick and the bind, a process binding that port by
# number (another with-postgres.sh starting at once) can still take it
# (SMD-3592). Only that failure is retried, known by the runtime's words for it
# ("address already in use", or docker's "port is already allocated"), and
# only on a picked port: a start on OB1_PG_PORT's fails as before. Each loser
# is removed by its ID before the next `create` takes the name. What a start
# prints on stderr is printed, whether it fails or not (a podman WARN line).
START_TRIES=5
for try in $(seq 1 "$START_TRIES"); do
  echo "▸ starting $IMAGE as $NAME on :$PORT (via $(basename "$RUNTIME")), /dev/shm $SHM_SIZE$VOLUME_NOTE"
  CID="$("$RUNTIME" create --name "$NAME" \
    -e POSTGRES_PASSWORD="$PASSWORD" \
    -e POSTGRES_DB="$DB" \
    -p "$PORT:5432" \
    --shm-size "$SHM_SIZE" \
    ${MOUNT_ARGS[@]+"${MOUNT_ARGS[@]}"} \
    "$IMAGE" \
    ${PG_ARGS[@]+"${PG_ARGS[@]}"})"
  START_STATUS=0
  START_ERR="$("$RUNTIME" start "$CID" 2>&1 >/dev/null)" || START_STATUS=$?
  [ -z "$START_ERR" ] || echo "$START_ERR" >&2
  if [ "$START_STATUS" = 0 ]; then STARTED=1; break; fi
  if [ -n "${OB1_PG_PORT:-}" ] || [ "$try" = "$START_TRIES" ] \
    || ! grep -qiE 'address already in use|port is already allocated' <<< "$START_ERR"; then
    exit "$START_STATUS"
  fi
  discard "$CID"
  CID=""
  PORT="$(pick_port)"
  echo "▸ the port was taken before the start (start $try of $START_TRIES); picking another"
done

# A fresh data directory is ready in seconds. A kept one may start into crash
# recovery (a host that slept, a machine restarted) and replay WAL for minutes
# at ten million rows, during which pg_isready reports it as starting; giving
# up at a minute would stop it mid-replay and the next run would start over.
# A container that has EXITED — a kept data directory this image cannot open,
# a bad parameter — is not waited for at all: its logs say why, at once.
# The long wait is for a kept data directory that already exists (WAL to
# replay); a new one initialises in seconds and gets the ordinary minute.
if [ -n "$KEEP" ] && [ "${KEPT_VOLUME_EXISTS:-0}" = 1 ]; then READY_TRIES=1800; else READY_TRIES=60; fi
# Readiness is TCP readiness: over the unix socket, pg_isready is answered for
# a moment by the entrypoint's initdb-time temporary server (listening on no
# TCP address) before the real one is up, and a client that connected in that
# window failed; under OB1_PG_KEEP the exit that followed stopped the
# container mid-initialisation and left a volume the entrypoint then treated
# as initialised (review pass, reproduced at ~200 ms).
ready() { "$RUNTIME" exec "$CID" pg_isready -h 127.0.0.1 -U postgres -d "$DB" >/dev/null 2>&1; }
echo -n "▸ waiting for readiness "
for _ in $(seq 1 "$READY_TRIES"); do
  if ready; then
    echo "— ready"
    break
  fi
  # Not ready. Whether the container is still running is asked of the runtime
  # on every miss — a non-running container's exec fails with 125 on podman
  # but 1 on docker, the same code pg_isready gives for "starting", so the
  # exit code cannot tell them apart — and only an explicit "false" ends the
  # wait: a failed inspect (a transient runtime error) prints nothing and must
  # not read as an exit, or one bad call would stop a thirty-minute recovery.
  if [ "$("$RUNTIME" container inspect -f '{{.State.Running}}' "$CID" 2>/dev/null || true)" = "false" ]; then
    echo " — the container exited"
    break
  fi
  echo -n "."
  sleep 1
done

if ! ready; then
  echo >&2
  echo "Postgres did not become ready. Container logs:" >&2
  "$RUNTIME" logs "$CID" 2>&1 | tail -20 >&2
  exit 1
fi

export DATABASE_URL="postgres://postgres:$PASSWORD@127.0.0.1:$PORT/$DB"
echo "▸ DATABASE_URL=$DATABASE_URL"
echo

# The command's own status is the script's. Its INT and TERM are the
# command's to handle (a psql cancelling one query and going on; a bench dying
# of Ctrl-C and exiting 130 by itself), so the wrapper's trap is now a no-op
# body — not an empty string, which a child would inherit as "ignore" and
# never see the signal (review pass, reproduced) — and `set -e` carries a
# failing command's status out through the EXIT trap.
trap ':' INT TERM
"$@"

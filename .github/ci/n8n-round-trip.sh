#!/usr/bin/env bash
# The n8n round trip, timed on the stack this runner holds (SMD-5545): n8n
# brought up beside the stack .github/ci/full-stack-up.sh left running, the two
# timing workflows loaded through provisioning, a hop and a caller on the
# stack's own `egress` network, and the timings printed and kept. The shapes,
# the hop and what the caller prints are evals/n8n-round-trip.ts's.
#
#   - name: Time the n8n round trip
#     run: .github/ci/n8n-round-trip.sh
#
# .github/workflows/n8n-round-trip.yml runs it, started by hand; no pull
# request's checks do. It measures and holds nothing to a bar: it exits
# non-zero when a step fails or a timed call does, never for a slow figure.
#
# It reads, from the environment the step before left ($GITHUB_ENV):
#   OB1_SMOKE_READ_KEY      a read-scope key of the stack's, for the brain calls
#   OB1_SMOKE_CAPTURE_KEY   a capture-scope key, for the thoughts it seeds
# and, each with a default:
#   ROUND_TRIP_CALLS            300   timed calls a shape, one at a time and again eight at a time
#   ROUND_TRIP_ROUNDS           2     times each shape is timed, the second round in the reverse order
#   ROUND_TRIP_SEED             50    thoughts captured before the wait
#   ROUND_TRIP_SETTLE_SECONDS   120   from n8n healthy to the timing's start, at least
#   ROUND_TRIP_OUT              $RUNNER_TEMP/n8n-round-trip   where timings.json, report.md and facts.txt go
# Off a runner it is refused unless both of these name a stack, since
# compose.yaml's own project name is a deployed brain's: a rehearsal runs
# against a throwaway stack of another name, with that stack's env file.
#   ROUND_TRIP_PROJECT    the compose project
#   ROUND_TRIP_ENV_FILE   the stack's env file (on a runner: deploy/.env)
#
# It appends two lines to the env file, the trigger key it mints and the read
# key under the name the workflows' credential reads, and `provision.ts --init`
# adds n8n's secrets: on a runner the file is the job's own, written a step
# earlier. A second run on one stack is refused, since the lines would be there
# twice.
#
# SMD-5496 saw n8n healthy 12 to 44 s after a start, and its slowest timing run
# began 91 s after one, so the wait's default is 120 s; the report says what it
# was and how long after n8n's start the timing began.
set -eo pipefail
cd "$(dirname "$0")/../../deploy"
if [ -z "${GITHUB_ACTIONS:-}" ] && { [ -z "${ROUND_TRIP_PROJECT:-}" ] || [ -z "${ROUND_TRIP_ENV_FILE:-}" ]; }; then
  echo "off a runner, name the stack to time: ROUND_TRIP_PROJECT and ROUND_TRIP_ENV_FILE (never a deployed brain's)" >&2
  exit 2
fi
: "${OB1_SMOKE_READ_KEY:?OB1_SMOKE_READ_KEY is not set: .github/ci/full-stack-up.sh mints it}"
: "${OB1_SMOKE_CAPTURE_KEY:?OB1_SMOKE_CAPTURE_KEY is not set: .github/ci/full-stack-up.sh mints it}"

CALLS=${ROUND_TRIP_CALLS:-300}
ROUNDS=${ROUND_TRIP_ROUNDS:-2}
SEED=${ROUND_TRIP_SEED:-50}
SETTLE=${ROUND_TRIP_SETTLE_SECONDS:-120}
OUT=${ROUND_TRIP_OUT:-${RUNNER_TEMP:-/tmp}/n8n-round-trip}
ENV_FILE=${ROUND_TRIP_ENV_FILE:-$PWD/.env}
KIT=$(cd ../evals && pwd)/n8n-round-trip.ts
HOP=ob1-round-trip-hop
# A number typed into the workflow's form reaches here as text: digits alone, before any of it is used.
for v in "CALLS=$CALLS" "ROUNDS=$ROUNDS" "SEED=$SEED" "SETTLE=$SETTLE"; do
  case "${v#*=}" in '' | *[!0-9]*) echo "ROUND_TRIP_${v%%=*} must be a whole number, got \"${v#*=}\"" >&2; exit 2 ;; esac
done
[ "$CALLS" -ge 1 ] || { echo "ROUND_TRIP_CALLS must be at least 1" >&2; exit 2; }
[ "$ROUNDS" -ge 1 ] || { echo "ROUND_TRIP_ROUNDS must be at least 1" >&2; exit 2; }
[ -f "$ENV_FILE" ] || { echo "no env file at $ENV_FILE: bring the stack up first" >&2; exit 2; }
if grep -q '^N8N_ROUND_TRIP_' "$ENV_FILE"; then echo "$ENV_FILE already holds this script's keys: it runs once on a stack" >&2; exit 2; fi
mkdir -p "$OUT"

compose() { docker compose ${ROUND_TRIP_PROJECT:+-p "$ROUND_TRIP_PROJECT"} --env-file "$ENV_FILE" -f compose.yaml --profile orchestration "$@"; }

# The trigger key is this run's own, a credential to its n8n while it runs:
# masked in the job's log as full-stack-up.sh masks the stack's keys.
ROUND_TRIP_TRIGGER_KEY=$(openssl rand -hex 32)
[ -z "${GITHUB_ACTIONS:-}" ] || echo "::add-mask::$ROUND_TRIP_TRIGGER_KEY"
export ROUND_TRIP_TRIGGER_KEY ROUND_TRIP_READ_KEY="$OB1_SMOKE_READ_KEY" ROUND_TRIP_SEED_KEY="$OB1_SMOKE_CAPTURE_KEY"
printf 'N8N_ROUND_TRIP_TRIGGER_KEY=%s\nN8N_ROUND_TRIP_READ_KEY=%s\n' "$ROUND_TRIP_TRIGGER_KEY" "$ROUND_TRIP_READ_KEY" >> "$ENV_FILE"

echo "::group::n8n's secrets, and n8n up"
bun orchestration/provision.ts --init --env-file "$ENV_FILE"
up_began=$(date +%s)
compose up -d --no-build --wait --wait-timeout 400 n8n
healthy_at=$(date +%s)
n8n_container=$(compose ps -q n8n)
n8n_started=$(docker inspect -f '{{.State.StartedAt}}' "$n8n_container")
echo "n8n healthy $((healthy_at - up_began)) s after its up began (its image's pull among them); its container started $n8n_started"
echo "::endgroup::"

echo "::group::The timing workflows, loaded through provisioning"
bun "$KIT" --load --env-file "$ENV_FILE"
echo "::endgroup::"

# The hop and the caller run the stack's own server image, which has the pinned
# Bun, with this one file mounted: nothing more is pulled, and --no-install
# keeps Bun from fetching anything. Each is on `egress` alone, where n8n and
# the REST core are, so no call leaves the compose network.
config=$(compose config --format json)
image=$(jq -r '.services.api.image' <<<"$config")
network=$(jq -r '.networks.egress.name' <<<"$config")
on_egress() { docker run --pull never --network "$network" --entrypoint bun -v "$KIT:/n8n-round-trip.ts:ro" "$@"; }
# The hop goes with the script, its log first when the script failed.
# shellcheck disable=SC2317,SC2329 # the EXIT trap calls it: 0.9 and 0.10 name that SC2317, later versions SC2329
goodbye() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then echo "--- the hop, last lines ---" >&2; docker logs "$HOP" 2>&1 | tail -n 50 >&2 || true; fi
  docker rm -f "$HOP" > /dev/null 2>&1 || true
}
trap goodbye EXIT
on_egress -d --name "$HOP" --network-alias round-trip-hop -e ROUND_TRIP_TRIGGER_KEY -e ROUND_TRIP_READ_KEY "$image" --no-install /n8n-round-trip.ts --hop > /dev/null
for i in $(seq 1 30); do
  if docker logs "$HOP" 2>&1 | grep '"hop":"up"' > /dev/null; then break; fi
  [ "$i" -lt 30 ] || { echo "the hop did not come up in 30 s:" >&2; docker logs "$HOP" >&2 || true; exit 1; }
  sleep 1
done

if [ "$SEED" -gt 0 ]; then on_egress --rm -e ROUND_TRIP_SEED_KEY "$image" --no-install /n8n-round-trip.ts --seed --thoughts "$SEED"; fi

{
  echo "runner: $(getconf _NPROCESSORS_ONLN 2> /dev/null || echo "?") CPUs, $(awk '/^MemTotal:/ { printf "%.1f GB", $2 / 1048576 }' /proc/meminfo 2> /dev/null || echo "memory not read"), $(uname -sr)"
  echo "engine: $(docker version --format '{{.Server.Version}}' 2> /dev/null || echo "not read"), compose $(docker compose version --short 2> /dev/null || echo "not read")"
  echo "n8n image: $(docker inspect -f '{{.Config.Image}}' "$n8n_container")"
  echo "n8n healthy: $((healthy_at - up_began)) s after its up began"
  echo "commit: ${GITHUB_SHA:-$(git rev-parse HEAD 2> /dev/null || echo "not read")}"
} | tee "$OUT/facts.txt"

left=$((healthy_at + SETTLE - $(date +%s)))
if [ "$left" -gt 0 ]; then echo "waiting $left s more, so the timing starts $SETTLE s after n8n was healthy"; sleep "$left"; fi

code=0
on_egress --rm -e ROUND_TRIP_READ_KEY "$image" --no-install /n8n-round-trip.ts --time --calls "$CALLS" --rounds "$ROUNDS" --n8n-started "$n8n_started" --settled "$SETTLE" > "$OUT/timings.json" || code=$?
if [ -s "$OUT/timings.json" ]; then
  { bun "$KIT" --report "$OUT/timings.json"; echo; echo '```'; cat "$OUT/facts.txt"; echo '```'; } | tee "$OUT/report.md"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$OUT/report.md" >> "$GITHUB_STEP_SUMMARY"
fi
[ "$code" -eq 0 ] || echo "::error title=n8n round trip::the caller exited $code: a timed call failed, or the timing did not run"
exit "$code"

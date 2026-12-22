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
# non-zero when a step fails or a call does, never for a slow figure.
#
# After the timing it reads n8n's own time for each workflow run from n8n's
# event log (SMD-5639), so the report has the workflow run beside the whole
# call. The log goes through a pipe from n8n's container to the kit and no
# further. A batch whose workflow runs the kit could not read is said in the
# report with why, and the script then exits non-zero after the report is
# written: the whole call's timings stand. It does so too when the kit left
# no whole answer, and the report then says of the log only that it was not
# read. With no whole timings from the caller there is no report, and it
# exits non-zero as well.
#
# It reads, from the environment the step before left ($GITHUB_ENV):
#   OB1_SMOKE_READ_KEY      a read-scope key of the stack's, for the brain calls
#   OB1_SMOKE_CAPTURE_KEY   a capture-scope key, for the thoughts it seeds
# and, each a whole number of at most six digits, with a default:
#   ROUND_TRIP_CALLS            300   timed calls a turn, one at a time and again eight at a time
#   ROUND_TRIP_ROUNDS           2     times each shape is timed, an even round in the reverse order
#   ROUND_TRIP_SEED             50    thoughts captured before the wait
#   ROUND_TRIP_SETTLE_SECONDS   120   from n8n healthy to the timing's start, at least
# and:
#   ROUND_TRIP_OUT   where timings.json, report.md and facts.txt go ($RUNNER_TEMP/n8n-round-trip)
# Off a runner it is refused unless both of these name a stack, since
# compose.yaml's own project name is a deployed brain's: a rehearsal runs
# against a throwaway stack of another name, with that stack's env file.
#   ROUND_TRIP_PROJECT    the compose project
#   ROUND_TRIP_ENV_FILE   the stack's env file (on a runner: deploy/.env)
#
# It appends two lines to the env file, the trigger key it mints and the read
# key under the name the workflows' credential reads; `provision.ts --init`
# adds n8n's secrets, and the load the API key it mints: on a runner the file
# is the job's own, written a step earlier. A second run on one stack is
# refused, since the two lines would be there twice. Off a runner the stack
# keeps the lines, and its n8n the two workflows, their triggers answering to
# the trigger key, until the stack is removed.
#
# The wait. SMD-5496 saw n8n healthy 12 to 44 s after a start, and two of its
# slower timing runs began 53 s and 91 s after one, so the default leaves
# 120 s from n8n healthy to the first call, counted in milliseconds from the
# moment compose's wait for n8n returned. The load, the hop and the seed
# fall inside that wait; if they outlast it the timing starts when they end.
# What was asked for and what passed are both printed: the report gives the
# seconds from n8n's start and from its first being seen healthy to the
# timing's start, and facts.txt the pull, the start to healthy, and the quiet
# from the seed's end to the timing. facts.txt is written before the wait, but
# for its last lines (what n8n did in the wait, and that quiet), so a run cut
# off in a long wait still says what it had.
set -eo pipefail
cd "$(dirname "$0")/../../deploy"
if [ -z "${GITHUB_ACTIONS:-}" ] && { [ -z "${ROUND_TRIP_PROJECT:-}" ] || [ -z "${ROUND_TRIP_ENV_FILE:-}" ]; }; then
  echo "off a runner, name the stack to time: ROUND_TRIP_PROJECT and ROUND_TRIP_ENV_FILE (never a deployed brain's)" >&2
  exit 2
fi
: "${OB1_SMOKE_READ_KEY:?OB1_SMOKE_READ_KEY is not set: .github/ci/full-stack-up.sh mints it}"
: "${OB1_SMOKE_CAPTURE_KEY:?OB1_SMOKE_CAPTURE_KEY is not set: .github/ci/full-stack-up.sh mints it}"

OUT=${ROUND_TRIP_OUT:-${RUNNER_TEMP:-/tmp}/n8n-round-trip}
ENV_FILE=${ROUND_TRIP_ENV_FILE:-$PWD/.env}
KIT=$(cd ../evals && pwd)/n8n-round-trip.ts
HOP=ob1-round-trip-hop
# A number typed into the workflow's form reaches here as text. number NAME
# DEFAULT LEAST prints it, or refuses it by the name the caller set: digits
# alone, six at most as the kit takes, read in base ten (a leading zero would
# make bash's arithmetic read it as octal), and at least LEAST. A blank is the
# default, as a form left empty sends.
number() {
  local name=$1 value=${!1:-$2} least=$3
  case "$value" in '' | *[!0-9]* | ???????*) echo "$name must be a whole number of at most six digits, got \"$value\"" >&2; return 2 ;; esac
  value=$((10#$value))
  [ "$value" -ge "$least" ] || { echo "$name must be at least $least, got $value" >&2; return 2; }
  echo "$value"
}
CALLS=$(number ROUND_TRIP_CALLS 300 1)
ROUNDS=$(number ROUND_TRIP_ROUNDS 2 1)
SEED=$(number ROUND_TRIP_SEED 50 0)
SETTLE=$(number ROUND_TRIP_SETTLE_SECONDS 120 0)
[ -f "$ENV_FILE" ] || { echo "no env file at $ENV_FILE: bring the stack up first" >&2; exit 2; }
if grep -q '^N8N_ROUND_TRIP_' "$ENV_FILE"; then echo "$ENV_FILE already holds this script's keys: it runs once on a stack" >&2; exit 2; fi
mkdir -p "$OUT"

compose() { docker compose ${ROUND_TRIP_PROJECT:+-p "$ROUND_TRIP_PROJECT"} --env-file "$ENV_FILE" -f compose.yaml --profile orchestration "$@"; }
# Bun on the host, with nothing fetched and no .env read: the scripts' imports
# are the repository's own files and Bun's built-ins, and each takes the env
# file it is given. On a runner the working directory holds deploy/.env, which
# Bun would otherwise put into the environment of every run here.
host_bun() { bun --no-install --no-env-file "$@"; }
# A time as seconds since 1970, or a refusal: a start the engine printed in a
# form that does not parse must not read as a start long ago.
epoch() {
  local seconds
  seconds=$(host_bun -e 'console.log(Math.floor(Date.parse(process.argv[1]) / 1000))' "$1")
  case "$seconds" in '' | *[!0-9]*) echo "not a time: \"$1\"" >&2; return 1 ;; esac
  echo "$seconds"
}
now() { date +%s; }
# The same in milliseconds, for the wait: not every system this runs on has a
# `date` that gives them, so Bun reads the clock, some tens of milliseconds
# late. Digits or a refusal, as epoch has it: a read that printed nothing
# would count the wait from 1970 and end it at once.
now_ms() {
  local ms
  ms=$(host_bun -e 'console.log(Date.now())')
  case "$ms" in '' | *[!0-9]*) echo "the clock gave no milliseconds: \"$ms\"" >&2; return 1 ;; esac
  echo "$ms"
}

# The trigger key is this run's own, a credential to its n8n while it runs:
# masked in the job's log as full-stack-up.sh masks the stack's keys.
ROUND_TRIP_TRIGGER_KEY=$(openssl rand -hex 32)
[ -z "${GITHUB_ACTIONS:-}" ] || echo "::add-mask::$ROUND_TRIP_TRIGGER_KEY"
# So are the secrets provisioning writes into the env file for n8n, and the
# API key it mints at the load. Nothing here prints one. The masks are for
# what n8n's own log may hold, which the workflow prints when a step fails.
# On a runner alone: off one, a mask's line would be the secret in a log. The
# names are provision.ts's INIT_WRITES and N8N_API_KEY, and the lines are read
# as provisioning writes them: NAME=value, the value bare or in one pair of
# quotes.
mask_n8n_secrets() {
  local line name value
  [ -n "${GITHUB_ACTIONS:-}" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    name=${line%%=*}
    case "$name" in N8N_ENCRYPTION_KEY | N8N_OWNER_PASSWORD | N8N_OWNER_PASSWORD_HASH | N8N_MCP_KEY | N8N_WEBHOOK_KEY | N8N_API_KEY | OB1_RUNNER_KEY | OB1_RUNNER_DB_PASSWORD) ;; *) continue ;; esac
    value=${line#*=}
    case "$value" in \'*\') value=${value#\'}; value=${value%\'} ;; \"*\") value=${value#\"}; value=${value%\"} ;; esac
    [ -z "$value" ] || echo "::add-mask::$value"
  done < "$ENV_FILE"
}
export ROUND_TRIP_TRIGGER_KEY ROUND_TRIP_READ_KEY="$OB1_SMOKE_READ_KEY" ROUND_TRIP_SEED_KEY="$OB1_SMOKE_CAPTURE_KEY"
# The two lines, on lines of their own whether or not the file ends in a
# newline.
[ -z "$(tail -c 1 "$ENV_FILE")" ] || echo >> "$ENV_FILE"
printf 'N8N_ROUND_TRIP_TRIGGER_KEY=%s\nN8N_ROUND_TRIP_READ_KEY=%s\n' "$ROUND_TRIP_TRIGGER_KEY" "$ROUND_TRIP_READ_KEY" >> "$ENV_FILE"

# No log group around these steps or the load: a step that failed inside one
# would leave its last lines folded away.
echo "--- n8n's secrets, its image and n8n up"
host_bun orchestration/provision.ts --init --env-file "$ENV_FILE"
mask_n8n_secrets
# The pull by itself, so its seconds are its own and not n8n's start's. The
# image is compose.yaml's, by digest: a pull that fails fails the step here.
t=$(now)
compose pull --quiet n8n
pull_seconds=$(($(now) - t))
up_began=$(now)
compose up -d --no-build --wait --wait-timeout 400 n8n
healthy_ms=$(now_ms)
healthy_epoch=$((healthy_ms / 1000))
n8n_container=$(compose ps -q n8n)
n8n_started=$(docker inspect -f '{{.State.StartedAt}}' "$n8n_container")
started_epoch=$(epoch "$n8n_started")
# When this up found n8n already running (a rehearsal's stack that had its
# n8n up), it returned at once and says nothing of when n8n was first healthy.
# The healthy stamp is the moment the wait counts from, so the two cannot
# disagree.
if [ "$started_epoch" -ge "$((up_began - 1))" ]; then
  n8n_healthy=$(host_bun -e 'console.log(new Date(Number(process.argv[1])).toISOString())' "$healthy_ms")
  start_to_healthy="$((healthy_epoch - started_epoch)) s"
else
  n8n_healthy=""
  start_to_healthy="not seen: n8n was already running, started $((up_began - started_epoch)) s before this up"
fi
echo "the pull took $pull_seconds s; n8n's container started $n8n_started; from its start to healthy: $start_to_healthy"

echo "--- the timing workflows, loaded through provisioning"
t=$(now)
# The load mints n8n's API key before it creates anything, so a load that
# fails later has still made a secret: the masks first, then its exit.
load_code=0
host_bun "$KIT" --load --env-file "$ENV_FILE" || load_code=$?
load_seconds=$(($(now) - t))
mask_n8n_secrets
[ "$load_code" -eq 0 ] || exit "$load_code"

# The hop, the seed and the caller run the stack's own server image, which has
# the pinned Bun, with the kit's one file mounted: nothing more is pulled, and
# --no-install keeps Bun from fetching anything. Each is on `egress` alone,
# where n8n and the REST core are, so no call leaves the compose network. The
# image's own health check is the server's and is left off: it would run a
# probe inside the two containers the timing passes through.
config=$(compose config --format json)
image=$(jq -r '.services.api.image // empty' <<<"$config")
network=$(jq -r '.networks.egress.name // empty' <<<"$config")
if [ -z "$image" ] || [ -z "$network" ]; then echo "compose's config names no image for api or no egress network (image \"$image\", network \"$network\")" >&2; exit 1; fi
on_egress() { docker run --pull never --no-healthcheck --network "$network" --entrypoint bun -v "$KIT:/n8n-round-trip.ts:ro" "$@"; }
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

t=$(now)
if [ "$SEED" -gt 0 ]; then on_egress --rm -e ROUND_TRIP_SEED_KEY "$image" --no-install /n8n-round-trip.ts --seed --thoughts "$SEED"; fi
seeded_epoch=$(now)
seed_seconds=$((seeded_epoch - t))

if [ -n "${GITHUB_ACTIONS:-}" ]; then
  run="${GITHUB_SERVER_URL:-?}/${GITHUB_REPOSITORY:-?}/actions/runs/${GITHUB_RUN_ID:-?} (attempt ${GITHUB_RUN_ATTEMPT:-?}) at ${GITHUB_SHA:-?}, started by ${GITHUB_EVENT_NAME:-?} on ${GITHUB_REF_NAME:-?}"
else
  run="a rehearsal off a runner, against the compose project $ROUND_TRIP_PROJECT"
fi
cpu_model=$(awk -F': *' '/^model name/ { print $2; exit }' /proc/cpuinfo 2> /dev/null || true)
{
  echo "run: $run"
  echo "runner: $(getconf _NPROCESSORS_ONLN 2> /dev/null || echo "?") CPUs (${cpu_model:-model not read}), $(awk '/^MemTotal:/ { printf "%.1f GiB", $2 / 1048576 }' /proc/meminfo 2> /dev/null || echo "memory not read"), $(uname -sr); image ${ImageOS:-not a hosted runner} ${ImageVersion:-}"
  echo "engine: $(docker version --format '{{.Server.Version}}' 2> /dev/null || echo "not read"), compose $(docker compose version --short 2> /dev/null || echo "not read")"
  echo "n8n image: $(docker inspect -f '{{.Config.Image}}' "$n8n_container")"
  echo "n8n's image pull, a second or two when the image is already held: $pull_seconds s"
  echo "n8n from its container's start to healthy: $start_to_healthy"
  echo "the workflows' load: $load_seconds s; the seed of $SEED thoughts: $seed_seconds s"
  echo "the wait asked for, from healthy to the timing: $SETTLE s"
} | tee "$OUT/facts.txt"

# The wait is counted in milliseconds from the moment compose's wait returned:
# counted in whole seconds it could end most of a second short of what was
# asked for.
waited_ms=$(now_ms)
left_ms=$((healthy_ms + SETTLE * 1000 - waited_ms))
if [ "$left_ms" -gt 0 ]; then
  left=$(printf '%d.%03d' "$((left_ms / 1000))" "$((left_ms % 1000))")
  echo "waiting $left s more, so the timing starts $SETTLE s after this script saw n8n healthy"
  sleep "$left"
fi
# n8n's start, read again now: its service restarts unless stopped, and a
# start during the wait would make the seconds since its start, and since
# healthy, those of a start that is gone.
restarts=$(docker inspect -f '{{.RestartCount}}' "$n8n_container")
started_now=$(docker inspect -f '{{.State.StartedAt}}' "$n8n_container")
if [ "$started_now" != "$n8n_started" ]; then
  echo "n8n started again during the wait, at $started_now: when it was healthy after that was not seen" | tee -a "$OUT/facts.txt"
  n8n_started=$started_now
  n8n_healthy=""
fi
{
  echo "n8n's restarts by its engine's count, as the timing began: $restarts"
  echo "from the seed's end to the timing: $(($(now) - seeded_epoch)) s"
} | tee -a "$OUT/facts.txt"

caller_code=0
log_code=0
kit_code=0
kit_printed=yes
# A timings file is whole when it is one JSON value that holds its list of
# turns and, for the kit's answer, what was read of n8n's log as well. An empty
# file, a part of one, or any other value is not.
whole_timings() {
  [ -s "$1" ] && host_bun -e 'const t = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); if (!Array.isArray(t?.timings) || (process.argv[2] === "with-the-log" && !t.eventLog)) process.exit(1)' "$1" "${2:-}" 2> /dev/null
}
on_egress --rm -e ROUND_TRIP_READ_KEY "$image" --no-install /n8n-round-trip.ts --time --calls "$CALLS" --rounds "$ROUNDS" --n8n-started "$n8n_started" ${n8n_healthy:+--n8n-healthy "$n8n_healthy"} --settle-asked "$SETTLE" --run "$run" > "$OUT/timings.json" || caller_code=$?
code=$caller_code
if whole_timings "$OUT/timings.json"; then
  # n8n's own time for each workflow run, from its event log (SMD-5639): every
  # file of it, the ones n8n has rotated too, through a pipe to the kit, which
  # prints each run's milliseconds, a count of the log's lines, of the lines not
  # read and of the two workflows' runs, the log's earliest and latest stamps
  # where a batch's count does not match, and nothing else of it. The log holds
  # payloads, so it is never printed and never written to a file outside n8n's
  # container. The kit prints the timings again with the workflow runs, to a
  # file of its own in the kept directory, timings.with-workflow-runs.json.
  # That file takes the caller's file's place only when it is whole. If the kit
  # left nothing, a part, or something that is no timings file, the caller's
  # timings stay as they are, the report says the log was not read, and the
  # step fails whatever status the kit gave. A step cut off here leaves the
  # caller's timings, whole, under their own name, and may leave the kit's
  # file beside them, empty or whole.
  #
  # The kit's status is the one that counts: it is non-zero when a batch of a
  # turn that was a timing was not read, whatever stopped the log reaching it.
  # docker exec's own status is said and decides nothing, since a red run whose
  # n8n is gone has no batch to read.
  with_runs="$OUT/timings.with-workflow-runs.json"
  set +e
  docker exec "$n8n_container" sh -c 'cat /home/node/.n8n/n8nEventLog*.log' | host_bun "$KIT" --workflow-runs "$OUT/timings.json" > "$with_runs"
  statuses=("${PIPESTATUS[@]}")
  set -e
  kit_code=${statuses[1]}
  log_code=$kit_code
  [ "${statuses[0]}" -eq 0 ] || echo "docker exec exited ${statuses[0]} as it read n8n's event log out of n8n's container"
  if whole_timings "$with_runs" with-the-log; then
    mv "$with_runs" "$OUT/timings.json"
  else
    kit_printed=no
    rm -f "$with_runs"
    [ "$log_code" -ne 0 ] || log_code=1
  fi
  { host_bun "$KIT" --report "$OUT/timings.json"; echo; echo '```'; cat "$OUT/facts.txt"; echo '```'; } | tee "$OUT/report.md"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$OUT/report.md" >> "$GITHUB_STEP_SUMMARY"
else
  # The caller prints its timings whole at its end, a failed call or not. With
  # no whole timings there is no log to read them against and no report.
  [ "$code" -ne 0 ] || code=1
  echo "::error title=n8n round trip::the caller left no whole timings (it exited $caller_code): there is nothing to report"
fi
[ "$caller_code" -eq 0 ] || echo "::error title=n8n round trip::the caller exited $caller_code: a call failed, or the timing did not run"
if [ "$kit_printed" = no ]; then
  echo "::error title=n8n round trip::the kit left no whole answer as it read n8n's event log (it exited $kit_code): the report has the caller's timings alone and names no batch, and the lines above the report may say what stopped the kit"
elif [ "$log_code" -eq 1 ]; then
  echo "::error title=n8n round trip::a batch's workflow runs were not read from n8n's event log: the report says which batch and why, beside the whole call's figures as the caller timed them"
elif [ "$log_code" -ne 0 ]; then
  echo "::error title=n8n round trip::the kit printed its answer and then exited $kit_code as it read n8n's event log: the report is written from that answer"
fi
[ "$code" -eq 0 ] || exit "$code"
exit "$log_code"

# shellcheck shell=bash
# lib.sh — sourced by deploy/canary.sh and deploy/tier.sh (SMD-4335): the
# runtime each runs and the project an env file names, read one way for both;
# and by deploy/canary-upgrade.sh, for its runtime. canary.sh and
# canary-upgrade.sh find a project's containers through it too (SMD-4738).
#
#   pick_runtime            RUNTIME, where the script's --runtime left it
#                           empty: docker where it is on PATH, else podman.
#                           Neither on PATH, or a --runtime that is not, is
#                           said, and exits 2.
#   read_project FILE       the project FILE names, printed; 1 where no
#                           compose reads it.
#   project_where FILE      where that project comes from, for a refusal that
#                           names it.
#   is_project_name NAME    0 where NAME is a compose project's name.
#   config_quiet FILE [PROJECT]
#                           the command that shows compose's reason for a
#                           failed read of FILE, quoted for the operator to
#                           run.
#   containers_of PROJECT SERVICE [--all] [--oneoffs]
#                           the ids of a service's containers, one a line:
#                           the running ones, or every one with --all; a
#                           `compose run` one-off only with --oneoffs
#                           (SMD-4738). Fails where the runtime does.
#   services_of PROJECT     the service of each running container of
#                           PROJECT, one-offs among them, one a line. Fails
#                           where the runtime does.
#   status_of ID            a container's state as the runtime words it
#                           (running, exited, restarting…), or nothing.
#   running ID              0 where that state is running.
#
# Past pick_runtime's two, each script keeps its own refusals and their exit
# codes. These read the script's RUNTIME, and HERE, its deploy/ directory, and
# set RUNTIME alone. project_where reads the shell's COMPOSE_PROJECT_NAME, as
# read_project's compose does: a script calls both before it unsets that.

pick_runtime() {
  if [ -z "$RUNTIME" ]; then
    if command -v docker >/dev/null 2>&1; then RUNTIME=docker
    elif command -v podman >/dev/null 2>&1; then RUNTIME=podman
    else echo "neither docker nor podman is on PATH." >&2; exit 2
    fi
  fi
  command -v "$RUNTIME" >/dev/null 2>&1 || { echo "--runtime $RUNTIME is not on PATH." >&2; exit 2; }
}

# One env file is one brain (SMD-2873), so the project is the one the file
# names: COMPOSE_PROJECT_NAME as compose reads it, the shell's winning as it
# does for the stack's own `up`, else compose.yaml's `name:`, open-brain.
# Compose renders a stub carrying that `name:`, so no setting is
# interpolated, and its `name` is the project the stack's `up` takes. The
# runtime's compose first, then either other one on PATH; the quotes compose
# puts on a name YAML would read otherwise (`"123"`) are taken off. Compose's
# stderr is dropped: its words can quote a value of the file, a password among
# them (SMD-2875, SMD-3033). Where no compose reads the file, the caller names
# the command that shows them in the operator's own terminal (config_quiet).
read_project() {
  local c out
  for c in "$RUNTIME" docker podman; do
    command -v "$c" >/dev/null 2>&1 || continue
    out="$(printf 'name: open-brain\nservices: {}\n' | "$c" compose --env-file "$1" -f - config 2>/dev/null | sed -n 's/^name: //p' | head -n 1 | tr -d "\"'")" || true
    if [ -n "$out" ]; then printf '%s\n' "$out"; return 0; fi
  done
  return 1
}

project_where() {
  if [ -n "${COMPOSE_PROJECT_NAME+set}" ]; then printf 'COMPOSE_PROJECT_NAME in the shell, which wins over %s' "$1"; else printf "COMPOSE_PROJECT_NAME in %s, or compose.yaml's open-brain" "$1"; fi
}

# A compose project's name, as compose allows one: anything else would reach a
# runtime's label filter, where a blank value matches every project's
# containers.
is_project_name() { [[ "$1" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; }

# The file and the checkout's compose.yaml, under PROJECT when one is given:
# the project the script's own compose commands run with.
config_quiet() {
  # shellcheck disable=SC2016 # the backticks quote a command for the reader
  printf '`%q compose%s --env-file %q -f %q config --quiet`' "$RUNTIME" "${2:+ -p $2}" "$1" "$HERE/compose.yaml"
}

# A project's containers, by the two labels compose puts on each. A `compose
# run` carries the same two, and compose labels it oneoff=True: a lookup of
# the service's own container leaves it out, by asking for oneoff=False,
# which compose puts on each container `up` makes. A caller that must reach a
# one-off too (a stop of every writer) says so with --oneoffs.
containers_of() {
  local project="$1" service="$2" all="" oneoffs=""
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
      --all) all=a ;;
      --oneoffs) oneoffs=1 ;;
      *) echo "containers_of: no such choice: $1" >&2; return 2 ;;
    esac
    shift
  done
  if [ -n "$oneoffs" ]; then
    "$RUNTIME" ps "-${all}q" --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$service"
  else
    "$RUNTIME" ps "-${all}q" --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$service" --filter "label=com.docker.compose.oneoff=False"
  fi
}

# The service of each running container of a project, one-offs among them: a
# `compose run` of a service does what its service does.
services_of() {
  "$RUNTIME" ps --filter "label=com.docker.compose.project=$1" --format '{{.Label "com.docker.compose.service"}}'
}

# docker calls a container between two restarts Running too, so its status is
# asked, not .State.Running.
status_of() { [ -z "$1" ] || "$RUNTIME" inspect --format '{{.State.Status}}' "$1" 2>/dev/null || true; }
running() { [ "$(status_of "$1")" = running ]; }

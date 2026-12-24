# shellcheck shell=bash
# forwarding.sh — sourced by a stack's launcher (deploy/canary.sh):
# scripts/podman-forwarding.ts run around its `up` (SMD-2929, netavark#1497).
#
# On a podman machine a network that takes a bridge name with a leaked
# no-forwarding file comes up forwarding nothing, and `up -d` exits 0
# (deploy/README.md, "A fresh network that forwards nothing"). So:
#
#   forwarding_before_up RUNTIME          before the launcher's first `up`
#                                         that can make a network: the
#                                         script's `before-up`.
#   forwarding_after_up RUNTIME PROJECT [IMAGE REACH [PORT]]
#                                         once the stack's containers are up:
#                                         its `after-up --project PROJECT`.
#
# RUNTIME is the launcher's own, docker or podman, as a name or a path. IMAGE,
# REACH and PORT are for the script's probe, made once its check has passed:
# on each outward network of PROJECT a throwaway container from IMAGE (the
# stack's server image) opens a connection to REACH (HOST:PORT, the host as
# the stack's servers dial it), and PORT, the stack's published port, is
# asked from this host for a byte. An empty IMAGE or REACH leaves the
# containers out, and an empty PORT the port.
#
# Both do nothing, and say nothing, where the engine RUNTIME talks to is not
# podman's, and where RUNTIME answers neither question below (an engine that
# is down, a runtime that is no program). The script reads a podman machine,
# and under another engine that machine holds none of the launcher's
# networks. The engine is podman's, and the script is run, in three cases:
#   - RUNTIME is named `podman`: it is the podman the script is handed.
#   - RUNTIME lists podman machines (`machine list`), the script's own first
#     question and no command of the docker CLI's: it is podman under another
#     name, a `docker` that is a link to it or a shim that runs it, and is
#     handed on as it is. A link names itself after its file,
#     `docker version N`, so its version tells nothing.
#   - RUNTIME's server names itself "Podman Engine": the docker CLI pointed at
#     a podman machine. The script takes the `podman` on PATH; where there is
#     none, that is said on stderr and nothing is run.
#
# forwarding_before_up returns 0 always. What the script finds is said, and
# the launcher goes on to its `up`: a file can leak the moment after, so
# after-up is what holds. forwarding_after_up returns 1 where the script
# exits 3: a network of PROJECT forwarded nothing at its check, and the check
# after its one clean did not pass (the network still does not forward, or
# that check could not be made); or its check passed and a probe failed (a
# container did not reach REACH, or PORT sent nothing back). It returns 0
# otherwise: a probe that could not be made is said and is no stop. A first
# check that was not made is said and is no stop, since the launcher's own
# wait for its stack is still to come: a machine that could not be read, a
# machine that holds no network of PROJECT (the engine is podman's and not
# that machine's), or a bun that could not run the script (bun's own
# failures exit 1).
#
# It needs bun on PATH, and runs the script beside this directory.

# CDPATH emptied for the one command: with it set, `cd` to a relative path
# prints where it went, and the path here would be two lines.
_FORWARDING_HERE="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# The podman to hand the script, printed; nothing under another engine.
# Neither question is a pipeline: a runtime that fails, or writes on past what
# is read, ends nothing under the launcher's `set -e` and pipefail.
_forwarding_podman() {
  local runtime="$1"
  case "${runtime##*/}" in
    podman) printf '%s' "$runtime"; return 0 ;;
  esac
  if "$runtime" machine list --format '{{.Name}}' </dev/null >/dev/null 2>&1; then
    printf '%s' "$runtime"
    return 0
  fi
  case "$("$runtime" version --format '{{range .Server.Components}}{{.Name}}|{{end}}' 2>/dev/null)" in
    *"Podman Engine"*) ;;
    *) return 0 ;;
  esac
  if command -v podman >/dev/null 2>&1; then
    printf podman
  else
    echo "the engine behind $runtime is podman's and no podman is on PATH: its machine's leaked forwarding files are not read (SMD-2929)." >&2
  fi
}

_forwarding_run() {
  bun --no-env-file "$_FORWARDING_HERE/../scripts/podman-forwarding.ts" "$@"
}

forwarding_before_up() {
  local podman rc=0
  podman="$(_forwarding_podman "$1")"
  [ -n "$podman" ] || return 0
  echo "the podman machine's leaked no-forwarding files, before the networks are made (scripts/podman-forwarding.ts before-up):"
  _forwarding_run before-up --podman "$podman" || rc=$?
  [ "$rc" = 0 ] || echo "(before-up: exit $rc. Going on: the check once the stack is up is what holds.)" >&2
  return 0
}

forwarding_after_up() {
  local podman rc=0 probe=()
  podman="$(_forwarding_podman "$1")"
  [ -n "$podman" ] || return 0
  [ -z "${3:-}" ] || [ -z "${4:-}" ] || probe+=(--image "$3" --reach "$4")
  [ -z "${5:-}" ] || probe+=(--port "$5")
  echo "whether $2's outward networks forward (scripts/podman-forwarding.ts after-up):"
  # Expanded so, an empty array is no word and no error: under `set -u`, bash 3.2 calls a bare "${probe[@]}" unbound.
  _forwarding_run after-up --project "$2" --podman "$podman" ${probe[@]+"${probe[@]}"} || rc=$?
  [ "$rc" != 3 ] || return 1
  [ "$rc" = 0 ] || echo "(after-up: exit $rc, so the check was not made. Going on.)" >&2
  return 0
}

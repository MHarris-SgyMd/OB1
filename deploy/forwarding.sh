# shellcheck shell=bash
# forwarding.sh — sourced by a stack's launcher (deploy/canary.sh):
# scripts/podman-forwarding.ts run around its `up` (SMD-2929, netavark#1497).
#
# On a podman machine a network that takes a bridge name with a leaked
# no-forwarding file comes up forwarding nothing, and `up -d` exits 0
# (deploy/README.md, "A fresh network that forwards nothing"). So:
#
#   forwarding_before_up RUNTIME          before the launcher's first `up` that can
#                                         make a network: the script's `before-up`.
#   forwarding_after_up RUNTIME PROJECT   once the stack's containers are up: its
#                                         `after-up --project PROJECT`.
#
# RUNTIME is the launcher's own, docker or podman, as a name or a path.
#
# Both do nothing, and say nothing, where the engine RUNTIME talks to is not
# podman's. The script reads a podman machine, and under another engine that
# machine holds none of the launcher's networks: Docker beside a podman
# machine on one host would otherwise fail every `up`, for a project the
# machine has never seen. The engine is podman's where RUNTIME is `podman`,
# or where its server names itself so (the docker CLI pointed at a podman
# machine).
#
# forwarding_before_up returns 0 always. What the script finds is said, and
# the launcher goes on to its `up`: a file can leak the moment after, so
# after-up is what holds. forwarding_after_up returns 1 where a network of
# PROJECT still forwards nothing after the script's one clean, and 0
# otherwise: a check that could not be made is said and is no stop, since the
# launcher's own wait for its stack is still to come.
#
# It needs bun on PATH. FORWARDING_SCRIPT names another script to run, for
# the suite (deploy/test-forwarding-sh.ts).

_FORWARDING_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The podman to hand the script, printed; nothing where the engine is another's.
_forwarding_podman() {
  local runtime="$1"
  case "${runtime##*/}" in
    podman) printf '%s' "$runtime"; return 0 ;;
  esac
  "$runtime" version --format '{{range .Server.Components}}{{.Name}}|{{end}}' 2>/dev/null | grep -q 'Podman Engine' || return 0
  if command -v podman >/dev/null 2>&1; then
    printf podman
  else
    echo "the engine behind $runtime is podman's and no podman is on PATH: its machine's leaked forwarding files are not read (SMD-2929)." >&2
  fi
}

_forwarding_run() {
  bun --no-env-file "${FORWARDING_SCRIPT:-$_FORWARDING_HERE/../scripts/podman-forwarding.ts}" "$@"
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
  local podman rc=0
  podman="$(_forwarding_podman "$1")"
  [ -n "$podman" ] || return 0
  echo "whether $2's outward networks forward (scripts/podman-forwarding.ts after-up):"
  _forwarding_run after-up --project "$2" --podman "$podman" || rc=$?
  [ "$rc" != 1 ] || return 1
  [ "$rc" = 0 ] || echo "(after-up: exit $rc, so the check was not made. Going on.)" >&2
  return 0
}

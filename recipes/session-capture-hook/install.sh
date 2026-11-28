#!/usr/bin/env bash
# Install or upgrade the session hook's fixed copy — session-capture.mjs and lib/, together — from a commit of the
# checkout this script sits in (SMD-4607). It installs files, never settings: the hook a harness runs is printed by
# `--print-hook` and pasted by you (README, step 4). Run `install.sh --help` for the flags.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: install.sh [--ref <commit>] [--dir <path>] [--bun <path>] [--plan | --verify]
                  [--allow-unmerged] [--no-fetch] [--no-check]

Installs session-capture.mjs and lib/ from <commit> of this checkout into <path>, replacing the copy there whole.

  --ref <commit>     what to install (default origin/main); it must be on origin/main unless --allow-unmerged
  --dir <path>       the installed copy (default ~/.local/share/open-brain/session-capture)
  --bun <path>       the runtime that checks the copy (default: bun on PATH)
  --plan             say what would happen, and change nothing
  --verify           compare the installed copy with <commit> file by file, and change nothing
  --allow-unmerged   install a commit that is not on origin/main (a branch under test)
  --no-fetch         use the refs this checkout has; don't fetch origin first
  --no-check         don't run the installed copy's --check at the end

The new copy is built beside the old, and swapped in only once its --version says the version <commit>'s
metadata.json names and its files equal <commit>'s. The old copy is kept as <path>.bak-<date>-v<its version>,
and the script prints how to put it back. The hook's command must name <path>/session-capture.mjs.

Exit: 0 done, or nothing to do; 2 refused before any change; 1 failed (the message says what changed).
EOF
}

REF=origin/main
DIR=$HOME/.local/share/open-brain/session-capture
BUN=
MODE=install
UNMERGED=0
FETCH=1
CHECK=1
while [ $# -gt 0 ]; do
  case $1 in
    --ref) [ $# -ge 2 ] || { usage >&2; exit 2; }; REF=$2; shift 2 ;;
    --dir) [ $# -ge 2 ] || { usage >&2; exit 2; }; DIR=$2; shift 2 ;;
    --bun) [ $# -ge 2 ] || { usage >&2; exit 2; }; BUN=$2; shift 2 ;;
    --plan) MODE=plan; shift ;;
    --verify) MODE=verify; shift ;;
    --allow-unmerged) UNMERGED=1; shift ;;
    --no-fetch) FETCH=0; shift ;;
    --no-check) CHECK=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install.sh: unknown argument '$1'" >&2; usage >&2; exit 2 ;;
  esac
done

refuse() { echo "install.sh: $*; nothing changed" >&2; exit 2; }
fail() { echo "install.sh: $*" >&2; exit 1; }

DIR=${DIR%/}
[ -n "$DIR" ] || refuse "--dir is empty"
# The script's directory with every link resolved, as git names the checkout's top: a checkout reached through a
# link (macOS's /var is /private/var) would otherwise leave the recipe's path unstripped.
HERE=$(cd "$(dirname "$0")" && pwd -P)
REPO=$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null) || refuse "$HERE is not in a git checkout"
REL=${HERE#"$REPO"/}
[ "$REL" != "$HERE" ] || refuse "cannot place $HERE inside its checkout $REPO"
STRIP=$(( $(printf '%s' "$REL" | tr -cd '/' | wc -c) + 1 ))

if [ -z "$BUN" ]; then BUN=$(command -v bun || true); fi
if [ -z "$BUN" ] || [ ! -x "$BUN" ]; then refuse "no bun to run the hook ('${BUN:-not on PATH}'); give one with --bun <path>"; fi

if [ "$FETCH" = 1 ]; then
  git -C "$REPO" fetch --quiet origin || refuse "git fetch origin failed (--no-fetch uses the refs you have)"
fi
SHA=$(git -C "$REPO" rev-parse --verify --quiet "$REF^{commit}") || refuse "no commit '$REF' in $REPO"
SHORT=$(git -C "$REPO" rev-parse --short "$SHA")
if [ "$UNMERGED" = 0 ]; then
  git -C "$REPO" rev-parse --verify --quiet origin/main >/dev/null || refuse "this checkout has no origin/main to check '$REF' against (--allow-unmerged skips the check)"
  git -C "$REPO" merge-base --is-ancestor "$SHA" origin/main || refuse "'$REF' ($SHORT) is not on origin/main (--allow-unmerged installs it anyway)"
fi

VERSION=$(git -C "$REPO" show "$SHA:$REL/metadata.json" 2>/dev/null | sed -n 's/^  "version": "\([^"]*\)",*$/\1/p') || VERSION=
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || refuse "$SHORT's $REL/metadata.json names no version"
FILES=$(git -C "$REPO" ls-tree -r --name-only "$SHA" -- "$REL/session-capture.mjs" "$REL/lib")
printf '%s\n' "$FILES" | grep -qx "$REL/session-capture.mjs" || refuse "$SHORT has no $REL/session-capture.mjs"
printf '%s\n' "$FILES" | grep -q "^$REL/lib/" || refuse "$SHORT has no $REL/lib/"
COUNT=$(printf '%s\n' "$FILES" | wc -l | tr -d ' ')

# Whether a directory holds exactly the commit's files, byte for byte; with `say`, each difference is printed.
same() {
  local d=$1 say=${2:-} ok=0 f n
  while IFS= read -r f; do
    if ! git -C "$REPO" show "$SHA:$f" | cmp -s - "$d/${f#"$REL"/}"; then
      ok=1; [ -z "$say" ] || echo "differs: ${f#"$REL"/}"
    fi
  done <<< "$FILES"
  n=$(find "$d" -type f | wc -l | tr -d ' ')
  if [ "$n" != "$COUNT" ]; then ok=1; [ -z "$say" ] || echo "holds $n files where $SHORT has $COUNT"; fi
  return $ok
}
versionOf() { "$BUN" "$1/session-capture.mjs" --version < /dev/null 2>/dev/null | sed -n 's/^session-capture \([0-9][0-9.]*\)$/\1/p' || true; }

if [ "$MODE" = verify ]; then
  [ -d "$DIR" ] || fail "$DIR is not there"
  if same "$DIR" say; then echo "$DIR equals $SHORT ($REF, $VERSION): $COUNT files"; exit 0; fi
  fail "$DIR differs from $SHORT ($REF, $VERSION)"
fi

CURRENT=
if [ -e "$DIR" ]; then
  [ -d "$DIR" ] || refuse "$DIR is not a directory"
  if same "$DIR"; then
    echo "$DIR already equals $SHORT ($REF, $VERSION): nothing to install"
    [ "$MODE" = install ] && [ "$CHECK" = 1 ] && exec "$BUN" "$DIR/session-capture.mjs" --check < /dev/null
    exit 0
  fi
  CURRENT=$(versionOf "$DIR")
  BACKUP="$DIR.bak-$(date +%Y-%m-%d)-v${CURRENT:-unknown}"
  if [ -e "$BACKUP" ] || [ -L "$BACKUP" ]; then refuse "$BACKUP exists already: look at it, and move it aside or delete it first"; fi
fi
NEXT="$DIR.next-$$"
[ ! -e "$NEXT" ] || refuse "$NEXT exists already"

echo "▸ from:    $REPO, $REF = $SHORT, hook $VERSION ($COUNT files: session-capture.mjs and lib/)"
echo "▸ into:    $DIR (${CURRENT:+now $CURRENT}${CURRENT:-${BACKUP:+now a copy that names no version}}${BACKUP:-a first install})"
[ -z "${BACKUP:-}" ] || echo "▸ keeping: the copy there as $BACKUP"
echo "▸ checked: by $BUN"
if [ "$MODE" = plan ]; then echo "▸ --plan: nothing changed"; exit 0; fi

trap 'rm -rf "$NEXT"' EXIT
mkdir -p "$(dirname "$DIR")" "$NEXT"
git -C "$REPO" archive "$SHA" "$REL/session-capture.mjs" "$REL/lib" | tar -x -C "$NEXT" --strip-components="$STRIP"
# The copy is compared here, before the swap: `git archive` follows .gitattributes, so an export-ignore or export-subst
# line drops or rewrites a file. The renames below move these very files, so no compare is needed after them.
same "$NEXT" say || fail "the copy built from $SHORT differs from it (an export-ignore or export-subst in .gitattributes?): nothing replaced"
GOT=$(versionOf "$NEXT")
[ "$GOT" = "$VERSION" ] || fail "the new copy says '${GOT:-no version}' where $SHORT's metadata.json says $VERSION: nothing replaced"

if [ -n "${BACKUP:-}" ]; then mv "$DIR" "$BACKUP"; fi
if ! mv "$NEXT" "$DIR"; then
  if [ -n "${BACKUP:-}" ]; then mv "$BACKUP" "$DIR" && fail "the swap failed: the old copy is back in $DIR"; fi
  fail "the swap failed: nothing installed in $DIR"
fi
trap - EXIT
echo "▸ $DIR is now hook $VERSION ($SHORT), its files equal to the commit's"
[ -z "${BACKUP:-}" ] || echo "▸ the old copy is $BACKUP; to put it back:  mv '$DIR' '$DIR.bad' && mv '$BACKUP' '$DIR'"
echo "▸ the hook's command must name $DIR/session-capture.mjs (README step 4: --print-hook prints it)"
if [ "$CHECK" = 1 ]; then
  "$BUN" "$DIR/session-capture.mjs" --check < /dev/null || fail "installed, but its --check failed: the files stay; read its output above"
fi

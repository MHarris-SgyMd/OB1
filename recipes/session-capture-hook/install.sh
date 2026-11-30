#!/usr/bin/env bash
# Install or upgrade the session hook's fixed copy — session-capture.mjs and lib/, together — from a commit of the
# checkout this script sits in (SMD-4607). It installs files, never settings: the hook a harness runs is printed by
# `--print-hook` and pasted by you (README, step 4). Run `install.sh --help` for the flags.
# Bash, and not in POSIX mode: macOS's sh is bash in POSIX mode, which rejects the process substitution below.
case "${BASH_VERSION:-}:${SHELLOPTS:-}" in
  :*|*:posix:*|*:posix) echo "install.sh: run it with bash, not sh nor bash in POSIX mode; the installed copy is untouched" >&2; exit 2 ;;
esac
set -euo pipefail
# Globbing as this script reads it, whatever the caller exported: hookShaped's globs must expand, and only to names.
set +f +k +a    # globbing on; no keyword assignments or exports taken from a caller's SHELLOPTS
shopt -u nullglob failglob dotglob nocaseglob nocasematch 2>/dev/null || true
unset CDPATH

usage() {
  cat <<'EOF'
Usage: install.sh [--ref <commit>] [--dir <path>] [--bun <path>] [--plan | --verify]
                  [--allow-unmerged] [--no-fetch] [--no-check]

Installs session-capture.mjs and lib/ from <commit> of this checkout into <path>, replacing the copy there whole.

  --ref <commit>     what to install (default origin/main); it must be on origin/main unless --allow-unmerged
  --dir <path>       the installed copy (default $XDG_DATA_HOME/open-brain/session-capture, or
                     ~/.local/share/open-brain/session-capture)
  --bun <path>       the runtime that checks the copy (default: bun on PATH, else node)
  --plan             say what would happen, and leave the installed copy alone
  --verify           compare the installed copy with <commit>, entry by entry, and leave it alone
  --allow-unmerged   install a commit that is not on origin/main (a branch under test)
  --no-fetch         use the refs this checkout has; don't fetch origin first (every mode fetches by default)
  --no-check         don't run the installed copy's --check at the end

The new copy is built beside the old, and swapped in only once its files equal <commit>'s and its --version says
the version <commit>'s metadata.json names. The old copy is kept as <path>.bak-<date>-v<its version>, and the
script prints how to put it back. <path> must be a copy of the hook (session-capture.mjs and lib/ alone; one from
before 1.11.1 has no lib/), empty, or not exist yet. The hook's command must name <path>/session-capture.mjs: print
it from there with --print-hook.

Exit: 0 done, or nothing to do, or --verify found the copy equal; 2 refused, the installed copy untouched; 1 failed,
or --verify found the copy different; 129, 130, 131 or 143 stopped by a signal. A failure, or a signal once the
copy is being built, says where each copy is.
EOF
}

REF=
DIR=
BUN=
MODE=install
UNMERGED=0
FETCH=1
CHECK=1
refuse() { echo "install.sh: $*; the installed copy is untouched" >&2; exit 2; }
fail() { echo "install.sh: $*" >&2; exit 1; }
need() { if [ -z "$2" ]; then usage >&2; refuse "$1 needs a value"; fi; }
while [ $# -gt 0 ]; do
  case $1 in
    --ref) need "$1" "${2:-}"; REF=$2; shift 2 ;;
    --dir) need "$1" "${2:-}"; DIR=$2; shift 2
      # A flag taken for the directory (`--dir --plan`) would turn a dry run into an install named after it.
      case $DIR in -*) refuse "--dir '$DIR' looks like a flag; for a directory so named, give its absolute path" ;; esac ;;
    --bun) need "$1" "${2:-}"; BUN=$2; shift 2 ;;
    --plan) MODE=plan; shift ;;
    --verify) MODE=verify; shift ;;
    --allow-unmerged) UNMERGED=1; shift ;;
    --no-fetch) FETCH=0; shift ;;
    --no-check) CHECK=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; refuse "unknown argument '$1'" ;;
  esac
done

q() { printf '%q' "$1"; }
taken() { [ -e "$1" ] || [ -L "$1" ]; }    # a name in use, a dangling link included
NL=$'\n'

# --dir: absolute, no trailing slash, no . or .. in it, never a link, never inside the checkout or around it.
if [ -z "$DIR" ]; then
  XDG=${XDG_DATA_HOME:-}
  case $XDG in /*) ;; *) XDG= ;; esac
  [ -n "$XDG" ] || [ -n "${HOME:-}" ] || refuse "HOME is unset: give --dir"
  DIR=${XDG:-$HOME/.local/share}/open-brain/session-capture
fi
# shellcheck disable=SC2088  # a literal ~ is what this refuses
case $DIR in '~'*) refuse "--dir starts with ~, which no shell expanded here: give the path itself" ;; esac
case $DIR in /*) ;; *) DIR=$PWD/$DIR ;; esac
while [ "$DIR" != / ] && [ "${DIR%/}" != "$DIR" ]; do DIR=${DIR%/}; done
case ${DIR##*/} in '') refuse "--dir must name a directory of its own, not '$DIR'" ;; esac
# No . or .. anywhere: a .. after a directory not made yet, or after a link, would be resolved only once mkdir made the
# path, past every check below.
case /$DIR/ in */./*|*/../*) refuse "--dir must name its directory plainly, with no . or .. in it: '$DIR'" ;; esac
case $DIR in *[[:cntrl:]]*) refuse "--dir has a control character in it (a line break, a carriage return)" ;; esac
if [ -L "$DIR" ]; then refuse "$DIR is a link: give the directory it points to"; fi
PARENT=${DIR%/*}
[ -n "$PARENT" ] || PARENT=/

HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel 2>/dev/null) || refuse "$HERE is not in a git checkout"
# The recipe's path in the checkout as git spells it: stripping $REPO from $HERE fails when the two are spelled apart
# (another case of the path, or macOS's /System/Volumes/Data).
REL=$(git -C "$HERE" rev-parse --show-prefix)
REL=${REL%/}
[ -n "$REL" ] || refuse "install.sh must sit in the recipe's directory, not at the checkout's top"
STRIP=$(( $(printf '%s' "$REL" | tr -cd '/' | wc -c) + 1 ))
# Every tree git keeps for this checkout: its top; its git directory and the common one a worktree shares; every
# worktree of the repository, and the one that common directory sits in; a core.worktree; and a superproject's top, for
# a submodule. --dir may lie inside none of them, nor around one.
# A directory git names, resolved; when git cannot name it the run is refused, so no tree is left out of the list.
gitdir() {
  local d
  d=$(git -C "$REPO" rev-parse "$1" 2>/dev/null) || d=
  [ -n "$d" ] || refuse "git could not name this checkout's $1"
  (cd "$REPO" && cd "$d" 2>/dev/null && pwd -P) || refuse "cannot look inside this checkout's $1 ($d)"
}
GITDIR=$(gitdir --git-dir) || exit 2
COMMON=$(gitdir --git-common-dir) || exit 2
ROOTS="$REPO
$GITDIR
$COMMON"
# Every worktree of the repository (the main one, siblings outside it, a bare repository's), and a core.worktree a
# separate git directory or a submodule's names.
WTS=$(git -C "$REPO" worktree list --porcelain 2>/dev/null) || refuse "git could not list this checkout's worktrees"
ROOTS="$ROOTS
$(printf '%s\n' "$WTS" | sed -n 's/^worktree //p')"
if [ "${COMMON##*/}" = .git ]; then ROOTS="$ROOTS
${COMMON%/*}"; fi
CW=$(git --git-dir="$COMMON" config core.worktree 2>/dev/null || true)
if [ -n "$CW" ]; then
  CWD=$(cd "$COMMON" && cd "$CW" 2>/dev/null && pwd -P) || refuse "cannot look inside this checkout's core.worktree ($CW)"
  ROOTS="$ROOTS
$CWD"
fi
SUPER=$(git -C "$REPO" rev-parse --show-superproject-working-tree 2>/dev/null) || refuse "git could not say whether this checkout is a submodule"
if [ -n "$SUPER" ]; then ROOTS="$ROOTS
$SUPER"; fi
up() { case $1 in */*) local p=${1%/*}; echo "${p:-/}" ;; *) echo / ;; esac; }    # always ends at /
# Inside or around, each judged by inode (-ef), which sees through links and the spellings a case-insensitive
# filesystem treats as one: --dir's nearest existing directory, resolved through every link, against each ancestor; and
# each root's ancestors against --dir. A component above --dir that is there but no directory (a file, a dangling link)
# would stop mkdir: it is refused here, so --plan says so too.
contained() {
  local a b r
  a=$DIR
  while [ ! -d "$a" ] && [ "$a" != / ]; do
    if [ "$a" != "$DIR" ] && taken "$a"; then refuse "$a is in the way: it is no directory"; fi
    a=$(up "$a")
  done
  b=$(cd -P "$a" 2>/dev/null && pwd -P) || refuse "cannot look inside $a, or the directory above it"
  a=$b
  while :; do
    while IFS= read -r r; do
      if [ -n "$r" ] && [ "$a" -ef "$r" ]; then refuse "$DIR is inside the checkout's tree $r"; fi
    done <<< "$ROOTS"
    [ "$a" != / ] || break; a=$(up "$a")
  done
  if [ -e "$DIR" ]; then
    while IFS= read -r r; do
      a=$r
      while [ -n "$a" ]; do
        if [ "$a" -ef "$DIR" ]; then refuse "$DIR holds the checkout's tree $r"; fi
        [ "$a" != / ] || break; a=$(up "$a")
      done
    done <<< "$ROOTS"
  fi
}
contained

# origin/main by its full name: a local branch or tag called origin/main would otherwise win.
MAIN=refs/remotes/origin/main
if [ "$FETCH" = 1 ]; then
  git -C "$REPO" fetch --quiet origin || refuse "git fetch origin failed (--no-fetch uses the refs you have)"
fi
case $REF in
  ''|origin/main) REF=origin/main; SHA=$(git -C "$REPO" rev-parse --verify --quiet "$MAIN^{commit}") || refuse "this checkout has no origin/main" ;;
  *) SHA=$(git -C "$REPO" rev-parse --verify --quiet "$REF^{commit}") || refuse "no commit '$REF' in $REPO" ;;
esac
SHORT=$(git -C "$REPO" rev-parse --short "$SHA")
# A sha given as --ref, full or abbreviated, in either case, is named once, short.
LC=$(printf '%s' "$REF" | tr 'A-F' 'a-f')
if [[ $LC =~ ^[0-9a-f]{4,40}$ ]] && [ "${SHA#"$LC"}" != "$SHA" ]; then REF=$SHORT; fi
NAME="$REF ($SHORT)"
[ "$REF" != "$SHORT" ] || NAME=$SHORT
if [ "$UNMERGED" = 0 ]; then
  git -C "$REPO" rev-parse --verify --quiet "$MAIN" >/dev/null || refuse "this checkout has no origin/main to check '$REF' against (--allow-unmerged skips the check)"
  git -C "$REPO" merge-base --is-ancestor "$SHA" "$MAIN" || refuse "$NAME is not on origin/main (--allow-unmerged installs it anyway)"
fi

VERSION=$(git -C "$REPO" show "$SHA:$REL/metadata.json" 2>/dev/null | sed -n 's/^  "version": "\([^"]*\)",*$/\1/p') || VERSION=
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || refuse "$SHORT's $REL/metadata.json names no one version"
FILES=$(git -c core.quotePath=false -C "$REPO" ls-tree -r --name-only "$SHA" -- "$REL/session-capture.mjs" "$REL/lib")
# Matched by case, never piped into grep -q: under pipefail a grep that matches early and exits can leave printf a
# SIGPIPE, read as no match (Linux, under load: a commit that has lib/ was refused).
case "$NL$FILES$NL" in *"$NL$REL/session-capture.mjs$NL"*) ;; *) refuse "$SHORT has no $REL/session-capture.mjs" ;; esac
case "$NL$FILES" in *"$NL$REL/lib/"*) ;; *) refuse "$SHORT has no $REL/lib/" ;; esac
case "$NL$FILES" in *"$NL\""*) refuse "$SHORT's $REL/lib/ has a file name git quotes (a control character, a quote or a backslash in it)" ;; esac
# Every entry a copy of the commit holds — its files and the directories they sit in — one per line, sorted.
WANT=$(printf '%s\n' "$FILES" | while IFS= read -r f; do
  f=${f#"$REL"/}; echo "$f"
  while [ "${f%/*}" != "$f" ]; do f=${f%/*}; echo "$f"; done
done | LC_ALL=C sort -u)

# Whether a directory holds exactly the commit's entries, its files byte for byte and no link; with `say`, each
# difference is printed. A .DS_Store Finder left — a plain file of that name the commit does not track — is passed
# over; one the commit tracks is compared like any file, and a link or a directory so named is an entry like any other.
same() {
  local d=$1 say=${2:-} ok=0 f p have finder
  have=$(cd "$d" && find . -mindepth 1 | sed 's#^\./##' | LC_ALL=C sort)
  finder=$(cd "$d" && find . -name .DS_Store -type f | sed 's#^\./##' | LC_ALL=C sort)
  finder=$(LC_ALL=C comm -23 <(printf '%s\n' "$finder") <(printf '%s\n' "$WANT"))
  if [ -n "$(cd "$d" && find . -name "*$NL*" | head -n 1)" ]; then ok=1; [ -z "$say" ] || echo "extra: an entry whose name holds a line break"; fi
  have=$(LC_ALL=C comm -23 <(printf '%s\n' "$have") <(printf '%s\n' "$finder") | sed '/^$/d')
  if [ "$have" != "$WANT" ]; then
    ok=1
    if [ -n "$say" ]; then
      LC_ALL=C comm -13 <(printf '%s\n' "$WANT") <(printf '%s\n' "$have") | sed '/^$/d; s/^/extra: /'
      LC_ALL=C comm -23 <(printf '%s\n' "$WANT") <(printf '%s\n' "$have") | sed '/^$/d; s/^/missing: /'
    fi
  fi
  while IFS= read -r f; do
    p=$d/${f#"$REL"/}
    if ! taken "$p"; then ok=1; continue; fi    # named as missing above
    if [ -L "$p" ] || [ ! -f "$p" ] || ! git -C "$REPO" show "$SHA:$f" | cmp -s - "$p"; then
      ok=1; [ -z "$say" ] || echo "differs: ${f#"$REL"/}"
    fi
  done <<< "$FILES"
  return $ok
}
# Whether a directory may be replaced as a copy of the hook: readable, and holding a session-capture.mjs that is a
# file, perhaps a lib/ that is a directory, and nothing else (a plain .DS_Store aside), or nothing at all. The three
# globs take every name, dotfiles included: `*`, `.[!.]*` and `..?*`.
hookShaped() {
  local d=$1 e n=0
  [ -r "$d" ] && [ -x "$d" ] || return 1
  for e in "$d"/* "$d"/.[!.]* "$d"/..?*; do
    taken "$e" || continue
    case ${e##*/} in
      session-capture.mjs) [ -f "$e" ] && [ ! -L "$e" ] || return 1 ;;
      lib) [ -d "$e" ] && [ ! -L "$e" ] || return 1 ;;
      .DS_Store) [ -f "$e" ] && [ ! -L "$e" ] || return 1; continue ;;
      *) return 1 ;;
    esac
    n=$((n + 1))
  done
  [ "$n" = 0 ] || [ -f "$d/session-capture.mjs" ]
}

if [ "$MODE" = verify ]; then
  [ -e "$DIR" ] || fail "$DIR is not there"
  [ -d "$DIR" ] || fail "$DIR is not a directory"
  if same "$DIR" say; then echo "$DIR equals the files of $NAME"; exit 0; fi
  fail "$DIR differs from the files of $NAME"
fi

# The runtime by an absolute path: a bare name looked up on PATH alone (type -P: no function, alias or builtin of the
# caller's), a relative path made absolute.
GIVEN=${BUN:-bun or node}
if [ -z "$BUN" ]; then BUN=$(type -P bun || type -P node || true)
else case $BUN in */*) ;; *) BUN=$(type -P -- "$BUN" || true) ;; esac; fi
case $BUN in ''|/*) ;; *) BUN=$PWD/${BUN#./} ;; esac
if [ -z "$BUN" ] || [ ! -f "$BUN" ] || [ ! -x "$BUN" ]; then refuse "no runtime to run the hook: '$GIVEN' is no file that runs, nor found on PATH; give one with --bun <path>"; fi
versionOf() { "$BUN" "$1/session-capture.mjs" --version < /dev/null 2>/dev/null | sed -n 's/^session-capture \([0-9][0-9.]*\)$/\1/p' || true; }
runCheck() { "$BUN" "$DIR/session-capture.mjs" --check < /dev/null || fail "$1, but its --check failed: the files stay; read its output above"; }

CURRENT="" BACKUP=""
if [ -e "$DIR" ]; then
  [ -d "$DIR" ] || refuse "$DIR is not a directory"
  hookShaped "$DIR" || refuse "$DIR is no copy of the hook (session-capture.mjs and lib/ alone), or cannot be read: is --dir right?"
  if same "$DIR"; then
    echo "$DIR already equals the files of $NAME: nothing to install"
    if [ "$MODE" = install ] && [ "$CHECK" = 1 ]; then runCheck "nothing to install"; fi
    exit 0
  fi
  CURRENT=$(versionOf "$DIR")
  BACKUP="$DIR.bak-$(date +%Y-%m-%d)-v${CURRENT:-unknown}"
  if taken "$BACKUP"; then refuse "$BACKUP exists already: look at it, and move it aside or delete it first"; fi
fi
NEXT="$DIR.next-$$"
LOCK="$DIR.lock"
if taken "$NEXT"; then refuse "$NEXT exists already"; fi

echo "▸ from:    $REPO, $NAME, hook $VERSION ($(printf '%s\n' "$FILES" | wc -l | tr -d ' ') files: session-capture.mjs and lib/)"
if [ -n "$BACKUP" ]; then
  echo "▸ into:    $DIR (now ${CURRENT:-a copy that names no version})"
  echo "▸ keeping: the copy there as $BACKUP"
else
  echo "▸ into:    $DIR (a first install)"
fi
echo "▸ checked: by $BUN"
if [ "$MODE" = plan ]; then echo "▸ --plan: the installed copy is untouched"; exit 0; fi

# STAGE: build (the new copy being made), swap (between the renames), failed (a swap that failed and said so), swapped.
# KEEPNEXT: a failure's message named the new copy, so it stays.
STAGE=build
KEEPNEXT=0
cleanup() {
  local rc=$?
  trap '' HUP INT QUIT TERM    # a second signal must not cut the cleanup short
  set +e                       # nor a failing command in it
  if [ "$STAGE" = build ] && [ "$rc" -gt 128 ]; then echo "install.sh: stopped: nothing replaced" >&2; fi
  if [ "$STAGE" = swap ]; then
    if [ ! -e "$DIR" ] && [ -n "$BACKUP" ] && [ -d "$BACKUP" ]; then
      if mv "$BACKUP" "$DIR"; then
        echo "install.sh: stopped during the swap: the old copy is back in $DIR" >&2
      else
        echo "install.sh: stopped during the swap: nothing is in $DIR; the old copy is $BACKUP and the new $NEXT" >&2
        rmdir "$LOCK" 2>/dev/null
        exit 1
      fi
    elif [ ! -e "$DIR" ]; then
      echo "install.sh: stopped during the swap: nothing installed in $DIR" >&2
    elif [ ! -e "$NEXT" ]; then
      echo "install.sh: stopped just after the swap: $DIR is the new copy${BACKUP:+, the old $BACKUP}; its --check did not run" >&2
    fi
  fi
  if [ "$STAGE" != swapped ] && [ "$KEEPNEXT" = 0 ]; then rm -rf "$NEXT"; fi
  rmdir "$LOCK" 2>/dev/null
  exit $rc
}
contained    # again, after the fetch, before mkdir -p makes any directory
# One run at a time: the lock is a directory, made or refused in one step; the cleanup is armed the moment it is ours.
mkdir -p "$PARENT" 2>/dev/null || refuse "cannot make $PARENT"
if ! mkdir "$LOCK" 2>/dev/null; then
  if taken "$LOCK"; then refuse "$LOCK exists: another install is running, or one stopped early (remove it once none runs)"; fi
  refuse "cannot make $LOCK in $PARENT (can it be written?)"
fi
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 131' QUIT
trap 'exit 143' TERM
contained    # again, now the lock is held: a component made a link since the last check is caught here

mkdir "$NEXT" 2>/dev/null || fail "cannot make $NEXT: nothing replaced"
git -C "$REPO" archive "$SHA" "$REL/session-capture.mjs" "$REL/lib" | tar -x -C "$NEXT" --strip-components="$STRIP" \
  || fail "unpacking $SHORT into $NEXT failed (a full disk?): nothing replaced"
# The copy is compared here, before the swap: `git archive` follows .gitattributes, so an export-ignore or export-subst
# line drops or rewrites a file. The renames below move these very files, so no compare is needed after them.
same "$NEXT" say || fail "the copy built from $SHORT differs from it (an export-ignore or export-subst in .gitattributes, or core.autocrlf?): nothing replaced"
GOT=$(versionOf "$NEXT")
[ "$GOT" = "$VERSION" ] || fail "the new copy says '${GOT:-no version}' where $SHORT's metadata.json says $VERSION: nothing replaced"

# Each rename only into a name still free: mv into an existing directory would move inside it.
contained    # and once more just before the swap; a change between here and the rename is past what a check can see
STAGE=swap
if [ -n "$BACKUP" ]; then
  if taken "$BACKUP"; then fail "$BACKUP appeared during the run: nothing replaced"; fi
  mv "$DIR" "$BACKUP" || fail "moving $DIR aside failed: nothing replaced"
  # A directory made at the backup's name between the check and the rename takes the old copy inside it: put it back.
  # <backup>/<dir's name> is that nested copy only if it is none of the old copy's own entries, compared by inode, so
  # a --dir named lib, LIB or ſession-capture.mjs (which APFS folds to session-capture.mjs) is never misread.
  N=$BACKUP/${DIR##*/}
  if [ -e "$N" ] && ! { [ "$N" -ef "$BACKUP/session-capture.mjs" ] || [ "$N" -ef "$BACKUP/lib" ] || [ "$N" -ef "$BACKUP/.DS_Store" ]; }; then
    mv "$N" "$DIR" && fail "a directory appeared at $BACKUP during the swap: the old copy is back in $DIR, nothing replaced"
    STAGE=failed KEEPNEXT=1
    fail "a directory appeared at $BACKUP during the swap: the old copy is $N, the new $NEXT"
  fi
fi
if taken "$DIR" || ! mv "$NEXT" "$DIR"; then
  # The old copy goes back only into a name still free; otherwise both copies stay where the message says.
  if [ -n "$BACKUP" ] && ! taken "$DIR" && mv "$BACKUP" "$DIR"; then
    STAGE=failed
    fail "the swap failed: the old copy is back in $DIR"
  fi
  STAGE=failed KEEPNEXT=1
  fail "the swap failed: the new copy is $NEXT${BACKUP:+, the old $BACKUP}, and $DIR is as the failure left it"
fi
if [ -e "$DIR/${NEXT##*/}" ]; then
  # A directory made at <dir> between the check and the rename took the new copy inside it.
  STAGE=failed KEEPNEXT=1
  fail "a directory appeared at $DIR during the swap and took the new copy, now $DIR/${NEXT##*/}${BACKUP:+; the old copy is $BACKUP}"
fi
STAGE=swapped

echo "▸ $DIR is now hook $VERSION ($SHORT), its files equal to the commit's"
if [ -n "$BACKUP" ]; then
  echo "▸ the old copy is $BACKUP; to put it back:  mv $(q "$DIR") $(q "$DIR.rolled-back-$(date +%Y%m%d-%H%M%S)") && mv $(q "$BACKUP") $(q "$DIR")"
fi
echo "▸ the hook's command must name $DIR/session-capture.mjs: print it with  $(q "$BUN") $(q "$DIR/session-capture.mjs") --print-hook claude-code  (or codex)"
if [ "$CHECK" = 1 ]; then runCheck "installed"; fi

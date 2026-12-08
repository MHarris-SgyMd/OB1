#!/usr/bin/env bun
/**
 * test-canary-upgrade.ts — deploy/canary-upgrade.sh against a stub runtime (SMD-4605), hermetic, in two parts.
 *
 * Part 1, a stub git too. The script under test is the real file, beside the real canary.sh, with a stub `docker`
 * (and `podman`), `git`, `sleep` and `rm` first on PATH and nothing else of the caller's environment. The first
 * three log each call. The git stub and the runtime stub's ps, inspect and exec arms answer only a call of the
 * exact shape they know, for the repository or the tree it must be asked of; any other is refused and recorded,
 * and fails every row held to `sound`, even where the script silences the stub's complaint. The rows for a usage
 * error are not held to it: all but `--help`'s hold instead that no call is made at all. (Its compose arm, which
 * the real canary.sh calls, answers any call.) The tree `git worktree add` "makes" holds a canary.sh that records
 * what it was handed and moves the stub's services to the target. So each row reads what the script did and did
 * not do without a container, a repository or a brain: the checkout the suite runs in need hold no .git. Every
 * sandbox's path holds a space.
 *
 * Part 2, real git. The same stub runtime, and a scratch repository made here with the git on PATH: merges on
 * main, tags, a renamed migration, a side branch, a hook. It holds what a stub cannot: that git's own answers (a
 * seven digit abbreviation, a stamp that is a bare tag, a rename, a plain directory inside the repository's own
 * checkout, a worktree it refuses to make, what it ignores) are what the script takes them for.
 *
 * canary.sh's own: `canary.sh names` runs for real against the stub runtime in every run that gets past the
 * argument checks but one, which puts a `names` that prints no canary in its place; and in part 1's first row the
 * arguments the script hands the tree's canary.sh are given to the real one, which must take each.
 *
 * The rows run several at once, each run of the script in a sandbox of its own. OB1_TEST_LANES sets how many;
 * OB1_TEST_TIMES=1 prints the slowest runs.
 *
 *   bun deploy/test-canary-upgrade.ts
 */

import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The stubs and the trees they make are written under the usual umask, whatever the caller's: the umask the script
// is run under is each row's setting.
process.umask(0o022);

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "canary-upgrade.sh");
const CANARY_SH = join(HERE, "canary.sh");
const REPO = dirname(HERE);

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string): void => {
  if (cond) pass++;
  else { fail++; console.error(`  ✗ ${msg}`); }
};

const OLD_SHA = "0d95092687561abaf13816bbd09026593c632ff9";
const OLD = "v2.2.0-729-g0d9509268";
const NEW_SHA = "9ba376633259eb7f6154a813a630749fb6c87c00";
const NEW = "v2.2.0-771-g9ba376633";
const TAG_SHA = "e81b6b385bf87c54b8134ce3cb2865186fd45860";
const THIRD_SHA = "cae917404aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SECRET = "never-print-this-password";
const ROOT_USER = process.getuid?.() === 0;

const root = mkdtempSync(join(tmpdir(), "ob1-test-canary-upgrade-"));
const cleanup = (): void => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } };
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { cleanup(); process.exit(130); });

/** The stub runtime: `docker`, and `podman` by a link to it; each logs under its own name. */
const RUNTIME_STUB = `#!/bin/bash
S="$STUB_DIR"; me="$(basename "$0")"
line="$me"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"; printf '%s\\n' "$line" >> "$S/calls.$me"
state() { [ ! -f "$S/$1" ] || printf '%s\\n' "$(<"$S/$1")"; }  # bash's own read: no process a state file
upped() { [ -s "$S/upped" ]; }
bad() { echo "stub runtime: unexpected call: $line" >&2; printf '%s\\n' "$line" >> "$S/unexpected"; exit 97; }
P="$(state project)"
# The service an id names, where it is the id of the service's container as it stands now: up recreates them.
svc_of() { local id="$1" g; g="$(state gen)"; case "$id" in cid-*-"$g") id="\${id#cid-}"; echo "\${id%-$g}" ;; *) return 1 ;; esac; }
gone() { echo "Error: no such container $1" >&2; exit 125; }
case "$1" in
  compose)
    cat > /dev/null
    [ "$(state names)" != fails ] || { echo "stub compose: no configuration file provided" >&2; exit 1; }
    envf=""; prev=""; for a in "$@"; do [ "$prev" = --env-file ] && envf="$a"; prev="$a"; done
    n="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$envf")"
    echo "name: \${n:-open-brain}"; exit 0 ;;
  ps)
    [ "$(state runtime)" != down ] || { echo "Cannot connect to the container runtime" >&2; exit 125; }
    [ "$2 $3 $4" = "-aq --filter label=com.docker.compose.project=$P" ] || bad
    if [ $# -eq 4 ]; then for f in "$S"/svc.*; do [ ! -e "$f" ] || echo "cid-\${f##*/svc.}-$(state gen)"; done; exit 0; fi
    [ $# -eq 8 ] && [ "$5 $7 $8" = "--filter --filter label=com.docker.compose.oneoff=False" ] || bad
    svc="\${6#label=com.docker.compose.service=}"
    [ ! -f "$S/svc.$svc" ] || { echo "cid-$svc-$(state gen)"; [ "$(state twins)" != yes ] || { echo "cid-$svc-twin"; echo "cid-$svc-third"; }; }
    exit 0 ;;
  inspect)
    [ "$2" = --format ] && [ $# -eq 4 ] || bad
    svc="$(svc_of "$4")" && [ -f "$S/svc.$svc" ] || gone "$4"
    case "$3" in
      '{{range .Config.Env}}{{println .}}{{end}}')
        # A name that ends in the stamp's comes first: a read not anchored at the line's start would take it.
        echo "PATH=/usr/bin"; echo "NOT_OB1_GIT_SHA=wrong-value"; echo "POSTGRES_PASSWORD=${SECRET}"; echo "OB1_GIT_SHA=$(state "svc.$svc")" ;;
      # A container's status, as docker and podman word it; one in a restart loop is "restarting".
      '{{.State.Status}}') case "$(state "run.$svc")" in true) echo running ;; false) echo exited ;; *) state "run.$svc" ;; esac ;;
      '{{.Config.Hostname}}') case "$(state hostname)" in none) ;; odd) echo "host $svc" ;; *) echo "host-$svc-$(state gen)" ;; esac ;;
      '{{index .Config.Labels "com.docker.compose.project.working_dir"}}') state workdirpath ;;
      *) bad ;;
    esac
    exit 0 ;;
  exec)
    if [ "$2" = -i ]; then
      [ "$3 $4" = "-e PGOPTIONS=-cdefault_transaction_read_only=on" ] || bad
      svc="$(svc_of "$5")" && [ "$svc" = postgres ] || gone "$5"
      [ "$6 $7 $8 $9 \${10} \${11} \${12} \${13} \${14}" = "psql -U postgres -d openbrain -X -tA -v ON_ERROR_STOP=1" ] || bad
      shift 14; vars=""; while [ "\${1:-}" = -v ]; do vars="$vars $2"; shift 2; done
      [ $# -eq 2 ] && [ "$1 $2" = "-f -" ] || bad
      n="$(grep -c '^SELECT' || true)"
      # psql's complaint comes on stderr.
      [ "$(state census)" != fails ] || { echo "psql:<stdin>:1: ERROR:  cannot execute INSERT in a read-only transaction" >&2; exit 3; }
      echo "census $(if upped; then echo after; else echo before; fi) the up: $n statements;\${vars:+ variables\$vars}"; exit 0
    fi
    svc="$(svc_of "$2")" && [ "$svc" = postgres ] || gone "$2"
    [ "$(state run.postgres)" = true ] || { echo "Error: container is not running" >&2; exit 125; }
    r="$(if upped; then state readsAfter; else state reads; fi)"
    case "$3" in
      printenv) [ $# -eq 4 ] && [ "$4" = POSTGRES_DB ] || bad; state dbname ;;
      pg_dump) [ $# -eq 7 ] && [ "$4 $5 $6 $7" = "-U postgres -Fc openbrain" ] || bad
        # Another session moves the canary while this one dumps it.
        [ "$(state moves)" != yes ] || echo "v2.2.0-800-gcae917404" > "$S/svc.api"
        # …or takes its api away.
        [ "$(state moves)" != gone ] || rm -f "$S/svc.api" "$S/run.api"
        case "$(state dump)" in
          fails) exit 1 ;; partial) printf 'PARTIAL'; exit 1 ;; empty) ;;
          hangs) printf 'PARTIAL'; : > "$S/hanging"; exec /bin/sleep 60 ;;
          *) echo "FAKE DUMP" ;;
        esac ;;
      psql) [ $# -eq 9 ] && [ "$4 $5 $6 $7 $8" = "-U postgres -d openbrain -tAc" ] || bad
        # The coordinator's row, asked for by the host name of its container as it stands now.
        beat="SELECT coalesce(value::jsonb #>> '{relay,broker}', 'none') FROM ob1_config WHERE key = 'heartbeat:coordinator' AND value IS JSON OBJECT AND value::jsonb ->> 'host' = 'host-coordinator-$(state gen)' AND NOT (value::jsonb ? 'ended') AND updated_at > now() - interval '3 minutes'"
        case "$9" in
          "SELECT count(*) FROM thoughts") [ "$r" != count-fails ] || { echo "psql: error: no relation" >&2; exit 2; }
            [ "$r" != count-noise ] || { echo "NOTICE: a notice"; echo 4290; exit 0; }
            if upped; then state thoughtsAfter; else echo 4290; fi ;;
          "SELECT max(name) FROM schema_migrations") [ "$r" != top-fails ] || { echo "psql: error: no relation" >&2; exit 2; }; if upped; then state top; else state topBefore; fi ;;
          "SELECT value FROM ob1_config WHERE key = 'schema_version'") [ "$r" != version-fails ] || { echo "psql: error: no relation" >&2; exit 2; }; echo 2.2.0 ;;
          "$beat") n=$(( $(state beatreads) + 1 )); echo "$n" > "$S/beatreads"
            b="$(state beat)"
            [ "$b" != hangs ] || { : > "$S/hanging"; exec /bin/sleep 60; }
            [ "$b" = absent ] || [ "$n" -lt "$(state beatAt)" ] || echo "$b" ;;
          *) bad ;;
        esac ;;
      *) bad ;;
    esac
    exit 0 ;;
  *) bad ;;
esac
`;

/** The canary.sh of a target's tree: it records what it was handed and moves the stub's services, as STUB_DIR says. */
const FAKE_UP = `#!/bin/bash
S="$STUB_DIR"
echo "canary.sh up" >> "$S/calls"
: > "$S/up-argv"; for a in "$@"; do printf '%s\\n' "$a" >> "$S/up-argv"; done
umask > "$S/up-umask"
[ -z "\${OB1_GIT_SHA+set}" ] || echo set > "$S/up-shell-stamp"
how="$(cat "$S/upfail" 2>/dev/null)"
[ "$how" != refuse2 ] || { echo "fake canary.sh: stable's Postgres is not running; nothing changed" >&2; exit 2; }
[ "$how" != exit130 ] || { echo "fake canary.sh: interrupted" >&2; exit 130; }
if [ "$how" = hangs ]; then
  # As the real one: a Ctrl-C is answered, with 130.
  /bin/sleep 60 & sp=$!
  trap 'kill $sp 2>/dev/null; echo "fake canary.sh: interrupted; the canary is stopped: re-run up" >&2; exit 130' INT
  : > "$S/hanging"; wait $sp
fi
if [ "$how" = slowok ]; then
  # A signal sent to the script alone does not reach this: it goes on, and ends well two seconds later.
  : > "$S/hanging"; /bin/sleep 2
fi
if [ "$how" = slowterm ]; then
  # A TERM is answered a second later, as an up that ends what it has in hand: the script must wait for it.
  /bin/sleep 60 & sp=$!
  trap 'kill $sp 2>/dev/null; /bin/sleep 1; echo "fake canary.sh: ended on TERM" >&2; exit 143' TERM
  : > "$S/hanging"; wait $sp
fi
here="$(cd "$(dirname "$0")" && pwd)"
new="$(cat "$S/newstamp")"
[ "$new" != describe ] || new="$(git -C "$here/.." describe --always --dirty)"
echo $(( $(cat "$S/gen") + 1 )) > "$S/gen"
behind="$(cat "$S/behind")"
for s in api mcp coordinator app; do [ "$s" = "$behind" ] || [ ! -f "$S/svc.$s" ] || { echo "$new" > "$S/svc.$s"; echo true > "$S/run.$s"; }; done
[ "$behind" != gone-coordinator ] || rm -f "$S/svc.coordinator"
[ "$behind" != stopped-mcp ] || echo false > "$S/run.mcp"
[ "$behind" != restarting-app ] || echo restarting > "$S/run.app"
[ "$behind" != stopped-postgres ] || echo false > "$S/run.postgres"
# The canary runs from this tree now.
echo "$here" > "$S/workdirpath"
echo yes > "$S/upped"
case "$how" in
  midway1) cat "$S/start" > "$S/svc.coordinator"; echo false > "$S/run.coordinator"; echo "fake canary.sh: the smoke failed; fix the cause above and re-run up" >&2; exit 1 ;;
  held1) echo "fake canary.sh: a pass is held: no OB1_WORKER_KEY" >&2; exit 1 ;;
esac
echo "fake canary.sh: up, smoke passed"
`;

/** The stub git of part 1: no repository is read or written, and each call is held to its shape and its directory. */
const GIT_STUB = `#!/bin/bash
S="$STUB_DIR"
line="git"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
state() { [ ! -f "$S/$1" ] || printf '%s\\n' "$(<"$S/$1")"; }  # bash's own read: no process a state file
bad() { echo "stub git: unexpected call: $line" >&2; printf '%s\\n' "$line" >> "$S/unexpected"; exit 97; }
# The script asks git of the repository and of the tree, whatever the caller's shell names.
for v in GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_NAMESPACE GIT_OBJECT_DIRECTORY; do [ -z "\${!v+x}" ] || bad; done
[ "$1" = -C ] || bad
dir="$2"; shift 2
T="$(state treepath)"; M="$(state mainref)"; L="$(state live)"; tree="$(state tree)"; fails="$(state gitfail)"
rev() { awk -v k="$1" '$1 == k { print $2; f = 1 } END { exit !f }' "$S/revs"; }
repo() { [ "$dir" = "$STUB_REPO" ] || bad; }
intree() { [ "$dir" = "$T" ] || bad; }
died() { echo "fatal: $1" >&2; exit 128; }
case "$1 \${2:-}" in
  "fetch --quiet") repo; [ $# -eq 3 ] && [ "$3" = "\${M%%/*}" ] || bad
    [ "$(state fetch)" != fails ] || died "'$3' does not appear to be a git repository"
    [ "$(state fetch)" != hangs ] || { : > "$S/hanging"; exec /bin/sleep 60; }
    echo yes > "$S/fetched" ;;
  "rev-parse --verify") repo; [ $# -eq 4 ] && [ "$3" = --quiet ] || bad
    name="\${4%^\\{commit\\}}"; [ "$name" != "$4" ] || bad
    # main's ref is main as fetched: asked before the fetch it answers a commit no later call knows.
    if [ "$name" = "$M" ] && [ ! -s "$S/fetched" ]; then echo 5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e; exit 0; fi
    rev "$name" || exit 1 ;;
  "rev-parse --show-toplevel") intree; [ $# -eq 2 ] || bad
    # In a plain directory git answers for the checkout that encloses it.
    case "$tree" in notgit|dangling) died "not a git repository (or any of the parent directories): .git" ;; plain-dir) echo "$STUB_REPO" ;; *) echo "$T" ;; esac ;;
  "rev-parse --git-common-dir") [ $# -eq 2 ] || bad
    # The repository's store is a directory of the sandbox: the suite runs where the checkout holds no .git too.
    if [ "$dir" = "$STUB_REPO" ]; then echo "$S/store"; else intree; if [ "$tree" = other-clone ]; then echo "$S/elsewhere/.git"; else echo "$S/store"; fi; fi ;;
  "rev-parse HEAD") intree; [ $# -eq 2 ] || bad
    case "$tree" in stale) echo ${OLD_SHA} ;; *) echo ${NEW_SHA} ;; esac ;;
  "status --porcelain") intree; [ $# -eq 3 ] && [ "$3" = --untracked-files=all ] || bad
    [ "$tree" != statusfails ] || died "index file corrupt"
    [ "$tree" != dirty ] || echo " M deploy/compose.yaml" ;;
  "check-ignore --stdin") intree; [ $# -eq 4 ] && [ "$3 $4" = "-v -n" ] || bad
    [ "$tree" != ignorefails ] || died "index file corrupt"
    # As git: each path after the pattern that ignores it, or after "::" where none does; 1 where it ignores none.
    # The paths are asked as the tree's own, from inside it.
    ig="$(state ignored)"; any=1
    while IFS= read -r p; do
      case "$p" in ./*) ;; *) bad ;; esac
      echo "$p" >> "$S/asked-ignore"
      if [ -n "$ig" ] && [ "$p" != "\${p#*"$ig"}" ]; then printf '.gitignore:1:%s\\t%s\\n' "$ig" "$p"; any=0; else printf '::\\t%s\\n' "$p"; fi
    done
    exit "$any" ;;
  "merge-base --is-ancestor") repo; [ $# -eq 4 ] || bad
    if [ "$4" = "$M" ]; then [ "$3" = ${NEW_SHA} ] || bad; [ "$(state onmain)" = yes ]
    elif [ "$3 $4" = "$L ${NEW_SHA}" ]; then [ "$(state ancestor)" = yes ]
    # A service that runs another commit than the api: the target contains the older one, and not the newer.
    else [ "$4" = ${NEW_SHA} ] || bad; case "$3" in ${OLD_SHA}|${TAG_SHA}) exit 0 ;; ${THIRD_SHA}) exit 1 ;; *) bad ;; esac; fi ;;
  "log --first-parent") repo; [ "$*" = "log --first-parent --oneline --no-decorate $L..${NEW_SHA}" ] || bad
    [ "$fails" != log ] || died "bad revision '$L..${NEW_SHA}'"
    n="$(state merges)"; [ "$L" != ${NEW_SHA} ] || n=0; [ "$n" = 0 ] || seq 1 "$n" | awk '{ printf "%07x Merge pull request %d\\n", $1, $1 }' ;;
  "diff --no-renames") repo; [ "$*" = "diff --no-renames --name-only --diff-filter=A $L ${NEW_SHA} -- db/migrations" ] || bad
    [ "$fails" != diff-names ] || died "bad object $L"
    [ "$(state added)" = none ] || echo "db/migrations/155_last.sql" ;;
  "diff --shortstat") repo; [ "$*" = "diff --shortstat $L ${NEW_SHA} -- deploy" ] || bad
    [ "$fails" != diff-stat ] || died "bad object $L"
    [ "$(state deploystat)" = none ] || echo " 2 files changed, 10 insertions(+), 1 deletion(-)" ;;
  "ls-tree --name-only") repo; [ "$*" = "ls-tree --name-only ${NEW_SHA} db/migrations/" ] || bad
    [ "$fails" != ls-tree ] || died "not a tree object"
    [ "$(state migrations)" = none ] || { echo "db/migrations/154_stale_parts.sql"; echo "db/migrations/155_last.sql"; echo "db/migrations/README.md"; } ;;
  "worktree add") repo; [ $# -eq 5 ] && [ "$3 $4 $5" = "--detach $T ${NEW_SHA}" ] || bad
    [ "$(state add)" != fails ] || died "'$T' is a missing but already registered worktree;"
    mkdir -p "$T/db/migrations" "$T/deploy"; echo "// fake" > "$T/db/migrate.ts"
    cp "$S/fake-up.sh" "$T/deploy/canary.sh"
    [ "$(state add)" != closed ] || chmod 700 "$T/deploy"
    # The tree is made, and git is still at it.
    [ "$(state add)" != hangs ] || { : > "$S/hanging"; exec /bin/sleep 60; }
    echo "Preparing worktree (detached HEAD 9ba3766)" >&2; echo "HEAD is now at 9ba3766 Merge"
    # git exits non-zero after the checkout where a post-checkout hook fails: the tree is made, and registered.
    [ "$(state add)" != hook ] || exit 1 ;;
  *) bad ;;
esac
`;

/** What a scenario sets before the script runs: the stubs' state, a file a setting. */
type Settings = {
  start?: string;            // the stamp api, mcp, coordinator and app carry at the start
  live?: string;             // the commit that stamp names (the stub git's side of it)
  stamps?: Partial<Record<"api" | "mcp" | "coordinator" | "app", string>>; // a service's own stamp at the start
  stopped?: string[];        // services not running at the start
  absent?: string[];         // services with no container at the start
  project?: string;          // COMPOSE_PROJECT_NAME in stable's env file
  canary?: string;           // the canary's project, where it is not that name's
  behind?: string;           // a service canary.sh's up leaves at its old stamp, or "gone-coordinator", "stopped-mcp", "restarting-app", "stopped-postgres"
  upfail?: "" | "refuse2" | "midway1" | "held1" | "exit130" | "hangs" | "slowterm" | "slowok";
  newstamp?: string;         // the stamp canary.sh's up leaves
  tree?: "absent" | "present" | "unreadable" | "closed-dir" | "dir-751" | "ignored-private" | "ignorefails" | "dirty" | "stale" | "notgit" | "dangling" | "plain-dir" | "other-clone" | "statusfails"; // the target's tree before the run
  add?: "ok" | "fails" | "closed" | "hook" | "hangs"; // git worktree add: closed makes a tree with a directory others cannot enter, hook makes it and fails, hangs makes it and stays
  gitfail?: "" | "log" | "diff-names" | "diff-stat" | "ls-tree";
  fetch?: "ok" | "fails" | "hangs";
  ancestor?: "yes" | "no";   // whether the target contains the canary's commit
  onmain?: "yes" | "no";     // whether the target is on main
  merges?: string;           // how many commits main's first-parent line holds between the two
  added?: "one" | "none";    // migrations added between the two
  deploystat?: "some" | "none";
  migrations?: "some" | "none"; // the target's db/migrations
  names?: "ok" | "fails";    // compose's answer to canary.sh names
  runtime?: "up" | "down";
  twins?: "no" | "yes";      // three containers a service
  api?: "there" | "gone";
  postgres?: "there" | "gone";
  dbname?: string;
  reads?: "ok" | "count-fails" | "count-noise" | "top-fails" | "version-fails";
  readsAfter?: "ok" | "count-fails" | "top-fails";
  census?: "ok" | "fails";
  dump?: "ok" | "empty" | "fails" | "partial" | "hangs";
  moves?: "no" | "yes" | "gone"; // another session moves the canary during the dump, or takes its api away
  topBefore?: string;        // the ledger's highest migration before the up
  top?: string;              // …and after it
  thoughtsAfter?: string;
  beat?: "none" | "up" | "down" | "absent" | "hangs"; // the coordinator's row: its relay's word, or no row of this container's, or a read that stays
  beatAt?: string;           // the read at which the row says so
  hostname?: "ok" | "none" | "odd"; // the host name the coordinator's container gives: none, or one no row could be asked by
  workdir?: "set" | "unset" | "orphan"; // whether the api names the tree it runs from (orphan: one whose directory's parent is gone)
  mainref?: string;          // the branch the stub git takes for main
  umask?: string;            // the caller's
  env?: Record<string, string>; // more of the caller's environment
  noHome?: boolean;
};

type Run = { code: number; out: string; dir: string; trees: string; tree: string; backups: string; calls: string[]; upArgv: string[] | null; envFile: string; env: Record<string, string>; state: (f: string) => string };

/** The rows, each a task: they run several at once, each run of the script in a sandbox of its own. */
const tasks: (() => Promise<unknown>)[] = [];
// A row that throws (a file it meant to stat is not there, because the script did not make it) is a failed check,
// and the other rows and the tally still come.
const T = (task: () => Promise<unknown>): void => { tasks.push(() => task().catch((e) => ok(false, `a row threw: ${String((e as Error).message ?? e).split("\n")[0]}`))); };
// Every run of the script, awaited before the tally whether its row awaited it or not: a row called without
// `await` once passed the suite and printed its failures after the tally.
const runs: Promise<unknown>[] = [];
let started = 0, finished = 0;
/** The script, or any command, run without blocking the other rows. */
async function spawned(cmd: string[], opts: { env: Record<string, string>; cwd?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(cmd, { ...opts, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { exitCode, stdout, stderr };
}
let n = 0;

/** The stubs' state for a run, in a sandbox of its own whose path holds a space. */
function sandbox(settings: Settings): { dir: string; bin: string; trees: string; envFile: string; s: Settings & { umask: string; tree: string } } {
  const s = {
    start: OLD, behind: "none", upfail: "", newstamp: NEW, tree: "absent", add: "ok", gitfail: "", fetch: "ok", ancestor: "yes", onmain: "yes", merges: "2", added: "one",
    deploystat: "some", migrations: "some", names: "ok", runtime: "up", twins: "no", api: "there", postgres: "there", dbname: "openbrain", reads: "ok", readsAfter: "ok",
    census: "ok", dump: "ok", moves: "no", topBefore: "154_stale_parts.sql", top: "155_last.sql", thoughtsAfter: "4290", beat: "none", beatAt: "1", hostname: "ok", workdir: "set", umask: "077", ...settings,
  } as const;
  const dir = join(root, `run ${++n}`);
  const bin = join(dir, "bin"), trees = join(dir, "trees");
  for (const d of [bin, trees, join(dir, "home"), join(dir, "store"), join(dir, "elsewhere", ".git")]) mkdirSync(d, { recursive: true });
  const put = (f: string, v: string) => writeFileSync(join(dir, f), `${v}\n`);
  for (const svc of ["api", "mcp", "coordinator", "app", "postgres"] as const) {
    if ((svc === "api" && s.api === "gone") || (svc === "postgres" && s.postgres === "gone") || s.absent?.includes(svc)) continue;
    put(`svc.${svc}`, svc === "postgres" ? "none" : s.stamps?.[svc as "api"] ?? s.start);
    put(`run.${svc}`, s.stopped?.includes(svc) ? "false" : "true");
  }
  for (const k of ["start", "behind", "upfail", "newstamp", "tree", "add", "gitfail", "fetch", "ancestor", "onmain", "merges", "added", "deploystat", "migrations", "names", "runtime", "twins", "dbname", "reads", "readsAfter", "census", "dump", "moves", "topBefore", "top", "thoughtsAfter", "beat", "beatAt", "hostname"] as const) put(k, s[k]);
  put("gen", "0");
  put("project", s.canary ?? `${s.project ?? "open-brain"}-canary`);
  put("mainref", s.mainref ?? "origin/main");
  put("live", s.live ?? (s.start.includes("9ba376633") ? NEW_SHA : OLD_SHA));
  put("workdirpath", s.workdir === "set" ? join(dir, "trees", "canary-old", "deploy") : s.workdir === "orphan" ? join(dir, "gone", "canary-old", "deploy") : "");
  put("revs", [
    ["9ba376633", NEW_SHA], ["9ba3766", NEW_SHA], [NEW_SHA, NEW_SHA], ["origin/main", NEW_SHA], ["v2.3.0", NEW_SHA], ["refs/tags/v2.3.0", NEW_SHA], ["upstream/trunk", NEW_SHA],
    ["0d9509268", OLD_SHA], ["0d95", OLD_SHA], [OLD_SHA, OLD_SHA], ["refs/tags/v2.2.0", TAG_SHA], ["cae917404", THIRD_SHA],
  ].map((p) => p.join(" ")).join("\n"));
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(dir, "census.sql"), "SELECT 1;\nSELECT 2;\n");
  writeFileSync(join(dir, "fake-up.sh"), FAKE_UP, { mode: 0o755 });
  const envFile = join(dir, "stable.env");
  writeFileSync(envFile, `SERVER_PORT=8010\nPOSTGRES_PASSWORD=${SECRET}\n${s.project ? `COMPOSE_PROJECT_NAME=${s.project}\n` : ""}`, { mode: 0o600 });
  writeFileSync(join(bin, "docker"), RUNTIME_STUB, { mode: 0o755 });
  symlinkSync(join(bin, "docker"), join(bin, "podman"));
  writeFileSync(join(bin, "sleep"), `#!/bin/bash\necho "sleep $*" >> "$STUB_DIR/calls"\nexit 0\n`, { mode: 0o755 });
  // rm, which with a file named slowrm in the sandbox says it has begun and takes a second: time for a second signal.
  writeFileSync(join(bin, "rm"), `#!/bin/bash\nif [ -e "$STUB_DIR/slowrm" ]; then : > "$STUB_DIR/in-rm"; /bin/sleep 1; fi\nexec /bin/rm "$@"\n`, { mode: 0o755 });
  return { dir, bin, trees, envFile, s: s as never };
}

/** With OB1_TEST_TIMES=1, each run's time in the script, for finding a slow row: the calls it made, and its last line. */
const times: [number, string][] = [];
function finish(r: { exitCode: number; stdout: string; stderr: string }, began: number, dir: string, trees: string, tree: string, backups: string, envFile: string, env: Record<string, string>): Run {
  const state = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim() : "");
  const calls = readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
  const upArgv = existsSync(join(dir, "up-argv")) ? readFileSync(join(dir, "up-argv"), "utf8").split("\n").filter(Boolean) : null;
  times.push([performance.now() - began, `${calls.length} calls; ${(r.stdout + r.stderr).trim().split("\n").at(-1)?.slice(0, 90)}`]);
  finished++;
  return { code: r.exitCode, out: r.stdout + r.stderr, dir, trees, tree, backups, calls, upArgv, envFile, env, state };
}

type Signal = "INT" | "TERM" | "HUP";
/**
 * How the script is run: under the caller's umask, its two streams as one. With `interrupt`, the whole process group
 * is sent that signal once a stub says it hangs (with `alone`, the script's own process and no other); with `twice`,
 * again once the script's `rm` has begun.
 */
async function script(path: string, argv: string[], opts: { env: Record<string, string>; cwd: string; umask: string; dir: string; interrupt?: Signal; twice?: boolean; alone?: boolean }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cmd = ["/bin/bash", "-c", `umask ${opts.umask}; exec /bin/bash "$0" "$@" 2>&1`, path, ...argv];
  if (!opts.interrupt) return spawned(cmd, opts);
  // A process group of its own, as a terminal gives a command, so that a Ctrl-C reaches the script and what it runs.
  const p = Bun.spawn(["/usr/bin/perl", "-e", "setpgrp(0, 0); exec @ARGV or die", ...cmd], { env: opts.env, cwd: opts.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const text = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  for (let i = 0; i < 300 && !existsSync(join(opts.dir, "hanging")); i++) await Bun.sleep(50);
  ok(existsSync(join(opts.dir, "hanging")), "the stub reached the point where it hangs, for the signal to land in");
  if (opts.twice) writeFileSync(join(opts.dir, "slowrm"), "");
  // The script is the group's leader: perl and the bash before it each exec the next.
  Bun.spawnSync(["/bin/bash", "-c", `kill -${opts.interrupt} -- "${opts.alone ? "" : "-"}$0"`, String(p.pid)]);
  if (opts.twice) {
    for (let i = 0; i < 200 && !existsSync(join(opts.dir, "in-rm")); i++) await Bun.sleep(25);
    ok(existsSync(join(opts.dir, "in-rm")), "the script reached its rm of the dump, for the second signal to land in");
    Bun.spawnSync(["/bin/bash", "-c", `kill -${opts.interrupt} -- "-$0"`, String(p.pid)]);
  }
  const killer = setTimeout(() => { Bun.spawnSync(["/bin/bash", "-c", 'kill -KILL -- "-$0"', String(p.pid)]); }, 20_000);
  const exitCode = await p.exited;
  clearTimeout(killer);
  const [stdout, stderr] = await text;
  return { exitCode, stdout, stderr };
}

/**
 * One run of the real script against the stub runtime and the stub git; `args` may name @S@ for the sandbox, @ENV@
 * for the env file.
 */
function run(settings: Settings, args: string[], opts: { interrupt?: Signal; twice?: boolean; alone?: boolean; before?: (dir: string) => void } = {}): Promise<Run> {
  started++;
  const p = (async () => {
    const { dir, bin, trees, envFile, s } = sandbox(settings);
    writeFileSync(join(bin, "git"), GIT_STUB, { mode: 0o755 });
    const named = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1].replaceAll("@S@", dir) : null; };
    const tree = join(named("--trees") ?? trees, "canary-9ba3766");
    writeFileSync(join(dir, "treepath"), `${tree}\n`);
    const backups = named("--backups") ?? (s.env?.XDG_DATA_HOME ? join(s.env.XDG_DATA_HOME.replaceAll("@S@", dir), "open-brain", "backups") : join(dir, "home", ".local", "share", "open-brain", "backups"));
    const env: Record<string, string> = { PATH: `${bin}:/usr/bin:/bin`, STUB_DIR: dir, STUB_REPO: REPO, TMPDIR: dir, ...(s.noHome ? {} : { HOME: join(dir, "home") }) };
    for (const [k, v] of Object.entries(s.env ?? {})) env[k] = v.replaceAll("@S@", dir);
    if (s.tree === "dangling") symlinkSync(join(dir, "nowhere"), tree);
    else if (s.tree !== "absent") {
      // A whole tree, made as the stub makes one: a script that does not stop at it goes on to upgrade, which the
      // row's "up ran 0 times" catches.
      Bun.spawnSync([join(bin, "git"), "-C", REPO, "worktree", "add", "--detach", tree, NEW_SHA], { env: { PATH: env.PATH, STUB_DIR: dir, STUB_REPO: REPO } });
      if (s.tree === "unreadable" || s.tree === "ignorefails") chmodSync(join(tree, "db", "migrate.ts"), 0o600);
      if (s.tree === "closed-dir") chmodSync(join(tree, "deploy"), 0o700);
      if (s.tree === "dir-751") chmodSync(join(tree, "deploy"), 0o751);
      if (s.tree === "ignored-private") {
        // What git ignores is not the build's: a claim token's directory, private as it should be.
        mkdirSync(join(tree, ".work-claims"), { mode: 0o700 });
        writeFileSync(join(tree, ".work-claims", "token.json"), "{}\n", { mode: 0o600 });
        writeFileSync(join(dir, "ignored"), ".work-claims\n");
      }
      writeFileSync(join(dir, "calls"), "");
    }
    opts.before?.(dir);
    const argv = args.map((a) => a.replaceAll("@S@", dir).replaceAll("@ENV@", envFile));
    const began = performance.now();
    const r = await script(SCRIPT, argv, { env, cwd: dir, umask: s.umask, dir, interrupt: opts.interrupt, twice: opts.twice, alone: opts.alone });
    return finish(r, began, dir, trees, tree, backups, envFile, env);
  })();
  runs.push(p.catch(() => undefined));
  return p;
}
/** The same sandbox again, as an operator runs a command again: its state as the first run left it, but for `edit`. */
function again(first: Run, args: string[], edit: Record<string, string> = {}): Promise<Run> {
  started++;
  const p = (async () => {
    for (const [f, v] of Object.entries(edit)) writeFileSync(join(first.dir, f), `${v}\n`);
    writeFileSync(join(first.dir, "calls"), "");
    rmSync(join(first.dir, "up-argv"), { force: true });
    rmSync(join(first.dir, "hanging"), { force: true });
    const argv = args.map((a) => a.replaceAll("@S@", first.dir).replaceAll("@ENV@", first.envFile));
    const began = performance.now();
    const r = await script(SCRIPT, argv, { env: first.env, cwd: first.dir, umask: "077", dir: first.dir });
    return finish(r, began, first.dir, first.trees, first.tree, first.backups, first.envFile, first.env);
  })();
  runs.push(p.catch(() => undefined));
  return p;
}

const ups = (r: Run) => r.calls.filter((c) => c === "canary.sh up").length;
const dumps = (r: Run) => (existsSync(r.backups) ? readdirSync(r.backups) : []);
const made = (r: Run) => r.calls.filter((c) => c.includes(" worktree add ")).length;
const at = (r: Run, re: RegExp) => r.calls.findIndex((c) => re.test(c));
/** Each call is there, and in this order. */
const inOrder = (r: Run, ...res: RegExp[]) => res.every((re) => at(r, re) >= 0) && res.every((re, i) => i === 0 || at(r, res[i - 1]) < at(r, re));
const BASE = ["--env-file", "@ENV@"];
const DONE = "done: open-brain-canary runs 9ba376633";
const UNCHANGED = "This run changed nothing of the canary's.";
const RERUN = "this command again with --redo and 9ba376633 as TARGET runs canary.sh up from the target's tree again, making the tree where it is not there; it needs the canary's api container still there and its Postgres up. Without them, the way is that tree's own `canary.sh up --no-refresh`, with the same --env-file, under umask 022.";

/** What every run must hold, whatever it was for: no call a stub did not know, no shell error, no secret, no open dump. */
function sound(name: string, r: Run): void {
  const stray = r.state("unexpected") || (/unbound variable|command not found|syntax error|bad substitution|integer expression expected/.exec(r.out)?.[0] ?? "");
  const open = dumps(r).filter((f) => (statSync(join(r.backups, f)).mode & 0o077) !== 0);
  ok(!stray, `${name}: no call a stub did not expect and no shell error (${stray.split("\n")[0]})`);
  ok(![SECRET, "NOT_OB1_GIT_SHA", "wrong-value"].some((v) => r.out.includes(v)), `${name}: of a container's environment and the env file, nothing is printed but the commit stamp`);
  ok(open.length === 0, `${name}: every dump is 0600 (${open.join(", ")})`);
}

type Want = { code: number; says: string | RegExp; ups: number; dumps?: number; made?: number };
function held(name: string, r: Run, want: Want): Run {
  sound(name, r);
  const said = typeof want.says === "string" ? r.out.includes(want.says) : want.says.test(r.out);
  ok(r.code === want.code && said && ups(r) === want.ups, `${name}: exit ${want.code}, says ${want.says}, canary.sh up ${want.ups} time(s) (exit ${r.code}, up ran ${ups(r)}; output:\n${r.out.trim().split("\n").map((l) => `      ${l}`).join("\n")})`);
  if (want.dumps !== undefined) ok(dumps(r).length === want.dumps, `${name}: ${want.dumps} dump(s) left (${dumps(r).length})`);
  if (want.made !== undefined) ok(made(r) === want.made, `${name}: ${want.made} tree(s) made (${made(r)})`);
  return r;
}
/** A row: the exit, a sentence of the output, and how often canary.sh's up ran. */
const row = async (name: string, settings: Settings, args: string[], want: Want): Promise<Run> => held(name, await run(settings, [...BASE, ...args]), want);
/** What a refusal of steps 1 to 3 holds, beside its sentence: exit 2, the words "nothing was changed", and nothing made. */
function unchanged(name: string, r: Run, treeWas: boolean): void {
  ok(r.code === 2 && r.out.includes("; nothing was changed.") && !r.out.includes(UNCHANGED) && !r.out.includes("Left:"), `${name}: exit 2, and it says nothing was changed`);
  ok(!existsSync(r.backups) && (treeWas || !existsSync(r.tree)) && ups(r) === 0, `${name}: and nothing was: no tree, no directory for the dump, no up`);
}
async function refused(name: string, settings: Settings, args: string[], says: string | RegExp): Promise<Run> {
  const r = await row(name, settings, args, { code: 2, says, ups: 0, dumps: 0, made: 0 });
  unchanged(name, r, settings.tree !== undefined && settings.tree !== "absent");
  return r;
}
/**
 * What a stop from step 4 on, before the up, holds beside its sentence: exit 1, "This run changed nothing of the
 * canary's", and exactly what was left named.
 */
function stopped(name: string, r: Run, left: { tree: boolean; dumps: number }, treeWas: boolean): void {
  ok(r.code === 1 && r.out.includes(UNCHANGED) && !r.out.includes("nothing was changed") && ups(r) === 0, `${name}: exit 1, it says this run changed nothing of the canary's, and not that nothing was changed`);
  const wantLeft = `${left.tree ? ` the tree ${r.tree}, which this run made;` : ""}${left.dumps ? ` the dump ${join(r.backups, dumps(r)[0] ?? "?")};` : ""}`;
  const tail = wantLeft ? ` Left:${wantLeft.slice(0, -1)}.` : "";
  ok(r.out.includes(`${UNCHANGED}${tail}\n`) && existsSync(r.tree) === (left.tree || treeWas), `${name}: what it left is named, and nothing else (${tail.trim() || "nothing"})`);
}
async function halted(name: string, settings: Settings, args: string[], says: string | RegExp, left: { tree: boolean; dumps: number }): Promise<Run> {
  const r = await row(name, settings, args, { code: 1, says, ups: 0, dumps: left.dumps });
  stopped(name, r, left, settings.tree !== undefined && settings.tree !== "absent");
  return r;
}

// ════ Part 1: a stub git ══════════════════════════════════════════════════════

// ── The upgrade ──────────────────────────────────────────────────────────────
T(async () => {
  const r = await row("the upgrade", {}, ["9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1, made: 1 });
  ok(r.tree === join(r.dir, "trees", "canary-9ba3766") && existsSync(join(r.tree, "deploy", "canary.sh")), "the tree is made beside the one the canary ran from, named for the target's first seven");
  ok(existsSync(join(r.tree, "db", "migrate.ts")) && (statSync(join(r.tree, "db")).mode & 0o777) === 0o755 && (statSync(join(r.tree, "db", "migrate.ts")).mode & 0o777) === 0o644, "under the caller's umask 077 the tree is made 0755 and 0644");
  ok(r.state("up-umask") === "0022", `canary.sh's up runs under umask 022 under the caller's 077 (${r.state("up-umask")})`);
  ok((statSync(r.backups).mode & 0o777) === 0o700 && (statSync(dirname(r.backups)).mode & 0o777) === 0o700, "the dump's directory and the parent made for it are 0700");
  ok(/dump .*open-brain-canary-before-9ba3766-\d{8}T\d{6}Z\.dump \(\d+ bytes\)/.test(r.out), "the dump is named for the canary, the target and the time");
  ok(r.out.includes("▸ first-parent commits between them, 2:") && r.out.includes("migrations it adds:\n    155_last.sql") && r.out.includes("deploy/ between the two: 2 files changed"), "it says what the target brings: the commits, the migration, deploy/'s changes");
  ok(r.out.includes(`now: 4290 thoughts, highest migration 154_stale_parts.sql, schema_version 2.2.0; the dump would go to ${r.backups}`), "it says where the canary stands before, and where the dump goes");
  ok(r.out.includes("thoughts 4290 before, 4290 after; highest migration 154_stale_parts.sql before, 155_last.sql after; schema_version 2.2.0 before, 2.2.0 after"), "it says the thoughts, the ledger and schema_version before and after");
  ok(["api", "mcp", "coordinator", "app"].every((s) => r.out.includes(`▸ ${s} runs ${NEW}\n`)), "it names each of the four services at the target");
  ok(r.out.includes("the coordinator has stamped its row (it holds no relay to a slot broker)"), "it says the coordinator has stamped its row, and that it holds no relay");
  ok(r.out.includes(`the tree it ran from before, ${join(r.dir, "trees", "canary-old")}, is left where it is`), "it says the old tree is left");
  ok(!r.out.includes("its stamp ends -dirty") && !r.out.includes("did not finish") && !r.out.includes("--redo"), "no note for a build from a changed tree, an unfinished upgrade or a redo, where there is none");
  ok(inOrder(r, / fetch --quiet origin$/, /rev-parse --verify --quiet 9ba376633/, /merge-base --is-ancestor [0-9a-f]+ origin\/main$/, /psql .*count\(\*\) FROM thoughts/, / worktree add /, /pg_dump/, /^canary\.sh up$/),
    "the fetch, then the target, then main's check, then the database read, then the tree, then the dump, then the up");
  ok(at(r, / worktree add /) > r.calls.map((c, i) => (/exec cid-postgres-0 psql/.test(c) ? i : -1)).filter((i) => i >= 0)[2], "all three reads of the database come before the tree is made");
  ok(r.calls.filter((c) => /^sleep /.test(c)).length === 0, "no wait where the coordinator's row is there at the first read");
  // What the tree's canary.sh was handed, and that the real canary.sh takes it: with the env file gone, the real
  // one refuses for the file, having read every argument; with one argument it does not know, it says so.
  ok(JSON.stringify(r.upArgv) === JSON.stringify(["--env-file", r.envFile, "--runtime", "docker", "up", "--no-refresh"]), `the tree's canary.sh is handed the env file, the runtime, up and --no-refresh (${JSON.stringify(r.upArgv)})`);
  const real = (argv: string[]) => { const p = Bun.spawnSync(["/bin/bash", CANARY_SH, ...argv], { env: r.env, stdout: "pipe", stderr: "pipe" }); return { code: p.exitCode, err: p.stderr.toString() }; };
  const handed = (r.upArgv ?? []).map((a) => (a === r.envFile ? join(r.dir, "no-such.env") : a));
  const taken = real(handed), unknown = real([...handed, "--no-such-flag"]);
  ok(taken.code === 2 && /no env file at/.test(taken.err) && !/unknown argument/.test(taken.err), `the real canary.sh takes every argument the script hands it (exit ${taken.code}: ${taken.err.split("\n")[0]})`);
  ok(unknown.code === 2 && /unknown argument: --no-such-flag/.test(unknown.err), "…and names one it does not know, so that row can fail");
});
T(() => row("main as the target", {}, ["main"], { code: 0, says: DONE, ups: 1, dumps: 1 }));
T(() => row("the full commit as the target", {}, [NEW_SHA], { code: 0, says: DONE, ups: 1 }));
T(() => row("a tag as the target", {}, ["v2.3.0"], { code: 0, says: DONE, ups: 1 }));
T(async () => {
  const r = await row("under the usual umask", { umask: "022" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 });
  ok(dumps(r).length === 1 && (statSync(join(r.backups, dumps(r)[0])).mode & 0o777) === 0o600 && (statSync(r.backups).mode & 0o777) === 0o700, "…the dump is 0600 and its directory 0700 by the script's own doing");
});
T(async () => {
  const r = await row("--backups names another place", {}, ["--backups", "@S@/elsewhere/dumps", "9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 });
  ok(!existsSync(join(r.dir, "home", ".local")), "…and nothing is made under HOME");
});
T(async () => {
  const r = held("a directory for the dump that is already there", await run({}, [...BASE, "--backups", "@S@/kept dumps", "9ba376633"], { before: (dir) => mkdirSync(join(dir, "kept dumps"), { mode: 0o755 }) }), { code: 0, says: DONE, ups: 1, dumps: 1 });
  ok((statSync(r.backups).mode & 0o777) === 0o755, "…keeps the mode it had: only one this run makes is 0700");
});
T(async () => {
  const r = await row("XDG_DATA_HOME places the dump", { env: { XDG_DATA_HOME: "@S@/elsewhere/xdg" } }, ["9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 });
  ok(r.backups === join(r.dir, "elsewhere", "xdg", "open-brain", "backups") && !existsSync(join(r.dir, "home", ".local")), "…under it, and nothing under HOME");
});
T(() => row("with neither HOME nor XDG_DATA_HOME, --backups serves", { noHome: true }, ["--backups", "@S@/elsewhere/dumps", "9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 }));
T(async () => {
  const r = await row("--trees names another place", {}, ["--trees", "@S@/elsewhere", "9ba376633"], { code: 0, says: DONE, ups: 1, made: 1 });
  ok(existsSync(join(r.dir, "elsewhere", "canary-9ba3766", "deploy", "canary.sh")) && !existsSync(join(r.dir, "trees", "canary-9ba3766")), "the tree is made there, not beside the old one");
});
T(async () => {
  const r = await row("--trees serves where the api names no tree", { workdir: "unset" }, ["--trees", "@S@/elsewhere", "9ba376633"], { code: 0, says: DONE, ups: 1, made: 1 });
  ok(!r.out.includes("the tree it ran from before"), "…and no tree is called the one it ran from before");
});
T(async () => {
  // Where docker is not on PATH the runtime is podman, as canary.sh's own default. A CI runner has a docker of its
  // own in /usr/bin, which the stub's absence would uncover: this row's PATH is the sandbox's stubs and links to
  // the system's programs, every docker and podman left out.
  const r = held("podman alone on PATH", await run({ env: { PATH: "@S@/bin:@S@/tools" } }, [...BASE, "9ba376633"], { before: (dir) => {
    rmSync(join(dir, "bin", "podman")); renameSync(join(dir, "bin", "docker"), join(dir, "bin", "podman"));
    mkdirSync(join(dir, "tools"));
    for (const d of ["/usr/bin", "/bin"]) for (const f of readdirSync(d)) if (!/^(docker|podman)/.test(f) && !existsSync(join(dir, "tools", f))) symlinkSync(join(d, f), join(dir, "tools", f));
  } }), { code: 0, says: DONE, ups: 1 });
  ok(!readdirSync(join(r.dir, "tools")).some((f) => /^(docker|podman)/.test(f)) && existsSync(join(r.dir, "tools", "sed")), "no docker and no podman of the system's is on this row's PATH");
  ok(!existsSync(join(r.dir, "calls.docker")) && existsSync(join(r.dir, "calls.podman")) && r.upArgv?.[3] === "podman", "every call goes to podman, and canary.sh is handed it");
});
T(async () => {
  // The dump's name says Z: its time is UTC's whatever the caller's zone, here one fourteen hours ahead.
  const r = await row("a caller in another time zone", { env: { TZ: "Pacific/Kiritimati" } }, ["9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 });
  const m = /-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.dump$/.exec(dumps(r)[0] ?? "");
  const named = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
  ok(Math.abs(named - Date.now()) < 3_600_000, `the dump is named for the time in UTC (${dumps(r)[0]})`);
});
T(async () => {
  const r = await row("--runtime podman", {}, ["--runtime", "podman", "9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(!existsSync(join(r.dir, "calls.docker")) && existsSync(join(r.dir, "calls.podman")) && r.upArgv?.[3] === "podman", "every call goes to podman, and canary.sh is handed it");
});
T(async () => {
  const r = await row("a stable whose env file names its project", { project: "ob1b" }, ["9ba376633"], { code: 0, says: "done: ob1b-canary runs 9ba376633", ups: 1, dumps: 1 });
  ok(dumps(r)[0]?.startsWith("ob1b-canary-before-"), "the canary is the one canary.sh names for that env file, and the dump carries its name");
});
T(async () => {
  // The env file names another project: only a names that is handed --stable-project gives ob1b's canary.
  const r = await row("canary.sh's own options are handed to it", { project: "zzz", canary: "ob1b-canary" }, ["--stable-project", "ob1b", "--canary-env-file", "@S@/own.env", "9ba376633"], { code: 0, says: "done: ob1b-canary runs 9ba376633", ups: 1 });
  ok(JSON.stringify(r.upArgv) === JSON.stringify(["--env-file", r.envFile, "--runtime", "docker", "--stable-project", "ob1b", "--canary-env-file", join(r.dir, "own.env"), "up", "--no-refresh"]), `…to names and to the up (${JSON.stringify(r.upArgv)})`);
});
T(() => row("a tree already there, at the target and clean, is used", { tree: "present" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, made: 0 }));
T(() => row("a tree already there holding a private file git ignores is used", { tree: "ignored-private" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, made: 0 }));
T(() => row("three containers a service: the first is read", { twins: "yes" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => row("a canary with no GUI", { absent: ["app"] }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(async () => {
  const r = await row("the shell's OB1_GIT_SHA, GIT_DIR and GIT_WORK_TREE", { env: { OB1_GIT_SHA: "anything", GIT_DIR: "@S@/elsewhere/.git", GIT_WORK_TREE: "@S@/elsewhere" } }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  for (const v of ["GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY"]) await row(`the shell's ${v}`, { env: { [v]: "@S@/elsewhere/.git" } }, ["--plan", "9ba376633"], { code: 0, says: "a plan only", ups: 0 });
  ok(r.state("up-shell-stamp") === "", "canary.sh's up sees no stamp of the shell's, and git is asked without the shell's repository");
});
T(async () => {
  // Run by a relative path under a CDPATH that holds a deploy/ of its own: `cd deploy` must not land there.
  started++;
  const { dir, bin, trees, envFile } = sandbox({});
  writeFileSync(join(bin, "git"), GIT_STUB, { mode: 0o755 });
  writeFileSync(join(dir, "treepath"), `${join(trees, "canary-9ba3766")}\n`);
  mkdirSync(join(dir, "elsewhere", "deploy"), { recursive: true });
  const env = { PATH: `${bin}:/usr/bin:/bin`, STUB_DIR: dir, STUB_REPO: REPO, TMPDIR: dir, HOME: join(dir, "home"), CDPATH: join(dir, "elsewhere") };
  const began = performance.now();
  const p = await spawned(["/bin/bash", "-c", `export CDPATH; exec /bin/bash deploy/canary-upgrade.sh --env-file "$0" 9ba376633 2>&1`, envFile], { env, cwd: REPO });
  const r = finish(p, began, dir, trees, join(trees, "canary-9ba3766"), join(dir, "home", ".local", "share", "open-brain", "backups"), envFile, env);
  held("run as deploy/canary-upgrade.sh under a CDPATH that holds another deploy/", r, { code: 0, says: DONE, ups: 1 });
});

// ── --from ───────────────────────────────────────────────────────────────────
T(() => row("--from, the canary's commit in short", {}, ["--from", "0d9509268", "9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => row("--from, the canary's commit in four digits", {}, ["--from", "0d95", "9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => row("--from, the canary's commit in full", {}, ["--from", OLD_SHA, "9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => row("--from, the canary's whole stamp", {}, ["--from", OLD, "9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => refused("--from, another commit", {}, ["--from", "cae917404", "9ba376633"], "it moved since this command was written"));
T(() => refused("--from, the tag the stamp begins with", {}, ["--from", "v2.2.0", "9ba376633"], "open-brain-canary runs v2.2.0-729-g0d9509268, not v2.2.0: it moved"));
T(() => refused("--from, a part of the stamp that names no commit", {}, ["--from", "729", "9ba376633"], "--from: 729 is neither open-brain-canary's stamp (v2.2.0-729-g0d9509268) nor a sha or a tag"));
T(() => refused("--from, a branch", {}, ["--from", "origin/main", "9ba376633"], "--from: origin/main is neither"));
T(() => refused("--plan, with --from another commit", {}, ["--plan", "--from", "cae917404", "9ba376633"], "it moved since this command was written"));
// A build of the target from a tree with changes is not this command's work, which builds from a clean tree.
T(() => refused("--from, and a canary at the target's commit built from a tree with changes", { start: `${NEW}-dirty` }, ["--from", "0d9509268", "9ba376633"], `open-brain-canary runs ${NEW}-dirty, not 0d9509268: it moved since this command was written`));
T(() => row("--from that names such a build", { start: `${NEW}-dirty` }, ["--from", `${NEW}-dirty`, "9ba376633"], { code: 0, says: "its stamp ends -dirty", ups: 1 }));
T(() => row("a command with --from run again after it succeeded", { start: NEW, topBefore: "155_last.sql" }, ["--from", "0d9509268", "9ba376633"], { code: 0, says: `already runs ${NEW}: nothing to upgrade`, ups: 0, dumps: 0, made: 0 }));

// ── Stamps of other shapes ───────────────────────────────────────────────────
T(() => row("a bare sha as the stamp", { start: "0d9509268" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => row("a full sha as the stamp", { start: OLD_SHA }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(async () => {
  const r = await row("a target on a tag, whose stamp is the tag alone", { newstamp: "v2.3.0" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("▸ api runs v2.3.0\n"), "the after-check reads the tag as the target's commit");
});
T(() => row("a stamp of seven digits after the up, fewer than the nine the script prints", { newstamp: "v2.2.0-771-g9ba3766" }, ["9ba376633"], { code: 0, says: "▸ api runs v2.2.0-771-g9ba3766\n", ups: 1 }));
T(() => row("a stamp after the up that names another commit", { newstamp: "v2.2.0-800-gcae917404" }, ["9ba376633"], { code: 1, says: "open-brain-canary's api does not run 9ba376633 (its stamp: v2.2.0-800-gcae917404)", ups: 1 }));
T(() => refused("a stamp that names no commit", { start: "unknown" }, ["9ba376633"], "open-brain-canary's stamp, unknown, names no commit"));
// git would resolve this one; `git describe` never gives it, so a shell's OB1_GIT_SHA did, and it names no build.
T(() => refused("a stamp that is a branch's name", { start: "origin/main" }, ["9ba376633"], "open-brain-canary's stamp, origin/main, names no commit"));
T(() => refused("an api with no stamp", { stamps: { api: "" } }, ["9ba376633"], "carries no commit stamp"));
T(async () => {
  const r = await row("a canary built from a tree with changes, at the target's commit", { start: `${NEW}-dirty` }, ["9ba376633"], { code: 0, says: "its stamp ends -dirty", ups: 1 });
  ok(r.out.includes("▸ first-parent commits between them, 0:\n▸") && !r.out.includes("did not finish"), "…brings no commit, lists none, and is upgraded to the clean tree all the same");
});
// The api's own sentence: the other services' check, a line on, says "a rollback for it".
T(() => refused("a canary built from a tree with changes, and a target that does not contain it", { start: `${OLD}-dirty`, ancestor: "no" }, ["9ba376633"], "does not contain open-brain-canary's commit, 0d9509268: that would be a rollback, or"));

// ── Already there, an upgrade that did not finish, and the same command again ─
T(async () => {
  const r = await row("already upgraded", { start: NEW, topBefore: "155_last.sql" }, ["9ba376633"], { code: 0, says: `open-brain-canary already runs ${NEW}: nothing to upgrade`, ups: 0, dumps: 0, made: 0 });
  ok(["api", "mcp", "coordinator", "app"].every((s) => r.out.includes(`▸ ${s} runs ${NEW}\n`)) && r.out.includes("thoughts 4290; highest migration 155_last.sql; schema_version 2.2.0"), "the checks are made of it all the same, with nothing to compare before and after");
  ok(!existsSync(r.backups) && !existsSync(r.tree) && !r.calls.some((c) => /pg_dump| worktree /.test(c)), "and nothing is made");
});
T(async () => {
  const r = await row("already upgraded, the ledger short of the target", { start: NEW }, ["9ba376633"], { code: 1, says: "the ledger's highest migration is 154_stale_parts.sql and the target's last is 155_last.sql", ups: 0 });
  ok(r.out.includes("a check on it does not hold (above)") && r.out.includes(`Where canary.sh's up is what would mend it, ${RERUN}`), "it says a check does not hold, and names --redo with the commit and what it needs");
});
T(async () => {
  const r = await row("already upgraded, and the coordinator's row says the broker does not answer", { start: NEW, topBefore: "155_last.sql", beat: "down" }, ["9ba376633"], { code: 1, says: "the coordinator's row says the host's slot broker does not answer its relay", ups: 0 });
  ok(r.state("beatreads") === "1" && !r.calls.some((c) => /^sleep/.test(c)), "it is read once, with no wait");
});
T(() => row("--plan on a canary already there", { start: NEW, topBefore: "155_last.sql" }, ["--plan", "9ba376633"], { code: 0, says: "already runs", ups: 0, made: 0 }));
T(() => row("a canary with no GUI, already there", { start: NEW, topBefore: "155_last.sql", absent: ["app"] }, ["9ba376633"], { code: 0, says: "nothing to upgrade", ups: 0, made: 0 }));
T(async () => {
  const r = await row("--redo on a canary already there", { start: NEW, topBefore: "155_last.sql", tree: "present" }, ["--redo", "9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1, made: 0 });
  ok(r.out.includes("every service runs the target already: the tree's canary.sh up is run again (--redo)") && !r.out.includes("nothing to upgrade") && !r.out.includes("--redo adds nothing"), "it says so, and runs the tree's up again");
});
T(async () => {
  const r = await row("the api at the target, the coordinator stopped", { start: NEW, stopped: ["coordinator"] }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("not every service runs the target yet (to go: coordinator): an upgrade that did not finish is gone on with"), "it says which service is to go, and finishes the upgrade");
});
T(() => row("the api at the target, the MCP server behind", { start: NEW, stamps: { mcp: OLD } }, ["9ba376633"], { code: 0, says: "to go: mcp", ups: 1 }));
T(async () => {
  const r = await row("--redo where a service does not run the target yet", {}, ["--redo", "9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("--redo adds nothing here: not every service runs the target yet") && !r.out.includes("is run again (--redo)"), "it says --redo adds nothing, and upgrades");
});
T(() => row("the api at the target, the GUI behind", { start: NEW, stamps: { app: OLD } }, ["9ba376633"], { code: 0, says: "to go: app", ups: 1 }));
T(async () => {
  const r = held("a canary at the target whose GUI is in a restart loop", await run({ start: NEW, topBefore: "155_last.sql" }, [...BASE, "9ba376633"], { before: (dir) => writeFileSync(join(dir, "run.app"), "restarting\n") }), { code: 0, says: "to go: app", ups: 1 });
  ok(!r.out.includes("nothing to upgrade"), "it is not called already there");
});
// canary.sh recreates the api first, so no one failed up leaves a service ahead of it. A service at a newer commit
// than the target (one recreated from another tree) is not taken back all the same.
T(async () => {
  const r = await refused("a service at a newer commit than the target", { stamps: { mcp: "v2.2.0-800-gcae917404" } }, ["9ba376633"], "9ba376633 does not contain the commit open-brain-canary's mcp runs, cae917404 (its stamp: v2.2.0-800-gcae917404): that would be a rollback for it");
  ok(!r.calls.some((c) => /psql/.test(c)), "…before the database is read");
});
T(() => refused("--plan, a service at a newer commit than the target", { stamps: { app: "v2.2.0-800-gcae917404" } }, ["--plan", "9ba376633"], "open-brain-canary's app runs, cae917404"));
T(() => row("a service at an older commit than the api", { stamps: { mcp: "v2.2.0" } }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => row("a service whose stamp names no commit", { stamps: { app: "unknown" } }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(async () => {
  const r = await row("the api at the target, no coordinator at all", { start: NEW, absent: ["coordinator"] }, ["--plan", "9ba376633"], { code: 0, says: "to go: coordinator", ups: 0 });
  ok(r.out.includes("(to go: coordinator): an upgrade that did not finish\n") && !r.out.includes("is gone on with"), "a plan says the upgrade did not finish, and not that it goes on with it");
});
T(async () => {
  // canary.sh's wait for the api's health failed: the api, the MCP server and the GUI stopped at the target, the
  // coordinator stopped at the old commit.
  const r = await row("the same command again after an up that failed at its health wait", { start: NEW, stamps: { coordinator: OLD }, stopped: ["api", "mcp", "coordinator", "app"] }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("not every service runs the target yet (to go: api mcp coordinator app): an upgrade that did not finish is gone on with"), "all four are to go, and it is called an upgrade that did not finish");
});
T(() => refused("a stopped service at a newer commit than the target", { stamps: { mcp: "v2.2.0-800-gcae917404" }, stopped: ["mcp"] }, ["9ba376633"], "open-brain-canary's mcp runs, cae917404"));
// The guards of steps 2 and 3 hold under --redo as they do without it.
T(() => refused("--redo, a ledger past the target's last migration", { start: NEW, topBefore: "156_newer.sql", tree: "present" }, ["--redo", "9ba376633"], "past 9ba376633's last migration, 155_last.sql"));
T(() => refused("--redo, a tree with changes", { start: NEW, topBefore: "155_last.sql", tree: "dirty" }, ["--redo", "9ba376633"], "has changes"));
T(() => refused("--redo, a tree at another commit", { start: NEW, topBefore: "155_last.sql", tree: "stale" }, ["--redo", "9ba376633"], `is not at ${NEW_SHA}`));
T(() => refused("--redo with --from another commit", {}, ["--redo", "--from", "cae917404", "9ba376633"], "it moved since this command was written"));
T(async () => {
  const r = await row("--plan on a canary already there, the ledger short of the target", { start: NEW }, ["--plan", "9ba376633"], { code: 1, says: "the ledger's highest migration is 154_stale_parts.sql and the target's last is 155_last.sql", ups: 0, made: 0 });
  ok(r.out.includes(`Where canary.sh's up is what would mend it, without --plan, ${RERUN}`), "the checks are made of it under --plan too, and the way on is given without --plan");
});
T(async () => {
  const r = await row("a census asked for, of a canary already there", { start: NEW, topBefore: "155_last.sql" }, ["--sql", "@S@/census.sql", "9ba376633"], { code: 0, says: "nothing to upgrade", ups: 0 });
  ok(!r.calls.some((c) => / exec -i /.test(c)) && !r.out.includes("census"), "no census is run");
});
T(async () => {
  const r = await row("a first upgrade of a canary with no GUI", { absent: ["app"] }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(!r.out.includes("did not finish") && !r.out.includes("to go:"), "it is not called an upgrade that did not finish");
});
T(async () => {
  const r = await row("a stopped canary is still a canary", { stopped: ["api", "mcp", "coordinator", "app"] }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(!r.out.includes("no canary to upgrade"), "its stamp is read from the stopped containers");
});
T(async () => {
  // A command written with --from, an up that fails once the api is recreated, and the same command again.
  const first = await row("with --from, canary.sh up fails midway", { upfail: "midway1" }, ["--from", "0d9509268", "9ba376633"], { code: 1, says: "canary.sh up exited 1", ups: 1 });
  ok(first.out.includes(`▸ api runs ${NEW}\n`) && first.out.includes("open-brain-canary's coordinator does not run 9ba376633") && !first.out.includes("done:") && !first.out.includes("the tree it ran from before"), "the checks say which services moved and which did not, and no tree is called the one it ran from before");
  ok(first.out.includes(`Once the cause is mended, ${RERUN}`) && first.out.includes(`The tree is ${first.tree} and the dump is ${join(first.backups, dumps(first)[0])}`), "it names the tree and the dump, and --redo with the commit and what it needs");
  ok(first.state("beatreads") === "", "no row is asked of a coordinator that is stopped");
  const second = held("the command its message gives, the cause mended", await again(first, [...BASE, "--from", "0d9509268", "--redo", "9ba376633"], { upfail: "", live: NEW_SHA }), { code: 0, says: DONE, ups: 1, made: 0 });
  ok(second.out.includes("to go: coordinator") && !second.out.includes("it moved since"), "--from does not hold a canary whose api already runs the target: it goes on, from the tree the first run made");
  ok(!second.out.includes("the tree it ran from before"), "and the tree it now runs from is not called the one it ran from before");
});
T(async () => {
  // canary.sh's up exits 1 at its very end (a held pass): every service runs the target by then.
  const first = await row("canary.sh up exits 1 after the whole upgrade", { upfail: "held1" }, ["9ba376633"], { code: 1, says: "canary.sh up exited 1", ups: 1 });
  ok(["api", "mcp", "coordinator", "app"].every((s) => first.out.includes(`▸ ${s} runs ${NEW}\n`)) && first.out.includes("highest migration 154_stale_parts.sql before, 155_last.sql after") && !first.out.includes("done:"), "the checks still run and hold, and the exit is 1 for the up");
  const plain = held("the same command again", await again(first, [...BASE, "9ba376633"], { upfail: "", live: NEW_SHA }), { code: 0, says: "already runs", ups: 0 });
  ok(plain.out.includes("nothing to upgrade"), "without --redo there is nothing to upgrade, and canary.sh's up is not run");
  const redo = held("the same command again with --redo", await again(first, [...BASE, "--redo", "9ba376633"], { upfail: "", live: NEW_SHA }), { code: 0, says: DONE, ups: 1, made: 0 });
  ok(redo.out.includes("is run again (--redo)"), "with it the same tree's up runs again");
});
T(async () => {
  const r = await row("canary.sh up refuses", { upfail: "refuse2", beat: "down" }, ["9ba376633"], { code: 1, says: "canary.sh up exited 2: its lines above say what it left", ups: 1, dumps: 1 });
  ok(r.out.includes(`The tree is ${r.tree} and the dump is ${join(r.backups, dumps(r)[0])}`) && r.out.includes("open-brain-canary's api does not run 9ba376633") && !r.out.includes("done:"), "the exit is 1, not canary.sh's 2; the tree and the dump are named; the checks say the canary still runs the old commit");
  ok(!r.out.includes("the tree it ran from before") && r.state("beatreads") === "1", "the tree it still runs from is not called the one it ran from before, and the coordinator's row is read once");
});

// ── A plan ───────────────────────────────────────────────────────────────────
T(async () => {
  const r = await row("--plan", {}, ["--plan", "9ba376633"], { code: 0, says: "a plan only: nothing was changed", ups: 0, dumps: 0, made: 0 });
  ok(!r.calls.some((c) => /pg_dump|^sleep/.test(c)) && readdirSync(r.trees).length === 0 && !existsSync(r.backups), "a plan dumps nothing and makes nothing: no tree, no directory for the dump");
  ok(r.calls.some((c) => / fetch --quiet origin$/.test(c)) && r.calls.some((c) => /psql .*count\(\*\)/.test(c)), "a plan does fetch, and does read the canary's database");
  ok(r.out.includes("migrations it adds:") && r.out.includes(`built from ${r.tree}`) && r.out.includes("now: 4290 thoughts"), "a plan says what the target brings, where the tree would be and where the canary stands");
});
T(async () => {
  // 20,000 lines, about 700 kB, are more than a pipe holds at once on macOS or Linux: a `head` in the script's
  // pipe would close it on the writer, and under pipefail end the script there.
  const r = await row("--plan on a canary 20,000 commits behind", { merges: "20000" }, ["--plan", "9ba376633"], { code: 0, says: "a plan only: nothing was changed", ups: 0 });
  ok(r.out.includes("between them, 20000:") && (r.out.match(/Merge pull request \d+/g) ?? []).length === 40 && r.out.includes("… and 19960 more"), "the first 40 are listed and the rest counted");
});
T(async () => {
  const r = await row("--plan on a canary 40 commits behind", { merges: "40" }, ["--plan", "9ba376633"], { code: 0, says: "between them, 40:", ups: 0 });
  ok((r.out.match(/Merge pull request \d+/g) ?? []).length === 40 && !r.out.includes("… and"), "all 40 are listed, and no more are counted");
});
T(async () => {
  const r = await row("--plan where no migration is added and deploy/ is as it was", { added: "none", deploystat: "none" }, ["--plan", "9ba376633"], { code: 0, says: "no migration added between the two: the target's last is 155_last.sql", ups: 0 });
  ok(r.out.includes("deploy/ between the two: no change"), "…and says deploy/ did not change");
});
T(async () => {
  const r = await row("--plan with a census", {}, ["--plan", "--sql", "@S@/census.sql", "9ba376633"], { code: 0, says: "a plan only: nothing was changed", ups: 0 });
  ok(!r.calls.some((c) => / exec -i /.test(c)) && !r.out.includes("census"), "a plan runs no census");
});
T(() => refused("--plan, a rollback", { ancestor: "no" }, ["--plan", "9ba376633"], "that would be a rollback"));
T(() => refused("--plan, a target off main", { onmain: "no" }, ["--plan", "9ba376633"], "is not on origin/main"));
T(() => refused("--plan, a tree already there at another commit", { tree: "stale" }, ["--plan", "9ba376633"], `is not at ${NEW_SHA}`));
T(() => refused("--plan, a canary whose database cannot be read", { reads: "count-fails" }, ["--plan", "9ba376633"], "database could not be read"));

// ── Refusals of steps 1 to 3: nothing was changed ────────────────────────────
T(() => refused("a rollback", { ancestor: "no" }, ["9ba376633"], "does not contain open-brain-canary's commit, 0d9509268: that would be a rollback, or the canary runs a commit that is not main's"));
T(() => refused("a target off main", { onmain: "no" }, ["9ba376633"], "9ba376633 is not on origin/main"));
T(() => refused("a target that names no commit", {}, ["deadbeef"], "deadbeef names no commit"));
T(() => refused("no canary", { api: "gone" }, ["9ba376633"], "has no api container, running or stopped: there is no canary to upgrade"));
T(async () => {
  const r = await refused("a runtime that does not answer", { runtime: "down" }, ["9ba376633"], "docker does not answer (its reason above)");
  ok(r.out.includes("Cannot connect to the container runtime"), "the runtime's own reason is above it");
});
T(async () => {
  const r = await refused("canary.sh cannot name the canary", { names: "fails" }, ["9ba376633"], "canary.sh could not name the canary");
  ok(r.out.includes("could not read stable's project from") && r.out.includes("config --quiet` to see compose's reason") && !r.out.includes("no configuration file provided"), "canary.sh's own reason is above it, naming the command that shows compose's, and none of compose's words (SMD-3033)");
});
T(async () => {
  const r = await refused("the remote cannot be fetched", { fetch: "fails" }, ["9ba376633"], "origin could not be fetched (git's reason above)");
  ok(r.out.includes("does not appear to be a git repository"), "git's own reason is above it");
});
T(() => refused("the remote cannot be fetched, for a plan", { fetch: "fails" }, ["--plan", "9ba376633"], "origin could not be fetched"));
T(async () => {
  const r = await refused("commits git cannot list", { gitfail: "log" }, ["9ba376633"], "main's commits between the two could not be listed (git's reason above)");
  ok(r.out.includes("bad revision"), "git's own reason is above it");
});
T(() => refused("migrations git cannot list", { gitfail: "ls-tree" }, ["9ba376633"], "9ba376633's migrations could not be listed"));
T(() => refused("added migrations git cannot list", { gitfail: "diff-names" }, ["9ba376633"], "the migrations between the two could not be listed"));
T(() => refused("deploy/'s changes git cannot count", { gitfail: "diff-stat" }, ["9ba376633"], "deploy/'s changes between the two could not be counted"));
T(() => refused("a target with no migration", { migrations: "none" }, ["9ba376633"], "holds no migration under db/migrations"));
T(async () => {
  const r = await refused("a tree others cannot read", { tree: "unreadable" }, ["9ba376633"], /is not readable by others \(.*db\/migrate\.ts, for one\)/);
  ok(r.out.includes("remove it with `git worktree remove` and run this again") && !r.out.includes("chmod"), "the advice is to have it made again, not to open what is in it");
});
T(() => refused("a tree with a directory others cannot enter", { tree: "closed-dir" }, ["9ba376633"], /is not readable by others \(.*canary-9ba3766\/deploy, for one\)/));
T(() => refused("a tree with a directory others can enter and not list", { tree: "dir-751" }, ["9ba376633"], /is not readable by others \(.*canary-9ba3766\/deploy, for one\)/));
T(async () => {
  const r = await refused("a tree others cannot read, where git cannot say what it ignores", { tree: "ignorefails" }, ["9ba376633"], "is there and git cannot say what it ignores in it");
  ok(!r.out.includes("is not readable by others"), "…and it is not called unreadable on a guess");
});
T(async () => {
  const r = await row("a tree holding a private directory git ignores", { tree: "ignored-private" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, made: 0 });
  ok(r.calls.filter((c) => / check-ignore /.test(c)).length === 1 && r.state("asked-ignore") === "./.work-claims\n./.work-claims/token.json", `git is asked once, of both private paths (${JSON.stringify(r.state("asked-ignore"))})`);
});
T(async () => {
  const r = await row("a tree all of which others can read", { tree: "present" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, made: 0 });
  ok(!r.calls.some((c) => / check-ignore /.test(c)), "git is not asked what it ignores where nothing is private");
});
T(() => refused("a tree with changes", { tree: "dirty" }, ["9ba376633"], "has changes"));
T(() => refused("a tree whose state git cannot read", { tree: "statusfails" }, ["9ba376633"], "is there and git cannot read its state"));
T(() => refused("a tree at another commit", { tree: "stale" }, ["9ba376633"], `is not at ${NEW_SHA}`));
T(() => refused("something there that is no tree", { tree: "notgit" }, ["9ba376633"], "is there and is no tree of this repository's"));
T(() => refused("a dangling link where the tree would be", { tree: "dangling" }, ["9ba376633"], "is there and is no tree of this repository's"));
T(() => refused("a plain directory there, inside the repository's own checkout", { tree: "plain-dir" }, ["9ba376633"], "is there and is no tree of this repository's"));
T(() => refused("another repository's checkout there", { tree: "other-clone" }, ["9ba376633"], "is there and is no tree of this repository's"));
T(() => refused("no place for the tree", { workdir: "unset" }, ["9ba376633"], "name one with --trees"));
T(() => refused("the place beside the old tree is gone", { workdir: "orphan" }, ["9ba376633"], /no directory .*\/gone, beside the tree the canary runs from: name one with --trees/));
T(() => refused("--trees that is no directory", {}, ["--trees", "@S@/none", "9ba376633"], "--trees: no directory"));
T(() => refused("no Postgres container", { postgres: "gone" }, ["9ba376633"], "has no postgres container"));
T(() => refused("a Postgres that does not answer", { stopped: ["postgres"] }, ["9ba376633"], "Postgres does not answer"));
T(() => refused("a Postgres that names no database", { dbname: "" }, ["9ba376633"], "names no database"));
T(() => refused("a database that cannot be read", { reads: "count-fails" }, ["9ba376633"], "database could not be read"));
T(() => refused("a count that is no number", { reads: "count-noise" }, ["9ba376633"], "thoughts could not be counted (psql answered: NOTICE: a notice"));
T(() => refused("a ledger that cannot be read", { reads: "top-fails" }, ["9ba376633"], "ledger could not be read"));
// canary.sh migrates before it recreates the api: an upgrade to a newer commit that failed between the two leaves
// the api's stamp old and the ledger new, and an older target's tree would run on the newer schema.
T(async () => {
  const r = await refused("a ledger past the target's last migration", { topBefore: "156_newer.sql" }, ["9ba376633"], "open-brain-canary's ledger is at 156_newer.sql, past 9ba376633's last migration, 155_last.sql");
  ok(r.out.includes("Give that newer commit as TARGET"), "it says what to give instead");
});
T(() => refused("--plan, a ledger past the target's last migration", { topBefore: "156_newer.sql" }, ["--plan", "9ba376633"], "past 9ba376633's last migration, 155_last.sql"));
T(() => row("a ledger at the target's last migration already", { topBefore: "155_last.sql" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }));
T(() => refused("a schema_version that cannot be read", { reads: "version-fails" }, ["9ba376633"], "schema_version could not be read"));
T(async () => {
  const r = await row("--main names another branch", { mainref: "upstream/trunk" }, ["--main", "upstream/trunk", "main"], { code: 0, says: DONE, ups: 1 });
  ok(r.calls.some((c) => / fetch --quiet upstream$/.test(c)) && r.calls.some((c) => / merge-base --is-ancestor [0-9a-f]+ upstream\/trunk$/.test(c)) && !r.calls.some((c) => / fetch --quiet origin$| origin\/main(\^|$)/.test(c)), "its remote is fetched, `main` is its head, and the target is held to it: origin's is never asked for");
});
T(() => refused("--main, and a target that is not on it", { mainref: "upstream/trunk", onmain: "no" }, ["--main", "upstream/trunk", "9ba376633"], "9ba376633 is not on upstream/trunk"));
if (!ROOT_USER) {
  // Root enters any directory: these two are for a caller who is not.
  T(async () => {
    const name = "--trees that cannot be entered";
    const got = await run({}, [...BASE, "--trees", "@S@/locked", "9ba376633"], { before: (dir) => mkdirSync(join(dir, "locked"), { mode: 0o000 }) });
    chmodSync(join(got.dir, "locked"), 0o700);
    held(name, got, { code: 2, says: /--trees: .*\/locked cannot be entered; nothing was changed\./, ups: 0, dumps: 0, made: 0 });
  });
  T(async () => {
    const name = "a dump's directory that is there and cannot be entered";
    const got = await run({}, [...BASE, "--backups", "@S@/locked", "9ba376633"], { before: (dir) => mkdirSync(join(dir, "locked"), { mode: 0o000 }) });
    chmodSync(join(got.dir, "locked"), 0o700);
    held(name, got, { code: 1, says: /the dump's directory, .*\/locked, cannot be entered/, ups: 0, dumps: 0 });
    stopped(name, got, { tree: true, dumps: 0 }, false);
  });
}

// ── A usage error ────────────────────────────────────────────────────────────
T(async () => {
  const r = await run({}, ["--env-file", "@S@/none.env", "9ba376633"]);
  // canary.sh would refuse the same file a moment later: this is the script's own refusal, before it asks canary.sh.
  ok(r.code === 2 && /no env file at/.test(r.out) && !r.out.includes("could not name the canary") && r.calls.length === 0, `no env file is refused by the script itself, before anything is asked (exit ${r.code})`);
});
for (const [name, args, says] of [
  ["no target", [], /deploy\/canary-upgrade\.sh \[options\] TARGET/],
  ["two targets", ["a", "b"], /one TARGET/],
  ["an option it does not know", ["--refresh", "main"], /unknown argument: --refresh/],
  ["--plan with --redo", ["--plan", "--redo", "main"], /one or the other/],
  ["--sql-var without --sql", ["--sql-var", "a=b", "main"], /--sql-var goes with --sql/],
  ["--sql that is no file", ["--sql", "@S@/none.sql", "main"], /is not a file this can read/],
  ["--sql that is a directory", ["--sql", "@S@/elsewhere", "main"], /is not a file this can read/],
  ["an option without its value", ["--from"], /--from takes a value/],
  ["an option whose value is another option", ["--from", "--plan", "main"], /--from takes a value/],
  ["an option whose value is blank", ["--trees", " ", "main"], /--trees takes a value/],
  ["--main that is no remote's branch", ["--main", "main", "main"], /takes a remote's branch/],
  ["--runtime that is not on PATH", ["--runtime", "nerdctl", "main"], /--runtime nerdctl is not on PATH/],
] as const) {
  T(async () => {
    const r = await run({}, [...BASE, ...args]);
    ok(r.code === 2 && says.test(r.out) && r.calls.length === 0 && !r.out.includes("could not name the canary"), `${name} is a usage error of the script's own, and nothing is asked of the runtime, git or canary.sh (exit ${r.code}, ${r.calls.length} call(s))`);
  });
}
// lib.sh's runtime pick (SMD-4335): the script where lib.sh is not beside it, or does not parse, is refused before
// anything is asked. A copy of the script alone in a deploy/ of its own, with or without a broken lib.sh.
for (const [what, lib] of [["no lib.sh beside it", null], ["a lib.sh with a merge's conflict marks", `<<<<<<< HEAD\n${readFileSync(join(HERE, "lib.sh"), "utf8")}=======\n>>>>>>> theirs\n`]] as const) {
  T(async () => {
    const d = mkdtempSync(join(root, "nolib-"));
    mkdirSync(join(d, "deploy"));
    cpSync(SCRIPT, join(d, "deploy", "canary-upgrade.sh"));
    if (lib !== null) writeFileSync(join(d, "deploy", "lib.sh"), lib);
    // The test comes once the arguments are read (review pass 3), so the run is a whole one: an env file, a HOME.
    writeFileSync(join(d, "x.env"), "POSTGRES_PASSWORD=throwaway\n");
    const p = Bun.spawnSync(["/bin/bash", join(d, "deploy", "canary-upgrade.sh"), "--env-file", join(d, "x.env"), "--plan", "main"], { env: { PATH: "/usr/bin:/bin", HOME: d }, stdout: "pipe", stderr: "pipe" });
    const err = p.stderr.toString();
    ok(p.exitCode === 2 && p.stdout.toString() === "" && err.includes(`deploy/lib.sh is not beside canary-upgrade.sh (in ${join(d, "deploy")}), or this bash cannot parse it`), `the script with ${what}: exit 2, saying so (exit ${p.exitCode}: ${err.trim().split("\n").pop()})`);
    // …and --help, and a usage error, answer without it, as on main.
    const h = Bun.spawnSync(["/bin/bash", join(d, "deploy", "canary-upgrade.sh"), "--help"], { env: { PATH: "/usr/bin:/bin", HOME: d }, stdout: "pipe", stderr: "pipe" });
    const u = Bun.spawnSync(["/bin/bash", join(d, "deploy", "canary-upgrade.sh"), "a", "b"], { env: { PATH: "/usr/bin:/bin", HOME: d }, stdout: "pipe", stderr: "pipe" });
    ok(h.exitCode === 2 && h.stderr.toString().includes("Upgrade a standing canary in place") && u.exitCode === 2 && u.stderr.toString().includes("one TARGET") && !(h.stderr.toString() + u.stderr.toString()).includes("lib.sh"), `…and with ${what}, --help and a usage error answer as they do with it (exits ${h.exitCode}, ${u.exitCode})`);
  });
}
T(async () => {
  const r = await run({ noHome: true }, [...BASE, "--plan", "9ba376633"]);
  ok(r.code === 2 && r.out.includes("neither XDG_DATA_HOME nor HOME is set: name the dump's directory with --backups") && r.calls.length === 0, "with neither HOME nor XDG_DATA_HOME, and no --backups, it says so before anything is asked");
});
T(async () => {
  const r = await run({}, ["--help"]);
  ok(r.code === 2 && r.out.includes("Upgrade a standing canary in place") && !r.out.includes("set -euo"), "--help prints the header, and none of the script");
});

// ── A stop from step 4 on, before the up: this run changed nothing of the canary's ──
T(async () => {
  const r = await halted("a tree git will not make", { add: "fails" }, ["9ba376633"], "git could not make", { tree: false, dumps: 0 });
  ok(r.out.includes("already registered worktree") && r.out.includes("`git worktree prune` forgets a tree removed by hand"), "git's own reason is above it, and how to have git forget the tree");
});
T(() => halted("a tree git makes and then fails on", { add: "hook" }, ["9ba376633"], "git could not make", { tree: true, dumps: 0 }));
T(() => halted("a tree this run made that others cannot read", { add: "closed" }, ["9ba376633"], /canary-9ba3766 is not readable by others \(.*\/deploy, for one\)/, { tree: true, dumps: 0 }));
T(() => halted("a dump that fails", { dump: "fails" }, ["9ba376633"], "the dump failed or came out empty, and was removed", { tree: true, dumps: 0 }));
T(() => halted("an empty dump", { dump: "empty" }, ["9ba376633"], "the dump failed or came out empty, and was removed", { tree: true, dumps: 0 }));
T(() => halted("a dump cut short", { dump: "partial" }, ["9ba376633"], "the dump failed or came out empty, and was removed", { tree: true, dumps: 0 }));
T(() => halted("a dump's directory that cannot be made", {}, ["--backups", "/dev/null/dumps", "9ba376633"], "the dump's directory, /dev/null/dumps, could not be made", { tree: true, dumps: 0 }));
T(async () => {
  const r = await halted("a dump that fails, the tree already there", { dump: "fails", tree: "present" }, ["9ba376633"], "the dump failed", { tree: false, dumps: 0 });
  ok(existsSync(r.tree), "…the tree that was there before is still there, and is not called this run's");
});
T(() => halted("the canary's api gone while this ran", { moves: "gone" }, ["9ba376633"], "ran v2.2.0-729-g0d9509268 when this began and runs nothing now: it moved while this ran", { tree: true, dumps: 1 }));
T(() => halted("the canary moved while this ran", { moves: "yes" }, ["9ba376633"], "ran v2.2.0-729-g0d9509268 when this began and runs v2.2.0-800-gcae917404 now: it moved while this ran", { tree: true, dumps: 1 }));

// ── A Ctrl-C ─────────────────────────────────────────────────────────────────
T(async () => {
  const r = await run({ dump: "hangs" }, [...BASE, "9ba376633"], { interrupt: "INT" });
  sound("a Ctrl-C during the dump", r);
  ok(r.code === 130 && r.out.includes(`interrupted during step 5, the dump. ${UNCHANGED} Left: the tree ${r.tree}, which this run made.\n`), `a Ctrl-C during the dump: exit 130, it says where, that nothing of the canary's changed, and the tree it left (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
  ok(dumps(r).length === 0 && ups(r) === 0, "the dump half written is removed, and the up does not run");
});
T(async () => {
  const r = await run({ upfail: "hangs", beat: "down" }, [...BASE, "9ba376633"], { interrupt: "INT" });
  sound("a Ctrl-C during the up", r);
  ok(r.code === 130 && r.out.includes("interrupted during canary.sh's up: its lines above, where it wrote any, say what it left.") && r.out.includes(`The tree is ${r.tree} and the dump is ${join(r.backups, dumps(r)[0] ?? "?")}.`) && r.out.includes(`Once it is clear what was left, ${RERUN}`), `a Ctrl-C during the up: exit 130, canary.sh's lines pointed at, the tree and the dump named, --redo named (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
  ok(r.out.includes("fake canary.sh: interrupted") && r.state("beatreads") === "" && !r.calls.some((c) => /^sleep/.test(c)) && !r.out.includes("thoughts 4290 before"), "canary.sh answered it itself, and no check after is made: no minute's wait on the coordinator's row");
});
T(async () => {
  const r = await run({ dump: "hangs" }, [...BASE, "9ba376633"], { interrupt: "TERM" });
  sound("a TERM during the dump", r);
  ok(r.code === 130 && r.out.includes(`interrupted during step 5, the dump. ${UNCHANGED} Left: the tree ${r.tree}, which this run made.\n`) && dumps(r).length === 0 && ups(r) === 0, `a TERM during the dump is answered as a Ctrl-C is (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  const r = await run({ dump: "hangs" }, [...BASE, "9ba376633"], { interrupt: "HUP" });
  sound("a HUP during the dump", r);
  ok(r.code === 130 && r.out.includes("interrupted during step 5, the dump.") && dumps(r).length === 0, `…and a HUP (exit ${r.code})`);
});
T(async () => {
  // A second Ctrl-C while the first is answered: the dump half written is still removed, and it is still said.
  const r = await run({ dump: "hangs" }, [...BASE, "9ba376633"], { interrupt: "INT", twice: true });
  sound("a second Ctrl-C during the dump", r);
  ok(r.code === 130 && r.out.includes(`interrupted during step 5, the dump. ${UNCHANGED} Left: the tree ${r.tree}, which this run made.\n`) && dumps(r).length === 0, `a second Ctrl-C during the answer to the first: the dump is removed and what was left is said (exit ${r.code}, ${dumps(r).length} dump(s): ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  const r = await run({ add: "hangs" }, [...BASE, "9ba376633"], { interrupt: "INT" });
  sound("a Ctrl-C while git makes the tree", r);
  ok(r.code === 130 && r.out.includes(`interrupted during step 4, the tree. ${UNCHANGED} Left: the tree ${r.tree}, which this run made.\n`) && !existsSync(r.backups), `a Ctrl-C while git makes the tree: the tree it had made is named as left (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  const r = await run({ tree: "present", dump: "hangs" }, [...BASE, "9ba376633"], { interrupt: "INT" });
  sound("a Ctrl-C during the dump, the tree there before", r);
  ok(r.code === 130 && r.out.includes(`interrupted during step 5, the dump. ${UNCHANGED}\n`) && !r.out.includes("Left:"), `a Ctrl-C with a tree that was there before: it is not called this run's (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  // A TERM to the group: canary.sh answers it a second later, and the script is still there to say what was left.
  const r = await run({ upfail: "slowterm" }, [...BASE, "9ba376633"], { interrupt: "TERM" });
  sound("a TERM during the up", r);
  const ended = r.out.indexOf("fake canary.sh: ended on TERM"), said = r.out.indexOf("interrupted during canary.sh's up");
  ok(r.code === 130 && ended >= 0 && said > ended, `a TERM during the up: the script waits for canary.sh to end, and then says so (exit ${r.code}; canary.sh's last line at ${ended}, the script's at ${said})`);
  ok(r.state("beatreads") === "" && !r.out.includes("thoughts 4290 before"), "…and no check after is made");
});
T(async () => {
  const r = await run({ beat: "hangs" }, [...BASE, "9ba376633"], { interrupt: "INT" });
  sound("a Ctrl-C during the checks after a good up", r);
  ok(r.code === 130 && r.out.includes("interrupted after canary.sh's up had ended well, during the checks or the census after them: they were cut short. This command again makes the checks.") && !r.out.includes("done:"), `a Ctrl-C during the checks after a good up says the up ended well and the checks were cut short (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  const r = await run({ beat: "hangs", upfail: "held1" }, [...BASE, "9ba376633"], { interrupt: "INT" });
  sound("a Ctrl-C during the checks after a failed up", r);
  ok(r.code === 130 && r.out.includes("interrupted after canary.sh's up had failed (above), during the checks or the census after them: they were cut short. Once the cause is mended, " + RERUN) && !r.out.includes("had ended well") && r.out.includes("canary.sh up exited 1"), `a Ctrl-C during the checks after a failed up does not call the canary upgraded (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  const r = await run({ beat: "hangs", start: NEW, topBefore: "155_last.sql" }, [...BASE, "9ba376633"], { interrupt: "INT" });
  sound("a Ctrl-C during the checks of a canary already there", r);
  ok(r.code === 130 && r.out.includes("interrupted during the checks of a canary already there: they were cut short. This run changed nothing.") && !r.out.includes("canary.sh's up") && ups(r) === 0, `a Ctrl-C during the checks of a canary already there names no up (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  // Sent to the script alone, as `kill <pid>` from another terminal: canary.sh never hears of it, and its up ends
  // well. The script answers once it has, and must not call that up interrupted or send the operator to --redo.
  const r = await run({ upfail: "slowok" }, [...BASE, "9ba376633"], { interrupt: "TERM", alone: true });
  sound("a TERM to the script alone during the up", r);
  ok(r.code === 130 && r.out.includes("a signal reached this script during canary.sh's up, which went on and ended well: the canary is upgraded, and the checks after it were not made.") && r.out.includes("This command again makes the checks.") && !r.out.includes("--redo") && !r.out.includes("interrupted during"),
    `a TERM to the script alone during an up that ends well: it says the up ended well and the checks are owed, and names no --redo (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
  ok(r.out.includes("fake canary.sh: up, smoke passed") && r.state("svc.api") === NEW && r.state("beatreads") === "" && r.out.includes(`The tree is ${r.tree} and the dump is ${join(r.backups, dumps(r)[0] ?? "?")}.`), "the up ran to its end, no check was made, and the tree and the dump are named");
  const second = held("the same command again after it", await again(r, [...BASE, "9ba376633"], { live: NEW_SHA }), { code: 0, says: "nothing to upgrade", ups: 0 });
  ok(second.out.includes("the coordinator has stamped its row"), "it makes the checks");
});
T(async () => {
  const r = await run({ fetch: "hangs" }, [...BASE, "9ba376633"], { interrupt: "TERM" });
  sound("a TERM during the fetch", r);
  ok(r.code === 130 && r.out.includes(`interrupted during steps 1 to 3. ${UNCHANGED}\n`) && !r.out.includes("Left:") && !existsSync(r.tree) && !existsSync(r.backups), `a TERM during the fetch: exit 130, it says where, and nothing was made (exit ${r.code}: ${r.out.trim().split("\n").at(-1)})`);
});
T(async () => {
  const r = await row("canary.sh up exits 130 by itself", { upfail: "exit130" }, ["9ba376633"], { code: 130, says: "interrupted during canary.sh's up", ups: 1, dumps: 1 });
  ok(r.state("beatreads") === "", "…and no check after is made");
});

// ── The checks after ─────────────────────────────────────────────────────────
T(() => row("a service left behind", { behind: "mcp" }, ["9ba376633"], { code: 1, says: `open-brain-canary's mcp does not run 9ba376633 (its stamp: ${OLD})`, ups: 1 }));
T(() => row("the GUI left behind", { behind: "app" }, ["9ba376633"], { code: 1, says: `open-brain-canary's app does not run 9ba376633 (its stamp: ${OLD})`, ups: 1 }));
T(async () => {
  const r = await row("a service gone after it", { behind: "gone-coordinator" }, ["9ba376633"], { code: 1, says: "open-brain-canary has no coordinator container", ups: 1 });
  ok(r.state("beatreads") === "", "…and no row is asked of a coordinator that is not there");
});
T(() => row("a service built from the target and not running", { behind: "stopped-mcp" }, ["9ba376633"], { code: 1, says: "open-brain-canary's mcp is built from 9ba376633 and is not running (its state: exited)", ups: 1 }));
T(() => row("the GUI in a restart loop after the up", { behind: "restarting-app" }, ["9ba376633"], { code: 1, says: "open-brain-canary's app is built from 9ba376633 and is not running (its state: restarting)", ups: 1 }));
T(async () => {
  const r = await row("Postgres stopped after the up", { behind: "stopped-postgres", beat: "up" }, ["9ba376633"], { code: 1, says: "the canary's thoughts could not be counted", ups: 1 });
  ok(r.state("beatreads") === "" && !r.out.includes("has not stamped its row") && r.out.includes("the ledger's highest migration is unread"), "the coordinator's row is not asked of a database that does not answer, and is not called missing");
});
T(() => row("an up that fails at its end, and fewer thoughts after", { upfail: "held1", thoughtsAfter: "4000" }, ["9ba376633"], { code: 1, says: "fewer thoughts than before (4290 -> 4000)", ups: 1 }));
T(() => row("a stamp from a tree with changes after the up", { newstamp: `${NEW}-dirty` }, ["9ba376633"], { code: 1, says: `open-brain-canary's api is no clean build of 9ba376633 (its stamp: ${NEW}-dirty)`, ups: 1 }));
T(() => row("the ledger short of the target", { top: "154_stale_parts.sql" }, ["9ba376633"], { code: 1, says: "the ledger's highest migration is 154_stale_parts.sql and the target's last is 155_last.sql", ups: 1 }));
T(() => row("fewer thoughts after", { thoughtsAfter: "4000" }, ["9ba376633"], { code: 1, says: "fewer thoughts than before (4290 -> 4000), which a thought deleted while this ran would also show", ups: 1 }));
T(() => row("the thoughts unread after", { readsAfter: "count-fails" }, ["9ba376633"], { code: 1, says: "the canary's thoughts could not be counted: look, the dump is ", ups: 1 }));
T(() => row("the ledger unread after", { readsAfter: "top-fails" }, ["9ba376633"], { code: 1, says: "the ledger's highest migration is unread and the target's last is 155_last.sql", ups: 1 }));

// ── The coordinator's row, and the host's slot broker ────────────────────────
T(() => row("the coordinator's row says the broker answers", { beat: "up" }, ["9ba376633"], { code: 0, says: "the coordinator has stamped its row, and the host's slot broker answers its relay", ups: 1 }));
T(async () => {
  const r = await row("the row says so at the third read", { beat: "up", beatAt: "3" }, ["9ba376633"], { code: 0, says: "the host's slot broker answers its relay", ups: 1 });
  ok(r.state("beatreads") === "3" && r.calls.filter((c) => c === "sleep 2").length === 2, "it is read three times, two seconds apart");
});
T(async () => {
  const r = await row("the row says the broker does not answer", { beat: "down" }, ["9ba376633"], { code: 1, says: "the coordinator's row says the host's slot broker does not answer its relay", ups: 1 });
  ok(r.state("beatreads") === "30" && r.calls.filter((c) => c === "sleep 2").length === 29, "after thirty reads two seconds apart");
});
T(async () => {
  const r = await row("the coordinator stamps no row as this container", { beat: "absent" }, ["9ba376633"], { code: 1, says: "the coordinator has not stamped its row (heartbeat:coordinator) as this container", ups: 1 });
  ok(r.state("beatreads") === "30", "after thirty reads");
});
T(async () => {
  const r = await row("a coordinator whose container gives no host name", { hostname: "none", beat: "up" }, ["9ba376633"], { code: 1, says: "the coordinator's container gives no host name its row can be asked by: its row is unchecked", ups: 1 });
  ok(r.state("beatreads") === "" && !r.out.includes("done:"), "no row is asked for, and the upgrade is not called done");
});
T(async () => {
  const r = await row("a coordinator whose host name could not be put in a question", { hostname: "odd", beat: "up" }, ["9ba376633"], { code: 1, says: "gives no host name its row can be asked by", ups: 1 });
  ok(r.state("beatreads") === "", "no row is asked for");
});
T(async () => {
  const r = await row("the coordinator stamps no row: what to do", { beat: "absent" }, ["9ba376633"], { code: 1, says: "is taken over only once it is stale, some minutes on: this command again then makes the checks", ups: 1 });
  ok(r.out.includes("(one that was killed, not stopped)"), "it says whose row stands in the way");
});

// ── The census ───────────────────────────────────────────────────────────────
T(async () => {
  const r = await row("a census before and after", {}, ["--sql", "@S@/census.sql", "--sql-var", "key=the-pass", "--sql-var", "since=2026-11-01", "9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("census before the up: 2 statements; variables key=the-pass since=2026-11-01") && r.out.includes("census after the up: 2 statements; variables key=the-pass since=2026-11-01"), "the file is run once before the up and once after it, with its variables, in a read-only session");
  ok(/census\.sql, before:\n    census before[\s\S]*census\.sql, after:\n    census after/.test(r.out), "each under its own heading");
});
T(async () => {
  // With no --sql-var the variables' array is empty, which bash 3.2 calls unbound unless it is guarded.
  const r = await row("a census with no variable", {}, ["--sql", "@S@/census.sql", "9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("census before the up: 2 statements;\n") && r.out.includes("census after the up: 2 statements;\n"), "it runs both times");
});
T(async () => {
  const r = await row("a census, and an up that fails at its end", { upfail: "held1" }, ["--sql", "@S@/census.sql", "9ba376633"], { code: 1, says: "canary.sh up exited 1", ups: 1 });
  ok(r.out.includes("census before the up: 2 statements;") && r.out.includes("census after the up: 2 statements;"), "the census after is still run, to show where the rows stand");
});
T(async () => {
  const r = await row("a census that fails", { census: "fails" }, ["--sql", "@S@/census.sql", "9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok((r.out.match(/ {4}not read/g) ?? []).length === 2 && (r.out.match(/ {4}psql:<stdin>:1: ERROR: {2}cannot execute INSERT in a read-only transaction/g) ?? []).length === 2, "it says so both times, with psql's reason from its stderr, and stops nothing");
});

// ════ Part 2: real git ════════════════════════════════════════════════════════
const git = Bun.which("git", { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" });
ok(git !== null, "git is on PATH (/usr/bin, /bin, /usr/local/bin or /opt/homebrew/bin): part 2 needs it");
if (git) {
  const G = join(root, "real git");
  const origin = join(G, "origin.git"), clone = join(G, "repo");
  mkdirSync(G, { recursive: true });
  const genv = {
    PATH: `${dirname(git)}:/usr/bin:/bin`, HOME: join(G, "home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_AUTHOR_DATE: "2026-11-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-01T00:00:00Z",
  };
  mkdirSync(genv.HOME, { recursive: true });
  const g = (cwd: string, ...a: string[]): string => {
    const p = Bun.spawnSync([git, ...a], { cwd, env: genv, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`git ${a.join(" ")} (in ${cwd}): ${p.stderr.toString()}`);
    return p.stdout.toString().trim();
  };
  const file = (rel: string, text: string, mode = 0o644) => { mkdirSync(dirname(join(clone, rel)), { recursive: true }); writeFileSync(join(clone, rel), text, { mode }); };
  /** A merge commit on main of a branch that makes one change. */
  const merge = (name: string, change: () => void): string => {
    g(clone, "switch", "-q", "-c", name); change(); g(clone, "add", "-A"); g(clone, "commit", "-q", "-m", name);
    g(clone, "switch", "-q", "main"); g(clone, "merge", "-q", "--no-ff", "-m", `Merge ${name}`, name);
    return g(clone, "rev-parse", "HEAD");
  };
  g(G, "init", "-q", "--bare", "-b", "main", origin);
  g(G, "init", "-q", "-b", "main", clone);
  g(clone, "remote", "add", "origin", origin);
  file("deploy/canary.sh", FAKE_UP, 0o755); file("db/migrate.ts", "// fake\n"); file("db/migrations/001_a.sql", "-- a\n"); file("deploy/compose.yaml", "name: open-brain\n");
  file(".gitignore", "private/\nkept/\n");
  g(clone, "add", "-A"); g(clone, "commit", "-q", "-m", "first");
  const c1 = g(clone, "rev-parse", "HEAD");
  g(clone, "tag", "-a", "-m", "v1.0", "v1.0");
  const m2 = merge("adds-002", () => file("db/migrations/002_b.sql", "-- b\n"));
  const m3 = merge("changes-deploy", () => file("deploy/compose.yaml", "name: open-brain\n# changed\n"));
  g(clone, "tag", "-a", "-m", "v1.1", "v1.1");
  const m4 = merge("renames-002", () => g(clone, "mv", "db/migrations/002_b.sql", "db/migrations/003_b.sql"));
  const m5 = merge("adds-004", () => file("db/migrations/004_c.sql", "-- c\n"));
  g(clone, "tag", "-a", "-m", "gold", "v1.2-gold");
  g(clone, "switch", "-q", "-c", "side", m3); file("db/migrations/900_side.sql", "-- side\n"); g(clone, "add", "-A"); g(clone, "commit", "-q", "-m", "side");
  const side = g(clone, "rev-parse", "HEAD");
  g(clone, "switch", "-q", "main");
  g(clone, "push", "-q", "origin", "main", "side", "--tags");
  const describe = (c: string) => g(clone, "describe", "--always", c);
  // The script and the real canary.sh in the clone's deploy/, as they sit in a checkout: the clone is the
  // repository the script reads, and the trees it makes hold the committed, recording canary.sh.
  cpSync(SCRIPT, join(clone, "deploy", "canary-upgrade.sh")); cpSync(CANARY_SH, join(clone, "deploy", "canary.sh"));
  // What canary.sh sources from beside itself (SMD-2929, SMD-4335), as a checkout holds it.
  cpSync(join(HERE, "forwarding.sh"), join(clone, "deploy", "forwarding.sh"));
  cpSync(join(HERE, "lib.sh"), join(clone, "deploy", "lib.sh"));
  chmodSync(join(clone, "deploy", "canary-upgrade.sh"), 0o755);
  const tops: Record<string, string> = { [c1]: "001_a.sql", [m2]: "002_b.sql", [m3]: "002_b.sql", "v1.1": "002_b.sql", [m4]: "003_b.sql", [m5]: "004_c.sql", main: "004_c.sql" };
  const short = (c: string) => c.slice(0, 9);
  const treeOf = (trees: string, c: string) => join(trees, `canary-${c.slice(0, 7)}`);

  /**
   * One run against a clone of the scratch repository: the canary starts at `from`, its services stamped as
   * canary.sh would.
   */
  const real = (from: string, settings: Settings, args: string[], before?: (r: { dir: string; trees: string; clone: string }) => void): Promise<Run & { clone: string }> => {
    started++;
    const p = (async () => {
      const to = args.at(-1) ?? "";
      const { dir, bin, trees, envFile, s } = sandbox({ start: describe(from), newstamp: "describe", topBefore: tops[from] ?? "none", top: tops[to] ?? "none", ...settings });
      const backups = join(dir, "home", ".local", "share", "open-brain", "backups");
      // A clone of its own, copied from the one made above before any tree was added to it: the rows run at once,
      // and each makes and registers trees.
      const own = join(dir, "repo");
      cpSync(clone, own, { recursive: true });
      before?.({ dir, trees, clone: own });
      const env: Record<string, string> = { ...genv, PATH: `${bin}:${dirname(git)}:/usr/bin:/bin`, HOME: join(dir, "home"), STUB_DIR: dir, TMPDIR: dir };
      for (const [k, v] of Object.entries(s.env ?? {})) env[k] = v.replaceAll("@S@", dir).replaceAll("@CLONE@", own);
      const argv = ["--env-file", envFile, ...args].map((a) => a.replaceAll("@S@", dir).replaceAll("@CLONE@", own));
      const named = (flag: string) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
      const began = performance.now();
      const r = await script(join(own, "deploy", "canary-upgrade.sh"), argv, { env, cwd: dir, umask: s.umask, dir });
      let tip = "";
      try { tip = g(clone, "rev-parse", "--verify", "--quiet", `${to === "main" ? "origin/main" : to}^{commit}`); } catch { tip = ""; }
      const where = named("--trees");
      return { ...finish(r, began, dir, trees, treeOf(where ? (where.startsWith("/") ? where : join(dir, where)) : trees, tip), backups, envFile, env), clone: own };
    })();
    runs.push(p.catch(() => undefined));
    return p;
  };
  /** A refusal of steps 1 to 3 against real git: its sentence, and that nothing was changed. */
  const refusedReal = async (name: string, r: Promise<Run & { clone: string }>, says: string | RegExp, treeWas = false) => {
    const got = held(name, await r, { code: 2, says, ups: 0, dumps: 0 });
    unchanged(name, got, treeWas);
    return got;
  };

  T(async () => {
    const r = held("real git: the upgrade to main", await real(c1, {}, ["main"]), { code: 0, says: `done: open-brain-canary runs ${short(m5)}`, ups: 1, dumps: 1 });
    // git lists a worktree by its real path, which a TMPDIR reached through a link is not.
    ok(g(r.tree, "rev-parse", "HEAD") === m5 && g(r.clone, "worktree", "list").includes(realpathSync(r.tree)), "the tree is a worktree of the repository, at the target");
    ok(r.out.includes("between them, 4:") && (r.out.match(/^ {4}[0-9a-f]{7,} Merge /gm) ?? []).length === 4, "main's four merges are listed, by the first-parent line");
    ok(r.out.includes("migrations it adds:\n    003_b.sql\n    004_c.sql\n") && !r.out.includes("002_b.sql"), "the migrations added since are listed, 003_b.sql and 004_c.sql (the rename is the next row's)");
    ok(/deploy\/ between the two: 1 file changed/.test(r.out), "deploy/'s change is counted");
    ok((statSync(join(r.tree, "db")).mode & 0o777) === 0o755 && (statSync(join(r.tree, "db", "migrate.ts")).mode & 0o777) === 0o644, "under the caller's umask 077 git makes the tree 0755 and 0644");
    ok(r.out.includes("▸ api runs v1.2-gold\n"), "the stamp, a tag with -g in its name, is taken for the target's commit");
  });
  T(async () => {
    // From a commit that holds 002_b.sql: with renames followed, 003_b.sql would be a rename and not an addition.
    const r = held("real git: a migration renamed between the two", await real(m3, {}, ["--plan", "main"]), { code: 0, says: "a plan only: nothing was changed", ups: 0 });
    ok(/migrations it adds:\n {4}003_b\.sql\n {4}004_c\.sql\n\S/.test(r.out), "it is listed under its new name, beside the one added, and nothing else is");
  });
  T(async () => {
    // A tree reached by a link: the walk for what others cannot read goes through it.
    const r = await refusedReal("real git: a link to a tree with a directory others cannot enter", real(c1, {}, [m2], ({ dir, trees, clone }) => {
      const kept = join(dir, "kept elsewhere"); g(clone, "worktree", "add", "-q", "--detach", kept, m2); chmodSync(join(kept, "deploy"), 0o700); symlinkSync(kept, treeOf(trees, m2));
    }), /is not readable by others \(.*\/deploy, for one\)/, true);
    ok(!r.out.includes("git cannot say"), "git answers for a path asked from inside the tree");
  });
  T(async () => {
    // 3,000 private files git ignores: asked of git one by one, they took minutes.
    const began = performance.now();
    const r = held("real git: a tree holding thousands of private files git ignores", await real(c1, {}, ["--plan", m2], ({ trees, clone }) => {
      const t = treeOf(trees, m2); g(clone, "worktree", "add", "-q", "--detach", t, m2); mkdirSync(join(t, "private"), { mode: 0o700 });
      for (let i = 0; i < 3000; i++) writeFileSync(join(t, "private", `f${i}`), "x\n", { mode: 0o600 });
    }), { code: 0, says: "a plan only: nothing was changed", ups: 0 });
    ok(performance.now() - began < 20_000 && r.code === 0, `…within 20 s, which one question of git for each path does not allow on a Mac (part 1 counts the one call) (${Math.round(performance.now() - began)} ms)`);
  });
  T(async () => {
    // A small repository abbreviates to seven digits: the stamp after the up holds fewer than the nine the script
    // prints.
    const r = held("real git: a seven-digit stamp", await real(c1, {}, [m4]), { code: 0, says: `done: open-brain-canary runs ${short(m4)}`, ups: 1 });
    ok(/▸ api runs v1\.1-2-g[0-9a-f]{7}\n/.test(r.out), `the after-check takes a stamp of seven digits for the target's commit (${describe(m4)})`);
  });
  T(async () => {
    const r = held("real git: a target exactly on a tag", await real(c1, {}, [m3]), { code: 0, says: `done: open-brain-canary runs ${short(m3)}`, ups: 1 });
    ok(r.out.includes("▸ api runs v1.1\n"), "the stamp is the bare tag, and the after-check takes it for the target's commit");
  });
  T(async () => {
    // The script runs git with -C the repository: a --trees left relative would be made under the repository.
    const r = held("real git: --trees given relative to the caller's directory", await real(c1, {}, ["--trees", "kept trees", m2], ({ dir }) => { mkdirSync(join(dir, "kept trees")); }), { code: 0, says: `done: open-brain-canary runs ${short(m2)}`, ups: 1 });
    ok(existsSync(join(r.dir, "kept trees", `canary-${m2.slice(0, 7)}`, "deploy", "canary.sh")) && !existsSync(join(r.clone, "kept trees")), "the tree is made under the caller's directory, and nothing under the repository");
  });
  T(async () => { held("real git: a target given as a tag", await real(c1, {}, ["v1.1"]), { code: 0, says: `done: open-brain-canary runs ${short(m3)}`, ups: 1 }); });
  T(async () => { held("real git: a canary whose stamp is a tag with -g in its name", await real(m5, {}, ["main"]), { code: 0, says: "open-brain-canary already runs v1.2-gold: nothing to upgrade", ups: 0 }); });
  T(async () => { held("real git: the shell names another repository (GIT_DIR, GIT_WORK_TREE)", await real(c1, { env: { GIT_DIR: "@S@/elsewhere/.git", GIT_WORK_TREE: "@S@/elsewhere" } }, [m2]), { code: 0, says: `done: open-brain-canary runs ${short(m2)}`, ups: 1 }); });
  T(async () => { held("real git: --from, the full commit", await real(c1, {}, ["--from", c1, m3]), { code: 0, says: "done:", ups: 1 }); });
  T(async () => { held("real git: --from, the tag the canary is on", await real(c1, {}, ["--from", "v1.0", m3]), { code: 0, says: "done:", ups: 1 }); });
  T(() => refusedReal("real git: --from, another commit", real(c1, {}, ["--from", m2, m3]), "it moved since this command was written"));
  T(() => refusedReal("real git: --from, a branch", real(c1, {}, ["--from", "main", m3]), "--from: main is neither"));
  // git resolves a branch's name and HEAD; they are no stamp `git describe` gives.
  T(() => refusedReal("real git: a stamp that is a branch's name", real(c1, { start: "main" }, ["main"]), "open-brain-canary's stamp, main, names no commit"));
  T(() => refusedReal("real git: a stamp that is HEAD", real(c1, { start: "HEAD" }, ["main"]), "open-brain-canary's stamp, HEAD, names no commit"));
  T(() => refusedReal("real git: a rollback", real(m5, {}, [m3]), "that would be a rollback"));
  T(() => refusedReal("real git: a service at a newer commit than the target", real(c1, { stamps: { mcp: describe(m5) } }, [m3]), `does not contain the commit open-brain-canary's mcp runs, ${short(m5)}`));
  T(() => refusedReal("real git: a ledger past the target's last migration", real(c1, { topBefore: "004_c.sql" }, [m3]), `ledger is at 004_c.sql, past ${short(m3)}'s last migration, 002_b.sql`));
  T(() => refusedReal("real git: a target on a side branch", real(c1, {}, [side]), `${short(side)} is not on origin/main`));
  T(() => refusedReal("real git: a canary on a side branch", real(side, {}, ["main"]), "or the canary runs a commit that is not main's"));
  T(() => refusedReal("real git: a target git does not know", real(c1, {}, ["0123456789abcdef"]), "names no commit"));
  T(async () => {
    const r = held("real git: a plan", await real(c1, {}, ["--plan", m5]), { code: 0, says: "a plan only: nothing was changed", ups: 0, dumps: 0 });
    ok(!existsSync(r.tree) && !g(r.clone, "worktree", "list").includes(realpathSync(r.trees)) && g(r.clone, "worktree", "list").split("\n").length === 1, "no tree is made and none is registered");
  });
  T(async () => {
    // A tree removed by hand stays registered: git refuses to make it again, and says how to forget it.
    const r = held("real git: a tree removed by hand", await real(c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", treeOf(trees, m2), m2); rmSync(treeOf(trees, m2), { recursive: true, force: true }); }),
      { code: 1, says: "git could not make", ups: 0, dumps: 0 });
    ok(r.out.includes("already registered worktree") && r.out.includes(`${UNCHANGED}\n`) && !r.out.includes("Left:"), "git's own reason is shown, nothing of the canary's changed, and nothing is left");
  });
  T(async () => {
    // A post-checkout hook that fails: git exits non-zero with the tree made and registered.
    const r = held("real git: a tree git makes and then fails on", await real(c1, {}, [m2], ({ clone }) => { mkdirSync(join(clone, ".git", "hooks"), { recursive: true }); writeFileSync(join(clone, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n", { mode: 0o755 }); }),
      { code: 1, says: "git could not make", ups: 0, dumps: 0 });
    ok(existsSync(r.tree) && r.out.includes(`${UNCHANGED} Left: the tree ${r.tree}, which this run made.\n`), "the tree is there, and is named as left");
  });
  T(async () => {
    const r = await refusedReal("real git: a tree already there at another commit", real(c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", treeOf(trees, m2), m3); }), `is not at ${m2}`, true);
    ok(g(r.tree, "rev-parse", "HEAD") === m3, "the tree is left as it was");
  });
  T(() => refusedReal("real git: a tree with an untracked file", real(c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", treeOf(trees, m2), m2); writeFileSync(join(treeOf(trees, m2), "stray.txt"), "x\n"); }), "has changes", true));
  T(() => refusedReal("real git: an untracked file the repository's settings hide", real(c1, {}, [m2], ({ trees, clone }) => { g(clone, "config", "status.showUntrackedFiles", "no"); g(clone, "worktree", "add", "-q", "--detach", treeOf(trees, m2), m2); writeFileSync(join(treeOf(trees, m2), "stray.txt"), "x\n"); }), "has changes", true));
  T(() => refusedReal("real git: a tree with a directory others cannot enter", real(c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", treeOf(trees, m2), m2); chmodSync(join(treeOf(trees, m2), "deploy"), 0o700); }), /is not readable by others \(.*\/deploy, for one\)/, true));
  T(() => refusedReal("real git: a tree whose own directory others cannot enter", real(c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", treeOf(trees, m2), m2); chmodSync(treeOf(trees, m2), 0o700); }), "is not readable by others (the directory itself, for one)", true));
  T(() => refusedReal("real git: a tree with a tracked file others cannot read", real(c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", treeOf(trees, m2), m2); chmodSync(join(treeOf(trees, m2), "db", "migrate.ts"), 0o600); }), /is not readable by others \(.*db\/migrate\.ts, for one\)/, true));
  T(async () => {
    // What git ignores is not the build's, and may be private: it does not stand in the way, and is left as it is.
    const r = held("real git: a tree holding a private directory git ignores", await real(c1, {}, [m2], ({ trees, clone }) => { const t = treeOf(trees, m2); g(clone, "worktree", "add", "-q", "--detach", t, m2); mkdirSync(join(t, "private"), { mode: 0o700 }); writeFileSync(join(t, "private", "token"), "x\n", { mode: 0o600 }); }),
      { code: 0, says: `done: open-brain-canary runs ${short(m2)}`, ups: 1 });
    ok((statSync(join(r.tree, "private", "token")).mode & 0o777) === 0o600, "the private file keeps its mode");
  });
  T(() => refusedReal("real git: a plain directory where the tree would be, inside the repository's own checkout", real(c1, {}, ["--trees", "@CLONE@/kept", m5], ({ clone }) => { mkdirSync(join(clone, "kept", `canary-${m5.slice(0, 7)}`, "deploy"), { recursive: true }); }), "is there and is no tree of this repository's", true));
  T(() => refusedReal("real git: another clone at the target where the tree would be", real(c1, {}, [m2], ({ trees }) => { g(G, "clone", "-q", origin, treeOf(trees, m2)); g(treeOf(trees, m2), "checkout", "-q", "--detach", m2); }), "is there and is no tree of this repository's", true));
  T(async () => {
    // The one refusal the real canary.sh never brings about: its `names` answering without a canary's line. The
    // clone's canary.sh is put aside for one that does.
    await refusedReal("a canary.sh whose names prints no canary", real(c1, {}, ["--plan", m2], ({ clone }) => { writeFileSync(join(clone, "deploy", "canary.sh"), "#!/bin/bash\necho 'stable    open-brain'\n", { mode: 0o755 }); }), "canary.sh names printed no canary for");
  });
  T(async () => {
    const r = await refusedReal("real git: a remote that cannot be fetched", real(c1, {}, ["--plan", m2], ({ clone }) => { g(clone, "remote", "set-url", "origin", join(G, "no-such.git")); }), "origin could not be fetched (git's reason above)");
    ok(/fatal: .*no-such\.git/.test(r.out), "git's own reason is above it");
  });
}

// The rows, several at once: as many as the machine has processors, eight at most, or the fewer OB1_TEST_LANES names.
const t0 = performance.now();
{
  const lanes = Math.max(1, Math.min(8, navigator.hardwareConcurrency || 4, Number(process.env.OB1_TEST_LANES) || 8));
  let next = 0;
  await Promise.all(Array.from({ length: lanes }, async () => { while (next < tasks.length) await tasks[next++](); }));
}
// Every run of the script has ended before the tally, whether or not its row waited for it.
await Promise.all(runs);
ok(started === finished, `every run of the script that began has ended before the tally (${started} began, ${finished} ended)`);
if (process.env.OB1_TEST_TIMES === "1") {
  console.log(`${times.length} runs of the script, ${Math.round(times.reduce((a, [ms]) => a + ms, 0))} ms in them, ${Math.round(performance.now() - t0)} ms on the clock`);
  for (const [ms, what] of [...times].sort((a, b) => b[0] - a[0]).slice(0, 12)) console.log(`  ${Math.round(ms)} ms  ${what}`);
}
console.log(`test-canary-upgrade: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

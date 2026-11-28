#!/usr/bin/env bun
/**
 * test-canary-upgrade.ts — deploy/canary-upgrade.sh against a stub runtime (SMD-4605), hermetic, in two parts.
 *
 * Part 1, a stub git too. The script under test is the real file, beside the real canary.sh, with a stub `docker`
 * (and `podman`), `git` and `sleep` first on PATH and nothing else of the caller's environment. The stubs log
 * each call and answer only a call of the exact shape they know, for the repository or the tree it must be
 * asked of; any other is refused and recorded, and fails its row even where the script silences the stub's
 * complaint. The tree `git worktree add` "makes" holds a canary.sh that records what it was handed and moves the
 * stub's services to the target. So each row reads what the script did and did not do without a container, a
 * repository or a brain.
 *
 * Part 2, real git. The same stub runtime, and a scratch repository made here with the git on PATH: merges on
 * main, tags, a renamed migration, a side branch. It holds what a stub cannot: that git's own answers (a seven
 * digit abbreviation, a stamp that is a bare tag, a worktree it refuses to make) are what the script takes them
 * for.
 *
 * canary.sh's own, in both parts: `canary.sh names` runs for real against the stub runtime in every run that gets
 * past the argument checks, and the arguments the script hands the tree's canary.sh are given to the real one,
 * which must take each.
 *
 *   bun deploy/test-canary-upgrade.ts
 */

import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
const BROKER_URL = "ws://host.containers.internal:8095/v1/slots";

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
    [ ! -f "$S/svc.$svc" ] || { echo "cid-$svc-$(state gen)"; [ "$(state twins)" != yes ] || echo "cid-$svc-twin"; }
    exit 0 ;;
  inspect)
    [ "$2" = --format ] && [ $# -eq 4 ] || bad
    svc="$(svc_of "$4")" && [ -f "$S/svc.$svc" ] || gone "$4"
    case "$3" in
      '{{range .Config.Env}}{{println .}}{{end}}')
        echo "PATH=/usr/bin"; echo "POSTGRES_PASSWORD=${SECRET}"; echo "OB1_GIT_SHA=$(state "svc.$svc")"
        [ "$svc" != coordinator ] || cat "$S/coordinator.env" 2>/dev/null ;;
      '{{.State.Running}}') state "run.$svc" ;;
      '{{index .Config.Labels "com.docker.compose.project.working_dir"}}') [ "$(state workdir)" != set ] || echo "$S/trees/canary-old/deploy" ;;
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
      [ "$(state census)" != fails ] || { echo "psql:<stdin>:1: ERROR:  cannot execute INSERT in a read-only transaction"; exit 3; }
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
        case "$(state dump)" in fails) exit 1 ;; partial) printf 'PARTIAL'; exit 1 ;; empty) ;; *) echo "FAKE DUMP" ;; esac ;;
      psql) [ $# -eq 9 ] && [ "$4 $5 $6 $7 $8" = "-U postgres -d openbrain -tAc" ] || bad
        case "$9" in
          "SELECT count(*) FROM thoughts") [ "$r" != count-fails ] || { echo "psql: error: no relation" >&2; exit 2; }; if upped; then state thoughtsAfter; else echo 4290; fi ;;
          "SELECT max(name) FROM schema_migrations") [ "$r" != top-fails ] || { echo "psql: error: no relation" >&2; exit 2; }; if upped; then state top; else echo 154_stale_parts.sql; fi ;;
          "SELECT value FROM ob1_config WHERE key = 'schema_version'") [ "$r" != version-fails ] || { echo "psql: error: no relation" >&2; exit 2; }; echo 2.2.0 ;;
          *) bad ;;
        esac ;;
      *) bad ;;
    esac
    exit 0 ;;
  logs)
    [ $# -eq 2 ] || bad
    svc="$(svc_of "$2")" && [ "$svc" = coordinator ] || gone "$2"
    n=$(( $(state logreads || echo 0) + 1 )); echo "$n" > "$S/logreads"
    echo "coordinator: runs sleep, board-sync (OB1_PASSES asks for sleep, board-sync)"
    # On stderr, as a container's own stderr comes: a script that read stdout alone would never see it.
    at="$(state answersAt)"; case "$at" in never|"") ;; *) [ "$n" -lt "$at" ] || echo "slot relay: the broker answers" >&2 ;; esac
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
new="$(cat "$S/newstamp")"
[ "$new" != describe ] || new="$(git -C "$(cd "$(dirname "$0")/.." && pwd)" describe --always --dirty)"
echo $(( $(cat "$S/gen") + 1 )) > "$S/gen"
behind="$(cat "$S/behind")"
for s in api mcp coordinator; do [ "$s" = "$behind" ] || [ ! -f "$S/svc.$s" ] || { echo "$new" > "$S/svc.$s"; echo true > "$S/run.$s"; }; done
[ "$behind" != gone-coordinator ] || rm -f "$S/svc.coordinator"
[ "$behind" != stopped-mcp ] || echo false > "$S/run.mcp"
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
[ "$1" = -C ] || bad
dir="$2"; shift 2
T="$(state treepath)"; M="$(state mainref)"; L="$(state live)"
rev() { awk -v k="$1" '$1 == k { print $2; f = 1 } END { exit !f }' "$S/revs"; }
repo() { [ "$dir" = "$STUB_REPO" ] || bad; }
case "$1 \${2:-}" in
  "fetch --quiet") repo; [ $# -eq 3 ] && [ "$3" = "\${M%%/*}" ] || bad
    [ "$(state fetch)" != fails ] || { echo "fatal: '$3' does not appear to be a git repository" >&2; exit 128; }
    echo yes > "$S/fetched" ;;
  "rev-parse --verify") repo; [ $# -eq 4 ] && [ "$3" = --quiet ] || bad
    name="\${4%^\\{commit\\}}"; [ "$name" != "$4" ] || bad
    # main's ref is main as fetched: asked before the fetch it answers a commit no later call knows.
    if [ "$name" = "$M" ] && [ ! -s "$S/fetched" ]; then echo 5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e5ca1ab1e; exit 0; fi
    rev "$name" || exit 1 ;;
  "rev-parse HEAD") [ "$dir" = "$T" ] && [ $# -eq 2 ] || bad
    case "$(state tree)" in stale) echo ${OLD_SHA} ;; notgit|dangling) echo "fatal: not a git repository" >&2; exit 128 ;; *) echo ${NEW_SHA} ;; esac ;;
  "status --porcelain") [ "$dir" = "$T" ] && [ $# -eq 2 ] || bad; [ "$(state tree)" != dirty ] || echo " M deploy/compose.yaml" ;;
  "merge-base --is-ancestor") repo; [ $# -eq 4 ] || bad
    if [ "$4" = "$M" ]; then [ "$3" = ${NEW_SHA} ] || bad; [ "$(state onmain)" = yes ]
    else [ "$3 $4" = "$L ${NEW_SHA}" ] || bad; [ "$(state ancestor)" = yes ]; fi ;;
  "log --first-parent") repo; [ "$*" = "log --first-parent --oneline --no-decorate $L..${NEW_SHA}" ] || bad
    [ "$(state log)" != fails ] || { echo "fatal: bad revision '$L..${NEW_SHA}'" >&2; exit 128; }
    n="$(state merges)"; [ "$L" != ${NEW_SHA} ] || n=0; [ "$n" = 0 ] || seq 1 "$n" | awk '{ printf "%07x Merge pull request %d\\n", $1, $1 }' ;;
  "diff --no-renames") repo; [ "$*" = "diff --no-renames --name-only --diff-filter=A $L ${NEW_SHA} -- db/migrations" ] || bad
    [ "$(state added)" = none ] || echo "db/migrations/155_last.sql" ;;
  "diff --shortstat") repo; [ "$*" = "diff --shortstat $L ${NEW_SHA} -- deploy" ] || bad
    [ "$(state deploystat)" = none ] || echo " 2 files changed, 10 insertions(+), 1 deletion(-)" ;;
  "ls-tree --name-only") repo; [ "$*" = "ls-tree --name-only ${NEW_SHA} db/migrations/" ] || bad
    [ "$(state migrations)" = none ] || { echo "db/migrations/154_stale_parts.sql"; echo "db/migrations/155_last.sql"; echo "db/migrations/README.md"; } ;;
  "worktree add") repo; [ $# -eq 5 ] && [ "$3 $4 $5" = "--detach $T ${NEW_SHA}" ] || bad
    [ "$(state add)" != fails ] || { echo "fatal: '$T' is a missing but already registered worktree;" >&2; exit 128; }
    mkdir -p "$T/db/migrations" "$T/deploy"; echo "// fake" > "$T/db/migrate.ts"
    cp "$S/fake-up.sh" "$T/deploy/canary.sh"
    [ "$(state add)" != closed ] || chmod 700 "$T/deploy"
    echo "Preparing worktree (detached HEAD 9ba3766)" >&2; echo "HEAD is now at 9ba3766 Merge" ;;
  *) bad ;;
esac
`;

/** What a scenario sets before the script runs: the stubs' state, a file a setting. */
type Settings = {
  start?: string;            // the stamp api, mcp and coordinator carry at the start
  live?: string;             // the commit that stamp names (the stub git's side of it)
  stamps?: Partial<Record<"api" | "mcp" | "coordinator", string>>; // a service's own stamp at the start
  stopped?: string[];        // services not running at the start
  absent?: string[];         // services with no container at the start
  project?: string;          // COMPOSE_PROJECT_NAME in stable's env file
  behind?: string;           // a service canary.sh's up leaves at its old stamp, or "gone-coordinator", or "stopped-mcp"
  upfail?: "" | "refuse2" | "midway1" | "held1";
  newstamp?: string;         // the stamp canary.sh's up leaves
  tree?: "absent" | "present" | "unreadable" | "closed-dir" | "dirty" | "stale" | "notgit" | "dangling"; // the target's tree before the run
  add?: "ok" | "fails" | "closed"; // git worktree add: closed makes a tree with a directory others cannot enter
  log?: "ok" | "fails";      // git log
  fetch?: "ok" | "fails";
  ancestor?: "yes" | "no";   // whether the target contains the canary's commit
  onmain?: "yes" | "no";     // whether the target is on main
  merges?: string;           // how many commits main's first-parent line holds between the two
  added?: "one" | "none";    // migrations added between the two
  deploystat?: "some" | "none";
  migrations?: "some" | "none"; // the target's db/migrations
  names?: "ok" | "fails";    // compose's answer to canary.sh names
  runtime?: "up" | "down";
  twins?: "no" | "yes";      // two containers a service
  api?: "there" | "gone";
  postgres?: "there" | "gone";
  dbname?: string;
  reads?: "ok" | "count-fails" | "top-fails" | "version-fails";
  readsAfter?: "ok" | "count-fails" | "top-fails";
  census?: "ok" | "fails";
  dump?: "ok" | "empty" | "fails" | "partial";
  moves?: "no" | "yes";      // another session moves the canary during the dump
  top?: string;              // the ledger's highest migration after the up
  thoughtsAfter?: string;
  broker?: "unset" | "passes" | "api" | "url-only" | "idle"; // the coordinator's broker settings
  answersAt?: string;        // the read of the coordinator's log at which the broker's line is there, or never
  workdir?: "set" | "unset"; // whether the api names the tree it runs from
  mainref?: string;          // the branch the stub git takes for main
  umask?: string;            // the caller's
  env?: Record<string, string>; // more of the caller's environment
  noHome?: boolean;
};

/** The rows, each a task: they run several at once, each run of the script in a sandbox of its own. */
const tasks: (() => Promise<unknown>)[] = [];
// A row that throws (a file it meant to stat is not there, because the script did not make it) is a failed check,
// and the other rows and the tally still come.
const T = (task: () => Promise<unknown>): void => { tasks.push(async () => { try { await task(); } catch (e) { ok(false, `a row threw: ${String((e as Error).message ?? e).split("\n")[0]}`); } }); };
/** The script, or any command, run without blocking the other rows. */
async function spawned(cmd: string[], opts: { env: Record<string, string>; cwd?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(cmd, { ...opts, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { exitCode, stdout, stderr };
}

type Run = { code: number; out: string; dir: string; trees: string; tree: string; backups: string; calls: string[]; upArgv: string[] | null; envFile: string; state: (f: string) => string };
let n = 0;

/** The stub runtime's state for a run, in a sandbox of its own. */
function sandbox(settings: Settings): { dir: string; bin: string; trees: string; envFile: string; s: Required<Omit<Settings, "stamps" | "stopped" | "env" | "noHome" | "live" | "project">> & Settings } {
  const s = {
    start: OLD, behind: "none", upfail: "", newstamp: NEW, tree: "absent", add: "ok", log: "ok", fetch: "ok", ancestor: "yes", onmain: "yes", merges: "2", added: "one",
    deploystat: "some", migrations: "some", names: "ok", runtime: "up", twins: "no", api: "there", postgres: "there", dbname: "openbrain", reads: "ok", readsAfter: "ok",
    census: "ok", dump: "ok", moves: "no", top: "155_last.sql", thoughtsAfter: "4290", broker: "unset", answersAt: "1", workdir: "set", umask: "077", ...settings,
  } as const;
  const dir = join(root, `run${++n}`);
  const bin = join(dir, "bin"), trees = join(dir, "trees");
  for (const d of [bin, trees, join(dir, "home"), join(dir, "elsewhere")]) mkdirSync(d, { recursive: true });
  const put = (f: string, v: string) => writeFileSync(join(dir, f), `${v}\n`);
  for (const svc of ["api", "mcp", "coordinator", "postgres"] as const) {
    if ((svc === "api" && s.api === "gone") || (svc === "postgres" && s.postgres === "gone") || s.absent?.includes(svc)) continue;
    put(`svc.${svc}`, svc === "postgres" ? "none" : s.stamps?.[svc] ?? s.start);
    put(`run.${svc}`, s.stopped?.includes(svc) ? "false" : "true");
  }
  for (const k of ["start", "behind", "upfail", "newstamp", "tree", "add", "log", "fetch", "ancestor", "onmain", "merges", "added", "deploystat", "migrations", "names", "runtime", "twins", "dbname", "reads", "readsAfter", "census", "dump", "moves", "top", "thoughtsAfter", "answersAt", "workdir"] as const) put(k, s[k]);
  put("gen", "0");
  put("project", `${s.project ?? "open-brain"}-canary`);
  put("mainref", s.mainref ?? "origin/main");
  put("live", s.live ?? (s.start.includes("9ba376633") ? NEW_SHA : OLD_SHA));
  put("revs", [
    ["9ba376633", NEW_SHA], ["9ba3766", NEW_SHA], [NEW_SHA, NEW_SHA], ["origin/main", NEW_SHA], [NEW, NEW_SHA], ["v2.3.0", NEW_SHA], ["upstream/trunk", NEW_SHA],
    ["0d9509268", OLD_SHA], [OLD_SHA, OLD_SHA], [OLD, OLD_SHA], ["v2.2.0", TAG_SHA], ["cae917404", THIRD_SHA], ["v2.2.0-800-gcae917404", THIRD_SHA],
  ].map((p) => p.join(" ")).join("\n"));
  const brokerEnv: Record<string, string[]> = {
    unset: [],
    passes: [`OB1_SLOT_BROKER_URL=${BROKER_URL}`, "OB1_SLOT_BROKER_KEY=sbk_not-a-real-key", "OB1_PASSES=sleep,board-sync"],
    api: [`OB1_SLOT_BROKER_URL=${BROKER_URL}`, "OB1_SLOT_BROKER_KEY=sbk_not-a-real-key", "OB1_SLOT_RELAY_KEY=not-a-real-relay-key", "OB1_PASSES="],
    "url-only": [`OB1_SLOT_BROKER_URL=${BROKER_URL}`, "OB1_PASSES=sleep"],
    idle: [`OB1_SLOT_BROKER_URL=${BROKER_URL}`, "OB1_SLOT_BROKER_KEY=sbk_not-a-real-key", "OB1_PASSES="],
  };
  writeFileSync(join(dir, "coordinator.env"), brokerEnv[s.broker].map((l) => `${l}\n`).join(""));
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(dir, "census.sql"), "SELECT 1;\nSELECT 2;\n");
  writeFileSync(join(dir, "fake-up.sh"), FAKE_UP, { mode: 0o755 });
  const envFile = join(dir, "stable.env");
  writeFileSync(envFile, `SERVER_PORT=8010\nPOSTGRES_PASSWORD=${SECRET}\n${s.project ? `COMPOSE_PROJECT_NAME=${s.project}\n` : ""}`, { mode: 0o600 });
  writeFileSync(join(bin, "docker"), RUNTIME_STUB, { mode: 0o755 });
  symlinkSync(join(bin, "docker"), join(bin, "podman"));
  writeFileSync(join(bin, "sleep"), `#!/bin/bash\necho "sleep $*" >> "$STUB_DIR/calls"\nexit 0\n`, { mode: 0o755 });
  return { dir, bin, trees, envFile, s: s as never };
}

/** One run of the real script against the stub runtime and the stub git; `args` may name @S@ for the sandbox, @ENV@ for the env file. */
async function run(settings: Settings, args: string[]): Promise<Run> {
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
    Bun.spawnSync([join(bin, "git"), "-C", REPO, "worktree", "add", "--detach", tree, NEW_SHA], { env });
    if (s.tree === "unreadable") chmodSync(join(tree, "db", "migrate.ts"), 0o600);
    if (s.tree === "closed-dir") chmodSync(join(tree, "deploy"), 0o700);
    writeFileSync(join(dir, "calls"), "");
  }
  const argv = args.map((a) => a.replaceAll("@S@", dir).replaceAll("@ENV@", envFile));
  const began = performance.now();
  const r = await spawned(["/bin/bash", "-c", `umask ${s.umask}; exec /bin/bash "$0" "$@" 2>&1`, SCRIPT, ...argv], { env, cwd: dir });
  return finish(r, began, dir, trees, tree, backups, envFile);
}

/** With OB1_TEST_TIMES=1, each run's time in the script, for finding a slow row: the calls it made, and its last line. */
const times: [number, string][] = [];
function finish(r: { exitCode: number; stdout: string; stderr: string }, began: number, dir: string, trees: string, tree: string, backups: string, envFile: string): Run {
  const ms = performance.now() - began;
  const state = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").trim() : "");
  const calls = readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
  const upArgv = existsSync(join(dir, "up-argv")) ? readFileSync(join(dir, "up-argv"), "utf8").split("\n").filter(Boolean) : null;
  times.push([ms, `${calls.length} calls; ${(r.stdout + r.stderr).trim().split("\n").at(-1)?.slice(0, 90)}`]);
  return { code: r.exitCode, out: r.stdout + r.stderr, dir, trees, tree, backups, calls, upArgv, envFile, state };
}

const ups = (r: Run) => r.calls.filter((c) => c === "canary.sh up").length;
const dumps = (r: Run) => (existsSync(r.backups) ? readdirSync(r.backups) : []);
const made = (r: Run) => r.calls.filter((c) => c.includes(" worktree add ")).length;
const at = (r: Run, re: RegExp) => r.calls.findIndex((c) => re.test(c));
/** Each call is there, and in this order. */
const inOrder = (r: Run, ...res: RegExp[]) => res.every((re) => at(r, re) >= 0) && res.every((re, i) => i === 0 || at(r, res[i - 1]) < at(r, re));
const BASE = ["--env-file", "@ENV@"];
const DONE = "done: open-brain-canary runs 9ba376633";

/** What every run must hold, whatever it was for: no call a stub did not know, no shell error, no secret, no open dump. */
function sound(name: string, r: Run): void {
  const stray = r.state("unexpected") || (/unbound variable|command not found|syntax error|bad substitution/.exec(r.out)?.[0] ?? "");
  const open = dumps(r).filter((f) => (statSync(join(r.backups, f)).mode & 0o077) !== 0);
  ok(!stray, `${name}: no call a stub did not expect and no shell error (${stray.split("\n")[0]})`);
  ok(![SECRET, "sbk_not-a-real-key", "not-a-real-relay-key", BROKER_URL].some((v) => r.out.includes(v)), `${name}: no setting's value read from a container or the env file is printed but the commit stamp`);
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
/** A refusal of steps 1 to 3: exit 2, the words "nothing was changed", and nothing made: no tree, no directory for the dump, no dump, no up. */
async function refused(name: string, settings: Settings, args: string[], says: string | RegExp): Promise<Run> {
  const r = await row(name, settings, args, { code: 2, says, ups: 0, dumps: 0, made: 0 });
  ok(r.out.includes("; nothing was changed.") && !existsSync(r.backups) && (settings.tree !== undefined && settings.tree !== "absent" || !existsSync(r.tree)), `${name}: says nothing was changed, and nothing was: no tree, no directory for the dump`);
  return r;
}
/** A stop from step 4 on, before the up: exit 1, "The canary is as it was", no up, and what was left is named. */
async function halted(name: string, settings: Settings, args: string[], says: string | RegExp, left: { tree: boolean; dumps: number }): Promise<Run> {
  const r = await row(name, settings, args, { code: 1, says, ups: 0, dumps: left.dumps });
  ok(r.out.includes("The canary is as it was.") && !r.out.includes("nothing was changed"), `${name}: says the canary is as it was, and does not say nothing was changed`);
  const was = settings.tree !== undefined && settings.tree !== "absent";
  ok(r.out.includes(`Left: the tree ${r.tree}, which this run made`) === left.tree && existsSync(r.tree) === (left.tree || was), `${name}: ${left.tree ? "names the tree this run made as left" : "names no tree as this run's, and leaves none it made"}`);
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
  ok(r.out.includes("main's first-parent commits between them, 2:") && r.out.includes("migrations it adds:\n    155_last.sql") && r.out.includes("deploy/ between the two: 2 files changed"), "it says what the target brings: the commits, the migration, deploy/'s changes");
  ok(r.out.includes(`now: 4290 thoughts, highest migration 154_stale_parts.sql, schema_version 2.2.0; the dump would go to ${r.backups}`), "it says where the canary stands before, and where the dump goes");
  ok(r.out.includes("thoughts 4290 before, 4290 after; highest migration 154_stale_parts.sql before, 155_last.sql after; schema_version 2.2.0 before, 2.2.0 after"), "it says the thoughts, the ledger and schema_version before and after");
  ok(["api", "mcp", "coordinator"].every((s) => r.out.includes(`▸ ${s} runs ${NEW}`)), "it names each of the three services at the target");
  ok(r.out.includes(`the tree it ran from before, ${join(r.dir, "trees", "canary-old")}, is left where it is`), "it says the old tree is left");
  ok(!r.out.includes("-dirty") && !r.out.includes("did not finish") && !r.out.includes("slot broker"), "no note for a build from a changed tree, an unfinished upgrade or a broker, where there is none");
  ok(inOrder(r, / fetch --quiet origin$/, /rev-parse --verify --quiet 9ba376633/, /merge-base --is-ancestor .* origin\/main$/, /psql .*count\(\*\) FROM thoughts/, / worktree add /, /pg_dump/, /^canary\.sh up$/),
    "the fetch, then the target, then main's check, then the database read, then the tree, then the dump, then the up");
  ok(at(r, / worktree add /) > r.calls.map((c, i) => (/exec cid-postgres-0 psql/.test(c) ? i : -1)).filter((i) => i >= 0)[2], "all three reads of the database come before the tree is made");
  ok(r.calls.filter((c) => /^sleep /.test(c)).length === 0, "no wait where no broker is asked");
  // What the tree's canary.sh was handed, and that the real canary.sh takes it: with the env file gone, the real
  // one refuses for the file, having read every argument; with one argument it does not know, it says so.
  ok(JSON.stringify(r.upArgv) === JSON.stringify(["--env-file", r.envFile, "--runtime", "docker", "up", "--no-refresh"]), `the tree's canary.sh is handed the env file, the runtime, up and --no-refresh (${JSON.stringify(r.upArgv)})`);
  const env = { PATH: `${join(r.dir, "bin")}:/usr/bin:/bin`, HOME: join(r.dir, "home"), STUB_DIR: r.dir, TMPDIR: r.dir };
  const real = (argv: string[]) => { const p = Bun.spawnSync(["/bin/bash", CANARY_SH, ...argv], { env, stdout: "pipe", stderr: "pipe" }); return { code: p.exitCode, err: p.stderr.toString() }; };
  const handed = (r.upArgv ?? []).map((a) => (a === r.envFile ? join(r.dir, "no-such.env") : a));
  const taken = await real(handed), unknown = await real([...handed, "--no-such-flag"]);
  ok(taken.code === 2 && /no env file at/.test(taken.err) && !/unknown argument/.test(taken.err), `the real canary.sh takes every argument the script hands it (exit ${taken.code}: ${taken.err.split("\n")[0]})`);
  ok(unknown.code === 2 && /unknown argument: --no-such-flag/.test(unknown.err), "…and names one it does not know, so that row can fail");
});
T(async () => { await row("main as the target", {}, ["main"], { code: 0, says: DONE, ups: 1, dumps: 1 }); });
T(async () => { await row("the full commit as the target", {}, [NEW_SHA], { code: 0, says: DONE, ups: 1 }); });
T(async () => { await row("a tag as the target", {}, ["v2.3.0"], { code: 0, says: DONE, ups: 1 }); });
T(async () => {
  const r = await row("under the usual umask", { umask: "022" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 });
  ok(dumps(r).length === 1 && (statSync(join(r.backups, dumps(r)[0])).mode & 0o777) === 0o600 && (statSync(r.backups).mode & 0o777) === 0o700, "…the dump is 0600 and its directory 0700 by the script's own doing");
});
T(async () => {
  const r = await row("--backups names another place", {}, ["--backups", "@S@/elsewhere/dumps", "9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 });
  ok(!existsSync(join(r.dir, "home", ".local")), "…and nothing is made under HOME");
});
T(async () => {
  const r = await row("XDG_DATA_HOME places the dump", { env: { XDG_DATA_HOME: "@S@/elsewhere/xdg" } }, ["9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 });
  ok(r.backups === join(r.dir, "elsewhere", "xdg", "open-brain", "backups") && !existsSync(join(r.dir, "home", ".local")), "…under it, and nothing under HOME");
});
T(async () => { await row("with neither HOME nor XDG_DATA_HOME, --backups serves", { noHome: true }, ["--backups", "@S@/elsewhere/dumps", "9ba376633"], { code: 0, says: DONE, ups: 1, dumps: 1 }); });
T(async () => {
  const r = await row("--trees names another place", {}, ["--trees", "@S@/elsewhere", "9ba376633"], { code: 0, says: DONE, ups: 1, made: 1 });
  ok(existsSync(join(r.dir, "elsewhere", "canary-9ba3766", "deploy", "canary.sh")) && !existsSync(join(r.dir, "trees", "canary-9ba3766")), "the tree is made there, not beside the old one");
});
T(async () => { await row("--trees serves where the api names no tree", { workdir: "unset" }, ["--trees", "@S@/elsewhere", "9ba376633"], { code: 0, says: DONE, ups: 1, made: 1 }); });
T(async () => {
  const r = await row("--runtime podman", {}, ["--runtime", "podman", "9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(!existsSync(join(r.dir, "calls.docker")) && existsSync(join(r.dir, "calls.podman")) && r.upArgv?.[3] === "podman", "every call goes to podman, and canary.sh is handed it");
});
T(async () => {
  const r = await row("a stable whose env file names its project", { project: "ob1b" }, ["9ba376633"], { code: 0, says: "done: ob1b-canary runs 9ba376633", ups: 1, dumps: 1 });
  ok(dumps(r)[0]?.startsWith("ob1b-canary-before-"), "the canary is the one canary.sh names for that env file, and the dump carries its name");
});
T(async () => { await row("a tree already there, at the target and clean, is used", { tree: "present" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, made: 0 }); });
T(async () => { await row("two containers a service: the first is read", { twins: "yes" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }); });
T(async () => {
  const r = await row("the shell's OB1_GIT_SHA is not handed to canary.sh", { env: { OB1_GIT_SHA: "anything" } }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.state("up-shell-stamp") === "", "canary.sh's up sees none");
});

T(async () => {
  const { dir, bin, trees, envFile } = sandbox({});
  writeFileSync(join(bin, "git"), GIT_STUB, { mode: 0o755 });
  writeFileSync(join(dir, "treepath"), `${join(trees, "canary-9ba3766")}\n`);
  mkdirSync(join(dir, "elsewhere", "deploy"), { recursive: true });
  const env = { PATH: `${bin}:/usr/bin:/bin`, STUB_DIR: dir, STUB_REPO: REPO, TMPDIR: dir, HOME: join(dir, "home"), CDPATH: join(dir, "elsewhere") };
  const began = performance.now();
  const p = await spawned(["/bin/bash", "-c", `export CDPATH; exec /bin/bash deploy/canary-upgrade.sh --env-file "$0" 9ba376633 2>&1`, envFile], { env, cwd: REPO });
  const r = finish(p, began, dir, trees, join(trees, "canary-9ba3766"), join(dir, "home", ".local", "share", "open-brain", "backups"), envFile);
  held("run as deploy/canary-upgrade.sh under a CDPATH that holds another deploy/", r, { code: 0, says: DONE, ups: 1 });
});

// ── --from ───────────────────────────────────────────────────────────────────
T(async () => { await row("--from, the canary's commit in short", {}, ["--from", "0d9509268", "9ba376633"], { code: 0, says: DONE, ups: 1 }); });
T(async () => { await row("--from, the canary's commit in full", {}, ["--from", OLD_SHA, "9ba376633"], { code: 0, says: DONE, ups: 1 }); });
T(async () => { await row("--from, the canary's whole stamp", {}, ["--from", OLD, "9ba376633"], { code: 0, says: DONE, ups: 1 }); });
T(async () => { await refused("--from, another commit", {}, ["--from", "cae917404", "9ba376633"], "it moved since this command was written"); });
T(async () => { await refused("--from, the tag the stamp begins with", {}, ["--from", "v2.2.0", "9ba376633"], "open-brain-canary runs v2.2.0-729-g0d9509268, not v2.2.0: it moved"); });
T(async () => { await refused("--from, a part of the stamp that names no commit", {}, ["--from", "729", "9ba376633"], "--from: 729 is neither open-brain-canary's stamp"); });
T(async () => { await refused("--plan, with --from another commit", {}, ["--plan", "--from", "cae917404", "9ba376633"], "it moved since this command was written"); });
T(async () => { await row("a command run again after it succeeded", { start: NEW }, ["--from", "0d9509268", "9ba376633"], { code: 0, says: `already runs ${NEW}: nothing to upgrade`, ups: 0, dumps: 0, made: 0 }); });

// ── Stamps of other shapes ───────────────────────────────────────────────────
T(async () => { await row("a stamp git does not read whole, read by its sha", { start: "v9.9.9-5-g0d9509268" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }); });
T(async () => { await row("a bare sha as the stamp", { start: "0d9509268" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }); });
T(async () => { await row("a full sha as the stamp", { start: OLD_SHA }, ["9ba376633"], { code: 0, says: DONE, ups: 1 }); });
T(async () => {
  const r = await row("a target on a tag, whose stamp is the tag alone", { newstamp: "v2.3.0" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("▸ api runs v2.3.0"), "the after-check reads the tag as the target's commit");
});
T(async () => { await row("a stamp of seven digits after the up, fewer than the nine the script prints", { newstamp: "v2.2.0-771-g9ba3766" }, ["9ba376633"], { code: 0, says: "▸ api runs v2.2.0-771-g9ba3766", ups: 1 }); });
T(async () => { await row("a stamp after the up that names another commit", { newstamp: "v2.2.0-800-gcae917404" }, ["9ba376633"], { code: 1, says: "open-brain-canary's api does not run 9ba376633 (its stamp: v2.2.0-800-gcae917404)", ups: 1 }); });
T(async () => { await refused("a stamp that names no commit", { start: "unknown" }, ["9ba376633"], "open-brain-canary's stamp, unknown, names no commit"); });
T(async () => { await refused("an api with no stamp", { stamps: { api: "" } }, ["9ba376633"], "carries no commit stamp"); });
T(async () => {
  const r = await row("a canary built from a tree with changes, at the target's commit", { start: `${NEW}-dirty` }, ["9ba376633"], { code: 0, says: "its stamp ends -dirty", ups: 1 });
  ok(r.out.includes("main's first-parent commits between them, 0:\n▸") && !r.out.includes("did not finish"), "…brings no commit, lists none, and is upgraded to the clean tree all the same");
});
T(async () => { await refused("a canary built from a tree with changes, and a target that does not contain it", { start: `${OLD}-dirty`, ancestor: "no" }, ["9ba376633"], "that would be a rollback"); });

// ── Already there, and an upgrade that did not finish ────────────────────────
T(async () => { await row("already upgraded", { start: NEW }, ["9ba376633"], { code: 0, says: `open-brain-canary already runs ${NEW}: nothing to upgrade`, ups: 0, dumps: 0, made: 0 }); });
T(async () => { await row("--plan on a canary already there", { start: NEW }, ["--plan", "9ba376633"], { code: 0, says: "already runs", ups: 0, made: 0 }); });
T(async () => {
  const r = await row("the api at the target, the coordinator stopped", { start: NEW, stopped: ["coordinator"] }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(r.out.includes("not every service runs the target yet (to go: coordinator): an upgrade that did not finish is gone on with"), "it says which service is to go, and finishes the upgrade");
});
T(async () => { await row("the api at the target, the MCP server behind", { start: NEW, stamps: { mcp: OLD } }, ["9ba376633"], { code: 0, says: "to go: mcp", ups: 1 }); });
T(async () => { await row("the api at the target, no coordinator at all", { start: NEW, absent: ["coordinator"] }, ["--plan", "9ba376633"], { code: 0, says: "to go: coordinator", ups: 0 }); });
T(async () => {
  const r = await row("a stopped canary is still a canary", { stopped: ["api", "mcp", "coordinator"] }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok(!r.out.includes("no canary to upgrade"), "its stamp is read from the stopped containers");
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
  const r = await row("--plan where no migration is added and deploy/ is as it was", { added: "none", deploystat: "none" }, ["--plan", "9ba376633"], { code: 0, says: "no migration added: the ledger's highest stays 155_last.sql", ups: 0 });
  ok(r.out.includes("deploy/ between the two: no change"), "…and says deploy/ did not change");
});
T(async () => { await refused("--plan, a rollback", { ancestor: "no" }, ["--plan", "9ba376633"], "that would be a rollback"); });
T(async () => { await refused("--plan, a target off main", { onmain: "no" }, ["--plan", "9ba376633"], "is not on origin/main"); });
T(async () => { await refused("--plan, a tree already there at another commit", { tree: "stale" }, ["--plan", "9ba376633"], `is not at ${NEW_SHA}`); });
T(async () => { await refused("--plan, a canary whose database cannot be read", { reads: "count-fails" }, ["--plan", "9ba376633"], "database could not be read"); });

// ── Refusals of steps 1 to 3: nothing was changed ────────────────────────────
T(async () => { await refused("a rollback", { ancestor: "no" }, ["9ba376633"], "does not contain open-brain-canary's commit, 0d9509268: that would be a rollback, or the canary runs a commit that is not main's"); });
T(async () => { await refused("a target off main", { onmain: "no" }, ["9ba376633"], "9ba376633 is not on origin/main"); });
T(async () => { await refused("a target that names no commit", {}, ["deadbeef"], "deadbeef names no commit"); });
T(async () => { await refused("no canary", { api: "gone" }, ["9ba376633"], "has no api container, running or stopped: there is no canary to upgrade"); });
T(async () => { await refused("a runtime that does not answer", { runtime: "down" }, ["9ba376633"], "docker does not answer"); });
T(async () => { await refused("canary.sh cannot name the canary", { names: "fails" }, ["9ba376633"], "canary.sh could not name the canary"); });
T(async () => { await refused("the remote cannot be fetched", { fetch: "fails" }, ["9ba376633"], "origin could not be fetched (git's reason above)"); });
T(async () => { await refused("the remote cannot be fetched, for a plan", { fetch: "fails" }, ["--plan", "9ba376633"], "origin could not be fetched"); });
T(async () => { await refused("commits git cannot list", { log: "fails" }, ["9ba376633"], "main's commits between the two could not be listed (git's reason above)");
refused("a target with no migration", { migrations: "none" }, ["9ba376633"], "holds no migration under db/migrations"); });
T(async () => { await refused("a tree others cannot read", { tree: "unreadable" }, ["9ba376633"], /is not readable by others \(.*db\/migrate\.ts, for one\)/); });
T(async () => { await refused("a tree with a directory others cannot enter", { tree: "closed-dir" }, ["9ba376633"], /is not readable by others \(.*canary-9ba3766\/deploy, for one\)/); });
T(async () => { await refused("a tree with changes", { tree: "dirty" }, ["9ba376633"], "has changes"); });
T(async () => { await refused("a tree at another commit", { tree: "stale" }, ["9ba376633"], `is not at ${NEW_SHA}`); });
T(async () => { await refused("something there that is no tree", { tree: "notgit" }, ["9ba376633"], "is there and is no tree of this repository's"); });
T(async () => { await refused("a dangling link where the tree would be", { tree: "dangling" }, ["9ba376633"], "is there and is no tree of this repository's"); });
T(async () => { await refused("no place for the tree", { workdir: "unset" }, ["9ba376633"], "name one with --trees"); });
T(async () => { await refused("--trees that is no directory", {}, ["--trees", "@S@/none", "9ba376633"], "no directory"); });
T(async () => { await refused("no Postgres container", { postgres: "gone" }, ["9ba376633"], "has no postgres container"); });
T(async () => { await refused("a Postgres that does not answer", { stopped: ["postgres"] }, ["9ba376633"], "Postgres does not answer"); });
T(async () => { await refused("a Postgres that names no database", { dbname: "" }, ["9ba376633"], "names no database"); });
T(async () => { await refused("a database that cannot be read", { reads: "count-fails" }, ["9ba376633"], "database could not be read"); });
T(async () => { await refused("a ledger that cannot be read", { reads: "top-fails" }, ["9ba376633"], "ledger could not be read"); });
T(async () => { await refused("a schema_version that cannot be read", { reads: "version-fails" }, ["9ba376633"], "schema_version could not be read"); });
T(async () => {
  const r = await row("--main names another branch", { mainref: "upstream/trunk" }, ["--main", "upstream/trunk", "main"], { code: 0, says: DONE, ups: 1 });
  ok(r.calls.some((c) => / fetch --quiet upstream$/.test(c)) && r.calls.some((c) => / merge-base --is-ancestor [0-9a-f]+ upstream\/trunk$/.test(c)) && !r.calls.some((c) => /origin/.test(c)), "its remote is fetched, `main` is its head, and the target is held to it: origin is never named");
});
T(async () => { await refused("--main, and a target that is not on it", { mainref: "upstream/trunk", onmain: "no" }, ["--main", "upstream/trunk", "9ba376633"], "9ba376633 is not on upstream/trunk"); });
T(async () => {
  const r = await run({}, ["--env-file", "@S@/none.env", "9ba376633"]);
  // canary.sh would refuse the same file a moment later: this is the script's own refusal, before it asks canary.sh.
  ok(r.code === 2 && /no env file at/.test(r.out) && !r.out.includes("could not name the canary") && r.calls.length === 0, `no env file is refused by the script itself, before anything is asked (exit ${r.code})`);
});
for (const [name, args, says] of [
  ["no target", [], /deploy\/canary-upgrade\.sh \[options\] TARGET/],
  ["two targets", ["a", "b"], /one TARGET/],
  ["an option it does not know", ["--refresh", "main"], /unknown argument: --refresh/],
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
T(async () => {
  const r = await run({ noHome: true }, [...BASE, "--plan", "9ba376633"]);
  ok(r.code === 2 && r.out.includes("neither XDG_DATA_HOME nor HOME is set: name the dump's directory with --backups") && r.calls.length === 0, "with neither HOME nor XDG_DATA_HOME, and no --backups, it says so before anything is asked");
});
T(async () => {
  const r = await run({}, ["--help"]);
  ok(r.code === 2 && r.out.includes("Upgrade a standing canary in place") && !r.out.includes("set -euo"), "--help prints the header, and none of the script");
});

// ── A stop from step 4 on, before the up: the canary is as it was ────────────
T(async () => { await halted("a tree this run made that others cannot read", { add: "closed" }, ["9ba376633"], /canary-9ba3766 is not readable by others \(.*\/deploy, for one\)/, { tree: true, dumps: 0 });
halted("a tree git will not make", { add: "fails" }, ["9ba376633"], "git could not make", { tree: false, dumps: 0 }); });
T(async () => { await halted("a dump that fails", { dump: "fails" }, ["9ba376633"], "the dump failed or came out empty, and was removed", { tree: true, dumps: 0 }); });
T(async () => { await halted("an empty dump", { dump: "empty" }, ["9ba376633"], "the dump failed or came out empty, and was removed", { tree: true, dumps: 0 }); });
T(async () => { await halted("a dump cut short", { dump: "partial" }, ["9ba376633"], "the dump failed or came out empty, and was removed", { tree: true, dumps: 0 }); });
T(async () => { await halted("a dump's directory that cannot be made", {}, ["--backups", "/dev/null/dumps", "9ba376633"], "the dump's directory, /dev/null/dumps, could not be made", { tree: true, dumps: 0 }); });
T(async () => {
  const r = await halted("a dump that fails, the tree already there", { dump: "fails", tree: "present" }, ["9ba376633"], "the dump failed", { tree: false, dumps: 0 });
  ok(existsSync(r.tree), "…the tree that was there before is still there, and is not called this run's");
});
T(async () => {
  const r = await row("the canary moved while this ran", { moves: "yes" }, ["9ba376633"], { code: 1, says: "ran v2.2.0-729-g0d9509268 when this began and runs v2.2.0-800-gcae917404 now: it moved while this ran", ups: 0, dumps: 1 });
  ok(r.out.includes("The canary is as it was.") && r.out.includes(`Left: the tree ${r.tree}, which this run made; the dump ${join(r.backups, dumps(r)[0])}.`), "…and the tree and the dump it leaves are named");
});

// ── canary.sh's up fails ─────────────────────────────────────────────────────
T(async () => {
  const r = await row("canary.sh up refuses", { upfail: "refuse2" }, ["9ba376633"], { code: 1, says: "canary.sh up exited 2: its lines above say what it left", ups: 1, dumps: 1 });
  ok(r.out.includes(`The tree is ${r.tree} and the dump is ${join(r.backups, dumps(r)[0])}`) && r.out.includes("open-brain-canary's api does not run 9ba376633") && !r.out.includes("done:"), "the exit is 1, not canary.sh's 2; the tree and the dump are named; the checks say the canary still runs the old commit");
});
T(async () => {
  const r = await row("canary.sh up fails midway", { upfail: "midway1" }, ["9ba376633"], { code: 1, says: "canary.sh up exited 1", ups: 1 });
  ok(r.out.includes(`▸ api runs ${NEW}`) && r.out.includes("open-brain-canary's coordinator does not run 9ba376633") && !r.out.includes("done:"), "the checks say which services moved and which did not");
  // …and the same command again, on what that left, goes on rather than calling it done.
  const again = await row("the same command after that", { start: NEW, stamps: { coordinator: OLD }, stopped: ["coordinator"], tree: "present" }, ["9ba376633"], { code: 0, says: DONE, ups: 1, made: 0 });
  ok(again.out.includes("to go: coordinator"), "it says the coordinator is to go, and finishes");
});
T(async () => {
  const r = await row("canary.sh up exits 1 after the whole upgrade", { upfail: "held1" }, ["9ba376633"], { code: 1, says: "canary.sh up exited 1", ups: 1 });
  ok(["api", "mcp", "coordinator"].every((s) => r.out.includes(`▸ ${s} runs ${NEW}`)) && r.out.includes("highest migration 154_stale_parts.sql before, 155_last.sql after") && !r.out.includes("done:"), "the checks still run and hold, and the exit is 1 for the up");
});

// ── The checks after ─────────────────────────────────────────────────────────
T(async () => { await row("a service left behind", { behind: "mcp" }, ["9ba376633"], { code: 1, says: `open-brain-canary's mcp does not run 9ba376633 (its stamp: ${OLD})`, ups: 1 }); });
T(async () => { await row("a service gone after it", { behind: "gone-coordinator" }, ["9ba376633"], { code: 1, says: "open-brain-canary has no coordinator container", ups: 1 }); });
T(async () => { await row("a service built from the target and not running", { behind: "stopped-mcp" }, ["9ba376633"], { code: 1, says: "open-brain-canary's mcp is built from 9ba376633 and is not running", ups: 1 }); });
T(async () => { await row("a stamp from a tree with changes after the up", { newstamp: `${NEW}-dirty` }, ["9ba376633"], { code: 1, says: `open-brain-canary's api does not run 9ba376633 (its stamp: ${NEW}-dirty)`, ups: 1 }); });
T(async () => { await row("the ledger short of the target", { top: "154_stale_parts.sql" }, ["9ba376633"], { code: 1, says: "the ledger's highest migration is 154_stale_parts.sql and the target's last is 155_last.sql", ups: 1 }); });
T(async () => { await row("fewer thoughts after", { thoughtsAfter: "4000" }, ["9ba376633"], { code: 1, says: "fewer thoughts than before (4290 -> 4000)", ups: 1 }); });
T(async () => { await row("the thoughts unread after", { readsAfter: "count-fails" }, ["9ba376633"], { code: 1, says: "the canary's thoughts could not be counted after the upgrade", ups: 1 }); });
T(async () => { await row("the ledger unread after", { readsAfter: "top-fails" }, ["9ba376633"], { code: 1, says: "the ledger's highest migration is unread and the target's last is 155_last.sql", ups: 1 }); });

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
  const r = await row("a census that fails", { census: "fails" }, ["--sql", "@S@/census.sql", "9ba376633"], { code: 0, says: DONE, ups: 1 });
  ok((r.out.match(/ {4}not read/g) ?? []).length === 2 && r.out.includes("cannot execute INSERT in a read-only transaction"), "it says so both times, with psql's reason, and stops nothing");
});

// ── The host's slot broker ───────────────────────────────────────────────────
T(async () => { await row("on the broker with a pass to run, answered", { broker: "passes" }, ["9ba376633"], { code: 0, says: "the host's slot broker: slot relay: the broker answers", ups: 1 }); });
T(async () => { await row("on the broker with an api to listen for, answered", { broker: "api" }, ["9ba376633"], { code: 0, says: "the host's slot broker: slot relay: the broker answers", ups: 1 }); });
T(async () => {
  const r = await row("on the broker, answered at the third read", { broker: "passes", answersAt: "3" }, ["9ba376633"], { code: 0, says: "the host's slot broker: slot relay: the broker answers", ups: 1 });
  ok(r.state("logreads") === "3" && r.calls.filter((c) => c === "sleep 2").length === 2, "it reads the log three times, two seconds apart");
});
T(async () => {
  const r = await row("on the broker, not answered", { broker: "passes", answersAt: "never" }, ["9ba376633"], { code: 1, says: "the host's slot broker has not answered the coordinator's relay in a minute", ups: 1 });
  ok(r.state("logreads") === "30" && r.calls.filter((c) => c === "sleep 2").length === 30, "after thirty reads two seconds apart");
});
for (const [name, broker] of [["the broker's URL without its key", "url-only"], ["the broker's settings, no pass and no api to listen for", "idle"], ["no broker", "unset"]] as const) {
  T(async () => {
    const r = await row(name, { broker, answersAt: "never" }, ["9ba376633"], { code: 0, says: DONE, ups: 1 });
    ok(!r.out.includes("slot broker") && r.state("logreads") === "", `${name}: the coordinator holds no relay, and is asked nothing about one`);
  });
}

// ════ Part 2: real git ════════════════════════════════════════════════════════
const git = Bun.which("git", { PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin" });
ok(git !== null, "git is on PATH (/usr/bin, /bin, /usr/local/bin or /opt/homebrew/bin): part 2 needs it");
if (git) {
  const G = join(root, "real");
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
  chmodSync(join(clone, "deploy", "canary-upgrade.sh"), 0o755);

  /** One run against the scratch repository: the canary starts at `from`, its services stamped as canary.sh would. */
  const real = async (name: string, from: string, settings: Settings, args: string[], before?: (r: { dir: string; trees: string; clone: string }) => void): Promise<Run & { clone: string }> => {
    const to = args.at(-1) ?? "";
    const tops: Record<string, string> = { [m2]: "002_b.sql", [m3]: "002_b.sql", "v1.1": "002_b.sql", [m4]: "003_b.sql", [m5]: "004_c.sql", main: "004_c.sql" };
    const { dir, bin, trees, envFile, s } = sandbox({ start: describe(from), newstamp: "describe", top: tops[to] ?? "none", ...settings });
    const backups = join(dir, "home", ".local", "share", "open-brain", "backups");
    // A clone of its own, copied from the one made above before any tree was added to it: the rows run at once, and
    // each makes and registers trees.
    const own = join(dir, "repo");
    cpSync(clone, own, { recursive: true });
    before?.({ dir, trees, clone: own });
    const env = { ...genv, PATH: `${bin}:${dirname(git)}:/usr/bin:/bin`, HOME: join(dir, "home"), STUB_DIR: dir, TMPDIR: dir };
    const argv = ["--env-file", envFile, ...args].map((a) => a.replaceAll("@S@", dir));
    const began = performance.now();
    const r = await spawned(["/bin/bash", "-c", `umask ${s.umask}; exec /bin/bash "$0" "$@" 2>&1`, join(own, "deploy", "canary-upgrade.sh"), ...argv], { env, cwd: dir });
    let tip = "";
    try { tip = g(clone, "rev-parse", "--verify", "--quiet", `${to === "main" ? "origin/main" : to}^{commit}`); } catch { tip = ""; }
    void name;
    return { ...finish(r, began, dir, trees, join(trees, `canary-${tip.slice(0, 7)}`), backups, envFile), clone: own };
  };
  const short = (c: string) => c.slice(0, 9);

  T(async () => {
    const r = held("real git: the upgrade to main", await real("up", c1, {}, ["main"]), { code: 0, says: `done: open-brain-canary runs ${short(m5)}`, ups: 1, dumps: 1 });
    ok(describe(m5) === "v1.2-gold" || /-g[0-9a-f]{7}$/.test(describe(m5)), `the stamp is git's own (${describe(m5)})`);
    ok(g(r.tree, "rev-parse", "HEAD") === m5 && g(r.clone, "worktree", "list").includes(r.tree), "the tree is a worktree of the repository, at the target");
    ok(r.out.includes("between them, 4:") && (r.out.match(/^ {4}[0-9a-f]{7,} Merge /gm) ?? []).length === 4, "main's four merges are listed, by the first-parent line");
    ok(r.out.includes("migrations it adds:\n    003_b.sql\n    004_c.sql\n") && !r.out.includes("002_b.sql"), "a migration renamed between the two is listed under its new name, and its old one is not");
    ok(/deploy\/ between the two: 1 file changed/.test(r.out), "deploy/'s change is counted");
    ok((statSync(join(r.tree, "db")).mode & 0o777) === 0o755 && (statSync(join(r.tree, "db", "migrate.ts")).mode & 0o777) === 0o644, "under the caller's umask 077 git makes the tree 0755 and 0644");
  });
  T(async () => {
    // A small repository abbreviates to seven digits: the stamp after the up holds fewer than the nine the script prints.
    const r = held("real git: a seven-digit stamp", await real("abbrev", c1, {}, [m4]), { code: 0, says: `done: open-brain-canary runs ${short(m4)}`, ups: 1 });
    ok(/▸ api runs v1\.1-2-g[0-9a-f]{7}\n/.test(r.out), `the after-check takes a stamp of seven digits for the target's commit (${describe(m4)})`);
  });
  T(async () => {
    const r = held("real git: a target exactly on a tag", await real("tag", c1, {}, [m3]), { code: 0, says: `done: open-brain-canary runs ${short(m3)}`, ups: 1 });
    ok(r.out.includes("▸ api runs v1.1\n"), "the stamp is the bare tag, and the after-check takes it for the target's commit");
  });
  T(async () => {
    // The script runs git with -C the repository: a --trees left relative would be made under the repository.
    const r = held("real git: --trees given relative to the caller's directory", await real("reltrees", c1, {}, ["--trees", "kept", m2], ({ dir }) => { mkdirSync(join(dir, "kept")); }), { code: 0, says: `done: open-brain-canary runs ${short(m2)}`, ups: 1 });
    ok(existsSync(join(r.dir, "kept", `canary-${m2.slice(0, 7)}`, "deploy", "canary.sh")) && !existsSync(join(r.clone, "kept")), "the tree is made under the caller's directory, and nothing under the repository");
  });
  T(async () => { held("real git: a target given as a tag", await real("bytag", c1, {}, ["v1.1"]), { code: 0, says: `done: open-brain-canary runs ${short(m3)}`, ups: 1 }); });
  T(async () => { held("real git: a canary whose stamp is a tag with -g in its name", await real("gold", m5, {}, ["--plan", "main"]), { code: 0, says: "open-brain-canary already runs v1.2-gold: nothing to upgrade", ups: 0 }); });
  T(async () => { held("real git: --from, the full commit", await real("from", c1, {}, ["--from", c1, m3]), { code: 0, says: "done:", ups: 1 }); });
  T(async () => { held("real git: --from, the tag the canary is on", await real("fromtag", c1, {}, ["--from", "v1.0", m3]), { code: 0, says: "done:", ups: 1 }); });
  T(async () => { held("real git: --from, another commit", await real("fromother", c1, {}, ["--from", m2, m3]), { code: 2, says: "it moved since this command was written; nothing was changed.", ups: 0, dumps: 0 }); });
  T(async () => { held("real git: a rollback", await real("rollback", m5, {}, [m3]), { code: 2, says: "that would be a rollback", ups: 0, dumps: 0 }); });
  T(async () => { held("real git: a target on a side branch", await real("side", c1, {}, [side]), { code: 2, says: `${short(side)} is not on origin/main; nothing was changed.`, ups: 0, dumps: 0 }); });
  T(async () => { held("real git: a canary on a side branch", await real("fromside", side, {}, ["main"]), { code: 2, says: "or the canary runs a commit that is not main's", ups: 0, dumps: 0 }); });
  T(async () => { held("real git: a target git does not know", await real("unknown", c1, {}, ["0123456789abcdef"]), { code: 2, says: "names no commit", ups: 0, dumps: 0 }); });
  T(async () => {
    const r = held("real git: a plan", await real("plan", c1, {}, ["--plan", m5]), { code: 0, says: "a plan only: nothing was changed", ups: 0, dumps: 0 });
    ok(!existsSync(r.tree) && !g(r.clone, "worktree", "list").includes(r.trees), "no tree is made and none is registered");
  });
  T(async () => {
    // A tree removed by hand stays registered: git refuses to make it again, and says how to forget it.
    const r = held("real git: a tree removed by hand", await real("stale", c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", join(trees, `canary-${m2.slice(0, 7)}`), m2); rmSync(join(trees, `canary-${m2.slice(0, 7)}`), { recursive: true, force: true }); }),
      { code: 1, says: "git could not make", ups: 0, dumps: 0 });
    ok(r.out.includes("already registered worktree") && r.out.includes("The canary is as it was.") && !r.out.includes("Left:"), "git's own reason is shown, the canary is as it was, and nothing is left");
  });
  T(async () => {
    const r = held("real git: a tree already there at another commit", await real("elsewhere", c1, {}, [m2], ({ trees, clone }) => { g(clone, "worktree", "add", "-q", "--detach", join(trees, `canary-${m2.slice(0, 7)}`), m3); }),
      { code: 2, says: `is not at ${m2}; nothing was changed.`, ups: 0, dumps: 0 });
    ok(g(r.tree, "rev-parse", "HEAD") === m3, "the tree is left as it was");
  });
  T(async () => { held("real git: a tree with an untracked file", await real("untracked", c1, {}, [m2], ({ trees, clone }) => { const t = join(trees, `canary-${m2.slice(0, 7)}`); g(clone, "worktree", "add", "-q", "--detach", t, m2); writeFileSync(join(t, "stray.txt"), "x\n"); }),
    { code: 2, says: "has changes; nothing was changed.", ups: 0, dumps: 0 }); });
  T(async () => { held("real git: a tree made under umask 077", await real("closed", c1, {}, [m2], ({ trees, clone }) => { const t = join(trees, `canary-${m2.slice(0, 7)}`); g(clone, "worktree", "add", "-q", "--detach", t, m2); chmodSync(join(t, "deploy"), 0o700); }),
    { code: 2, says: /is not readable by others \(.*\/deploy, for one\)/, ups: 0, dumps: 0 }); });
  T(async () => {
    // The one refusal the real canary.sh never brings about: its `names` answering without a canary's line. The
    // clone's canary.sh is put aside for one that does.
    held("a canary.sh whose names prints no canary", await real("nonames", c1, {}, ["--plan", m2], ({ clone }) => { writeFileSync(join(clone, "deploy", "canary.sh"), "#!/bin/bash\necho 'stable    open-brain'\n", { mode: 0o755 }); }),
      { code: 2, says: "canary.sh names printed no canary for", ups: 0, dumps: 0 });
  });
  T(async () => {
    held("real git: a remote that cannot be fetched", await real("nofetch", c1, {}, ["--plan", m2], ({ clone }) => { g(clone, "remote", "set-url", "origin", join(G, "no-such.git")); }), { code: 2, says: "origin could not be fetched (git's reason above); nothing was changed.", ups: 0, dumps: 0 });
  });
}

// The rows, several at once: as many as the machine has processors, eight at most.
const t0 = performance.now();
{
  const lanes = Math.max(1, Math.min(8, navigator.hardwareConcurrency || 4, Number(process.env.OB1_TEST_LANES) || 8));
  let next = 0;
  await Promise.all(Array.from({ length: lanes }, async () => { while (next < tasks.length) await tasks[next++](); }));
}
if (process.env.OB1_TEST_TIMES === "1") {
  console.log(`${times.length} runs of the script, ${Math.round(times.reduce((a, [ms]) => a + ms, 0))} ms in them, ${Math.round(performance.now() - t0)} ms on the clock`);
  for (const [ms, what] of [...times].sort((a, b) => b[0] - a[0]).slice(0, 12)) console.log(`  ${Math.round(ms)} ms  ${what}`);
}
console.log(`test-canary-upgrade: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

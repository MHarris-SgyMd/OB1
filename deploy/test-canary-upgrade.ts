#!/usr/bin/env bun
/**
 * test-canary-upgrade.ts — deploy/canary-upgrade.sh against a stub runtime and a stub git (SMD-4605), hermetic.
 *
 * The script under test is the real file, beside the real canary.sh, with a stub `docker` (and `podman`), `git`
 * and `sleep` first on PATH and nothing else of the caller's environment. The stubs answer the calls the script
 * makes, log each one, and fail loudly on any other; the tree `git worktree add` "makes" holds a canary.sh that
 * records the arguments it was handed and moves the stub's services to the target. So each row reads what the
 * script did and did not do without a container, a repository or a brain: which refusal came before any change,
 * whether a dump was made and with which mode, how often canary.sh's up ran and with what.
 *
 * Two things here are canary.sh's own, not a stub's: `canary.sh names` runs for real against the stub runtime, since
 * the script takes the canary's project from it; and the arguments the script hands the tree's canary.sh are then
 * given to the real canary.sh, which must take every one of them.
 *
 *   bun deploy/test-canary-upgrade.ts
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, "canary-upgrade.sh");
const CANARY_SH = join(HERE, "canary.sh");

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
const SECRET = "never-print-this-password";

/** What a scenario sets before the script runs: the stub's state, one file a setting. */
type Settings = {
  start?: string;            // the stamp api, mcp and coordinator carry at the start
  behind?: string;           // a service canary.sh's up leaves at its old stamp, or "gone-coordinator"
  tree?: "absent" | "present" | "unreadable" | "dirty" | "stale"; // the target's tree before the run (stale: at another commit)
  ancestor?: "yes" | "no";   // whether the target contains the canary's commit
  onmain?: "yes" | "no";     // whether the target is on main
  top?: string;              // the ledger's highest migration after the up
  thoughtsAfter?: string;
  broker?: "unset" | "answers" | "silent";
  dump?: "ok" | "empty" | "fails";
  api?: "there" | "gone";
  workdir?: "set" | "unset"; // whether the api names the tree it runs from
  merges?: string;           // how many commits main's first-parent line holds between the two
  umask?: string;            // the caller's
};

const root = mkdtempSync(join(tmpdir(), "ob1-test-canary-upgrade-"));
let n = 0;

/** The stub runtime: `docker`, and `podman` by a link to it; each logs under its own name. */
const RUNTIME_STUB = `#!/bin/bash
S="$STUB_DIR"; me="$(basename "$0")"
line="$me"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"; printf '%s\\n' "$line" >> "$S/calls.$me"
upped() { [ -s "$S/upped" ]; }
state() { cat "$S/$1" 2>/dev/null; }
bad() { echo "stub runtime: unexpected call: $line" >&2; exit 97; }
case "$1" in
  compose) cat > /dev/null; echo "name: open-brain"; exit 0 ;;
  ps)
    [ "$2 $3 $4 $5" = "-q --filter label=com.docker.compose.project=open-brain-canary --filter" ] || bad
    svc="\${6#label=com.docker.compose.service=}"
    [ ! -f "$S/svc.$svc" ] || echo "cid-$svc"
    exit 0 ;;
  inspect)
    [ "$2" = --format ] || bad
    svc="\${4#cid-}"; [ -f "$S/svc.$svc" ] || { echo "Error: no such object: $4" >&2; exit 125; }
    case "$3" in
      *Config.Env*)
        echo "PATH=/usr/bin"; echo "POSTGRES_PASSWORD=${SECRET}"; echo "OB1_GIT_SHA=$(state "svc.$svc")"
        [ "$(state broker)" = unset ] || [ "$svc" != coordinator ] || echo "OB1_SLOT_BROKER_URL=ws://host.containers.internal:8095/v1/slots" ;;
      *working_dir*) [ "$(state workdir)" != set ] || echo "$S/trees/canary-old/deploy" ;;
      *) bad ;;
    esac
    exit 0 ;;
  exec)
    if [ "$2" = -i ]; then
      [ "$3 $4 $5 $6 $7 $8 $9 \${10} \${11} \${12}" = "cid-postgres psql -U postgres -d openbrain -X -tA -v ON_ERROR_STOP=1" ] || bad
      shift 12; vars=""; while [ "$1" = -v ]; do vars="$vars $2"; shift 2; done
      [ "$1 $2" = "-f -" ] || bad
      echo "census: $(grep -c '^SELECT') statements read;\${vars:+ variables\$vars}"; exit 0
    fi
    [ "$2" = cid-postgres ] || bad
    case "$3" in
      printenv) [ "$4" = POSTGRES_DB ] || bad; echo openbrain ;;
      pg_dump) [ "$4 $5 $6 $7" = "-U postgres -Fc openbrain" ] || bad
        case "$(state dump)" in fails) exit 1 ;; empty) ;; *) echo "FAKE DUMP" ;; esac ;;
      psql) [ "$4 $5 $6 $7 $8" = "-U postgres -d openbrain -tAc" ] || bad
        case "$9" in
          "SELECT count(*) FROM thoughts") if upped; then state thoughtsAfter; else echo 4290; fi ;;
          "SELECT max(name) FROM schema_migrations") if upped; then state top; else echo 154_stale_parts.sql; fi ;;
          "SELECT value FROM ob1_config WHERE key = 'schema_version'") echo 2.2.0 ;;
          *) bad ;;
        esac ;;
      *) bad ;;
    esac
    exit 0 ;;
  logs)
    [ "$2" = cid-coordinator ] || bad
    echo "coordinator: runs sleep, board-sync (OB1_PASSES asks for sleep, board-sync)"
    [ "$(state broker)" != answers ] || echo "slot relay: the broker answers"
    exit 0 ;;
  *) bad ;;
esac
`;

/** The stub git: no repository is read or written. Its `worktree add` makes a tree that holds a recording canary.sh. */
const GIT_STUB = `#!/bin/bash
S="$STUB_DIR"
line="git"; for a in "$@"; do line="$line $a"; done
printf '%s\\n' "$line" >> "$S/calls"
bad() { echo "stub git: unexpected call: $line" >&2; exit 97; }
[ "$1" = -C ] || bad
case "$3 \${4:-}" in
  "fetch --quiet") [ "$5" = origin ] || bad ;;
  "rev-parse --verify")
    case "$6" in
      "9ba376633^{commit}"|"origin/main^{commit}"|"${NEW_SHA}^{commit}") echo ${NEW_SHA} ;;
      "0d9509268^{commit}") echo ${OLD_SHA} ;;
      *) exit 1 ;;
    esac ;;
  "merge-base --is-ancestor")
    if [ "$6" = origin/main ]; then [ "$(cat "$S/onmain")" = yes ]; else [ "$5 $6" = "${OLD_SHA} ${NEW_SHA}" ] || [ "$5" = "$6" ] || bad; [ "$(cat "$S/ancestor")" = yes ]; fi ;;
  "log --first-parent") [ "$6" = "${OLD_SHA}..${NEW_SHA}" ] || [ "$6" = "${NEW_SHA}..${NEW_SHA}" ] || bad; [ "$6" = "${NEW_SHA}..${NEW_SHA}" ] || seq 1 "$(cat "$S/merges")" | awk '{ printf "%07x Merge pull request %d\\n", $1, $1 }' ;;
  "diff --name-only") echo "db/migrations/155_last.sql" ;;
  "diff --shortstat") echo " 2 files changed, 10 insertions(+), 1 deletion(-)" ;;
  "worktree add")
    [ "$5 $7" = "--detach ${NEW_SHA}" ] || bad
    T="$6"; mkdir -p "$T/db/migrations" "$T/deploy"; echo "// fake" > "$T/db/migrate.ts"
    : > "$T/db/migrations/154_stale_parts.sql"; : > "$T/db/migrations/155_last.sql"
    cat > "$T/deploy/canary.sh" <<'UP'
#!/bin/bash
S="$STUB_DIR"
echo "canary.sh up" >> "$S/calls"
: > "$S/up-argv"; for a in "$@"; do printf '%s\\n' "$a" >> "$S/up-argv"; done
for s in api mcp coordinator; do [ "$s" = "$(cat "$S/behind")" ] || [ ! -f "$S/svc.$s" ] || echo "${NEW}" > "$S/svc.$s"; done
[ "$(cat "$S/behind")" != gone-coordinator ] || rm -f "$S/svc.coordinator"
echo yes > "$S/upped"
echo "fake canary.sh: up, smoke passed"
UP
    echo "Preparing worktree (detached HEAD)" ;;
  "rev-parse HEAD") if [ "$(cat "$S/tree")" = stale ]; then echo ${OLD_SHA}; else echo ${NEW_SHA}; fi ;;
  "status --porcelain") [ "$(cat "$S/tree")" != dirty ] || echo " M deploy/compose.yaml" ;;
  *) bad ;;
esac
`;

type Run = { code: number; out: string; dir: string; trees: string; backups: string; calls: string[]; upArgv: string[] | null; envFile: string };

/** One run of the real script in a sandbox of its own; `args` may name @S@ for the sandbox, @ENV@ for the env file. */
function run(settings: Settings, args: string[]): Run {
  const s = { start: OLD, behind: "none", tree: "absent", ancestor: "yes", onmain: "yes", top: "155_last.sql", thoughtsAfter: "4290", broker: "unset", dump: "ok", api: "there", workdir: "set", merges: "2", umask: "077", ...settings };
  const dir = join(root, `run${++n}`);
  // The dumps' default place, under the sandbox's HOME: the script makes it. A row that names another reads there.
  const bin = join(dir, "bin"), trees = join(dir, "trees");
  const named = args.indexOf("--backups");
  const backups = named >= 0 ? args[named + 1].replaceAll("@S@", dir) : join(dir, "home", ".local", "share", "open-brain", "backups");
  for (const d of [bin, trees, join(dir, "home"), join(dir, "elsewhere")]) mkdirSync(d, { recursive: true });
  for (const svc of ["api", "mcp", "coordinator", "postgres"]) if (svc !== "api" || s.api === "there") writeFileSync(join(dir, `svc.${svc}`), `${s.start}\n`);
  for (const k of ["behind", "tree", "ancestor", "onmain", "top", "thoughtsAfter", "broker", "dump", "workdir", "merges"] as const) writeFileSync(join(dir, k), `${s[k]}\n`);
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(dir, "census.sql"), "SELECT 1;\nSELECT 2;\n");
  const envFile = join(dir, "stable.env");
  writeFileSync(envFile, `SERVER_PORT=8010\nPOSTGRES_PASSWORD=${SECRET}\n`, { mode: 0o600 });
  writeFileSync(join(bin, "docker"), RUNTIME_STUB, { mode: 0o755 });
  symlinkSync(join(bin, "docker"), join(bin, "podman"));
  writeFileSync(join(bin, "git"), GIT_STUB, { mode: 0o755 });
  writeFileSync(join(bin, "sleep"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: join(dir, "home"), STUB_DIR: dir, TMPDIR: dir };
  if (s.tree !== "absent") {
    // A whole tree, made as the stub makes one: a script that does not stop at it goes on to upgrade, which the
    // row's "up ran 0 times" catches.
    Bun.spawnSync([join(bin, "git"), "-C", "/repo", "worktree", "add", "--detach", join(trees, "canary-9ba3766"), NEW_SHA], { env });
    if (s.tree === "unreadable") chmodSync(join(trees, "canary-9ba3766", "db", "migrate.ts"), 0o600);
    writeFileSync(join(dir, "calls"), "");
  }
  const argv = args.map((a) => a.replaceAll("@S@", dir).replaceAll("@ENV@", envFile));
  const r = Bun.spawnSync(["/bin/bash", "-c", `umask ${s.umask}; exec /bin/bash "$0" "$@" 2>&1`, SCRIPT, ...argv], { env, cwd: dir, stdout: "pipe", stderr: "pipe" });
  const calls = readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean);
  const upArgv = existsSync(join(dir, "up-argv")) ? readFileSync(join(dir, "up-argv"), "utf8").split("\n").filter(Boolean) : null;
  return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString(), dir, trees, backups, calls, upArgv, envFile };
}

const ups = (r: Run) => r.calls.filter((c) => c === "canary.sh up").length;
const dumps = (r: Run) => (existsSync(r.backups) ? readdirSync(r.backups) : []);
const made = (r: Run) => r.calls.filter((c) => c.includes(" worktree add ")).length;
const BASE = ["--env-file", "@ENV@"];

/** What every run must hold, whatever it was for: no call a stub did not know, no shell error, no secret, no open dump. */
function sound(name: string, r: Run): boolean {
  const stray = /stub (runtime|git): unexpected|unbound variable|command not found|syntax error/.exec(r.out);
  const open = dumps(r).filter((f) => (statSync(join(r.backups, f)).mode & 0o077) !== 0);
  ok(!stray, `${name}: no call a stub did not expect and no shell error (${stray?.[0] ?? ""})`);
  ok(!r.out.includes(SECRET), `${name}: no setting's value is printed but the commit stamp`);
  ok(open.length === 0, `${name}: every dump is 0600 (${open.join(", ")})`);
  return !stray;
}

/** A row: the exit, a sentence of the output, and how often canary.sh's up ran. */
function row(name: string, settings: Settings, args: string[], want: { code: number; says: string | RegExp; ups: number; dumps?: number; made?: number }): Run {
  const r = run(settings, [...BASE, ...args]);
  sound(name, r);
  const said = typeof want.says === "string" ? r.out.includes(want.says) : want.says.test(r.out);
  ok(r.code === want.code && said && ups(r) === want.ups, `${name}: exit ${want.code}, says ${want.says}, canary.sh up ${want.ups} time(s) (exit ${r.code}, up ran ${ups(r)}; output:\n${r.out.trim().split("\n").map((l) => `      ${l}`).join("\n")})`);
  if (want.dumps !== undefined) ok(dumps(r).length === want.dumps, `${name}: ${want.dumps} dump(s) made (${dumps(r).length})`);
  if (want.made !== undefined) ok(made(r) === want.made, `${name}: ${want.made} tree(s) made (${made(r)})`);
  return r;
}
/** A refusal before anything changed: exit 2, no tree made, no dump, no up. */
const refused = (name: string, settings: Settings, args: string[], says: string | RegExp, madeTrees = 0) =>
  row(name, settings, args, { code: 2, says, ups: 0, dumps: 0, made: madeTrees });

// ── The upgrade ──────────────────────────────────────────────────────────────
{
  const r = row("the upgrade", {}, ["9ba376633"], { code: 0, says: "done: open-brain-canary runs 9ba376633", ups: 1, dumps: 1, made: 1 });
  const tree = join(r.trees, "canary-9ba3766");
  ok(existsSync(join(tree, "deploy", "canary.sh")), "the tree is made beside the one the canary ran from, named for the target's first seven");
  ok(existsSync(join(tree, "db", "migrate.ts")) && (statSync(join(tree, "db")).mode & 0o005) === 0o005 && (statSync(join(tree, "db", "migrate.ts")).mode & 0o004) === 0o004, "under the caller's umask 077 the tree is still readable by others");
  ok(/dump .*open-brain-canary-before-9ba3766-\d{8}T\d{6}Z\.dump \(\d+ bytes\)/.test(r.out), "the dump is named for the canary, the target and the time");
  ok(r.out.includes("main's first-parent line between them, 2 commit(s):") && r.out.includes("migrations it adds:\n    155_last.sql") && r.out.includes("deploy/ between the two: 2 files changed"), "it says what the target brings: the merges, the migration, deploy/'s changes");
  ok(r.out.includes("thoughts 4290 before, 4290 after; highest migration 154_stale_parts.sql before, 155_last.sql after; schema_version 2.2.0 before, 2.2.0 after"), "it says the thoughts, the ledger and schema_version before and after");
  ok(["api", "mcp", "coordinator"].every((s) => r.out.includes(`▸ ${s} runs ${NEW}`)), "it names each of the three services at the target");
  ok(r.out.includes(`the tree it ran from before, ${join(r.dir, "trees", "canary-old")}, is left where it is`), "it says the old tree is left");
  // The order: nothing is made or dumped before the reads and the refusals' checks, and the dump is before the up.
  const at = (re: RegExp) => r.calls.findIndex((c) => re.test(c));
  ok(at(/merge-base --is-ancestor .* origin\/main/) < at(/ worktree add /) && at(/ worktree add /) < at(/pg_dump/) && at(/pg_dump/) < at(/^canary\.sh up$/), "main's check, then the tree, then the dump, then the up");
  // What the tree's canary.sh was handed, and that the real canary.sh takes it: with the env file gone, the real
  // one refuses for the file, having read every argument; with one argument it does not know, it says so.
  ok(JSON.stringify(r.upArgv) === JSON.stringify(["--env-file", r.envFile, "--runtime", "docker", "up", "--no-refresh"]), `the tree's canary.sh is handed the env file, the runtime, up and --no-refresh (${JSON.stringify(r.upArgv)})`);
  const env = { PATH: `${join(r.dir, "bin")}:/usr/bin:/bin`, HOME: join(r.dir, "home"), STUB_DIR: r.dir, TMPDIR: r.dir };
  const real = (argv: string[]) => { const p = Bun.spawnSync(["/bin/bash", CANARY_SH, ...argv], { env, stdout: "pipe", stderr: "pipe" }); return { code: p.exitCode, err: p.stderr.toString() }; };
  const handed = (r.upArgv ?? []).map((a) => (a === r.envFile ? join(r.dir, "no-such.env") : a));
  const taken = real(handed), unknown = real([...handed, "--no-such-flag"]);
  ok(taken.code === 2 && /no env file at/.test(taken.err) && !/unknown argument/.test(taken.err), `the real canary.sh takes every argument the script hands it (exit ${taken.code}: ${taken.err.split("\n")[0]})`);
  ok(unknown.code === 2 && /unknown argument: --no-such-flag/.test(unknown.err), "…and names one it does not know, so that row can fail");
}
row("main as the target", {}, ["main"], { code: 0, says: "done: open-brain-canary runs 9ba376633", ups: 1, dumps: 1 });
row("the full commit as the target", {}, [NEW_SHA], { code: 0, says: "done: open-brain-canary runs 9ba376633", ups: 1 });
{
  const r = row("under the usual umask", { umask: "022" }, ["9ba376633"], { code: 0, says: "done:", ups: 1, dumps: 1 });
  ok(dumps(r).length === 1 && (statSync(join(r.backups, dumps(r)[0])).mode & 0o777) === 0o600, "…the one dump is 0600 by the script's own doing");
}
row("--backups names another place", {}, ["--backups", "@S@/elsewhere/dumps", "9ba376633"], { code: 0, says: "done:", ups: 1, dumps: 1 });
row("--from that matches", {}, ["--from", "0d9509268", "9ba376633"], { code: 0, says: "done:", ups: 1 });
{
  const r = row("a census before and after", {}, ["--sql", "@S@/census.sql", "--sql-var", "key=the-pass", "--sql-var", "since=2026-11-01", "9ba376633"], { code: 0, says: "done:", ups: 1 });
  ok((r.out.match(/census: 2 statements read; variables key=the-pass since=2026-11-01/g) ?? []).length === 2 && /census\.sql, before:[\s\S]*census\.sql, after:/.test(r.out), "the read runs before and after, with its variables");
}
{
  const r = row("--trees names another place", {}, ["--trees", "@S@/elsewhere", "9ba376633"], { code: 0, says: "done:", ups: 1, made: 1 });
  ok(existsSync(join(r.dir, "elsewhere", "canary-9ba3766", "deploy", "canary.sh")) && !existsSync(join(r.dir, "trees", "canary-9ba3766")), "the tree is made there, not beside the old one");
}
{
  const r = row("--runtime podman", {}, ["--runtime", "podman", "9ba376633"], { code: 0, says: "done:", ups: 1 });
  ok(!existsSync(join(r.dir, "calls.docker")) && existsSync(join(r.dir, "calls.podman")) && r.upArgv?.[3] === "podman", "every call goes to podman, and canary.sh is handed it");
}
{
  const r = row("a canary built from a tree with changes, at the target's commit", { start: `${NEW}-dirty` }, ["9ba376633"], { code: 0, says: "its stamp ends -dirty", ups: 1 });
  ok(r.out.includes("0 commit(s)"), "…brings no commit, and is upgraded to the clean tree all the same");
}
row("a tree already there, at the target and clean, is used", { tree: "present" }, ["9ba376633"], { code: 0, says: "done:", ups: 1, made: 0 });

// ── A plan ───────────────────────────────────────────────────────────────────
{
  const r = row("--plan", {}, ["--plan", "9ba376633"], { code: 0, says: "a plan only: nothing was changed", ups: 0, dumps: 0, made: 0 });
  ok(!r.calls.some((c) => /pg_dump|psql| exec /.test(c)) && readdirSync(r.trees).length === 0, "a plan reads no database and makes nothing");
  ok(r.calls.some((c) => / fetch --quiet origin$/.test(c)), "a plan does fetch, so `main` is main as it is now");
  ok(r.out.includes("migrations it adds:") && r.out.includes("built from"), "a plan says what the target brings and where the tree would be");
}
{
  // 20,000 lines, about 700 kB, are more than a pipe holds at once on macOS or Linux: a `head` in the script's
  // pipe would close it on the writer, and under pipefail end the script there.
  const r = row("--plan on a canary 20,000 commits behind", { merges: "20000" }, ["--plan", "9ba376633"], { code: 0, says: "a plan only: nothing was changed", ups: 0 });
  ok(r.out.includes("20000 commit(s)") && (r.out.match(/Merge pull request \d+/g) ?? []).length === 40 && r.out.includes("… and 19960 more"), "the first 40 are listed and the rest counted");
}
row("--plan on a canary already there", { start: NEW }, ["--plan", "9ba376633"], { code: 0, says: "already runs", ups: 0, made: 0 });

// ── Refusals, before anything changed ────────────────────────────────────────
refused("the canary moved since the command was written", {}, ["--from", "cae917404", "9ba376633"], "it moved since this command was written");
row("already upgraded", { start: NEW }, ["9ba376633"], { code: 0, says: "already runs v2.2.0-771-g9ba376633: nothing to upgrade", ups: 0, dumps: 0, made: 0 });
refused("a rollback", { ancestor: "no" }, ["9ba376633"], "that would be a rollback");
refused("a target off main", { onmain: "no" }, ["9ba376633"], "is not on origin/main");
refused("a target that names no commit", {}, ["deadbeef"], "names no commit");
refused("a stamp that names no commit", { start: "v2.2.0-1-gabcdef012" }, ["9ba376633"], "names no commit");
refused("no canary", { api: "gone" }, ["9ba376633"], "there is no canary to upgrade");
refused("a tree others cannot read", { tree: "unreadable" }, ["9ba376633"], "is not readable by others");
refused("a tree with changes", { tree: "dirty" }, ["9ba376633"], "has changes");
refused("a tree at another commit", { tree: "stale" }, ["9ba376633"], `is not at ${NEW_SHA}`);
refused("no place for the tree", { workdir: "unset" }, ["9ba376633"], "name one with --trees");
refused("--trees that is no directory", {}, ["--trees", "@S@/none", "9ba376633"], "no directory");
{
  const r = run({}, ["--env-file", "@S@/none.env", "9ba376633"]);
  // canary.sh would refuse the same file a moment later: this is the script's own refusal, before it asks canary.sh.
  ok(r.code === 2 && /no env file at/.test(r.out) && !r.out.includes("could not name the canary") && r.calls.length === 0, `no env file is refused by the script itself, before anything is asked (exit ${r.code})`);
}
for (const [name, args, says] of [
  ["no target", [], /deploy\/canary-upgrade\.sh \[options\] TARGET/],
  ["two targets", ["a", "b"], /one TARGET/],
  ["an option it does not know", ["--refresh", "main"], /unknown argument: --refresh/],
  ["--sql-var without --sql", ["--sql-var", "a=b", "main"], /--sql-var goes with --sql/],
  ["--sql that is no file", ["--sql", "@S@/none.sql", "main"], /is not a file this can read/],
  ["an option without its value", ["--from"], /--from takes a value/],
  ["--main that is no remote's branch", ["--main", "main", "main"], /takes a remote's branch/],
] as const) {
  const r = run({}, [...BASE, ...args]);
  ok(r.code === 2 && says.test(r.out) && r.calls.length === 0, `${name} is a usage error, and nothing is asked of the runtime or git (exit ${r.code}, ${r.calls.length} call(s))`);
}
{
  const r = run({}, ["--help"]);
  ok(r.code === 2 && r.out.includes("Upgrade a standing canary in place") && !r.out.includes("set -euo"), "--help prints the header, and none of the script");
}

// ── A step that fails, and the checks after ──────────────────────────────────
row("a dump that fails", { dump: "fails" }, ["9ba376633"], { code: 1, says: "the dump failed: stopping before the upgrade", ups: 0 });
row("an empty dump", { dump: "empty" }, ["9ba376633"], { code: 1, says: "the dump is empty: stopping before the upgrade", ups: 0 });
row("a service left behind", { behind: "mcp" }, ["9ba376633"], { code: 1, says: `open-brain-canary's mcp does not say 9ba376633 (it says: ${OLD})`, ups: 1 });
row("a service gone after it", { behind: "gone-coordinator" }, ["9ba376633"], { code: 1, says: "open-brain-canary's coordinator does not say 9ba376633 (it says: nothing)", ups: 1 });
row("the ledger short of the tree", { top: "154_stale_parts.sql" }, ["9ba376633"], { code: 1, says: "the ledger's highest migration is 154_stale_parts.sql and the tree's last is 155_last.sql", ups: 1 });
row("fewer thoughts after", { thoughtsAfter: "4000" }, ["9ba376633"], { code: 1, says: "fewer thoughts than before (4290 -> 4000)", ups: 1 });
row("on the broker, answered", { broker: "answers" }, ["9ba376633"], { code: 0, says: "the host's slot broker: slot relay: the broker answers", ups: 1 });
row("on the broker, not answered", { broker: "silent" }, ["9ba376633"], { code: 1, says: "the host's slot broker has not answered its relay", ups: 1 });
{
  const r = run({}, [...BASE, "9ba376633"]);
  ok(!r.out.includes("slot broker"), "a canary on no broker is asked nothing about one");
}

rmSync(root, { recursive: true, force: true });
console.log(`test-canary-upgrade: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

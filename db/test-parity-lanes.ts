#!/usr/bin/env bun
/**
 * test-parity-lanes.ts — db/ci-parity.sh's lanes record their own exit status,
 * and a lane's verdict is that status, not bash's wait's (SMD-5095); and a
 * stop that lands in a lane's container removal leaves no container
 * (SMD-4774); and a row near its limit is named (SMD-4788). No database, no
 * container: ci-parity.sh's lane functions (lane, lane_status, wait_lane,
 * start_lanes, pair_rows, stop_tree, drop_lanes, stop_lanes) and its row and
 * near_limit are read from the script by name and run in bash beside
 * stand-ins for what they start, and [10] to [13] run the real
 * with-postgres.sh beside a stand-in for podman.
 *
 *   [1] A lane's verdict is the status it recorded: 0 passes, any other fails,
 *       and neither says the lane recorded none.
 *   [2] A status bash's wait lost ("pid … is not a child of this shell", the
 *       sighting's shape): the run's verdict comes from the recorded status,
 *       and bash's complaint is not printed.
 *   [3] A lane that recorded no status (killed): it fails, in words of its
 *       own, after its rows.
 *   [4] A TERM to a lane whose command is not a function: the lane's process
 *       waits for the command to end, as stop_lanes waits on it for
 *       with-postgres.sh's container removal, and records its status.
 *   [5] A TERM to a function's lane (a database-free worker) ends it at once.
 *   [6] pair_rows: the first shard's verdict is the status it recorded.
 *   [7] start_lanes: every lane records its status.
 *   [8] stop_lanes: a command a lane starts after its children were listed,
 *       and before its own TERM, gets a TERM of its own.
 *   [9] stop_lanes: a child listed before the lane's TERM is not walked
 *       again, so the rm its cleanup runs gets no TERM (SMD-4774).
 *  [10] stop_lanes during a lane's container removal: the TERM ends the
 *       runtime's rm mid-removal, and with-postgres.sh removes the container
 *       on a second try (SMD-4774).
 *  [11] stop_lanes mid-row: the lane exits 143, its container removed once.
 *  [12] with-postgres.sh tries a failed removal again, three tries at most,
 *       and reports a container still there after the third.
 *  [13] stop_lanes during the removal of a with-postgres.sh whose command
 *       never ran (readiness failed): a second try removes the container.
 *  [14] row and near_limit: a row that passed within a tenth of the limit,
 *       at 600 s and at 470 s, is named in the run's last lines, a
 *       typecheck's with what it ran; a failed row and one with no seconds
 *       are not, a file with no row in it prints no heading, and a lane
 *       with no file to write to, or whose file main removed, writes none.
 *       drop_lanes removes the file its run made, not one it inherited.
 *
 * [8] and [9] hold their moment with a pgrep shadowed by a bash function.
 *
 * Every wait here polls for what it waits on, up to 30 s, and asserts no time
 * bound: the suite runs in ci-parity's own loaded lanes.
 *
 *   cd db && bun test-parity-lanes.ts
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssert } from "./test-support.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PARITY = join(HERE, "ci-parity.sh");
const { assert, report } = createAssert();

const SCRATCH = mkdtempSync(join(tmpdir(), "test-parity-lanes."));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const NO_STATUS = "no exit status from this lane";
const NOT_A_CHILD = "is not a child of this shell";

/** ci-parity.sh's function NAME, as bash reads it: from `NAME() {` to the first `}` alone on a line. */
function fn(text: string, name: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(`${name}() {`);
  if (start < 0) return "";
  const end = lines.indexOf("}", start);
  return end < 0 ? "" : lines.slice(start, end + 1).join("\n");
}

type Run = { child: ChildProcess; out: string; done: Promise<{ code: number | null; signal: string | null }> };
let runs = 0;
const started: Run[] = [];
/**
 * This process's environment less the run's near-limit file's names: as a ci-parity row the suite inherits PARITY_NEAR,
 * and would inherit NEAR_MADE were main() to export it, and its stop_lanes cases run drop_lanes, which removes the file
 * NEAR_MADE names (SMD-4882 review pass 1).
 */
const OWN_ENV: Record<string, string | undefined> = { ...process.env };
delete OWN_ENV.PARITY_NEAR;
delete OWN_ENV.NEAR_MADE;
/** /bin/bash (bash 3.2 on the Mac, as ci-parity.sh runs there), else the first bash on PATH, running SCRIPT after the lane functions, in a process group of its own. */
function bash(script: string): Run {
  const out = join(SCRATCH, `run-${++runs}.out`);
  const shell = existsSync("/bin/bash") ? "/bin/bash" : "bash";
  // $0 is the stand-in for ci-parity.sh, which start_lanes runs as each lane's script by its name.
  const child = spawn(shell, ["-c", `exec > "$OUT" 2>&1; set -u; . "$SCRATCH/fns.sh"; ${script}`, "stand-in-parity.sh"], {
    detached: true, stdio: "ignore", env: { ...OWN_ENV, OUT: out, SCRATCH },
  });
  const done = new Promise<{ code: number | null; signal: string | null }>((res) => child.on("exit", (code, signal) => res({ code, signal })));
  const run = { child, out, done };
  started.push(run);
  return run;
}
/** Poll until COND holds, up to 30 s; whether it did. */
async function until(cond: () => boolean): Promise<boolean> {
  for (let i = 0; i < 300; i++) { if (cond()) return true; await sleep(100); }
  return cond();
}
/** A run's exit, or null when it has not ended in 30 s. */
async function ended(r: Run) {
  return Promise.race([r.done, sleep(30_000).then(() => null)]);
}
/** A wait for NAME.go of 120 s at most, so a suite stopped mid-case leaves no loop running for ever. */
const waitFor = (name: string) => `n=0; while [ ! -e "$SCRATCH/${name}.go" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done`;
const go = (name: string) => writeFileSync(join(SCRATCH, `${name}.go`), "");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Every run still going killed, by its group; the scratch removed. */
function cleanUp() {
  for (const r of started) if (r.child.exitCode === null && r.child.signalCode === null) try { process.kill(-r.child.pid!, "SIGKILL"); } catch { /* gone */ }
  rmSync(SCRATCH, { recursive: true, force: true });
}
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(sig, () => { cleanUp(); process.exit(code); });
}

try {
  const text = readFileSync(PARITY, "utf8");
  const names = ["lane", "lane_status", "wait_lane", "start_lanes", "pair_rows", "stop_tree", "drop_lanes", "stop_lanes", "row", "near_limit"];
  const fns = names.map((n) => fn(text, n));
  names.forEach((n, i) => assert(fns[i] !== "", `ci-parity.sh defines ${n}() as this suite reads it`));
  writeFileSync(join(SCRATCH, "fns.sh"), fns.join("\n") + "\n");
  // What wait_lane reads beside its arguments: the lanes' directory, when they
  // started and the rows' limit, and the run's verdict so far.
  const LANES = join(SCRATCH, "lanes");
  mkdirSync(LANES);
  // The repository's root as the functions read it ($ROOT/db): [6]'s
  // CREATE DATABASE runs from there, and [7]'s lanes are started from it.
  mkdirSync(join(SCRATCH, "root", "db"), { recursive: true });
  const lanesEnv = `LANES="$SCRATCH/lanes" LANES_AT=0 ROW_LIMIT=600 FAILED=0;`;
  // A command that is not a function, exiting with its first argument after
  // writing a row: as with-postgres.sh is to a lane.
  writeFileSync(join(SCRATCH, "exits.sh"), `#!/bin/sh\necho "  ✓ a row of the lane"\nexit "$1"\n`, { mode: 0o755 });

  console.log("\n[1] A lane's verdict is the status it recorded");
  {
    for (const [what, start, want] of [
      ["a function that returns 0", `f() { echo "  ✓ a row of the lane"; return 0; }; lane "$LANES" one f`, 0],
      ["a function that returns 4", `f() { echo "  ✗ a row of the lane"; return 4; }; lane "$LANES" one f`, 1],
      ["a command that exits 0", `lane "$LANES" one "$SCRATCH/exits.sh" 0`, 0],
      ["a command that exits 3", `lane "$LANES" one "$SCRATCH/exits.sh" 3`, 1],
    ] as const) {
      rmSync(join(LANES, "one.status"), { force: true });
      const r = bash(`${lanesEnv} ${start}; p=$!; wait_lane "$p" one "The one lane"; echo "FAILED=$FAILED"`);
      await ended(r);
      const out = read(r.out);
      assert(out.includes(`FAILED=${want}`) && out.includes("a row of the lane") && !out.includes(NO_STATUS),
        `${what}: the run ${want ? "fails" : "passes"} on it, its rows printed, and nothing says it recorded no status`, out);
    }
  }

  console.log("\n[2] A status bash's wait lost");
  {
    // The lane is started by a subshell that then ends, so its pid is no child
    // of the shell that waits on it: bash's wait has no status for it, as in
    // the sighting. The lane recorded one all the same.
    for (const [code, want] of [[0, 0], [2, 1]] as const) {
      rmSync(join(LANES, "lost.status"), { force: true });
      const r = bash(`${lanesEnv} p=$( lane "$LANES" lost "$SCRATCH/exits.sh" ${code}; echo $! ); ` +
        // Non-empty, not merely there: the lane's printf makes the file before it writes to it.
        `n=0; until [ -s "$LANES/lost.status" ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done; ` +
        `wait "$p"; echo "BASH WAIT=$?"; wait_lane "$p" lost "The lost lane"; echo "FAILED=$FAILED"`);
      await ended(r);
      const out = read(r.out);
      // The positive control: bash itself has lost the status here.
      assert(out.includes(NOT_A_CHILD) && out.includes("BASH WAIT=127"), `bash's own wait on the lane says it is no child (status ${code})`, out);
      const afterControl = out.slice(out.indexOf("BASH WAIT="));
      assert(afterControl.includes(`FAILED=${want}`) && !afterControl.includes(NOT_A_CHILD) && !afterControl.includes(NO_STATUS),
        `recorded ${code}: the run ${want ? "fails" : "passes"} on the recorded status, and wait_lane prints no complaint of bash's`, out);
    }
  }

  console.log("\n[3] A lane that recorded no status");
  {
    rmSync(join(LANES, "killed.status"), { force: true });
    const r = bash(`${lanesEnv} f() { echo "  ✓ a row of the lane"; ${waitFor("killed")}; }; lane "$LANES" killed f; p=$!; ` +
      `n=0; until grep -q "a row" "$LANES/killed.out" 2>/dev/null || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done; ` +
      `kill -9 "$p"; wait_lane "$p" killed "The killed lane"; echo "FAILED=$FAILED"`);
    await ended(r);
    const out = read(r.out);
    assert(out.includes("FAILED=1") && out.includes(NO_STATUS), "a lane killed before it could record a status fails the run, saying it recorded none", out);
    assert(out.indexOf("a row of the lane") < out.indexOf(NO_STATUS) && out.indexOf(NO_STATUS) < out.indexOf("FAILED="),
      "the words come after the lane's rows, as wait_lane prints them", out);
    assert(!/^\s*✗/m.test(out), "they are no failing row of their own (no ✗ line)", out);
  }

  console.log("\n[4] A TERM to a command's lane");
  {
    // A stand-in for with-postgres.sh: at a TERM it marks it, waits for
    // term.go (its container's removal) and exits 7, a status no trap of the
    // lane's would leave in its place.
    writeFileSync(join(SCRATCH, "removes.sh"), [
      "#!/bin/bash",
      `trap 'touch "$SCRATCH/term.got"; ${waitFor("term")}; exit 7' TERM`,
      'touch "$SCRATCH/term.ran"',
      // Bounded, as waitFor is, so a suite killed mid-case leaves no loop for ever.
      "n=0; while [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done",
      "",
    ].join("\n"), { mode: 0o755 });
    rmSync(join(LANES, "term.status"), { force: true });
    const r = bash(`${lanesEnv} lane "$LANES" term "$SCRATCH/removes.sh"; echo "$!" > "$SCRATCH/term.pid"; wait "$!"; echo ENDED`);
    assert(await until(() => existsSync(join(SCRATCH, "term.ran"))), "the lane's command runs");
    const pid = Number(read(join(SCRATCH, "term.pid")).trim());
    // As stop_lanes sends it: the command first, then the lane's own process.
    const kids = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString().trim().split("\n").filter(Boolean).map(Number);
    for (const k of kids) process.kill(k, "SIGTERM");
    process.kill(pid, "SIGTERM");
    assert(await until(() => existsSync(join(SCRATCH, "term.got"))), "the command gets its TERM");
    await sleep(500);
    assert(alive(pid) && !read(r.out).includes("ENDED"), "the lane's process still goes while its command does, so stop_lanes waits for it");
    go("term");
    const e = await ended(r);
    assert(e?.code === 0 && read(r.out).includes("ENDED") && read(join(LANES, "term.status")).trim() === "7",
      `once the command ends, the lane ends and records the command's status (${read(join(LANES, "term.status")).trim() || "none"})`);
  }

  console.log("\n[5] A TERM to a function's lane");
  {
    rmSync(join(LANES, "worker.status"), { force: true });
    const r = bash(`${lanesEnv} f() { touch "$SCRATCH/worker.ran"; n=0; while [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done; }; ` +
      `lane "$LANES" worker f; echo "$!" > "$SCRATCH/worker.pid"; wait "$!"; echo ENDED`);
    assert(await until(() => existsSync(join(SCRATCH, "worker.ran"))), "the function's lane runs");
    const pid = Number(read(join(SCRATCH, "worker.pid")).trim());
    process.kill(pid, "SIGTERM");
    const e = await ended(r);
    assert(e !== null && read(r.out).includes("ENDED") && !alive(pid), "a TERM ends it, so a database-free worker claims no row after a Ctrl-C");
    assert(!existsSync(join(LANES, "worker.status")), "and it records no status, having been cut off");
  }

  console.log("\n[6] pair_rows' first shard");
  {
    // pair_rows' rows stubbed: its CREATE DATABASE (limit) passes, its
    // test-upgrade row passes, and the first shard (pair_first) ends as told.
    const stubs = `limit() { return 0; }; run() { :; }; ran_row() { :; }; at_row() { :; }; row() { :; }; excerpt() { :; }; keep_output() { :; }; cut_off() { :; }; ROW_LIMIT=600; ROOT="$SCRATCH/root";`;
    for (const [what, first, want, words] of [
      ["recorded 0", `echo "  ✓ first shard"; return 0`, 0, false],
      ["recorded 6", `echo "  ✗ first shard"; return 6`, 1, false],
      ["killed before it recorded one", `echo "  ✓ first shard"; sh -c 'kill -9 $PPID'`, 1, true],
    ] as const) {
      const dir = join(SCRATCH, `pair-${++runs}`);
      mkdirSync(dir);
      const r = bash(`${stubs} pair_first() { ${first}; }; pair_rows "${dir}"; echo "PAIR=$?"`);
      await ended(r);
      const out = read(r.out);
      assert(out.includes(`PAIR=${want}`) && out.includes("first shard") && out.includes(NO_STATUS) === words,
        `the first shard ${what}: the pair lane ${want ? "fails" : "passes"}${words ? ", saying it recorded no status" : ""}`, out);
    }
  }

  console.log("\n[7] start_lanes: every lane records its status");
  {
    // Stand-ins: with-postgres.sh runs its command; the script run as a lane
    // exits with a status of its own for each kind of lane; schema_rows and
    // free_rows are functions.
    writeFileSync(join(SCRATCH, "root", "db", "with-postgres.sh"), `#!/bin/sh\nexec "$@"\n`, { mode: 0o755 });
    writeFileSync(join(SCRATCH, "root", "db", "stand-in-parity.sh"), [
      "#!/bin/sh",
      'case "$1" in --live) exit 10 ;; --pair) exit 11 ;; --preflight-rest) exit 12 ;; --schema-pg) exit 15 ;; esac',
      "exit 99",
      "",
    ].join("\n"), { mode: 0o755 });
    const r = bash(`PARITY_TMP="$SCRATCH" ROOT="$SCRATCH/root" LIVE_SHARDS="a b" FREE_IDS="1 2" LIVE_PIDS='' LANE_NAMES='' FREE_PIDS=''; ` +
      `schema_rows() { return 13; }; free_rows() { return 14; }; ` +
      `f() { start_lanes; echo "LANES=$LANES"; for p in $LIVE_PIDS $PAIR_PID $REST_PID $SCHEMA_PID $SCHEMA_PG_PID $FREE_PIDS; do wait "$p"; done; }; f`);
    await ended(r);
    const out = read(r.out);
    const dir = /LANES=(\S+)/.exec(out)?.[1] ?? "";
    const status = (n: string) => read(join(dir, `${n}.status`)).trim();
    const got = Object.fromEntries(["live-a", "live-b", "pair", "preflight-rest", "schema", "schema-pg", "free-1", "free-2"].map((n) => [n, status(n)]));
    assert(dir !== "" && JSON.stringify(got) === JSON.stringify({ "live-a": "10", "live-b": "10", pair: "11", "preflight-rest": "12", schema: "13", "schema-pg": "15", "free-1": "14", "free-2": "14" }),
      "each lane, the live shards, the pair, the rest shard, test-schema on PGlite and on PostgreSQL 16 (SMD-5549) and each database-free worker, records its own status", { out, got });
  }

  // [8] and [9] stop one lane as main's Ctrl-C does (stop_lanes), with pgrep
  // shadowed by a function that does what pgrep does and, on the lane's
  // listings, holds the moment a case needs: no sleep could time it.
  const stopEnv = (dir: string) => `LANES="$SCRATCH/${dir}" FREE_PIDS='' SCHEMA_PID='' SCHEMA_PG_PID='' REST_PID='' PAIR_PID='' LANE_NAMES=''; mkdir -p "$LANES";`;
  const listings = (name: string, held: string) => [
    `pgrep() {`,
    `  local out; out=$(command pgrep "$@")`,
    `  if [ "$2" = "$LANE" ]; then`,
    `    echo x >> "$SCRATCH/${name}.listings"`,
    `    ${held}`,
    `  fi`,
    `  [ -z "$out" ] || printf '%s\\n' "$out"`,
    `}`,
  ].join("\n");

  console.log("\n[8] stop_lanes: a command a lane starts after its children were listed");
  {
    // A lane built by hand, holding its TERM as lane's do, whose command starts
    // only at late.go: the lane's first listing writes late.go, then waits for
    // the command to run.
    writeFileSync(join(SCRATCH, "late.sh"), [
      "#!/bin/bash",
      `trap 'touch "$SCRATCH/late.term"; exit 0' TERM`,
      'touch "$SCRATCH/late.ran"',
      "n=0; while [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done",
      "",
    ].join("\n"), { mode: 0o755 });
    const held = `[ "$(wc -l < "$SCRATCH/late.listings")" -eq 1 ] && { touch "$SCRATCH/late.go"; n=0; until [ -e "$SCRATCH/late.ran" ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done; }`;
    const r = bash(`${stopEnv("stop-late")} ` +
      `{ trap 'lane_stopped=1' TERM; n=0; until [ -e "$SCRATCH/late.go" ] || [ $n -ge 1200 ]; do sleep 0.1; n=$((n + 1)); done; "$SCRATCH/late.sh"; } & ` +
      `LANE=$! LIVE_PIDS=$!\n${listings("late", held)}\nstop_lanes; echo STOPPED`);
    const e = await ended(r);
    const out = read(r.out);
    assert(existsSync(join(SCRATCH, "late.ran")), "the lane's command starts after its children were listed, before its TERM", out);
    assert(e?.code === 0 && out.includes("STOPPED") && existsSync(join(SCRATCH, "late.term")) && !out.includes("still ending"),
      "the command gets a TERM of its own, so stop_lanes ends with the lane and no lane runs on", out);
  }

  console.log("\n[9] stop_lanes: a child listed before the lane's TERM gets no second TERM");
  {
    // A stand-in for with-postgres.sh: at its TERM it holds any more, as its
    // cleanup does, and runs a stand-in for its podman rm, which marks a TERM
    // it gets. It holds them by a trap, not by ignoring them, so the rm starts
    // with a TERM's default and can be reached, as a program that sets its own
    // handling can. The lane's listing after its TERM waits for that rm to
    // run, so a stop that walked the child again would find it.
    writeFileSync(join(SCRATCH, "cleans.sh"), [
      "#!/bin/bash",
      `trap 'trap : TERM; "$SCRATCH/rm.sh"; exit 0' TERM`,
      'touch "$SCRATCH/cleans.ran"',
      // A wait a TERM cuts short at once, looping: stop_tree ends its sleep first.
      "n=0; while [ $n -lt 1200 ]; do sleep 0.1 & wait $!; n=$((n + 1)); done",
      "",
    ].join("\n"), { mode: 0o755 });
    writeFileSync(join(SCRATCH, "rm.sh"), [
      "#!/bin/bash",
      `trap 'touch "$SCRATCH/rm.term"; exit 1' TERM`,
      'touch "$SCRATCH/rm.ran"',
      "n=0; while [ $n -lt 10 ]; do sleep 0.1; n=$((n + 1)); done",
      'touch "$SCRATCH/rm.done"',
      "",
    ].join("\n"), { mode: 0o755 });
    const held = `[ "$(wc -l < "$SCRATCH/rm.listings")" -eq 2 ] && { n=0; until [ -e "$SCRATCH/rm.ran" ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done; }`;
    const r = bash(`${stopEnv("stop-clean")} lane "$LANES" clean "$SCRATCH/cleans.sh"; LANE=$! LIVE_PIDS=$!; ` +
      `n=0; until [ -e "$SCRATCH/cleans.ran" ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done\n${listings("rm", held)}\nstop_lanes; echo STOPPED`);
    const e = await ended(r);
    const out = read(r.out);
    assert(existsSync(join(SCRATCH, "rm.ran")), "the lane's command, TERMed once, runs its cleanup", out);
    assert(e?.code === 0 && out.includes("STOPPED") && existsSync(join(SCRATCH, "rm.done")) && !existsSync(join(SCRATCH, "rm.term")),
      "its cleanup's rm gets no TERM, and ends its own way", out);
  }

  // [10] to [13] run the real with-postgres.sh beside a stand-in for podman,
  // first on PATH, which answers create, start and exec at once and, at each
  // `rm -fv ID`, counts the try (rm.count, rm.N.ran) and, once it has removed,
  // writes the ID to `removed`; `container inspect … ID` answers while the
  // container is neither removed nor `gone`. PG_RM says how a removal goes:
  // quick; held (the first try runs until a signal ends it, up to 30 s, as a
  // removal under load does; later tries are quick); gone (someone removed
  // the container first, and each try fails: a runtime that reports a
  // container not there as a failure; podman's `rm -f` does not); local (the
  // first try exits 1 with the container still there, as podman's local
  // runtime exits after a TERM); twice (the first two tries die of a TERM, as
  // a Ctrl-C's INT and stop_lanes' TERM can each end one under docker or
  // podman's local runtime); or
  // dies (of a TERM of its own, each try).
  // PG_EXEC=fails fails readiness: exec fails, inspect says not running.
  // podman's remote client is a Go program, which takes a TERM its default way
  // even when started with TERM ignored, as with-postgres.sh's cleanup starts
  // it; a bash keeps the ignore, so the stand-in starts again through perl,
  // which restores the default, as parity-lock.sh's perl does for INT.
  const WITH_PG = join(HERE, "with-postgres.sh");
  mkdirSync(join(SCRATCH, "bin"));
  writeFileSync(join(SCRATCH, "bin", "podman"), [
    "#!/bin/bash",
    `[ -n "\${PG_RESET:-}" ] || PG_RESET=1 exec perl -e '$SIG{TERM} = "DEFAULT"; exec { $ARGV[0] } @ARGV or exit 127' -- "$0" "$@"`,
    'id="${!#}"',
    'case "$1" in',
    '  create) echo "cid-$$" ;;',
    '  exec) [ "${PG_EXEC:-}" != fails ] || exit 1 ;;',
    "  container)",
    '    ! grep -qx -- "$id" "$PG_LOG/removed" "$PG_LOG/gone" 2>/dev/null || exit 1',
    '    if [ "${PG_EXEC:-}" = fails ]; then echo false; else echo true; fi ;;',
    "  rm)",
    '    n=$(( $(cat "$PG_LOG/rm.count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$PG_LOG/rm.count"; touch "$PG_LOG/rm.$n.ran"',
    '    case "$PG_RM" in',
    '      held) [ "$n" != 1 ] || { i=0; while [ $i -lt 300 ]; do sleep 0.1; i=$((i + 1)); done; } ;;',
    '      gone) echo "$id" >> "$PG_LOG/gone"; exit 1 ;;',
    '      local) [ "$n" != 1 ] || exit 1 ;;',
    '      twice) [ "$n" -gt 2 ] || kill -TERM $$ ;;',
    "      dies) kill -TERM $$ ;;",
    "    esac",
    '    echo "$id" >> "$PG_LOG/removed" ;;',
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  /** A run's environment for with-postgres.sh beside the stand-in: its log in pg-NAME, removals going as RM goes, readiness failing with EXEC=fails. */
  const pgEnv = (name: string, rm: string, exec = "") =>
    `PATH="$SCRATCH/bin:$PATH" PG_LOG="$SCRATCH/pg-${name}" PG_RM=${rm} PG_EXEC=${exec} OB1_PG_PORT=15432; export PATH PG_LOG PG_RM PG_EXEC OB1_PG_PORT; mkdir -p "$PG_LOG";`;
  const tries = (name: string) => read(join(SCRATCH, `pg-${name}`, "rm.count")).trim();
  const removed = (name: string) => read(join(SCRATCH, `pg-${name}`, "removed")).split("\n").filter(Boolean);
  // stop_lanes as main's Ctrl-C calls it, but drop_lanes a no-op: the lanes'
  // directory is kept so the case can read what the lane recorded.
  const keepLanes = `drop_lanes() { :; };`;

  console.log("\n[10] stop_lanes during a lane's container removal (SMD-4774)");
  {
    // The lane's command ends at once, so with-postgres.sh is in its cleanup,
    // its first `rm` held, when the stop comes; the TERM stop_tree sends that
    // rm ends it mid-removal, as it ended podman's.
    const r = bash(`${stopEnv("stop-removal")} ${pgEnv("removal", "held")} ${keepLanes} ` +
      `lane "$LANES" db "${WITH_PG}" "$SCRATCH/exits.sh" 0; LIVE_PIDS=$! LANE_NAMES="$!:db"; ` +
      `n=0; until [ -e "$PG_LOG/rm.1.ran" ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done; ` +
      `stop_lanes; echo STOPPED`);
    const e = await ended(r);
    const out = read(r.out);
    const lane = read(join(SCRATCH, "stop-removal", "db.out"));
    assert(existsSync(join(SCRATCH, "pg-removal", "rm.1.ran")) && tries("removal") === "2" && removed("removal").length === 1,
      "the stop ends the first rm mid-removal, and with-postgres.sh removes the container on a second try", { out, lane, tries: tries("removal") });
    assert(e?.code === 0 && out.includes("STOPPED") && !out.includes("still ending")
      && read(join(SCRATCH, "stop-removal", "db.status")).trim() === "0",
      "stop_lanes ends with the lane, which records its command's status, 0", { out, lane });
  }

  console.log("\n[11] stop_lanes mid-row: the container is removed once");
  {
    writeFileSync(join(SCRATCH, "row.sh"), [
      "#!/bin/bash",
      'touch "$SCRATCH/row.ran"',
      "n=0; while [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done",
      "",
    ].join("\n"), { mode: 0o755 });
    const r = bash(`${stopEnv("stop-row")} ${pgEnv("row", "quick")} ${keepLanes} ` +
      `lane "$LANES" db "${WITH_PG}" "$SCRATCH/row.sh"; LIVE_PIDS=$! LANE_NAMES="$!:db"; ` +
      `n=0; until [ -e "$SCRATCH/row.ran" ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done; ` +
      `stop_lanes; echo STOPPED`);
    const e = await ended(r);
    const out = read(r.out);
    assert(e?.code === 0 && out.includes("STOPPED") && !out.includes("still ending") && tries("row") === "1" && removed("row").length === 1
      && read(join(SCRATCH, "stop-row", "db.status")).trim() === "143",
      "the row ends at its TERM, with-postgres.sh exits 143 through its cleanup, and its one rm removes the container", { out, tries: tries("row") });
  }

  console.log("\n[12] with-postgres.sh tries a failed removal again, three tries at most, and reports a container still there");
  {
    const STILL = "is still there after three tries to remove it; remove it with: podman rm -fv";
    for (const [mode, want, gone, said, what] of [
      ["dies", "3", 0, true, "an rm a TERM ends every time is tried three times; the script names the container left and the command that removes it, and exits as its command did"],
      ["local", "2", 1, false, "an rm that exits 1 with the container still there, as podman's local runtime does after a TERM, is tried again and removes it"],
      ["twice", "3", 1, false, "two tries each ended by a TERM, as a Ctrl-C's INT and stop_lanes' TERM can end them: the third removes the container"],
      ["gone", "3", 0, false, "an rm that fails because the container is already gone is tried three times, and nothing is reported"],
    ] as const) {
      const r = bash(`${pgEnv(mode, mode)} "${WITH_PG}" "$SCRATCH/exits.sh" 0; echo "EXIT=$?"`);
      await ended(r);
      const out = read(r.out);
      assert(out.includes("EXIT=0") && tries(mode) === want && removed(mode).length === gone && out.includes(STILL) === said, what, { out, tries: tries(mode) });
    }
  }

  console.log("\n[13] stop_lanes during the removal of a with-postgres.sh whose command never ran");
  {
    // Readiness fails, so with-postgres.sh exits 1 before its command, while
    // its TERM trap is still the one that exits 143: its cleanup must ignore
    // the stop's TERM all the same, or that trap ends it before the retry
    // (SMD-4774 review pass 1).
    const r = bash(`${stopEnv("stop-unready")} ${pgEnv("unready", "held", "fails")} ${keepLanes} ` +
      `lane "$LANES" db "${WITH_PG}" "$SCRATCH/exits.sh" 0; LIVE_PIDS=$! LANE_NAMES="$!:db"; ` +
      `n=0; until [ -e "$PG_LOG/rm.1.ran" ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done; ` +
      `stop_lanes; echo STOPPED`);
    const e = await ended(r);
    const out = read(r.out);
    const lane = read(join(SCRATCH, "stop-unready", "db.out"));
    assert(lane.includes("did not become ready") && !lane.includes("a row of the lane") && tries("unready") === "2" && removed("unready").length === 1,
      "the stop ends the first rm of a with-postgres.sh that never ran its command, and a second try removes the container", { out, lane, tries: tries("unready") });
    assert(e?.code === 0 && out.includes("STOPPED") && !out.includes("still ending")
      && read(join(SCRATCH, "stop-unready", "db.status")).trim() === "1",
      "stop_lanes ends with the lane, which records with-postgres.sh's 1", { out, lane });
  }

  console.log("\n[14] row and near_limit: a row that passed within a tenth of the limit is named in the run's last lines (SMD-4788)");
  {
    // Nine tenths of a 600 s limit is 540 s: a row at 539 s is not named, one
    // at 540 s is, and so is a typecheck's; a failed row and one with no
    // seconds are not.
    const near = join(SCRATCH, "near");
    writeFileSync(near, "");
    const r = bash(`ROW_LIMIT=600 PARITY_NEAR="${near}"; ` +
      `row ok "a row of 539 s" "1 assertions: 1 passed, 0 failed · 539 s"; ` +
      `row ok "a row of 540 s" "1 assertions: 1 passed, 0 failed · 540 s"; ` +
      `row bad "a failed row" "1 assertions: 0 passed, 1 failed, exit 1 · 599 s"; ` +
      `row ok "a typecheck" "tsc --noEmit · 580 s"; ` +
      `row ok "a row with no seconds" "exit 0"; ` +
      `echo LISTED; near_limit; echo END`);
    await ended(r);
    const out = read(r.out);
    const listed = out.slice(out.indexOf("LISTED"), out.indexOf("END"));
    assert(out.includes("a row of 539 s") && listed.includes("within a tenth of the 600 s limit")
      && listed.includes("a row of 540 s, 540 s") && listed.includes("a typecheck (tsc --noEmit), 580 s")
      && !listed.includes("539") && !listed.includes("a failed row") && !listed.includes("no seconds"),
      "rows that passed in 540 s or more of a 600 s limit are listed, each with its seconds and a typecheck with what it ran; a 539 s row, a failed one and one with no seconds are not", out);
    // With no file to write to, as a lane run by hand: the row prints, nothing
    // is listed; and a file main has removed (a hangup) is not made again.
    const gone = join(SCRATCH, "near-gone");
    const r2 = bash(`ROW_LIMIT=600; unset PARITY_NEAR; row ok "unfiled" "exit 0 · 590 s"; near_limit; ` +
      `PARITY_NEAR="${gone}"; row ok "after the file went" "exit 0 · 590 s"; near_limit; echo END`);
    const e2 = await ended(r2);
    const out2 = read(r2.out);
    assert(e2?.code === 0 && out2.includes("unfiled") && out2.includes("after the file went") && out2.includes("END")
      && !out2.includes("within a tenth") && !existsSync(gone),
      "with no file, or with main's removed, the row prints, nothing is listed, and no file is made", out2);
    // drop_lanes removes the file main made, by NEAR_MADE, which main does not
    // export: a process that inherited PARITY_NEAR alone, as this suite does
    // when ci-parity runs it, leaves the run's file be. The first draft
    // removed it by PARITY_NEAR, and this suite's stop_lanes cases did so
    // mid-run, so no row after them was named.
    const kept = join(SCRATCH, "near-kept"), made = join(SCRATCH, "near-made");
    writeFileSync(kept, "a row, 590 s\n");
    writeFileSync(made, "a row, 590 s\n");
    const r3 = bash(`LANES=''; PARITY_NEAR="${kept}"; drop_lanes; NEAR_MADE="${made}" PARITY_NEAR="${made}"; drop_lanes; echo END`);
    const e3 = await ended(r3);
    assert(e3?.code === 0 && read(r3.out).includes("END") && existsSync(kept) && !existsSync(made),
      "drop_lanes leaves a near-limit file it only inherited, and removes the one its run made", read(r3.out));
    // A tenth of the limit, not a fixed margin: at 470 s, 423 s is listed and
    // 422 s is not (a margin of 60 s would list from 410 s). And a run with
    // no row near its limit, its file there but empty, prints no heading
    // (SMD-4882 review pass 2).
    const n470 = join(SCRATCH, "near-470"), empty = join(SCRATCH, "near-empty");
    writeFileSync(n470, "");
    writeFileSync(empty, "");
    const r4 = bash(`ROW_LIMIT=470 PARITY_NEAR="${n470}"; row ok "a row of 422 s" "exit 0 · 422 s"; row ok "a row of 423 s" "exit 0 · 423 s"; ` +
      `echo LISTED; near_limit; echo EMPTY; PARITY_NEAR="${empty}"; near_limit; echo END`);
    await ended(r4);
    const out4 = read(r4.out);
    const at470 = out4.slice(out4.indexOf("LISTED"), out4.indexOf("EMPTY")), atEmpty = out4.slice(out4.indexOf("EMPTY"), out4.indexOf("END"));
    assert(at470.includes("within a tenth of the 470 s limit") && at470.includes("a row of 423 s, 423 s") && !at470.includes("422")
      && out4.includes("END") && !atEmpty.includes("within a tenth"),
      "at a 470 s limit a row of 423 s is listed and one of 422 s is not; a file with no row in it prints no heading", out4);
  }
} finally {
  cleanUp();
}
report();

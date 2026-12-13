#!/usr/bin/env bun
/**
 * test-parity-lock.ts — db/ci-parity.sh's lock, one per user, db/parity-lock.sh
 * (SMD-4712). No database, no model, no container: each case runs bash with the
 * lock's file sourced, against a lock directory of the suite's own, so a
 * ci-parity run going on the machine meanwhile is neither waited on nor held up.
 *
 *   [1] One run at a time: a second run waits, naming the first, says so
 *       again on its interval, and runs once the first ends, with its command's
 *       status.
 *   [2] A holder killed with kill -9: the kernel frees the lock, and the next
 *       run takes it, but waits while the killed holder's command (its run)
 *       still goes; then it says it took the lock over. With the command
 *       killed too, it takes it over at once.
 *   [3] A Ctrl-C while waiting leaves no lock behind; one while running gives
 *       the lock back, and so does a TERM to the holder alone, passed on to
 *       its command; a TERM or an INT to the holder alone reaches the run's
 *       main process beneath a with-postgres.sh stand-in that holds it.
 *   [4] What the command starts does not hold the lock after it.
 *   [5] OB1_PARITY_LOCK=off runs at once; bad settings are refused.
 *   [6] parity_lock_held: the holder's token, and no other, says the caller
 *       holds the lock.
 *   [7] ci-parity.sh itself: a run of its own waits before it starts its
 *       Postgres, whether or not a DATABASE_URL is given; a lane does not wait.
 *   [8] A holder file that cannot be written: the run refuses, and gives the
 *       lock back, rather than leave its command to wait on it.
 *   [9] A killed holder's command left a zombie: no run is waited for.
 *  [10] A stopped holder (a Ctrl-Z): a waiter says so.
 *
 * A Ctrl-C is SIGINT to the run's process group, as a terminal sends it: each
 * run here is started in a group of its own. Every wait here polls for what it
 * waits on, up to 30 s, and asserts no time bound: the suite runs in
 * ci-parity's own loaded lanes.
 *
 *   cd db && bun test-parity-lock.ts
 */

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssert } from "./test-support.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const LIB = join(HERE, "parity-lock.sh");
const PARITY = join(HERE, "ci-parity.sh");
const { assert, skip, report } = createAssert();

const SCRATCH = mkdtempSync(join(tmpdir(), "test-parity-lock."));
const LOCK_DIR = join(SCRATCH, "lock");
// [3]'s stand-ins: one for with-postgres.sh, which ignores INT and TERM while
// its command runs, and one for ci-parity.sh's main beneath it, which names
// itself to the holder, writes which signal it gets, and waits for NAME.go.
writeFileSync(join(SCRATCH, "stand-in-with-postgres.sh"), `#!/bin/sh\ntrap ':' INT TERM\n"$@"\n`, { mode: 0o755 });
writeFileSync(join(SCRATCH, "stand-in-main.sh"), [
  "#!/bin/bash",
  '. "$LIB"',
  "parity_lock_note_main",
  `trap 'echo TERM > "$SCRATCH/$1.sig"; exit 0' TERM`,
  `trap 'echo INT > "$SCRATCH/$1.sig"; exit 0' INT`,
  'touch "$SCRATCH/$1.ran"',
  'n=0; while [ ! -e "$SCRATCH/$1.go" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done',
  "",
].join("\n"), { mode: 0o755 });
// And one for a main that names itself late, after NAME.name, as ci-parity.sh's
// does once with-postgres.sh has its Postgres: a TERM to the holder before
// then reaches only the stand-in for with-postgres.sh, which holds it.
writeFileSync(join(SCRATCH, "stand-in-late-main.sh"), [
  "#!/bin/bash",
  '. "$LIB"',
  'touch "$SCRATCH/$1.ran"',
  'n=0; while [ ! -e "$SCRATCH/$1.name" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done',
  "parity_lock_note_main",
  'touch "$SCRATCH/$1.past"',
  'n=0; while [ ! -e "$SCRATCH/$1.go" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done',
  "",
].join("\n"), { mode: 0o755 });
// And one for a row a run has in hand, which a terminal's Ctrl-C must reach
// itself: a command started in the background would leave it ignoring SIGINT,
// past any trap, unless its start restores SIGINT.
writeFileSync(join(SCRATCH, "stand-in-row.sh"), [
  "#!/bin/sh",
  `trap 'touch "$SCRATCH/$1.int"; exit 0' INT`,
  'touch "$SCRATCH/$1.ran"',
  'n=0; while [ ! -e "$SCRATCH/$1.go" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done',
  "",
].join("\n"), { mode: 0o755 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");

/** Every run's environment: this suite's lock directory, a one-second interval, and none of the caller's lock settings. */
function envFor(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("OB1_PARITY_LOCK")) env[k] = v;
  return { ...env, OB1_PARITY_LOCK_DIR: LOCK_DIR, OB1_PARITY_LOCK_EVERY: "1", ...extra };
}

type Run = { child: ChildProcess; out: string; done: Promise<{ code: number | null; signal: string | null }> };
let runs = 0;
const started: Run[] = [];
/** bash running SCRIPT with the lock's file sourced, in a process group of its own, its output in a file of its own. */
function bash(script: string, extra: Record<string, string> = {}): Run {
  const out = join(SCRATCH, `run-${++runs}.out`);
  const child = spawn("bash", ["-c", `exec > "$OUT" 2>&1; . "$LIB"; ${script}`], {
    cwd: ROOT, detached: true, stdio: "ignore", env: { ...envFor(extra), OUT: out, LIB, SCRATCH },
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
/**
 * A command's wait for NAME.go, or 120 s at most, so a suite stopped mid-case
 * (ci-parity's row limit, a Ctrl-C) leaves no loop running for ever in the
 * process groups of their own its runs have.
 */
const waitFor = (name: string) => `n=0; while [ ! -e "$SCRATCH/${name}.go" ] && [ $n -lt 1200 ]; do sleep 0.1; n=$((n + 1)); done`;
/** A holder whose command marks NAME.ran, then waits for NAME.go: a lock held until the case lets it go. */
function holder(name: string, extra: Record<string, string> = {}): Run {
  return bash(`parity_locked sh -c 'touch "$SCRATCH/${name}.ran"; ${waitFor(name)}'`, extra);
}
const ran = (name: string) => existsSync(join(SCRATCH, `${name}.ran`));
const go = (name: string) => Bun.write(join(SCRATCH, `${name}.go`), "");
const holderFile = () => read(join(LOCK_DIR, "holder"));
/** The holder file whole: its command's pid and start time written too. */
const holderWhole = () => holderFile().split("\n").length >= 8;

/** Every run still going killed, by its group; the lock's directory writable again; the scratch removed. */
function cleanUp() {
  for (const r of started) if (r.child.exitCode === null && r.child.signalCode === null) try { process.kill(-r.child.pid!, "SIGCONT"); process.kill(-r.child.pid!, "SIGKILL"); } catch { /* gone */ }
  try { chmodSync(LOCK_DIR, 0o700); } catch { /* not made */ }
  rmSync(SCRATCH, { recursive: true, force: true });
}
// A suite stopped by a signal runs no finally: clean up here instead.
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(sig, () => { cleanUp(); process.exit(code); });
}
const WAITING = "waiting for another ci-parity run to end";
const TOOK_OVER = "ended without giving it back";

try {
  console.log("[1] One run at a time");
  {
    const a = holder("a1");
    assert(await until(() => ran("a1") && holderWhole()), "the first run takes the free lock and runs its command");
    assert(!read(a.out).includes(WAITING), "the first run did not wait");
    const pidA = String(a.child.pid);
    const b = bash(`parity_locked sh -c 'touch "$SCRATCH/b1.ran"; exit 7'`);
    assert(await until(() => read(b.out).includes(WAITING)), "a second run, started while the first holds the lock, says it waits");
    const said = read(b.out);
    assert(said.includes(`pid ${pidA} (its run pid `) && said.includes(` from ${ROOT}, `), `it names the run it waits on, its pid, its command's and its worktree (${said.trim().split("\n")[0]})`);
    assert(await until(() => read(b.out).includes("still waiting")), "it says so again on its interval while it waits");
    assert(!ran("b1"), "its command has not run while the first holds the lock");
    await go("a1");
    const ea = await ended(a);
    assert(ea?.code === 0, `the first run ends with its command's status, 0 (${JSON.stringify(ea)})`);
    const eb = await ended(b);
    assert(ran("b1"), "the second run's command runs once the first ends");
    assert(eb?.code === 7, `the second run ends with its command's status, 7 (${JSON.stringify(eb)})`);
    assert(read(b.out).includes("the lock is this run's after"), "it says when the lock became its own");
    assert(!read(b.out).includes(TOOK_OVER), "a lock given back is not taken over");
    assert(holderFile() === "", "no holder is named once both have ended");
  }

  console.log("\n[2] A holder killed with kill -9");
  {
    // The holder alone killed: its command, and the run with it, goes on.
    const a = holder("a2");
    assert(await until(() => ran("a2") && holderWhole()), "a holder takes the lock and names its command's pid");
    const pidA = String(a.child.pid);
    const runA = holderFile().split("\n")[5];
    a.child.kill("SIGKILL");
    await ended(a);
    assert(holderFile().includes(`\n${pidA}\n`), "its holder file is left naming it");
    let alive = false;
    try { process.kill(Number(runA), 0); alive = true; } catch { /* gone */ }
    assert(alive, `its command (pid ${runA}) still runs after the holder is killed`);
    const c = bash(`parity_locked sh -c 'touch "$SCRATCH/c2.ran"'`);
    assert(await until(() => read(c.out).includes("whose run still goes")), "the next run takes the lock but waits while the killed holder's command runs");
    assert(read(c.out).includes(`(its run pid ${runA})`), "it names that command's pid");
    assert(!ran("c2"), "and has not run its own command meanwhile");
    const w = bash(`parity_locked true`);
    assert(await until(() => read(w.out).includes("took the lock over from one that ended without giving it back")),
      "a run waiting meanwhile says the lock's holder took it over and waits for the killed holder's run, not that the killed holder holds it");
    await go("a2");
    const ec = await ended(c);
    await ended(w);
    assert(ec?.code === 0 && ran("c2"), `once that command ends, the next run runs its own (${JSON.stringify(ec)})`);
    assert(read(c.out).includes(TOOK_OVER) && read(c.out).includes(`pid ${pidA} `), "it says it took the lock over from the killed holder, by its pid");
    assert(holderFile() === "", "and gives the lock back at its end");

    // The holder and its command killed together: nothing runs on, nothing to wait for.
    const b = holder("b2");
    assert(await until(() => ran("b2") && holderWhole()), "a holder takes the lock");
    const pidB = String(b.child.pid);
    process.kill(-b.child.pid!, "SIGKILL");
    await ended(b);
    const d = bash(`parity_locked sh -c 'touch "$SCRATCH/d2.ran"'`);
    const ed = await ended(d);
    assert(ed?.code === 0 && ran("d2"), `with its command killed too, the next run runs at once (${JSON.stringify(ed)})`);
    assert(!read(d.out).includes(WAITING) && !read(d.out).includes("whose run still goes"), "without waiting");
    assert(read(d.out).includes(TOOK_OVER) && read(d.out).includes(`pid ${pidB} `), "and says it took the lock over");
  }

  console.log("\n[3] Ctrl-C while waiting, and while running");
  {
    const a = holder("a3");
    assert(await until(() => ran("a3")), "a holder takes the lock");
    const tokenA = holderFile().split("\n")[0];
    const b = holder("b3");
    assert(await until(() => read(b.out).includes(WAITING)), "a second run waits");
    process.kill(-b.child.pid!, "SIGINT");
    const eb = await ended(b);
    assert(eb !== null && (eb.signal === "SIGINT" || eb.code === 130), `a Ctrl-C ends the waiting run (${JSON.stringify(eb)})`);
    assert(!ran("b3"), "its command never ran");
    assert(holderFile().split("\n")[0] === tokenA, "the holder is still the first run");
    await go("a3");
    await ended(a);
    const c = bash(`parity_locked true`);
    const ec = await ended(c);
    assert(ec?.code === 0 && !read(c.out).includes(WAITING) && !read(c.out).includes(TOOK_OVER),
      "the waiter that was stopped left no lock behind: the next run takes it at once, taking nothing over");

    const d = holder("d3");
    assert(await until(() => ran("d3")), "a holder runs its command");
    process.kill(-d.child.pid!, "SIGINT");
    const ed = await ended(d);
    assert(ed?.code === 130, `a Ctrl-C while it runs ends it with 130 (${JSON.stringify(ed)})`);
    assert(holderFile() === "", "its holder file is gone");
    const e = bash(`parity_locked true`);
    const ee = await ended(e);
    assert(ee?.code === 0 && !read(e.out).includes(WAITING) && !read(e.out).includes(TOOK_OVER),
      "it gave the lock back: the next run takes it at once, taking nothing over");

    // A Ctrl-C reaches a row the command has in hand, beneath the stand-in for
    // with-postgres.sh, which holds it.
    const k = bash(`parity_locked "$SCRATCH/stand-in-with-postgres.sh" "$SCRATCH/stand-in-row.sh" k3`);
    assert(await until(() => ran("k3") && holderWhole()), "a holder runs a row beneath a stand-in for with-postgres.sh");
    process.kill(-k.child.pid!, "SIGINT");
    const ek = await ended(k);
    assert(existsSync(join(SCRATCH, "k3.int")), "a Ctrl-C reaches the row itself: the command's start restored SIGINT");
    assert(ek?.code === 130, `the holder ends with 130 (${JSON.stringify(ek)})`);

    // A TERM to the holder alone, as `kill <pid>` sends it: passed on to the
    // command, which cleans up and ends; then the holder ends, giving the lock back.
    const f = bash(`parity_locked sh -c 'trap "touch \\"$SCRATCH/f3.term\\"; exit 0" TERM; touch "$SCRATCH/f3.ran"; ${waitFor("f3")}'`);
    assert(await until(() => ran("f3") && holderWhole()), "a holder runs its command");
    process.kill(f.child.pid!, "SIGTERM");
    const ef = await ended(f);
    assert(existsSync(join(SCRATCH, "f3.term")), "a TERM to the holder alone reaches its command");
    assert(ef?.code === 143, `the holder ends with 143 once its command has (${JSON.stringify(ef)})`);
    assert(holderFile() === "", "and gives the lock back");

    // As ci-parity.sh run with no DATABASE_URL: the command is a stand-in for
    // with-postgres.sh, which holds INT and TERM until its own command ends and
    // dies of a HUP or QUIT, and beneath it the run's main process, which
    // names itself. Each signal reaches main as a TERM, and the stand-in
    // outlives main, so none is passed to it.
    for (const [sig, code, name] of [["SIGTERM", 143, "g3"], ["SIGINT", 130, "h3"], ["SIGHUP", 129, "i3"], ["SIGQUIT", 131, "j3"]] as const) {
      const g = bash(`parity_locked "$SCRATCH/stand-in-with-postgres.sh" "$SCRATCH/stand-in-main.sh" ${name}`);
      assert(await until(() => ran(name) && holderWhole() && existsSync(join(LOCK_DIR, "main"))), `a holder runs a stand-in for with-postgres.sh, and the main process beneath it names itself (${sig})`);
      let v: Run | null = null;
      if (name === "g3") {
        // A run waiting meanwhile names main's pid: the one to stop the run by
        // once its holder is gone, with-postgres.sh holding a TERM.
        const mainPid = read(join(LOCK_DIR, "main")).split("\n")[1];
        v = bash(`parity_locked true`);
        assert(await until(() => read(v!.out).includes(`, its main pid ${mainPid})`)), `a waiting run names the run's main pid (${read(v.out).trim().split("\n")[0]})`);
      }
      process.kill(g.child.pid!, sig);
      const eg = await ended(g);
      assert(read(join(SCRATCH, `${name}.sig`)) === "TERM\n", `a ${sig} to the holder alone reaches the run's main process through it, as a TERM (${JSON.stringify(read(join(SCRATCH, `${name}.sig`)))})`);
      assert(eg?.code === code, `the holder ends with ${code} once the command has (${JSON.stringify(eg)})`);
      assert(holderFile() === "" && !existsSync(join(LOCK_DIR, "main")), "and gives the lock back, its main file gone");
      if (v) await ended(v);
    }

    // A TERM to the holder before main has named itself reaches only the
    // stand-in for with-postgres.sh, which holds it; main stops as it names
    // itself, finding the holder's signalled file.
    const l = bash(`parity_locked "$SCRATCH/stand-in-with-postgres.sh" "$SCRATCH/stand-in-late-main.sh" l3`);
    assert(await until(() => ran("l3") && holderWhole()), "a holder runs a main that has not named itself yet");
    process.kill(l.child.pid!, "SIGTERM");
    assert(await until(() => existsSync(join(LOCK_DIR, "signalled"))), "a TERM to the holder is written down in its signalled file");
    await Bun.write(join(SCRATCH, "l3.name"), "");
    const el = await ended(l);
    assert(!existsSync(join(SCRATCH, "l3.past")), "main, naming itself after the TERM, stops there");
    assert(el?.code === 143, `the holder ends with 143 (${JSON.stringify(el)})`);
    assert(holderFile() === "" && !existsSync(join(LOCK_DIR, "signalled")) && !existsSync(join(LOCK_DIR, "main")), "and gives the lock back, its files gone");
  }

  console.log("\n[4] What the command starts does not hold the lock");
  {
    // The command leaves a sleeper running past its end, which inherits every
    // descriptor the command had.
    const a = bash(`parity_locked sh -c 'sleep 60 & echo $! > "$SCRATCH/sleeper.pid"'`);
    const ea = await ended(a);
    assert(ea?.code === 0 && existsSync(join(SCRATCH, "sleeper.pid")), "a run whose command leaves a process running ends");
    const b = bash(`parity_locked true`);
    const eb = await ended(b);
    assert(eb?.code === 0 && !read(b.out).includes(WAITING), "the next run takes the lock at once, the leftover process still running");
    const sleeper = Number(read(join(SCRATCH, "sleeper.pid")).trim());
    if (sleeper > 0) try { process.kill(sleeper, "SIGKILL"); } catch { /* gone */ }
  }

  console.log("\n[5] OB1_PARITY_LOCK=off, and bad settings");
  {
    const a = holder("a5");
    assert(await until(() => ran("a5")), "a holder takes the lock");
    const b = bash(`parity_locked sh -c 'touch "$SCRATCH/b5.ran"'`, { OB1_PARITY_LOCK: "off" });
    const eb = await ended(b);
    assert(eb?.code === 0 && ran("b5"), "a run with OB1_PARITY_LOCK=off runs while the lock is held");
    assert(!read(b.out).includes(WAITING), "it does not wait");
    // Unlocked, the command takes the shell's place, as ci-parity.sh's exec of
    // with-postgres.sh did: a TERM to the shell is the command's.
    const u = bash(`parity_locked sh -c 'trap "touch \\"$SCRATCH/u5.term\\"; exit 0" TERM; touch "$SCRATCH/u5.ran"; ${waitFor("u5")}'`, { OB1_PARITY_LOCK: "off" });
    assert(await until(() => ran("u5")), "an unlocked run's command runs");
    process.kill(u.child.pid!, "SIGTERM");
    await ended(u);
    assert(existsSync(join(SCRATCH, "u5.term")), "a TERM to the unlocked run's shell reaches its command, which took the shell's place");
    const c = bash(`parity_locked sh -c 'touch "$SCRATCH/c5.ran"'`, { OB1_PARITY_LOCK: "maybe" });
    const ec = await ended(c);
    assert(ec?.code === 2 && !ran("c5") && read(c.out).includes("OB1_PARITY_LOCK must be on or off, not 'maybe'"), "OB1_PARITY_LOCK other than on or off is refused, exit 2, nothing run");
    const d = bash(`parity_locked sh -c 'touch "$SCRATCH/d5.ran"'`, { OB1_PARITY_LOCK_EVERY: "0" });
    const ed = await ended(d);
    assert(ed?.code === 2 && !ran("d5") && read(d.out).includes("OB1_PARITY_LOCK_EVERY must be"), "an interval of 0 is refused, exit 2, nothing run");
    await go("a5");
    await ended(a);
  }

  console.log("\n[6] parity_lock_held");
  {
    const a = bash(`parity_locked bash -c '. "$LIB"; parity_lock_held && echo HELD-INSIDE; OB1_PARITY_LOCK_HELD=bogus; parity_lock_held || echo NOT-HELD-BOGUS'`);
    const ea = await ended(a);
    const out = read(a.out);
    assert(ea?.code === 0 && out.includes("HELD-INSIDE"), "the command a holder runs finds the lock held for it");
    assert(out.includes("NOT-HELD-BOGUS"), "a token that is not the holder's is no lock held");
    const b = bash(`parity_lock_held && echo HELD-OUTSIDE || echo NOT-HELD-OUTSIDE`, { OB1_PARITY_LOCK_HELD: "" });
    await ended(b);
    assert(read(b.out).includes("NOT-HELD-OUTSIDE"), "with no token, and no holder, no lock is held");
  }

  console.log("\n[7] ci-parity.sh waits before its Postgres; a lane does not wait");
  {
    const a = holder("a7");
    assert(await until(() => ran("a7")), "a holder takes the lock");
    // With no DATABASE_URL, a run would start with-postgres.sh: it waits first.
    const p = bash(`"${PARITY}"`, { DATABASE_URL: "" });
    assert(await until(() => read(p.out).includes(WAITING)), "ci-parity.sh with no DATABASE_URL waits on the lock");
    assert(!read(p.out).includes("▸ starting"), "and has started no Postgres");
    process.kill(-p.child.pid!, "SIGINT");
    await ended(p);
    // Given a DATABASE_URL by its caller, and no token, it takes the lock itself.
    const q = bash(`"${PARITY}"`, { DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" });
    assert(await until(() => read(q.out).includes(WAITING)), "ci-parity.sh given a DATABASE_URL waits on the lock too");
    assert(!read(q.out).includes("load average"), "and has begun no row");
    process.kill(-q.child.pid!, "SIGINT");
    await ended(q);
    // A lane is started by a run holding the lock: it never waits.
    const r = bash(`"${PARITY}" --live none "$SCRATCH/none.now"`, { DATABASE_URL: "postgres://nobody@127.0.0.1:1/none" });
    const er = await ended(r);
    assert(er?.code === 2 && read(r.out).includes("--live takes") && !read(r.out).includes(WAITING), `a lane runs without the lock (${JSON.stringify(er)})`);
    await go("a7");
    await ended(a);
  }

  console.log("\n[8] A holder file that cannot be written");
  if (process.getuid?.() === 0) {
    skip("a holder file that cannot be written", "run as root, a directory's mode does not refuse its writes");
  } else {
    // The lock's directory read-only, its lock file already there: the lock is
    // taken, its holder file is not written. Unwritten, it would hand the
    // command no token, and ci-parity.sh run again under it would wait on its
    // own caller for ever.
    const a = bash(`parity_locked true`);
    await ended(a);
    chmodSync(LOCK_DIR, 0o500);
    const b = bash(`parity_locked sh -c 'touch "$SCRATCH/b8.ran"'`);
    const eb = await ended(b);
    chmodSync(LOCK_DIR, 0o700);
    assert(eb?.code === 2 && !ran("b8") && read(b.out).includes("could not write its lock's holder file"), `the run refuses, exit 2, its command not run (${JSON.stringify(eb)})`);
    const c = bash(`parity_locked true`);
    const ec = await ended(c);
    assert(ec?.code === 0 && !read(c.out).includes(WAITING), "and gives the lock back: the next run takes it at once");
  }

  console.log("\n[9] A killed holder's command left a zombie");
  {
    // A process no parent reaps answers kill -0 and ps alike, but has ended:
    // a holder file naming one as its run holds no run back.
    // The shell starts a child that ends 0.2 s on, then becomes `sleep`,
    // which never reaps it: ending after the exec, the child can't be reaped
    // by the shell first.
    const maker = spawn("sh", ["-c", "(sleep 0.2) & echo $!; exec sleep 120"], { stdio: ["ignore", "pipe", "ignore"] });
    let zombie = "";
    maker.stdout!.on("data", (d) => { zombie += String(d); });
    assert(await until(() => zombie.includes("\n")), "a zombie is made");
    const z = zombie.trim();
    const w = bash(`z=${z}; n=0; until case "$(LC_ALL=C ps -o stat= -p "$z")" in *Z*) true ;; *) false ;; esac || [ $n -ge 50 ]; do sleep 0.1; n=$((n + 1)); done; ` +
      `kill -0 "$z" && case "$(LC_ALL=C ps -o stat= -p "$z")" in *Z*) echo ZOMBIE ;; esac; ` +
      `start=$(parity_lock_started "$z"); [ -n "$start" ] && echo STARTED; ` +
      `parity_lock_write "$OB1_PARITY_LOCK_DIR/holder" stale 999999 /nowhere 0 then "$z" "$start"`);
    await ended(w);
    assert(read(w.out).includes("ZOMBIE") && read(w.out).includes("STARTED"), `it answers kill -0, ps calls it a zombie, and gives its start time (${read(w.out).trim()})`);
    const t = bash(`parity_locked true`);
    const et = await ended(t);
    assert(et?.code === 0 && !read(t.out).includes("whose run still goes") && read(t.out).includes(TOOK_OVER),
      `a run finding a holder file naming the zombie as its run takes the lock over at once (${JSON.stringify(et)})`);
    maker.kill("SIGKILL");
  }

  console.log("\n[10] A stopped holder");
  {
    // A Ctrl-Z stops the holder's whole group; the lock holds until it is
    // resumed, which no waiting ends, so a waiter says the holder is stopped.
    const a = holder("a10");
    assert(await until(() => ran("a10") && holderWhole()), "a holder takes the lock");
    process.kill(-a.child.pid!, "SIGSTOP");
    const b = bash(`parity_locked true`);
    assert(await until(() => read(b.out).includes("it is stopped (a Ctrl-Z, say)")), `a waiting run says its holder is stopped (${read(b.out).trim().split("\n")[0]})`);
    process.kill(-a.child.pid!, "SIGCONT");
    await go("a10");
    const ea = await ended(a);
    const eb = await ended(b);
    assert(ea?.code === 0 && eb?.code === 0, `resumed, the holder ends and the waiter runs (${JSON.stringify([ea, eb])})`);
  }
} finally {
  cleanUp();
}
report();

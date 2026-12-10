#!/usr/bin/env bun
/**
 * test-parity-lock.ts — db/ci-parity.sh's host-wide lock, db/parity-lock.sh
 * (SMD-4712). No database, no model, no container: each case runs bash with the
 * lock's file sourced, against a lock directory of the suite's own, so a
 * ci-parity run going on the machine meanwhile is neither waited on nor held up.
 *
 *   [1] One run at a time: a second run waits, naming the first, says so
 *       again on its interval, and runs once the first ends, with its command's
 *       status.
 *   [2] A holder killed with kill -9: the kernel frees the lock, and the next
 *       run takes it over, saying the holder ended without giving it back.
 *   [3] A Ctrl-C while waiting leaves no lock behind; one while running gives
 *       the lock back.
 *   [4] What the command starts does not hold the lock after it.
 *   [5] OB1_PARITY_LOCK=off runs at once; bad settings are refused.
 *   [6] parity_lock_held: the holder's token, and no other, says the caller
 *       holds the lock.
 *   [7] ci-parity.sh itself: a run of its own waits before it starts its
 *       Postgres, whether or not a DATABASE_URL is given; a lane does not wait.
 *
 * A Ctrl-C is SIGINT to the run's process group, as a terminal sends it: each
 * run here is started in a group of its own. Every wait here polls for what it
 * waits on, up to 30 s, and asserts no time bound: the suite runs in
 * ci-parity's own loaded lanes.
 *
 *   cd db && bun test-parity-lock.ts
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssert } from "./test-support.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const LIB = join(HERE, "parity-lock.sh");
const PARITY = join(HERE, "ci-parity.sh");
const { assert, report } = createAssert();

const SCRATCH = mkdtempSync(join(tmpdir(), "test-parity-lock."));
const LOCK_DIR = join(SCRATCH, "lock");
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
/** A holder whose command marks NAME.ran, then waits for NAME.go: a lock held until the case lets it go. */
function holder(name: string, extra: Record<string, string> = {}): Run {
  return bash(`parity_locked sh -c 'touch "$SCRATCH/${name}.ran"; while [ ! -e "$SCRATCH/${name}.go" ]; do sleep 0.1; done'`, extra);
}
const ran = (name: string) => existsSync(join(SCRATCH, `${name}.ran`));
const go = (name: string) => Bun.write(join(SCRATCH, `${name}.go`), "");
const holderFile = () => read(join(LOCK_DIR, "holder"));
const WAITING = "waiting for another ci-parity run to end";
const TOOK_OVER = "ended without giving it back";

try {
  console.log("[1] One run at a time");
  {
    const a = holder("a1");
    assert(await until(() => ran("a1")), "the first run takes the free lock and runs its command");
    assert(!read(a.out).includes(WAITING), "the first run did not wait");
    const pidA = String(a.child.pid);
    const b = bash(`parity_locked sh -c 'touch "$SCRATCH/b1.ran"; exit 7'`);
    assert(await until(() => read(b.out).includes(WAITING)), "a second run, started while the first holds the lock, says it waits");
    const said = read(b.out);
    assert(said.includes(`pid ${pidA} from ${ROOT}`), `it names the run it waits on, its pid and its worktree (${said.trim().split("\n")[0]})`);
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
    const a = holder("a2");
    assert(await until(() => ran("a2")), "a holder takes the lock");
    const pidA = String(a.child.pid);
    a.child.kill("SIGKILL");
    await ended(a);
    assert(holderFile().includes(`\n${pidA}\n`), "its holder file is left naming it");
    const c = bash(`parity_locked sh -c 'touch "$SCRATCH/c2.ran"'`);
    const ec = await ended(c);
    assert(ec?.code === 0 && ran("c2"), `the next run takes the lock and runs its command (${JSON.stringify(ec)})`);
    assert(!read(c.out).includes(WAITING), "it does not wait on the killed holder");
    assert(read(c.out).includes(TOOK_OVER) && read(c.out).includes(`pid ${pidA} `), "it says it took the lock over from the killed holder, by its pid");
    assert(holderFile() === "", "and gives the lock back at its end");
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
} finally {
  for (const r of started) if (r.child.exitCode === null && r.child.signalCode === null) try { process.kill(-r.child.pid!, "SIGKILL"); } catch { /* gone */ }
  rmSync(SCRATCH, { recursive: true, force: true });
}
report();

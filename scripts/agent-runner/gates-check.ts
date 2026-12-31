/**
 * gates-check.ts — the offline self-check of cut 3c-1 (SMD-4087): the schedule's gates and its tick lock (gates.ts),
 * over a temp state directory and runner directory, with `caffeinate` stood in for. No key, no network, no signal: the
 * tick lock's holder in another process is a Bun child that takes the lock and exits on its own once its input closes.
 * CI runs it (`bun scripts/agent-runner/gates-check.ts --self-check`).
 *
 *   bun scripts/agent-runner/gates-check.ts --self-check
 */

import { chmodSync, closeSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAFFEINATE, DEFAULT_LIMITS, HOURS, KILL_SWITCH, LIMITS_HIGH, OUTAGES_FILE, OUTAGE_TICKS, SESSION_MIN_USD, TICK_LOCK, UNRECORDED_CEILINGS, ceilingsOf, central, checkGates, clearOutages, dayAdmits, dayUse, holdAwake, holderOf, hoursText, inHours, isDefaultHours, isDefaultLimits, killSwitch, limitsText, limitsWarnings, lockTick, noteOutage, parseHours, parseLimits, readOutages, runSpend, usd, writeKillSwitch, type DayUse, type Limits } from "./gates.ts";
import { RUN_LIMITS, lockBareRepo, runLimitsOf } from "./live-run.ts";
import { readRecord, recordFile, runDir, runsDir, SESSION_UNENDED, startRecord, updateRecord, type RunRecord, type SessionCost } from "./record.ts";

/** Today's limits, as a config with no `limits` reads. */
const LIM: Limits = { ...DEFAULT_LIMITS };

/** gates.ts, for a Bun child to import. */
const GATES_TS = join(import.meta.dir, "gates.ts");

/** The command line of a Bun child that runs `script`, reading no env file and no bunfig. */
const bunEval = (script: string): string[] => [process.execPath, "--no-env-file", "--config=/dev/null", "--no-install", "-e", script];

/** A run record in `state`, started at `startedAt`, at `step`, with `sessions`. */
function addRun(state: string, run: string, startedAt: string, step: RunRecord["step"], sessions: SessionCost[]): void {
  startRecord(state, { run, ticket: "SMD-9", base: "b".repeat(40), branch: "agent/smd-9-x" });
  updateRecord(runDir(state, run), (r) => { r.startedAt = startedAt; r.step = step; r.sessions = sessions; });
}

const worker = (costUsd: number | null): SessionCost => ({ role: "worker", turns: 1, costUsd, ended: "result" });
const review = (costUsd: number | null): SessionCost => ({ role: "review", turns: 1, costUsd, ended: "result" });
/** A session run.ts wrote as started and never recorded the end of (record.ts SESSION_UNENDED). */
const unended = (role: "worker" | "review"): SessionCost => ({ role, turns: null, costUsd: null, ended: SESSION_UNENDED });

/** A record of a step and sessions alone, cast for runSpend: ended (an outcome set) unless `more` says otherwise. */
const rec = (step: RunRecord["step"], sessions: SessionCost[], more: Partial<RunRecord> = {}): RunRecord => ({ step, sessions, outcome: "work-failure", ...more } as unknown as RunRecord);

/** Makes a named pipe, by mkfifo(1); false when there is none to run. */
function mkfifo(path: string): boolean {
  try {
    return Bun.spawnSync(["mkfifo", path], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  } catch {
    return false;
  }
}

export async function selfCheck(): Promise<number> {
  let passed = 0;
  let failed = 0;
  const ok = (cond: unknown, what: string): void => {
    if (cond) passed++;
    else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  const section = async (name: string, body: () => void | Promise<void>): Promise<void> => {
    console.log(name);
    try {
      await body();
    } catch (e) {
      failed++;
      console.log(`  ✗ ${name}: it threw (${String((e as Error)?.stack ?? (e as Error)?.message ?? e).slice(0, 300)})`);
    }
  };

  const root = mkdtempSync(join(tmpdir(), "gates-check-"));
  let n = 0;
  /** A fresh state directory and runner directory (0700), each its own. */
  const dirs = (): { state: string; runner: string } => {
    n++;
    const state = join(root, `state-${n}`);
    const runner = join(root, `runner-${n}`);
    mkdirSync(state, { recursive: true, mode: 0o700 });
    mkdirSync(runner, { recursive: true, mode: 0o700 });
    return { state, runner };
  };
  try {
    await section("the tick lock: one tick at a time, by the kernel's lock", async () => {
      const { state } = dirs();
      const now = new Date("2026-12-07T15:00:00Z");
      const a = lockTick(state, now, 4242);
      ok(a.ok, "the first tick takes the lock");
      const text = readFileSync(join(state, TICK_LOCK), "utf8");
      ok(text === `${JSON.stringify({ pid: 4242, since: now.toISOString() })}\n`, "its file holds the holder's pid and start time, and nothing else");
      ok((statSync(join(state, TICK_LOCK)).mode & 0o777) === 0o600, "its file is owner-only (0600)");
      const b = lockTick(state, new Date("2026-12-07T15:01:00Z"), 4343);
      ok(!b.ok && b.problem.includes("is held by pid 4242, since 2026-12-07T15:00:00.000Z") && b.problem.includes("another tick is running"), "a second tick is refused at once, naming the holder and when it took the lock");
      ok(readFileSync(join(state, TICK_LOCK), "utf8") === text, "a refused tick leaves the holder's words in the file");
      let releaseThrew = false;
      try { if (a.ok) { a.release(); a.release(); } } catch { releaseThrew = true; }
      ok(a.ok && !releaseThrew, "release is safe to call twice");
      const c = lockTick(state, now, 4444);
      ok(c.ok, "once released, the next tick takes it");
      if (c.ok) c.release();
      // The bare repository's lock is the same kernel lock, apart from the tick's.
      const bare = lockBareRepo(join(state, "repo.git"));
      const tick = lockTick(state, now, 4545);
      ok(bare.ok && tick.ok, "the bare repository's lock and the tick lock are two locks: a tick holds both");
      const bare2 = lockBareRepo(join(state, "repo.git"));
      ok(!bare2.ok && bare2.problem.includes("another runner process") && bare2.problem.includes(`(pid ${process.pid}, the last to take it)`), "the bare repository's lock is still refused when held, naming its pid (lock.ts)");
      if (bare.ok) bare.release();
      if (tick.ok) tick.release();
    });

    await section("the tick lock is stale once its holder is gone, however it ended", async () => {
      const { state } = dirs();
      // A holder in another process: it takes the lock, says so, and exits without releasing it once its input closes.
      const script = `import { lockTick } from ${JSON.stringify(GATES_TS)}; const l = lockTick(${JSON.stringify(state)}, new Date("2026-12-07T15:00:00Z"), process.pid); console.log(l.ok ? "held" : "refused"); for await (const _ of Bun.stdin.stream()) {} process.exit(0);`;
      const child = Bun.spawn(bunEval(script), { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const reader = child.stdout.getReader();
      const first = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
      ok(first.trim() === "held", "a tick in another process holds the lock");
      const mid = lockTick(state, new Date(), 1);
      ok(!mid.ok && mid.problem.includes(`by pid ${child.pid}`), "this process is refused while it lives, the refusal naming its pid");
      child.stdin.end();
      ok((await child.exited) === 0, "the holder exits without releasing the lock");
      const after = lockTick(state, new Date(), 1);
      ok(after.ok, "the lock is free once the holder is gone: the kernel dropped it, and no pid was read to take it over");
      if (after.ok) after.release();
    });

    await section("the tick lock's file: a plain file, never a link or a pipe, owner-only", () => {
      const { state } = dirs();
      const now = new Date("2026-12-07T15:00:00Z");
      const path = join(state, TICK_LOCK);
      const target = join(state, "precious");
      writeFileSync(target, "precious contents", { mode: 0o600 });
      symlinkSync(target, path);
      const link = lockTick(state, now, 77);
      ok(!link.ok && link.problem.includes("opening"), "a link at its path is refused");
      ok(readFileSync(target, "utf8") === "precious contents", "and what it points at is left whole");
      rmSync(path);
      symlinkSync(join(state, "made-through-a-link"), path);
      ok(!lockTick(state, now, 77).ok && !existsSync(join(state, "made-through-a-link")), "a dangling link is refused, and nothing is made where it points");
      rmSync(path);
      const bareLink = join(state, "repo.git.lock");
      symlinkSync(target, bareLink);
      ok(!lockBareRepo(join(state, "repo.git")).ok && readFileSync(target, "utf8") === "precious contents", "the bare repository's lock refuses a link too");
      rmSync(bareLink);
      mkdirSync(path);
      const dir = lockTick(state, now, 77);
      ok(!dir.ok, "a directory at its path is refused");
      rmSync(path, { recursive: true });
      if (mkfifo(path)) {
        // A helper opens the pipe's other end after 2.5 s, so an open that waits on the pipe fails the timing row
        // rather than hanging the suite (review pass 4). Unreferenced, it ends on its own.
        const helper = Bun.spawn(bunEval(`const fs = require("node:fs"); setTimeout(() => { try { fs.closeSync(fs.openSync(${JSON.stringify(path)}, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)); } catch {} }, 2500);`), { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        helper.unref();
        const started = Date.now();
        const pipe = lockTick(state, now, 77);
        ok(!pipe.ok && Date.now() - started < 2000, "a pipe at its path is refused at once, never waited on");
        // With a reader at its other end, the pipe opens for writing: the plain-file check refuses it (review pass 2).
        const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
        const read = lockTick(state, now, 77);
        closeSync(reader);
        ok(!read.ok && read.problem.includes("no plain file"), "a pipe with a reader, which opens, is refused as no plain file");
        rmSync(path);
      } else ok(true, "(no mkfifo here: the pipe cases are not run)");
      linkSync(target, path);
      const hard = lockTick(state, now, 77);
      ok(!hard.ok && hard.problem.includes("no plain file of one name") && readFileSync(target, "utf8") === "precious contents", "a hard link to another file is refused, and that file left whole (review pass 2)");
      rmSync(path);
      linkSync(target, bareLink);
      ok(!lockBareRepo(join(state, "repo.git")).ok && readFileSync(target, "utf8") === "precious contents", "the bare repository's lock refuses a hard link too");
      rmSync(bareLink);
      const deeper = join(state, "not", "yet");
      const made = lockTick(deeper, now, 77);
      ok(made.ok && (statSync(deeper).mode & 0o777) === 0o700 && (statSync(join(deeper, TICK_LOCK)).mode & 0o777) === 0o600, "a state directory not there yet is made 0700, its lock file 0600");
      if (made.ok) made.release();
      writeFileSync(path, "old", { mode: 0o644 });
      chmodSync(path, 0o644); // whatever the umask made of it
      const taken = lockTick(state, now, 77);
      ok(taken.ok && (statSync(path).mode & 0o777) === 0o600, "a lock file left with an open mode is set to 0600 once held");
      if (taken.ok) taken.release();
    });

    await section("the tick lock's holder, read from its text", () => {
      ok(holderOf(JSON.stringify({ pid: 7, since: "2026-12-07T15:00:00Z" }))?.pid === 7, "a pid and a time are a holder");
      ok(holderOf(null) === null && holderOf("") === null && holderOf("123\n") === null && holderOf("{}") === null, "no text, a bare pid or an empty object name none");
      ok([-1, 0, 1.5].every((pid) => holderOf(JSON.stringify({ pid, since: "2026-12-07T15:00:00Z" })) === null), "a pid that isn't a positive whole number (-1, 0, 1.5) names none");
      ok(holderOf(JSON.stringify({ pid: 7, since: "soon" })) === null, "a time that isn't one names none");
      const { state } = dirs();
      writeFileSync(join(state, TICK_LOCK), `\u001b[2Jnot json ${"x".repeat(200)}\n`, { mode: 0o600 });
      const a = lockTick(state, new Date("2026-12-07T15:00:00Z"), 9);
      ok(a.ok, "a lock file left by no holder, whatever its text, is taken (the kernel's lock, not the file, is the lock)");
      ok(readFileSync(join(state, TICK_LOCK), "utf8") === `${JSON.stringify({ pid: 9, since: "2026-12-07T15:00:00.000Z" })}\n`, "and its text is replaced whole by the new holder's, none of the old left");
      if (a.ok) a.release();
    });

    await section("awake: the real child never keeps the tick's process alive", async () => {
      // A process that starts a long child through the real spawn and returns: with the child referenced, Bun would
      // wait on it, and a tick that returned without its release would never end (review pass 1). /bin/sleep stands
      // in for caffeinate, which Linux lacks; it ends on its own.
      const script = `import { realAwakeSpawn } from ${JSON.stringify(GATES_TS)}; realAwakeSpawn(["/bin/sleep", "8"]); console.log("started");`;
      const started = Date.now();
      const child = Bun.spawn(bunEval(script), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const code = await child.exited;
      const out = await new Response(child.stdout).text();
      ok(code === 0 && out.trim() === "started" && Date.now() - started < 5000, "a process that started it and returned ends at once, not when the child does");
    });

    await section("awake: caffeinate -i -w <pid>, from the lock to the tick's end", () => {
      const calls: string[][] = [];
      let kills = 0;
      const spawn = (cmd: string[]) => { calls.push(cmd); return { kill: () => { kills++; } }; };
      const a = holdAwake(123, spawn, (p) => p === CAFFEINATE);
      ok(a.ok && calls.length === 1 && JSON.stringify(calls[0]) === JSON.stringify(["/usr/bin/caffeinate", "-i", "-w", "123"]), "it starts /usr/bin/caffeinate -i -w <pid>, by its full path");
      if (a.ok) { a.release(); a.release(); }
      ok(kills === 1, "release ends it once, and is safe to call twice");
      const gone = holdAwake(123, () => { throw new Error("never"); }, () => false);
      ok(!gone.ok && gone.problem.includes("there is no /usr/bin/caffeinate"), "with no caffeinate (not macOS), it says so and starts nothing");
      const threw = holdAwake(123, () => { throw new Error("spawn refused"); }, () => true);
      ok(!threw.ok && threw.problem.includes("couldn't be started: spawn refused"), "a caffeinate that can't be started is a problem, not a throw");
      const dead = holdAwake(123, () => ({ kill: () => { throw new Error("ESRCH"); } }), () => true);
      let releaseThrew = false;
      try { if (dead.ok) dead.release(); } catch { releaseThrew = true; }
      ok(dead.ok && !releaseThrew, "a caffeinate already gone (its pid ended) is released without a throw");
    });

    await section("the kill switch: anything at `disabled` beside the secrets stops new runs", () => {
      const { runner } = dirs();
      const path = join(runner, KILL_SWITCH);
      ok(KILL_SWITCH === "disabled", "its file is `disabled` (docs, \"Stopping it\")");
      ok(!killSwitch(runner).on, "no file: off");
      writeFileSync(path, "  paused for the release\n", { mode: 0o600 });
      const on = killSwitch(runner);
      ok(on.on && on.reason === "paused for the release", "a file: on, with its reason, trimmed");
      writeFileSync(path, "", { mode: 0o600 });
      const empty = killSwitch(runner);
      ok(empty.on && empty.reason === "(no reason given)", "an empty file is on, with no reason given");
      writeFileSync(path, `\u001b]0;owned\u0007${"x".repeat(1000)}`, { mode: 0o600 });
      const hostile = killSwitch(runner);
      ok(hostile.on && !hostile.reason.includes("\u001b") && hostile.reason.includes("<U+001B>") && hostile.reason.length < 400, "its reason is shown printable and cut short");
      rmSync(path);
      symlinkSync(join(runner, "elsewhere"), path);
      const link = killSwitch(runner);
      ok(link.on && link.reason.includes("no plain file"), "a link, even a dangling one, is on");
      rmSync(path);
      mkdirSync(path);
      ok(killSwitch(runner).on, "a directory is on");
      rmSync(path, { recursive: true });
      writeFileSync(path, "secret reason", { mode: 0o000 });
      const shut = killSwitch(runner);
      // Root reads a 0000 file all the same; either way the switch is on.
      ok(shut.on, "a file that can't be read is on");
      chmodSync(path, 0o600);
      rmSync(path);
    });

    await section("the kill switch, written: made new, 0600, never over a file or through a link", () => {
      const { runner } = dirs();
      const path = join(runner, KILL_SWITCH);
      const now = new Date("2026-12-07T15:00:00Z");
      const w = writeKillSwitch(runner, "GitHub didn't answer", now);
      ok("written" in w && w.written, "it is written when nothing is there");
      ok(readFileSync(path, "utf8") === "turned on by the agent runner at 2026-12-07T15:00:00.000Z: GitHub didn't answer\nRemove this file to let the runner start runs again.\n", "with when and why, and how to undo it");
      ok((statSync(path).mode & 0o777) === 0o600, "owner-only (0600)");
      const again = writeKillSwitch(runner, "a second reason", now);
      ok("written" in again && !again.written && readFileSync(path, "utf8").includes("GitHub didn't answer"), "a switch already on is left as it is");
      rmSync(path);
      const target = join(runner, "target");
      writeFileSync(target, "keep", { mode: 0o600 });
      symlinkSync(target, path);
      const link = writeKillSwitch(runner, "through a link", now);
      ok("written" in link && !link.written && readFileSync(target, "utf8") === "keep", "a link at its path is never followed: its target is left whole");
      ok(killSwitch(runner).on, "and the link itself keeps the switch on");
      const missing = writeKillSwitch(join(runner, "no-such-dir"), "x", now);
      ok(!("written" in missing) && missing.problem.includes("writing the kill switch"), "a directory that isn't there is a problem, not a throw");
    });

    await section("the hours: weekdays, 09:00 to 16:00 Central, by the zone's own rules", () => {
      ok(HOURS.timeZone === "America/Chicago" && HOURS.from === "09:00" && HOURS.to === "16:00" && HOURS.days.join(",") === "Mon,Tue,Wed,Thu,Fri", "the window is decision 7's");
      // 2026-12-07 is a Monday; Central is UTC-6 in December (CST).
      ok(inHours(new Date("2026-12-07T15:00:00Z"), HOURS).ok, "Monday 09:00:00 CST: in");
      ok(!inHours(new Date("2026-12-07T14:59:59Z"), HOURS).ok, "Monday 08:59:59 CST: out");
      ok(inHours(new Date("2026-12-07T22:00:00Z"), HOURS).ok, "Monday 16:00:00 CST: in (a run started then ends by 17:00)");
      const late = inHours(new Date("2026-12-07T22:00:01Z"), HOURS);
      ok(!late.ok && late.why.includes("outside 09:00 to 16:00 Central"), "Monday 16:00:01 CST: out, said");
      const sat = inHours(new Date("2026-12-12T18:00:00Z"), HOURS);
      ok(!sat.ok && sat.why.includes("Sat"), "Saturday noon: out, naming the day");
      ok(!inHours(new Date("2026-12-13T18:00:00Z"), HOURS).ok, "Sunday noon: out");
      ok(inHours(new Date("2026-12-11T21:59:00Z"), HOURS).ok, "Friday 15:59 CST: in");
      // 2026-07-06 is a Monday; Central is UTC-5 in July (CDT).
      ok(inHours(new Date("2026-07-06T14:00:00Z"), HOURS).ok && !inHours(new Date("2026-07-06T13:59:59Z"), HOURS).ok, "in July (CDT) 09:00 is 14:00 UTC, not 15:00");
      ok(inHours(new Date("2026-07-06T21:00:00Z"), HOURS).ok && !inHours(new Date("2026-07-06T21:00:01Z"), HOURS).ok, "and 16:00 CDT is 21:00 UTC");
      // Monday 2026-12-07 at 03:00 UTC is Sunday 21:00 CST.
      const c = central(new Date("2026-12-07T03:00:00Z"));
      ok(c.day === "2026-12-06" && c.weekday === "Sun", "the Central day and weekday are Central's, not UTC's");
      ok(!inHours(new Date("2026-12-07T03:00:00Z"), HOURS).ok, "so Monday 03:00 UTC is Sunday evening, out");
      // 2026-11-01 is the end of daylight saving time: 01:00 to 02:00 CDT repeats as CST.
      ok(central(new Date("2026-11-01T06:30:00Z")).seconds === 1 * 3600 + 30 * 60 && central(new Date("2026-11-01T07:30:00Z")).seconds === 1 * 3600 + 30 * 60, "the hour repeated when daylight saving time ends is read as the zone reads it");
    });

    await section("config.json's hours read (SMD-4962): the default, each key, each bad value named, and the gate at the hours it sets", () => {
      const got = (v: unknown) => { const r = parseHours(v); return "hours" in r ? r.hours : null; };
      const why = (v: unknown): string => { const r = parseHours(v); return "error" in r ? r.error : ""; };
      ok(got(undefined) === HOURS && isDefaultHours(HOURS), "no hours: the default whole");
      const empty = got({});
      ok(empty !== null && isDefaultHours(empty) && hoursText(empty) === "weekdays, 09:00 to 16:00 Central", "an empty hours: the default, said as weekdays, 09:00 to 16:00 Central");
      const late = got({ to: "22:00" });
      ok(late !== null && late.to === "22:00" && late.from === "09:00" && late.timeZone === "America/Chicago" && late.days.join() === "Mon,Tue,Wed,Thu,Fri" && !isDefaultHours(late) && hoursText(late) === "weekdays, 09:00 to 22:00 Central", "to alone: the last start moves to 22:00, the rest the default's");
      // Monday 2026-12-07: 22:00 CST is Tuesday 04:00 UTC. In July (CDT) it is 03:00 UTC.
      if (late) {
        ok(inHours(new Date("2026-12-08T04:00:00Z"), late).ok && inHours(new Date("2026-12-07T22:00:01Z"), late).ok, "Monday 22:00:00 CST: in, and so is 16:00:01, which the default refuses");
        const past = inHours(new Date("2026-12-08T04:00:01Z"), late);
        ok(!past.ok && past.why === "it is outside 09:00 to 22:00 Central, when runs start", "Monday 22:00:01 CST: out, the refusal saying the config's hours");
        ok(inHours(new Date("2026-07-07T03:00:00Z"), late).ok && !inHours(new Date("2026-07-07T03:00:01Z"), late).ok, "and in July 22:00 CDT is 03:00 UTC");
        ok(!inHours(new Date("2026-12-07T14:59:59Z"), late).ok && !inHours(new Date("2026-12-12T18:00:00Z"), late).ok, "its first start and its days are still the default's");
      }
      const york = got({ timeZone: "America/New_York", days: ["Sun", "Sat"], from: "10:30", to: "11:00" });
      ok(york !== null && york.days.join() === "Sat,Sun" && hoursText(york) === "Sat, Sun, 10:30 to 11:00 America/New_York", "a zone, days and times of the config's own, the days in the week's order");
      if (york) {
        ok(inHours(new Date("2026-12-12T15:30:00Z"), york).ok && !inHours(new Date("2026-12-12T15:29:59Z"), york).ok && inHours(new Date("2026-12-12T16:00:00Z"), york).ok && !inHours(new Date("2026-12-12T16:00:01Z"), york).ok, "its edges are its own zone's: 10:30 EST is 15:30 UTC");
        ok(inHours(new Date("2026-07-11T14:30:00Z"), york).ok && !inHours(new Date("2026-07-11T15:30:00Z"), york).ok, "by that zone's own daylight saving time: 10:30 EDT is 14:30 UTC");
        const monday = inHours(new Date("2026-12-07T15:45:00Z"), york);
        ok(!monday.ok && monday.why === "it is Mon in America/New_York time, and runs start on Sat, Sun alone", "a day it leaves out: out, naming the zone and the days");
      }
      const week = got({ days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], from: "00:00", to: "23:59" });
      ok(week !== null && hoursText(week) === "every day, 00:00 to 23:59 Central" && inHours(new Date("2026-12-13T18:00:00Z"), week).ok && inHours(new Date("2026-12-13T06:00:00Z"), week).ok, "every day, all day, midnight included");
      ok(got({ timeZone: "america/chicago" })?.timeZone === "America/Chicago" && got({ timeZone: "UTC" })?.timeZone === "UTC", "a zone's name is read in any case, and UTC is one");
      ok(why(null).startsWith("hours must be an object") && why([]).startsWith("hours must be an object") && why("22:00").startsWith("hours must be an object"), "an hours that isn't an object is refused");
      const strange = why({ until: "22:00" });
      ok(strange.startsWith("hours has 1 key(s) the runner doesn't know") && !strange.includes("until"), "an unknown key is counted, not named");
      for (const bad of ["Mars/Olympus", "", "-06:00", "+00:00", 6, null]) ok(why({ timeZone: bad }).startsWith("hours.timeZone must be"), `timeZone ${JSON.stringify(bad)}: refused, naming it`);
      for (const bad of [[], ["Mon", "Mon"], ["Monday"], ["mon"], "Mon", [1], null, { 0: "Mon" }]) ok(why({ days: bad }).startsWith("hours.days must be"), `days ${JSON.stringify(bad)}: refused, naming it`);
      for (const key of ["from", "to"]) for (const bad of ["24:00", "9:00", "09:60", "22", "10 pm", "22:00:00", " 22:00", 22, null]) ok(why({ [key]: bad }).startsWith(`hours.${key} must be a time`), `${key} ${JSON.stringify(bad)}: refused, naming it`);
      ok(why({ from: "22:00", to: "06:00" }) === "hours.from (22:00) must be before hours.to (06:00): a window doesn't cross midnight" && why({ from: "16:00" }).startsWith("hours.from (16:00) must be before hours.to (16:00)"), "a window across midnight, or of no length, is refused, saying why");
      // The gate itself, at the hours it is given.
      const { runner, state } = dirs();
      const evening = new Date("2026-12-08T03:00:00Z");
      const shut = checkGates({ runnerDir: runner, state, now: evening, hours: HOURS, limits: LIM });
      const wide = checkGates({ runnerDir: runner, state, now: evening, hours: late ?? HOURS, limits: LIM });
      ok(!shut.open && shut.gate === "hours" && wide.open && wide.use.day === "2026-12-07", "Monday 21:00 CST: the gate refuses by the default and opens by hours to 22:00, the run counted on Monday");
    });

    await section("a run's spend: what it reported, and a role it can't vouch for at no less than its ceiling", () => {
      ok(runSpend(rec("gate", [worker(4.5), review(1.25)])) === 5.75, "each session's reported cost, summed (docs, \"Limits\")");
      ok(runSpend(rec("gate", [worker(4), worker(2), review(1), review(0.5)])) === 7.5, "a resume and a second read count as their own sessions (run.ts records each one's increment)");
      ok(runSpend(rec("gate", [worker(12), review(4)])) === 16, "an overshoot reported counts whole");
      ok(runSpend(rec("gate", [worker(0), review(0)])) === 0, "a reported $0 is $0");
      ok(runSpend(rec("gate", [worker(Number.POSITIVE_INFINITY), review(1)])) === Number.POSITIVE_INFINITY, "an infinite reported cost counts as it is, never capped");
      ok(runSpend(rec("gate", [{ role: "fix" as "worker", turns: 1, costUsd: null, ended: "result" }, review(1)])) === 11, "a session of no known role is counted as the worker's");
      ok(runSpend(rec("gate", [worker(null), review(1)])) === 11 && runSpend(rec("gate", [worker(Number.NaN), review(-1)])) === 13, "a cost not reported, or one that isn't a cost (NaN, negative), counts its role at its ceiling");
      ok(runSpend(rec("review", [worker(9), review(0.5), worker(null)])) === 10.5, "a resume that never reported counts its role at its ceiling once, not a ceiling a session: the resume gets only what the first run left (review pass 2)");
      ok(runSpend(rec("work", [worker(12), worker(null)])) === 12, "and a role whose reported costs pass its ceiling counts them");
      ok(runSpend(rec("work", [])) === 0 && runSpend(rec("review", [worker(6)])) === 6, "a step whose session never started adds nothing: run.ts writes each session as started before it starts (a run with no bundle ends at the review's step before its review)");
      // A run killed during a session leaves that session written as started, however the record is then settled: left
      // open, found dead by step 0, or settled with no `died` (live.ts's catch, step 0's released settle) (review
      // passes 1 to 3).
      ok(runSpend(rec("work", [unended("worker")], { outcome: null })) === 10, "a run killed during its first worker session counts the worker's ceiling");
      for (const more of [{ outcome: null }, { died: { step: "review" as const, at: "t" } }, { outcome: "work-failure" as const }]) {
        ok(runSpend(rec("review", [worker(2), review(0.5), unended("worker")], more)) === 10.5, `one killed during the worker's resume counts the worker at its ceiling, the review at what it reported (${JSON.stringify(more)})`);
        ok(runSpend(rec("review", [worker(2), review(0.5), worker(1.5), unended("review")], more)) === 6.5, `one killed during the review's second read counts the review at its ceiling (${JSON.stringify(more)})`);
      }
      // The day's arithmetic the design gives: a run starts while the day's spend plus $13 fits within $40.
      const overshot = runSpend(rec("gate", [worker(10.6), review(0.5)]));
      ok(overshot === 11.1 && 2 * overshot + 13 <= DEFAULT_LIMITS.usdPerDay, "two runs whose workers overshot a little ($10.60) still leave room for a third, each counted at what it reported (review pass 3)");
    });

    await section("the day's runs and spend: the records started on the Central day", () => {
      const { state } = dirs();
      // Monday 2026-12-07, 15:30 CST.
      const now = new Date("2026-12-07T21:30:00Z");
      const none = dayUse(state, now);
      ok(none.ok && none.use.runs.length === 0 && none.use.usd === 0 && none.use.day === "2026-12-07", "no runs directory yet: no runs, nothing spent, on the Central day");
      addRun(state, "r-today-1", "2026-12-07T15:10:00.000Z", "gate", [worker(5), review(1)]);
      addRun(state, "r-today-2", "2026-12-07T06:30:00.000Z", "work", [unended("worker")]);
      addRun(state, "r-yesterday", "2026-12-07T05:59:00.000Z", "gate", [worker(9), review(3)]);
      addRun(state, "r-tomorrow", "2026-12-08T06:00:00.000Z", "gate", [worker(1)]);
      const use = dayUse(state, now);
      ok(use.ok && use.use.runs.slice().sort().join(",") === "r-today-1,r-today-2,r-tomorrow", "the runs started on the Central day count: 00:30 CST counts, 23:59 CST the day before doesn't, and one started later than now (a clock moved back) counts as today's");
      ok(use.ok && use.use.usd === 17, "their spend: reported costs ($6, $1), and a run killed during its worker session at the worker's ceiling ($10)");
      // A rework round counts once its worker session started (SMD-5327 PR 2a): one that ended before it doesn't.
      const ROUND = { n: 1, published: "r-today-1", pr: 12, claimId: "c", startHead: "c".repeat(40), main: null, merged: null };
      addRun(state, "r-round-early", "2026-12-07T16:00:00.000Z", "prepare", []);
      updateRecord(runDir(state, "r-round-early"), (r) => { r.round = ROUND; r.outcome = "env-failure"; });
      addRun(state, "r-round-ran", "2026-12-07T17:00:00.000Z", "gate", [worker(2), review(1)]);
      updateRecord(runDir(state, "r-round-ran"), (r) => { r.round = { ...ROUND, n: 2 }; });
      addRun(state, "r-round-done", "2026-12-07T18:00:00.000Z", "gate", [worker(1), review(1)]);
      updateRecord(runDir(state, "r-round-done"), (r) => { r.round = { ...ROUND, n: 3 }; r.outcome = "work-failure"; });
      // Its worker session left unanswered by the API before its first tool call (SMD-5327 PR 2c-1 review pass 1).
      addRun(state, "r-round-outage", "2026-12-07T18:30:00.000Z", "work", [{ ...worker(0), ended: "api-error", unansweredBeforeCall: true }]);
      updateRecord(runDir(state, "r-round-outage"), (r) => { r.round = { ...ROUND, n: 4 }; r.outcome = "env-failure"; });
      const rounds = dayUse(state, now);
      ok(rounds.ok && rounds.use.runs.includes("r-round-ran") && rounds.use.runs.includes("r-round-done") && !rounds.use.runs.includes("r-round-early") && rounds.use.usd === 22, "a round whose worker session started counts, with its spend, running or finished (review pass 4); one that ended before its session doesn't");
      ok(rounds.ok && !rounds.use.runs.includes("r-round-outage"), "nor one whose only worker session the API left unanswered before its first tool call (review pass 1 of PR 2c-1)");
      rmSync(runDir(state, "r-round-outage"), { recursive: true });
      rmSync(runDir(state, "r-round-early"), { recursive: true });
      rmSync(runDir(state, "r-round-ran"), { recursive: true });
      rmSync(runDir(state, "r-round-done"), { recursive: true });
      mkdirSync(join(runsDir(state), "no-record-yet"), { mode: 0o700 });
      writeFileSync(join(runsDir(state), ".DS_Store"), "x");
      ok(dayUse(state, now).ok, "a directory with no record yet, or a stray file, is no run (record.ts listRuns)");
      writeFileSync(recordFile(runDir(state, "r-today-1")), "{ torn", { mode: 0o600 });
      const torn = dayUse(state, now);
      ok(!torn.ok && torn.problem.includes("can't be read") && torn.problem.includes("r-today-1"), "a record that can't be read is a problem, never a run left out");
      writeFileSync(recordFile(runDir(state, "r-today-1")), JSON.stringify({ run: "r-today-1", startedAt: "never", sessions: [], step: "gate" }), { mode: 0o600 });
      const bad = dayUse(state, now);
      ok(!bad.ok && bad.problem.includes("no start, sessions or step"), "a record whose start isn't a date is a problem");
      writeFileSync(recordFile(runDir(state, "r-today-1")), JSON.stringify({ run: "r-today-1", startedAt: "2026-12-07T15:10:00.000Z", sessions: {}, step: "gate" }), { mode: 0o600 });
      ok(!dayUse(state, now).ok, "so is one whose sessions aren't a list");
      writeFileSync(recordFile(runDir(state, "r-today-1")), JSON.stringify({ run: "r-today-1", startedAt: "2026-12-07T15:10:00.000Z", sessions: [], step: "lunch" }), { mode: 0o600 });
      ok(!dayUse(state, now).ok, "or whose step is no step");
      const { state: shut } = dirs();
      mkdirSync(runsDir(shut), { mode: 0o000 });
      const unreadable = dayUse(shut, now);
      chmodSync(runsDir(shut), 0o700);
      // Root reads a 0000 directory all the same; as anyone else, it is a problem.
      ok(process.getuid?.() === 0 || (!unreadable.ok && unreadable.problem.includes("can't be read")), "a runs directory that can't be read is a problem, not a day with no runs");
      const { state: shapes } = dirs();
      addRun(shapes, "r-shape", "2026-12-07T15:10:00.000Z", "gate", []);
      const file = recordFile(runDir(shapes, "r-shape"));
      const base = { run: "r-shape", ticket: "SMD-9", startedAt: "2026-12-07T15:10:00.000Z", sessions: [] as unknown[], step: "gate", outcome: null, owed: [] };
      /** Writes r-shape's record as `base` with `fields` over it. */
      const shape = (fields: Record<string, unknown>): void => writeFileSync(file, JSON.stringify({ ...base, ...fields }), { mode: 0o600 });
      for (const [what, sessions] of [["null", [null]], ["a string", ["x"]], ["a number", [5]], ["a list", [[]]]] as const) {
        shape({ sessions });
        let threw = false;
        let refused = false;
        try { const u = dayUse(shapes, now); refused = !u.ok && u.problem.includes("no start, sessions or step"); } catch { threw = true; }
        ok(!threw && refused, `a session that is ${what} refuses the day, never throws out of it`);
      }
      for (const startedAt of ["2026-12-07T15:10:00Z", "2026-12-07", "2026-12-07T09:10:00.000-06:00", "2026-12-07T15:10:00.000z", 1765120200000]) {
        shape({ startedAt });
        const u = dayUse(shapes, now);
        ok(!u.ok && u.problem.includes("no start"), `a start not as the runner writes one (${JSON.stringify(startedAt)}) refuses, rather than fall on a day read another way`);
      }
      shape({ startedAt: "2026-12-08T12:00:00.000Z", sessions: [worker(30), review(0)] });
      const ahead = dayUse(shapes, now);
      ok(ahead.ok && ahead.use.runs.length === 1 && ahead.use.usd === 30, "a start later than now, within a day (the clock moved back), is counted as today's");
      for (const [aheadMs, counted] of [[23 * 3600_000 + 59 * 60_000, true], [24 * 3600_000, true], [24 * 3600_000 + 1, false]] as const) {
        shape({ startedAt: new Date(now.getTime() + aheadMs).toISOString() });
        ok(dayUse(shapes, now).ok === counted, `a start ${aheadMs} ms ahead of now is ${counted ? "counted" : "refused"}: a day's slack, exactly`);
      }
      shape({ startedAt: "2099-01-01T15:00:00.000Z" });
      const far = dayUse(shapes, now);
      ok(!far.ok && far.problem.includes("r-shape") && far.problem.includes("more than a day after now"), "one more than a day ahead refuses, named, rather than hold a run of every day until then (review pass 3)");
    });

    await section("the day admits a run: fewer than 3 started, and its ceilings within $40", () => {
      const day = (runs: number, usd: number): DayUse => ({ day: "2026-12-07", runs: Array.from({ length: runs }, (_, i) => `r${i}`), usd });
      ok(DEFAULT_LIMITS.runsPerDay === 3 && DEFAULT_LIMITS.usdPerDay === 40 && DEFAULT_LIMITS.workerUsd === 10 && DEFAULT_LIMITS.reviewUsd === 3, "the defaults are decision 6's and 7's");
      ok(dayAdmits(day(0, 0), LIM).ok && dayAdmits(day(2, 27), LIM).ok, "no runs admit one, and two runs with $27 spent admit a third ($27 + $13 = $40)");
      const over = dayAdmits(day(2, 27.01), LIM);
      ok(!over.ok && over.why.includes("$27.01") && over.why.includes("$13.00") && over.why.includes("$40"), "$27.01 spent doesn't, said with the figures");
      ok(!dayAdmits(day(0, Number.NaN), LIM).ok, "a spend that isn't a number refuses");
      for (const bad of [{ workerUsd: Number.NaN, reviewUsd: 3 }, { workerUsd: 10, reviewUsd: -3 }, { workerUsd: Number.POSITIVE_INFINITY, reviewUsd: 3 }]) {
        const r = dayAdmits(day(0, 0), { ...LIM, ...bad });
        ok(!r.ok && r.why.includes("aren't amounts"), `ceilings of ${JSON.stringify(bad)} refuse`);
      }
      for (const bad of [{ runsPerDay: 0 }, { runsPerDay: 2.5 }, { usdPerDay: Number.NaN }]) {
        const r = dayAdmits(day(0, 0), { ...LIM, ...bad });
        ok(!r.ok && r.why.includes("the day's caps aren't"), `day caps of ${JSON.stringify(bad)} refuse`);
      }
      ok(!dayAdmits(day(0, Number.POSITIVE_INFINITY), LIM).ok, "an infinite spend refuses");
      const three = dayAdmits(day(3, 0), LIM);
      ok(!three.ok && three.why.includes("3 run(s) started on 2026-12-07") && three.why.includes(limitsText(LIM)), "three runs started is the cap, whatever they spent, said with the limits used");
    });

    await section("the day under config.json's limits (SMD-4963): its own caps and ceilings", () => {
      const day = (runs: number, usd: number): DayUse => ({ day: "2026-12-07", runs: Array.from({ length: runs }, (_, i) => `r${i}`), usd });
      const more: Limits = { workerUsd: 20, reviewUsd: 5, runsPerDay: 6, usdPerDay: 60, reworkRounds: 2 };
      ok(dayAdmits(day(3, 0), more).ok && dayAdmits(day(5, 35), more).ok, "six runs a day admit a fourth and a sixth ($35 + $25 = $60)");
      // In whole cents (review pass 2): ceilings of $1.10 + $2.20 are 3.3000000000000003 as a float, past $3.30 by a plain `<=`.
      const tight: Limits = { workerUsd: 1.1, reviewUsd: 2.2, runsPerDay: 3, usdPerDay: 3.3, reworkRounds: 2 };
      ok(1.1 + 2.2 > 3.3 && dayAdmits(day(0, 0), tight).ok, "ceilings of $1.10 + $2.20 fit $3.30 a day, compared in cents (a float compare refuses them)");
      ok(!dayAdmits(day(0, 0.01), tight).ok, "and a cent spent doesn't fit: a cent over");
      const spent = dayAdmits(day(5, 35.01), more);
      ok(!spent.ok && spent.why.includes("$35.01") && spent.why.includes("$25.00") && spent.why.includes("$60") && spent.why.includes(limitsText(more)), "$35.01 spent doesn't, said with its own figures and limits");
      const capped = dayAdmits(day(6, 0), more);
      ok(!capped.ok && capped.why.includes("the day's cap is 6"), "six started is its cap");
      const fewer: Limits = { ...LIM, runsPerDay: 1 };
      ok(dayAdmits(day(0, 0), fewer).ok && !dayAdmits(day(1, 0), fewer).ok, "one run a day admits the first alone");
    });

    await section("the gates in order: the kill switch, the hours, the day", () => {
      const { state, runner } = dirs();
      const inside = new Date("2026-12-07T18:00:00Z");
      const outside = new Date("2026-12-12T18:00:00Z");
      const open = checkGates({ runnerDir: runner, state, now: inside, hours: HOURS, limits: LIM });
      ok(open.open && open.use.runs.length === 0, "all open: the day's use comes back");
      writeFileSync(join(runner, KILL_SWITCH), "stop", { mode: 0o600 });
      const sw = checkGates({ runnerDir: runner, state, now: outside, hours: HOURS, limits: LIM });
      ok(!sw.open && sw.gate === "kill switch" && sw.why === "the kill switch is on: stop", "the kill switch is read first, even out of hours");
      rmSync(join(runner, KILL_SWITCH));
      addRun(state, "r-torn", "2026-12-07T15:10:00.000Z", "gate", []);
      writeFileSync(recordFile(runDir(state, "r-torn")), "{", { mode: 0o600 });
      const hours = checkGates({ runnerDir: runner, state, now: outside, hours: HOURS, limits: LIM });
      ok(!hours.open && hours.gate === "hours", "the hours before the day: out of hours, the records aren't read");
      const torn = checkGates({ runnerDir: runner, state, now: inside, hours: HOURS, limits: LIM });
      ok(!torn.open && torn.gate === "day" && torn.why.includes("can't be counted"), "a day that can't be counted refuses");
      rmSync(runDir(state, "r-torn"), { recursive: true });
      for (const i of [0, 1, 2]) addRun(state, `r-${i}`, "2026-12-07T15:10:00.000Z", "gate", [worker(5)]);
      const full = checkGates({ runnerDir: runner, state, now: inside, hours: HOURS, limits: LIM });
      ok(!full.open && full.gate === "day" && full.why.includes("3 run(s)"), "a day at its cap refuses");
      // The same day under a config's limits (SMD-4963): four runs a day admit a fourth; $27 a day doesn't fit $15
      // spent and $13 of ceilings.
      const four = checkGates({ runnerDir: runner, state, now: inside, hours: HOURS, limits: { ...LIM, runsPerDay: 4 } });
      ok(four.open && four.use.runs.length === 3 && four.use.usd === 15, "four runs a day admit a fourth on the same records");
      const tight = checkGates({ runnerDir: runner, state, now: inside, hours: HOURS, limits: { ...LIM, runsPerDay: 4, usdPerDay: 27 } });
      ok(!tight.open && tight.gate === "day" && tight.why.includes("$27"), "$27 a day refuses a fourth: $15 spent and $13 of ceilings pass it");
    });

    await section("config.json's limits read (SMD-4963): the defaults, each key, and each bad value named", () => {
      const read = (v: unknown) => parseLimits(v);
      const got = (v: unknown): Limits | null => { const r = read(v); return "limits" in r ? r.limits : null; };
      const named = (v: unknown, says: string, what: string): void => {
        const r = read(v);
        ok("error" in r && r.error.includes(says), `${what} is refused, naming ${says}`);
      };
      const absent = got(undefined);
      ok(absent !== null && isDefaultLimits(absent) && absent.workerUsd === 10 && absent.reviewUsd === 3 && absent.runsPerDay === 3 && absent.usdPerDay === 40, "no limits: today's values");
      const empty = got({});
      ok(empty !== null && isDefaultLimits(empty), "an empty limits: today's values");
      const some = got({ runsPerDay: 6 });
      ok(some !== null && some.runsPerDay === 6 && some.workerUsd === 10 && some.reviewUsd === 3 && some.usdPerDay === 40 && !isDefaultLimits(some), "a key left out keeps its default");
      const all = got({ workerUsd: 12.5, reviewUsd: 4, runsPerDay: 5, usdPerDay: 80, reworkRounds: 2 });
      ok(all !== null && all.workerUsd === 12.5 && all.reviewUsd === 4 && all.runsPerDay === 5 && all.usdPerDay === 80, "each key set");
      ok(got({ workerUsd: SESSION_MIN_USD, reviewUsd: SESSION_MIN_USD, usdPerDay: 2 * SESSION_MIN_USD, runsPerDay: 1 }) !== null, "each at its least passes: $1 ceilings, $2 a day, one run");
      // At ten times its default or more, a limit is taken and used, and warned of: never refused (the maintainer,
      // 2026-12-11).
      const atHigh = got({ ...LIMITS_HIGH });
      ok(atHigh !== null && limitsWarnings(atHigh).length === 5, "each at ten times its default exactly is taken, and warned of: one zero too many lands there");
      // SMD-5325: the rework rounds a draft PR may have, a whole number from 0 (0 turns rework off), said as a count.
      ok(absent !== null && absent.reworkRounds === 2, "reworkRounds defaults to 2 (the maintainer's decision 4, SMD-5324)");
      const off = got({ reworkRounds: 0 });
      ok(off !== null && off.reworkRounds === 0 && !isDefaultLimits(off), "reworkRounds 0 is taken: rework off");
      named({ reworkRounds: -1 }, "limits.reworkRounds", "reworkRounds below 0");
      named({ reworkRounds: 1.5 }, "limits.reworkRounds", "reworkRounds not whole");
      named({ reworkRounds: "2" }, "limits.reworkRounds", "reworkRounds as text");
      ok(limitsText(off as Limits).endsWith(", rework off") && limitsText(got({ reworkRounds: 3 }) as Limits).endsWith(", 3 rework round(s) a PR") && limitsText({ ...DEFAULT_LIMITS }) === "$10 a worker and $3 a review (a run's ceilings, $13), 3 run(s) and $40 a day", "the limits' words say rework rounds set apart from the default, and leave the default's words as they were (SMD-5325 review pass 1)");
      const offDay = dayAdmits({ day: "2026-12-07", runs: ["a", "b", "c"], usd: 0 }, off as Limits);
      ok(!offDay.ok && !offDay.why.includes("rework") && offDay.why.includes("$40 a day"), "the day gate's refusal names the money and runs alone, never the rework rounds (review pass 2)");
      const many = got({ reworkRounds: 20 });
      ok(many !== null && limitsWarnings(many).some((w) => w === "limits.reworkRounds is 20, ten times its default (2) or more: it is used as given, so check it isn't a slip"), "reworkRounds at 20 is warned of, said as a count, not dollars");
      for (const [key, slip] of [["usdPerDay", 400], ["workerUsd", 100], ["reviewUsd", 30], ["runsPerDay", 30]] as const) {
        const one = got({ [key]: slip, ...(key === "workerUsd" ? { usdPerDay: 400 } : {}) });
        ok(one !== null && limitsWarnings(one).some((w) => w.startsWith(`limits.${key} is `)), `${key} at ${slip}, its default with one zero too many, is warned of (review pass 2)`);
      }
      const under = got({ workerUsd: 99.99, reviewUsd: 29.99, runsPerDay: 29, usdPerDay: 399.99, reworkRounds: 2 });
      ok(under !== null && limitsWarnings(under).length === 0, "each a cent or a run under ten times its default: no warning");
      const past = got({ workerUsd: 150, reviewUsd: 31, runsPerDay: 40, usdPerDay: 1000, reworkRounds: 2 });
      const warned = past ? limitsWarnings(past) : [];
      ok(past !== null && past.workerUsd === 150 && past.runsPerDay === 40 && past.usdPerDay === 1000 && warned.length === 4, "each past it is taken as given, and each warned of");
      ok(warned.some((w) => w.includes("limits.runsPerDay is 40") && w.includes("default (3)")) && warned.some((w) => w.includes("limits.usdPerDay is $1000") && w.includes("default ($40)")) && warned.some((w) => w.includes("limits.reviewUsd is $31")), "a warning names the setting, its value and its default");
      const oneHigh = got({ runsPerDay: 31 });
      ok(oneHigh !== null && limitsWarnings(oneHigh).length === 1 && limitsWarnings({ ...LIM }).length === 0, "only a limit at or past it is warned of, and the defaults none");
      // Whole cents (review pass 2): binary fractions tip no comparison, and an amount past the cent is refused.
      ok(got({ workerUsd: 1.1, reviewUsd: 2.2, usdPerDay: 3.3 }) !== null, "$1.10 + $2.20 fits $3.30 a day: compared in cents, not as 3.3000000000000003");
      named({ workerUsd: 1.1, reviewUsd: 2.21, usdPerDay: 3.3 }, "no run could ever start", "$1.10 + $2.21 on $3.30, a cent over");
      for (const [key, v] of [["workerUsd", 10.005], ["reviewUsd", 3.001], ["usdPerDay", 40.0001]] as const) named({ [key]: v }, `limits.${key} must be whole cents`, `${key} ${v}, past the cent`);
      ok(got({ workerUsd: 10.01, reviewUsd: 2.99, usdPerDay: 13.3 }) !== null, "amounts to the cent are taken");
      ok(got({ workerUsd: 1e12, usdPerDay: 1e13 }) !== null, "a huge finite amount is taken too: the Console's workspace limit is the ceiling past it");
      for (const bad of [null, [], "x", 3]) named(bad, "limits must be an object", JSON.stringify(bad));
      named({ runs: 4 }, "doesn't know", "an unknown key");
      named({ constructor: 1 }, "doesn't know", "a prototype name");
      for (const key of ["workerUsd", "reviewUsd"] as const) {
        for (const v of [0, 0.99, -1, Number.NaN, Number.POSITIVE_INFINITY, "10", null]) named({ [key]: v }, `limits.${key}`, `${key} ${String(v)}`);
      }
      for (const v of [0, -5, Number.POSITIVE_INFINITY, "40", null]) named({ usdPerDay: v }, "limits.usdPerDay", `usdPerDay ${String(v)}`);
      for (const v of [0, 2.5, -1, "3", null, Number.MAX_SAFE_INTEGER + 1]) named({ runsPerDay: v }, "limits.runsPerDay", `runsPerDay ${String(v)}`);
      named({ usdPerDay: 12.99 }, "no run could ever start", "a day's dollars under a run's default ceilings ($13)");
      named({ workerUsd: 30, reviewUsd: 11 }, "no run could ever start", "ceilings over the default day ($41 on $40)");
      ok(got({ workerUsd: 30, reviewUsd: 10 }) !== null, "ceilings equal to the day's dollars pass: one run a day fits");
      const words = limitsText(all as Limits);
      ok(words.includes("$12.50 a worker") && words.includes("$4 a review") && words.includes("$16.50") && words.includes("5 run(s) and $80 a day"), "the limits in words: whole dollars bare, others to the cent");
    });

    await section("a run keeps the ceilings it ran under, and the day counts it by them (SMD-4963)", () => {
      const { state } = dirs();
      startRecord(state, { run: "r-kept", ticket: "SMD-9", base: "b".repeat(40), branch: "agent/smd-9-x", ceilings: { workerUsd: 20, reviewUsd: 5 } });
      const kept = readRecord(runDir(state, "r-kept"));
      ok(kept.ceilings?.workerUsd === 20 && kept.ceilings?.reviewUsd === 5, "startRecord keeps the ceilings given");
      startRecord(state, { run: "r-bare", ticket: "SMD-9", base: "b".repeat(40), branch: "agent/smd-9-x" });
      ok(readRecord(runDir(state, "r-bare")).ceilings === undefined, "and keeps none when given none");
      ok(runSpend(rec("work", [unended("worker"), review(1)], { ceilings: { workerUsd: 20, reviewUsd: 5 } })) === 21, "a role it can't vouch for counts at its own ceiling ($20), not the defaults ($10)");
      ok(runSpend(rec("work", [unended("worker"), review(1)], { ceilings: { workerUsd: 4, reviewUsd: 5 } })) === 5, "a lower ceiling of its own counts as it was ($4)");
      ok(runSpend(rec("work", [unended("worker"), review(1)], { ceilings: { workerUsd: SESSION_MIN_USD, reviewUsd: 5 } })) === 2, "a ceiling at the least a config gives ($1) is read");
      ok(UNRECORDED_CEILINGS.workerUsd === 10 && UNRECORDED_CEILINGS.reviewUsd === 3 && runSpend(rec("work", [unended("worker"), review(1)])) === 11, "a record from before ran under the defaults, and counts at them ($10)");
      // A hand-edited record: ceilings a config could not give (under $1, a $0 among them) count at the defaults (review pass 1).
      for (const bad of [{ workerUsd: "20", reviewUsd: 5 }, { workerUsd: -1, reviewUsd: 5 }, { workerUsd: 0, reviewUsd: 5 }, { workerUsd: 0.99, reviewUsd: 5 }, { workerUsd: 10, reviewUsd: 0 }, { workerUsd: 20 }, null, "x"]) {
        ok(runSpend(rec("work", [unended("worker"), unended("review")], { ceilings: bad } as unknown as Partial<RunRecord>)) === 13, `ceilings of ${JSON.stringify(bad)} aren't read: the defaults stand in`);
      }
      // The day under other limits counts a record from before at the defaults, not at the limits now (review pass 1).
      const { state: old, runner } = dirs();
      addRun(old, "r-old", "2026-12-07T15:10:00.000Z", "work", [unended("worker"), review(1)]);
      const lowered = checkGates({ runnerDir: runner, state: old, now: new Date("2026-12-07T18:00:00Z"), hours: HOURS, limits: { workerUsd: 5, reviewUsd: 2, runsPerDay: 3, usdPerDay: 17, reworkRounds: 2 } });
      ok(lowered.open === false && lowered.gate === "day" && lowered.why.includes("$11.00"), "limits lowered to $5 count a run from before at the $10 it ran under: $11 spent and $7 of ceilings pass $17");
      const raised = checkGates({ runnerDir: runner, state: old, now: new Date("2026-12-07T18:00:00Z"), hours: HOURS, limits: { workerUsd: 20, reviewUsd: 5, runsPerDay: 3, usdPerDay: 36, reworkRounds: 2 } });
      ok(raised.open && raised.use.usd === 11, "and limits raised to $20 count it at $10 too: $11 spent and $25 fit $36");
      ok(usd(1.1 + 2.2) === "$3.30" && usd(13) === "$13" && usd(12.5) === "$12.50", "dollars are said to the cent, a whole one bare: $1.10 + $2.20 is $3.30 (review pass 1)");
      ok(ceilingsOf(LIM).workerUsd === 10 && ceilingsOf(LIM).reviewUsd === 3, "a run's ceilings are the limits' worker and review amounts");
      const runLimits = runLimitsOf({ workerUsd: 20, reviewUsd: 5, runsPerDay: 6, usdPerDay: 60, reworkRounds: 2 });
      ok(runLimits.workerBudgetUsd === 20 && runLimits.reviewBudgetUsd === 5 && runLimits.resumeMinUsd === RUN_LIMITS.resumeMinUsd && runLimits.workerMs === RUN_LIMITS.workerMs, "a run's budgets are the config's, its other limits RUN_LIMITS'");
      ok(RUN_LIMITS.workerBudgetUsd === DEFAULT_LIMITS.workerUsd && RUN_LIMITS.reviewBudgetUsd === DEFAULT_LIMITS.reviewUsd && RUN_LIMITS.resumeMinUsd === SESSION_MIN_USD && RUN_LIMITS.secondReviewMinUsd === SESSION_MIN_USD, "RUN_LIMITS' budgets are the defaults, and its minimums the least a ceiling may be");
    });

    await section("outages: three ticks in a row write the kill switch, with the reasons", () => {
      const { state, runner } = dirs();
      const t = (m: number) => new Date(Date.UTC(2026, 11, 7, 15, m));
      ok(OUTAGE_TICKS === 3 && OUTAGES_FILE === "outages.json", "three ticks, counted in outages.json");
      const one = noteOutage(state, runner, "GitHub didn't answer", t(0));
      ok(one.count === 1 && !one.tripped && one.problems.length === 0 && !killSwitch(runner).on, "the first is counted, and the switch stays off");
      ok((statSync(join(state, OUTAGES_FILE)).mode & 0o777) === 0o600, "the count is owner-only (0600)");
      const two = noteOutage(state, runner, "Linear didn't answer", t(15));
      ok(two.count === 2 && !two.tripped && readOutages(state).outages.ticks.length === 2, "the second is counted, with both reasons kept");
      const three = noteOutage(state, runner, "GitHub didn't \u001b[31manswer", t(30));
      ok(three.count === 3 && three.tripped && three.problems.length === 0, "the third turns the switch on");
      const sw = killSwitch(runner);
      ok(sw.on && sw.reason.includes("3 ticks in a row ended in an outage") && sw.reason.includes("2026-12-07T15:00:00.000Z: GitHub didn't answer") && sw.reason.includes("Linear didn't answer"), "the switch's reason gives each tick's time and reason");
      ok(sw.on && !readFileSync(join(runner, KILL_SWITCH), "utf8").includes("\u001b"), "a reason's controls are written printable");
      ok(!existsSync(join(state, OUTAGES_FILE)), "and the count starts again, so a switch the maintainer removes starts a fresh count");
      rmSync(join(runner, KILL_SWITCH));
      ok(noteOutage(state, runner, "x", t(45)).count === 1, "the next outage after that counts from one");
      ok(clearOutages(state) === null && !existsSync(join(state, OUTAGES_FILE)), "a tick whose GitHub and Linear answered clears the count");
      ok(clearOutages(state) === null, "clearing no count is no problem");
      writeFileSync(join(state, OUTAGES_FILE), JSON.stringify({ count: 2, ticks: [1, 2, 3, 4, 5].map((i) => ({ at: `t${i}`, why: `w${i}` })) }), { mode: 0o600 });
      const read = readOutages(state);
      ok(read.outages.ticks.map((x) => x.at).join(",") === "t3,t4,t5", "a count read keeps its last three ticks");
      clearOutages(state);
      writeFileSync(join(state, `${OUTAGES_FILE}.${process.pid}.tmp`), "a leftover", { mode: 0o600 });
      const afterLeftover = noteOutage(state, runner, "z", t(50));
      ok(afterLeftover.count === 1 && !afterLeftover.tripped && afterLeftover.problems.length === 0, "a temporary file a crash left is replaced, not taken for a count that can't be written");
      clearOutages(state);
      mkdirSync(join(state, OUTAGES_FILE));
      writeFileSync(join(state, OUTAGES_FILE, "inside"), "x");
      ok(clearOutages(state)?.includes("couldn't be cleared") === true && existsSync(join(state, OUTAGES_FILE, "inside")), "a count that is a directory isn't cleared, its contents left, and that is said");
    });

    await section("outages: a count that can't be kept turns the switch on at once", () => {
      const now = new Date("2026-12-07T15:00:00Z");
      {
        const { state, runner } = dirs();
        mkdirSync(join(state, OUTAGES_FILE));
        const r = noteOutage(state, runner, "GitHub didn't answer", now);
        ok(r.tripped && r.problems.some((p) => p.includes("no plain file")), "a count that is a directory turns the switch on at the first outage");
        const sw = killSwitch(runner);
        ok(sw.on && sw.reason.includes("can't be kept") && sw.reason.includes("GitHub didn't answer"), "its reason says the count can't be kept, and why the tick ended");
      }
      {
        const { state, runner } = dirs();
        const target = join(state, "target");
        writeFileSync(target, JSON.stringify({ count: 1, ticks: [] }), { mode: 0o600 });
        symlinkSync(target, join(state, OUTAGES_FILE));
        ok(noteOutage(state, runner, "x", now).tripped && readFileSync(target, "utf8") === JSON.stringify({ count: 1, ticks: [] }), "a count that is a link is never read through: the switch goes on, its target left whole");
      }
      {
        const { state, runner } = dirs();
        if (mkfifo(join(state, OUTAGES_FILE))) {
          const started = Date.now();
          ok(readOutages(state).problem !== null, "reading a count that is a pipe says so");
          const r = noteOutage(state, runner, "x", now);
          ok(r.tripped && Date.now() - started < 2000, "and it is never opened, never waited on: the switch goes on at once");
        } else ok(true, "(no mkfifo here: the pipe case is not run)");
      }
      {
        const { state, runner } = dirs();
        chmodSync(state, 0o500);
        const r = noteOutage(state, runner, "x", now);
        chmodSync(state, 0o700);
        // Root writes a 0500 directory all the same; as anyone else, the count can't be written.
        ok(process.getuid?.() === 0 || (r.tripped && r.problems.some((p) => p.includes("couldn't be written")) && killSwitch(runner).on), "a count that can't be written turns the switch on");
      }
      {
        const { state, runner } = dirs();
        writeFileSync(join(state, OUTAGES_FILE), JSON.stringify({ count: 1, ticks: [{ at: "x".repeat(100_000), why: "\u001b".repeat(100_000) }] }), { mode: 0o600 });
        const read = readOutages(state);
        ok(read.problem === null && read.outages.ticks[0].at.length <= 41 && read.outages.ticks[0].why.length < 400, "each tick's time and reason are cut short as they are read");
        noteOutage(state, runner, "y", now);
        ok(readFileSync(join(state, OUTAGES_FILE), "utf8").length < 2000, "so a long one in the file isn't carried on");
      }
    });

    await section("outages: a switch already on, a count that can't be read, a switch that can't be written", () => {
      const { state, runner } = dirs();
      const now = new Date("2026-12-07T15:00:00Z");
      writeFileSync(join(runner, KILL_SWITCH), "the maintainer's own words", { mode: 0o600 });
      noteOutage(state, runner, "a", now);
      noteOutage(state, runner, "b", now);
      const third = noteOutage(state, runner, "c", now);
      ok(third.count === 3 && !third.tripped && readFileSync(join(runner, KILL_SWITCH), "utf8") === "the maintainer's own words", "a third outage with a switch already on leaves it as the maintainer wrote it");
      ok(!existsSync(join(state, OUTAGES_FILE)), "and the count starts again: it is cleared");
      writeFileSync(join(state, OUTAGES_FILE), "{\"count\": \"many\"}", { mode: 0o600 });
      const torn = noteOutage(state, runner, "d", now);
      ok(torn.count === 1 && torn.problems.some((p) => p.includes("can't be read as an outage count")), "a count that isn't one is said, and counting starts again");
      for (const count of ["\"many\"", "-1", "1.5"]) {
        writeFileSync(join(state, OUTAGES_FILE), `{"count": ${count}, "ticks": []}`, { mode: 0o600 });
        const bad = noteOutage(state, runner, "e", now);
        ok(bad.count === 1 && bad.problems.length === 1, `a count of ${count}, its ticks a list, isn't one either`);
      }
      writeFileSync(join(state, OUTAGES_FILE), `{"count": 1, "ticks": [{"at": 1}]}`, { mode: 0o600 });
      ok(noteOutage(state, runner, "f", now).count === 1, "nor is one whose ticks aren't each a time and a reason");
      const gone = join(root, "runner-missing");
      const { state: s3 } = dirs();
      writeFileSync(join(s3, OUTAGES_FILE), "{ torn", { mode: 0o600 });
      const unkept = noteOutage(s3, gone, "a", now);
      ok(!unkept.tripped && readOutages(s3).outages.count === OUTAGE_TICKS - 1, "a count that couldn't be read, with a switch that can't be written, is kept one short of the switch (review pass 2)");
      ok(noteOutage(s3, gone, "b", now).problems.some((p) => p.includes("writing the kill switch")), "so the next outage tries the switch again");
      const { state: s2 } = dirs();
      noteOutage(s2, gone, "a", now);
      noteOutage(s2, gone, "b", now);
      const failedWrite = noteOutage(s2, gone, "c", now);
      ok(!failedWrite.tripped && failedWrite.problems.some((p) => p.includes("writing the kill switch")), "a switch that can't be written is said");
      ok(readOutages(s2).outages.count === 3, "and the count is kept, so the next outage tries the switch again");
      const fourth = noteOutage(s2, gone, "d", now);
      ok(fourth.count === 4 && readOutages(s2).outages.ticks.length === 3, "it goes on counting, the last three reasons kept");
      ok((JSON.parse(readFileSync(join(s2, OUTAGES_FILE), "utf8")) as { ticks: unknown[] }).ticks.length === 3, "its file keeps no more than three");
      mkdirSync(gone, { mode: 0o700 });
      const fifth = noteOutage(s2, gone, "e", now);
      ok(fifth.tripped && killSwitch(gone).on && !existsSync(join(s2, OUTAGES_FILE)), "once the switch can be written, the next outage writes it");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`${passed} passed, ${failed} failed`);
  console.log(failed ? `${failed} failed` : "all passed");
  return failed ? 1 : 0;
}

if (import.meta.main) {
  if (!process.argv.slice(2).includes("--self-check")) {
    console.error("usage: bun scripts/agent-runner/gates-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}

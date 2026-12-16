/**
 * schedule.ts — the schedule's launchd job (SMD-4087 cut 3c-3; docs, decision 1 and "Stopping it"): the launch agent
 * `local.ob1.agent-runner`, which starts the tick (tick.ts) every quarter hour, written, loaded and removed by
 * `setup.ts schedule` and `setup.ts unschedule`, and read back by `setup.ts verify`.
 *
 * The job runs Bun with `--no-env-file --config=/dev/null --no-install` on the install's tick.ts, from the runner's state
 * directory, a working directory only the runner writes, so no `.env` or `bunfig.toml` can set a proxy, TLS or logging
 * setting, or preload code. Its Claude Code is the one the probe stamp names (path, checksum, version), so a job can't
 * name a binary the probes never ran on. Its output goes to `~/Library/Logs/ob1-agent-runner.log`, made 0600.
 *
 * Every path, the uid, the clock's sleep and `launchctl` itself are the caller's, so schedule-check.ts runs it whole on
 * a temp directory with a stand-in launchctl.
 */

import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { INSTALL_DIR, stampReport } from "./install.ts";
import { TICK_LOCK, holderOf, lockTick } from "./gates.ts";
import { lockFile } from "./lock.ts";
import { loadRunner } from "./live-run.ts";
import { START_FLAGS, privateDirProblem, shown } from "./dry-run.ts";
import { printable } from "./guard.ts";
import { STAMP_FILE, type Host } from "./probes.ts";
import { sha256Hex } from "./profile.ts";

/** The job's launchd label (decision 1). */
export const JOB_LABEL = "local.ob1.agent-runner";
/**
 * A tick each quarter hour (the maintainer's 15 minutes, 2026-12-07), by the clock: a calendar time missed while the
 * Mac slept is run once on waking, where a `StartInterval` firing missed in sleep is lost (launchd.plist(5)).
 */
export const TICK_MINUTES = [0, 15, 30, 45] as const;
/** The job's log, in `~/Library/Logs`, as the other launch agents on this Mac keep theirs. */
export const JOB_LOG = "ob1-agent-runner.log";
/** The tick, relative to the install. */
export const TICK_SCRIPT = join("scripts", "agent-runner", "tick.ts");
/** launchd's own PATH for an agent; the runner names every binary it starts by its full path regardless. */
const JOB_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
/**
 * How long a bootout or a bootstrap is waited on to show in `launchctl print` (launchd finishes either in its own
 * time): six looks a second apart, five seconds.
 */
export const SETTLE_TRIES = 6;
export const SETTLE_MS = 1000;
/** `launchctl print`'s exit for a service it doesn't have; any other non-zero exit says nothing of the job. */
const NO_SUCH_SERVICE = 113;
/** `launchctl bootstrap`'s exit for a job launchd is still loading (EINPROGRESS). */
const ALREADY_LOADING = 37;
/** `launchctl bootstrap`'s catch-all exit (EIO), which a job turned off in launchd gets. */
const GENERIC_REFUSAL = 5;

/**
 * `launchctl`, as the caller runs it: the exit code and what it printed, both streams together. A negative code is no
 * answer at all (it couldn't be started, or ran past its time), its words the reason. It never throws.
 */
export type Launchctl = (args: string[]) => { code: number; out: string };

/** The job's plist, in the user's LaunchAgents directory. */
export function plistPath(home: string): string {
  return join(home, "Library", "LaunchAgents", `${JOB_LABEL}.plist`);
}

/** The job's log. */
export function logPath(home: string): string {
  return join(home, "Library", "Logs", JOB_LOG);
}

/** The install, by its real path when it is there, as probes.ts records it in the stamp and live-run.ts finds it. */
export function installPath(state: string): string {
  const path = join(state, INSTALL_DIR);
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** What a job runs: Bun, the install's tick, and the stamp's Claude Code. */
export type Job = { bun: string; install: string; state: string; claude: { path: string; sha256: string; version: string }; publish: boolean; log: string };

/** The job's command line, as launchd starts it. */
export function jobArgv(job: Job): string[] {
  return [job.bun, ...START_FLAGS, join(job.install, TICK_SCRIPT), "--claude", job.claude.path, "--sha256", job.claude.sha256, "--version", job.claude.version, ...(job.publish ? ["--publish"] : [])];
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const unxml = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/**
 * The job's plist. Not kept alive and not run at load: launchd starts a tick at each quarter hour and never a second
 * while one runs, and a quarter hour missed while the Mac slept is run once on waking.
 */
export function jobPlist(job: Job): string {
  const str = (s: string): string => `<string>${xml(s)}</string>`;
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<!-- The agent runner's schedule (SMD-4087), written by scripts/agent-runner/setup.ts schedule: write it again with that, not by hand. -->`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${str(JOB_LABEL)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...jobArgv(job).map((a) => `    ${str(a)}`),
    `  </array>`,
    `  <key>WorkingDirectory</key>`,
    `  ${str(job.state)}`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>PATH</key>`,
    `    ${str(JOB_PATH)}`,
    `  </dict>`,
    `  <key>StartCalendarInterval</key>`,
    `  <array>`,
    ...TICK_MINUTES.map((m) => `    <dict><key>Minute</key><integer>${m}</integer></dict>`),
    `  </array>`,
    `  <key>RunAtLoad</key>`,
    `  <false/>`,
    `  <key>StandardOutPath</key>`,
    `  ${str(job.log)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${str(job.log)}`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

/** A plist's command line, read as `jobPlist` writes it; null for anything else. */
export function readJob(text: string): { argv: string[] } | null {
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  if (!args || !/<key>StartCalendarInterval<\/key>/.test(text)) return null;
  const argv = [...args[1].matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1]));
  return argv.length ? { argv } : null;
}

/**
 * The arguments `launchctl print` shows for a loaded job, one a line between `arguments = {` and its `}`, each indented
 * by two tabs; null when its answer has no such block (another launchd's format), so the caller judges without it.
 */
export function printedArgs(out: string): string[] | null {
  const lines = out.split("\n");
  const start = lines.findIndex((l) => /^\targuments = \{$/.test(l));
  if (start < 0) return null;
  const args: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line === "\t}") return args;
    if (!line.startsWith("\t\t")) return null;
    args.push(line.slice(2));
  }
  return null;
}

/** The most of either side of a difference that `jobReport` shows, in code points. */
export const DIFFERENCE_MAX = 400;

/**
 * The lines of plist `a` that plist `b` lacks, in `a`'s order, each as the file has it but for its indent and the
 * spaces, tabs and carriage return at its end; counted, so a line twice in `a` and once in `b` is lacking once. Nothing
 * else is read out of a line: no tag is taken off and no entity read back, so two lines that differ are two lines
 * here (review pass 5: each such reading made some pair of different files show as the same).
 */
function linesLacking(a: string, b: string): string[] {
  const bare = (s: string): string[] => s.split("\n").map((l) => l.replace(/^[ \t]+|[ \t\r]+$/g, ""));
  const rest = bare(b);
  return bare(a).filter((l) => {
    const at = rest.indexOf(l);
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
}

/**
 * Lines of a plist on one line for a terminal: blank ones left out, hidden characters named, cut at DIFFERENCE_MAX (the
 * plist is the user's own file, and a hand edit can hold anything).
 */
function shownLines(lines: string[]): string {
  const cps = [...printable(lines.filter((l) => l !== "").join(" "))];
  return cps.length > DIFFERENCE_MAX ? `${cps.slice(0, DIFFERENCE_MAX - 1).join("")}…` : cps.join("");
}

/**
 * The probe stamp's Claude Code and the Bun it ran on, each null when the stamp doesn't name it as probes.ts writes it.
 */
function stampOf(state: string): { claude: Job["claude"] | null; bunSha: string | null } {
  try {
    const stamp = JSON.parse(readFileSync(join(state, STAMP_FILE), "utf8")) as { claude?: { path?: unknown; sha256?: unknown; version?: unknown }; host?: { bunSha?: unknown } };
    const c = stamp.claude;
    const claude = c && typeof c.path === "string" && typeof c.sha256 === "string" && typeof c.version === "string" ? { path: c.path, sha256: c.sha256, version: c.version } : null;
    return { claude, bunSha: typeof stamp.host?.bunSha === "string" ? stamp.host.bunSha : null };
  } catch {
    return { claude: null, bunSha: null };
  }
}

/**
 * Why `path` can't be the job's plist or log: a link, or not a regular file of this user's, or (`oneLink`, the log)
 * another name of a file, which launchd would append the tick's lines to, or (`writable`, for one about to be written
 * or deleted) a file that can't be changed. Null when it is, or isn't there.
 */
function fileProblem(path: string, oneLink = false, writable = true): string | null {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return `${path} must be a regular file, not a link`;
  if (st.uid !== process.getuid?.()) return `${path} must be yours`;
  if (oneLink && st.nlink !== 1) return `${path} has ${st.nlink} names: it must be a file of its own, not another name of one`;
  if (!writable) return null;
  // A file flagged immutable or append-only can't be written, deleted or renamed over, whatever its directory allows.
  try {
    accessSync(path, constants.W_OK);
  } catch {
    return `${path} can't be changed (flagged immutable or append-only, or read-only): chflags nouchg,nouappnd and chmod u+w it`;
  }
  return null;
}

/** A lock file's text, as its holder wrote it; null when it can't be read (a lock that isn't a file is no holder). */
function readHolder(path: string): string | null {
  try {
    return lstatSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * Why `dir` can't hold the job's plist or log: there, and not a directory one can write. Null when it can, or isn't
 * there (`schedule` makes it).
 */
function dirProblem(dir: string): string | null {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    try {
      st = statSync(dir);
    } catch {
      return `${dir} is a link to nothing`;
    }
  }
  if (!st.isDirectory()) return `${dir} must be a directory`;
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    return `${dir} can't be written: chmod u+w it`;
  }
  return null;
}

/**
 * launchd's answer for the job: loaded (exit 0, with the arguments it shows, null when they can't be read, and the pid
 * of a tick it is running), not loaded (exit 113, no such service), or unknown (any other exit: a timeout, a refusal),
 * which says nothing of the job.
 */
export type Printed = { state: "loaded"; args: string[] | null; pid: number | null } | { state: "none" } | { state: "unknown"; why: string };

/** How a launchctl call's answer is said: "answered" for exit 0, else its exit and words, or that it gave no answer. */
function answer(sub: string, r: { code: number; out: string }): string {
  if (r.code === 0) return `launchctl ${sub} answered`;
  const words = r.out.trim().slice(0, 200);
  return r.code < 0 ? `launchctl ${sub} gave no answer (${words || "no words"})` : `launchctl ${sub} answered exit ${r.code}${words ? ` (${words})` : ""}`;
}

/** `launchctl print` for the job, read as a `Printed`. */
function printed(launchctl: Launchctl, uid: number): Printed {
  const r = launchctl(["print", `gui/${uid}/${JOB_LABEL}`]);
  if (r.code === 0) {
    const pid = /^\tpid = (\d+)$/m.exec(r.out);
    return { state: "loaded", args: printedArgs(r.out), pid: pid ? Number(pid[1]) : null };
  }
  if (r.code === NO_SUCH_SERVICE) return { state: "none" };
  return { state: "unknown", why: answer("print", r) };
}

/**
 * Polls `launchctl print` until the job is `want` (loaded or none), up to SETTLE_TRIES looks SETTLE_MS apart; returns
 * what it last answered.
 */
function settle(launchctl: Launchctl, uid: number, want: "loaded" | "none", sleep: (ms: number) => void): Printed {
  for (let tries = 1; ; tries++) {
    const seen = printed(launchctl, uid);
    if (seen.state === want || tries >= SETTLE_TRIES) return seen;
    sleep(SETTLE_MS);
  }
}

/**
 * Boots the job out and waits to see it gone: null once it is, else what launchd answered and showed, with `what`
 * naming the job in the words.
 */
function bootOut(io: { launchctl: Launchctl; uid: number; sleep: (ms: number) => void }, what: string): string | null {
  const sent = io.launchctl(["bootout", `gui/${io.uid}/${JOB_LABEL}`]);
  const gone = settle(io.launchctl, io.uid, "none", io.sleep);
  if (gone.state === "none") return null;
  return `${answer("bootout", sent)}, ${gone.state === "unknown" ? `then ${gone.why}, so whether ${what} is still loaded can't be told` : `but ${what} was still loaded after 5 seconds`}`;
}

/**
 * The temp file a plist is written through: dot-named and not ending in .plist, so one a crash leaves is never read as
 * a job.
 */
export function tempPathFor(path: string): string {
  return join(dirname(path), `.${JOB_LABEL}.${randomBytes(6).toString("hex")}.tmp`);
}

/**
 * `text` written to `path` whole, at `mode` whatever the umask, through a new file renamed over it, never through a
 * link.
 */
function writeWhole(path: string, text: string, mode: number): void {
  const tmp = tempPathFor(path);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    fchmodSync(fd, mode);
    const bytes = Buffer.from(text);
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** A fetch for `loadRunner`'s local checks alone: it makes no request, and this one refuses any. */
const noFetch = (async () => {
  throw new Error("the schedule's checks make no request");
}) as unknown as typeof fetch;

export type ScheduleIo = { home: string; state: string; runnerDir: string; bun: string; uid: number; launchctl: Launchctl; host: Host | null; now: Date; sleep: (ms: number) => void };

/** The lock `setup.ts schedule` and `unschedule` take, so one never runs inside the other; a tick's lock is another. */
export const SETUP_LOCK = "schedule.lock";

/** Takes the setup lock in `state`, or says who holds it. */
function lockSetup(state: string, now: Date): { ok: true; release: () => void } | { ok: false; held: boolean; why: string } {
  const lock = lockFile(join(state, SETUP_LOCK), `${JSON.stringify({ pid: process.pid, since: now.toISOString() })}\n`);
  if (lock.ok) return lock;
  const holder = holderOf(lock.holder);
  // flock answers -1 for any failure, not only a lock held elsewhere (lock.ts).
  return { ok: false, held: lock.held, why: lock.held ? `${join(state, SETUP_LOCK)} is held${holder ? ` by pid ${holder.pid}, since ${holder.since}` : ""}: another setup.ts schedule or unschedule is running, so run this once it ends; if none is, the filesystem may not support flock` : lock.problem };
}

/** The refusal's words for a tick lock held, as `schedule` and `unschedule` both say them. */
const tickRunning = (state: string): string => `a tick is running (the tick lock, ${join(state, TICK_LOCK)}, is held)`;

/**
 * What a tick would refuse, with `publish` as the job passes it: its own checks before any request (live-run.ts
 * `loadRunner`, in the environment launchd gives the job), which refuse the whole tick, step 0 too; and the Anthropic
 * key, which only a run needs (`runTaken` checks it after step 0), worded so. Null when a tick would start and run.
 */
export function startProblem(home: string, runnerDir: string, publish: boolean): string | null {
  const loaded = loadRunner({ env: { HOME: home, PATH: JOB_PATH }, runnerDir, fetch: noFetch }, publish, publish ? true : "lenient");
  if (!loaded.ok) return `every tick would be refused at its start: ${loaded.problem}`;
  const keyFile = join(runnerDir, "anthropic.key");
  let keyMode: number | null = null;
  try {
    keyMode = statSync(keyFile).mode;
  } catch {
    // said below
  }
  if (keyMode === null) return `every run would be refused (each tick would still run step 0): no Anthropic key at ${keyFile} (setup.ts install anthropic)`;
  if ((keyMode & 0o077) !== 0) return `every run would be refused (each tick would still run step 0): the Anthropic key must be owner-only (chmod 600): ${keyFile}`;
  return null;
}

/**
 * Write the job and load it, in place of any loaded before: `publish` adds `--publish` to the tick. Everything a tick
 * would refuse at its start is checked before anything is written: the state directory is the runner's alone; the
 * probe stamp covers the install and its Claude Code as they are now (install.ts `stampReport`, the check `setup.ts
 * verify` makes); the install holds the tick; `startProblem` finds nothing; Bun is a file; the plist and the log are
 * regular files of this user's, or not there, in directories that can be written. A refusal there changes nothing.
 * Then, holding the setup lock and the tick lock, so no other `schedule`, no `unschedule` and no tick runs meanwhile:
 * the old job booted out and seen gone, and its plist deleted; the log made 0600; the plist written; the new job
 * bootstrapped; and launchd's own answer decides. Every failure after the bootout says how far it got, by `phase`.
 */
export function schedule(io: ScheduleIo, publish: boolean): { ok: boolean; lines: string[] } {
  const no = (why: string): { ok: boolean; lines: string[] } => ({ ok: false, lines: [`✗ ${why}`] });
  // How this same command is run again, as the failures below say it: with --publish when it was given, since
  // `setup.ts schedule` alone writes a job that doesn't publish (review pass 3).
  const again = `setup.ts schedule${publish ? " --publish" : ""} again`;
  // Refused before anything is changed: a job loaded now runs on as it was.
  const refuse = (why: string, more: string[] = []): { ok: boolean; lines: string[] } => ({ ok: false, lines: [`✗ ${why}`, ...more, "  Nothing was written: a job loaded now, if any, runs on as it was."] });
  const stateProblem = privateDirProblem(io.state);
  if (stateProblem) return refuse(`the state directory: ${stateProblem}`);
  const install = installPath(io.state);
  const report = stampReport(io.state, install, io.host);
  if (!report.ok) return refuse(`the probe stamp doesn't cover a run from ${install}, so every tick would be refused:`, report.lines.filter((l) => !l.ok).map((l) => `  ✗ ${l.text}`));
  const { claude } = stampOf(io.state);
  if (claude === null) return refuse("the probe stamp names no Claude Code (path, checksum and version): run the probes again");
  const tick = join(install, TICK_SCRIPT);
  if (!existsSync(tick) || !statSync(tick).isFile()) return refuse(`the install has no tick at ${tick}: move it to a commit that has one (setup.ts checkout)`);
  const start = startProblem(io.home, io.runnerDir, publish);
  if (start !== null) return refuse(publish && startProblem(io.home, io.runnerDir, false) === null ? `with --publish, ${start.replace(/^every tick/, "every publishing tick")}` : start);
  if (!io.bun.startsWith("/") || !existsSync(io.bun) || !statSync(io.bun).isFile()) return refuse(`Bun isn't a file at ${io.bun}`);
  const plist = plistPath(io.home);
  const log = logPath(io.home);
  for (const problem of [fileProblem(plist), fileProblem(log, true), dirProblem(dirname(plist)), dirProblem(dirname(log))]) if (problem) return refuse(problem);

  const setup = lockSetup(io.state, io.now);
  if (!setup.ok) return refuse(setup.why);
  const lock = lockTick(io.state, io.now);
  if (!lock.ok) {
    setup.release();
    return refuse(lock.held ? `${tickRunning(io.state)}: install the schedule once it ends` : lock.problem);
  }
  let phase: "start" | "bootout sent" | "old gone" | "old plist deleted" | "bootstrap sent" = "start";
  let hadOld = false;
  // What a failure leaves, said by how far it got (`start`: nothing was booted out yet).
  const left = (): string => {
    const old = hadOld ? "The old job was booted out and its plist deleted" : "";
    switch (phase) {
      case "start": return "The job was left as it was.";
      case "bootout sent": return `A bootout of the old job was sent, and whether launchd unloaded it can't be told: wait a moment, then ${again}.`;
      case "old gone": return `The old job was booted out; its plist (${plist}) is still there, so launchd loads it again at the next login: ${again} once this is mended.`;
      case "old plist deleted": return `${old}; no job is loaded, and none will start at the next login: ${again} once this is mended.`;
      case "bootstrap sent": return `${old ? `${old}. ` : ""}The new plist is written and its bootstrap sent: run setup.ts verify in a moment.`;
    }
  };
  try {
    // The old job goes first, and is seen gone, so a failure before the write leaves no job running on what was asked
    // to change.
    const before = printed(io.launchctl, io.uid);
    if (before.state === "unknown") return refuse(`${before.why}: whether a job is loaded can't be told`);
    if (before.state === "loaded") {
      hadOld = true;
      phase = "bootout sent";
      const notGone = bootOut(io, "the old job");
      if (notGone !== null) return no(`${notGone}. Nothing was written. launchd may yet unload it: wait a moment, then ${again}.`);
      phase = "old gone";
      if (existsSync(plist)) unlinkSync(plist);
      phase = "old plist deleted";
    }
    // The log, made the runner's alone before launchd opens it (launchd would make it with the umask).
    mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
    if (existsSync(log)) {
      // Checked again on the file opened (never through a link, never waiting on a pipe): what stands there now may not
      // be what was checked before the bootout.
      const fd = openSync(log, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.()) throw new Error(`${log} changed since it was checked: it must be a regular file of yours, of one name`);
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    } else closeSync(openSync(log, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    const job: Job = { bun: io.bun, install, state: io.state, claude, publish, log };
    mkdirSync(dirname(plist), { recursive: true, mode: 0o700 });
    writeWhole(plist, jobPlist(job), 0o644);
    // launchd can refuse a bootstrap made just after a bootout, while it still holds the old job: tried three times,
    // unless launchd answers that it is still loading the job (ALREADY_LOADING).
    phase = "bootstrap sent";
    let boot = io.launchctl(["bootstrap", `gui/${io.uid}`, plist]);
    for (let tries = 1; boot.code !== 0 && boot.code !== ALREADY_LOADING && tries < 3; tries++) {
      io.sleep(SETTLE_MS);
      boot = io.launchctl(["bootstrap", `gui/${io.uid}`, plist]);
    }
    // Judged by what launchd then has loaded, whatever bootstrap answered: it can exit non-zero for a job it loaded.
    const seen = settle(io.launchctl, io.uid, "loaded", io.sleep);
    const want = jobArgv(job);
    const booted = answer("bootstrap", boot);
    const oldNote = hadOld ? " (the old job was booted out and its plist deleted)" : "";
    if (seen.state === "unknown") return no(`${booted}, then ${seen.why}: whether the job is loaded can't be told${oldNote}. The new plist is written: run setup.ts verify in a moment.`);
    if (seen.state === "loaded" && seen.args !== null && JSON.stringify(seen.args) !== JSON.stringify(want)) return no(`${booted}, but launchd has a job loaded with other arguments than ${plist}'s${oldNote}: setup.ts unschedule --now, then ${again}.`);
    if (seen.state === "none") {
      const why = boot.code === 0 || boot.code === ALREADY_LOADING ? `The job may still be loading: run setup.ts verify in a moment, and if it shows no job, ${again}` : boot.code === GENERIC_REFUSAL ? `A job turned off in launchd (System Settings, General, Login Items, or \`launchctl disable\`) is refused so: turn it on (\`launchctl enable gui/${io.uid}/${JOB_LABEL}\`), then ${again}` : `Run ${again}`;
      return no(`${booted}, but no job was loaded after 5 seconds${oldNote}. The new plist is written, so launchd tries it again at the next login. ${why}.`);
    }
    return {
      ok: true,
      lines: [
        `✓ ${JOB_LABEL} loaded: a tick at :${TICK_MINUTES.map((m) => String(m).padStart(2, "0")).join(", :")} each hour, from ${install}, on Claude Code ${claude.version} at ${claude.path}, ${publish ? "publishing (--publish)" : "not publishing"}`,
        ...(boot.code !== 0 ? [`  ${booted}, but launchd has the job loaded.`] : []),
        ...(seen.args === null ? ["  launchd's answer showed no arguments: the job loaded is taken to be the one just bootstrapped."] : []),
        `  Its plist: ${plist}. Its log: ${log}.`,
        `  To stop new runs while step 0 goes on settling the runner's runs, write the kill switch (${join(io.runnerDir, "disabled")}); to remove the job, setup.ts unschedule.`,
      ],
    };
  } catch (e) {
    return no(`${(e as Error).message}. ${left()}`);
  } finally {
    lock.release();
    setup.release();
  }
}

export type UnscheduleIo = { home: string; state: string; uid: number; launchctl: Launchctl; now: Date; sleep: (ms: number) => void };

/**
 * Unload the job and delete its plist; the log is kept. Another `setup.ts schedule` or `unschedule` running refuses
 * it, `now` or not, and so does a plist that couldn't be deleted, before anything is booted out. A tick running, or a
 * tick lock or setup lock that can't be taken at all, holds it back unless `now`.
 *
 * With `now` and the job running a tick that holds the tick lock (launchd shows its pid, and the lock's file names it),
 * launchd sends that tick SIGTERM, which ends it at once: the runner keeps no handler for it (SMD-4929), so the run's
 * sessions, each in a process group of its own, run on to their own turn and budget caps, and the run's record and
 * claim stay as they were until step 0 (at a tick after `setup.ts schedule`, or `live-run.ts --execute` by hand) finds
 * the dead run, ends what is left of it and hands it back. A tick started by hand holds the same lock, and runs on.
 */
export function unschedule(io: UnscheduleIo, now: boolean): { ok: boolean; lines: string[] } {
  const no = (why: string): { ok: boolean; lines: string[] } => ({ ok: false, lines: [`✗ ${why}`] });
  const plist = plistPath(io.home);
  const problem = fileProblem(plist) ?? (existsSync(plist) ? dirProblem(dirname(plist)) : null);
  if (problem) return no(`${problem}. Nothing was changed: the job, if loaded, runs on.`);
  const setup = existsSync(io.state) ? lockSetup(io.state, io.now) : null;
  // A setup lock held refuses it, --now or not; one that can't be taken at all (not another run) holds it back
  // only without --now.
  if (setup && !setup.ok && (setup.held || !now)) return no(`${setup.why}. Nothing was changed.${setup.held ? "" : " setup.ts unschedule --now unloads the job regardless."}`);
  const lock = existsSync(io.state) ? lockTick(io.state, io.now) : null;
  if (lock && !lock.ok && !now) {
    if (setup?.ok) setup.release();
    return no(lock.held ? `${tickRunning(io.state)}: unschedule once it ends, or with --now, which cuts off a tick the job started (see the README's "Stopping it")` : `${lock.problem}. setup.ts unschedule --now unloads the job regardless.`);
  }
  let phase: "start" | "bootout sent" | "unloaded" = "start";
  try {
    const lines: string[] = [];
    let before = printed(io.launchctl, io.uid);
    // A plist with no job shown may be a bootstrap launchd hasn't finished: one more look before the plist goes.
    if (before.state === "none" && existsSync(plist)) {
      io.sleep(SETTLE_MS);
      before = printed(io.launchctl, io.uid);
    }
    if (before.state === "unknown") return no(`${before.why}: whether the job is loaded can't be told. Nothing was changed.`);
    if (before.state === "loaded") {
      phase = "bootout sent";
      const notGone = bootOut(io, "the job");
      if (notGone !== null) return no(`${notGone}. The plist is kept. launchd may yet unload it: setup.ts unschedule again in a moment.`);
      phase = "unloaded";
      lines.push(`✓ ${JOB_LABEL} unloaded`);
      // Cut off only a tick of the job's that holds the tick lock (its file names the holder's pid): one that hadn't
      // taken it ends before doing anything; a tick started by hand holds the same lock, and runs on.
      const holder = lock && !lock.ok && lock.held ? holderOf(readHolder(join(io.state, TICK_LOCK))) : null;
      if (before.pid !== null && holder?.pid === before.pid) lines.push(`  The tick it was running (pid ${before.pid}) was cut off (SIGTERM): its sessions run on to their own caps, and step 0 settles its run at the next tick after setup.ts schedule, or live-run.ts --execute by hand.`);
      else if (before.pid !== null) lines.push(`  The tick it had just started (pid ${before.pid}) ${lock && !lock.ok && !lock.held ? "was ended; the tick lock can't be taken, so whether it had begun a run can't be told" : "hadn't taken the tick lock, so it ended before doing anything"}.`);
      if (lock && !lock.ok && lock.held && holder?.pid !== before.pid) lines.push(`  The tick holding the tick lock${holder ? ` (pid ${holder.pid})` : ""} wasn't the job's (one started by hand?): it runs on.`);
    } else lines.push(`· ${JOB_LABEL} wasn't loaded`);
    if (existsSync(plist)) {
      try {
        unlinkSync(plist);
      } catch (e) {
        return { ok: false, lines: [...lines, `✗ ${plist} couldn't be deleted (${(e as Error).message}): launchd loads it again at the next login; delete it by hand.`] };
      }
      lines.push(`✓ ${plist} deleted; the log is kept`);
    } else lines.push(`· there was no ${plist}`);
    return { ok: true, lines };
  } catch (e) {
    return no(`${(e as Error).message}. ${phase === "start" ? "Nothing was changed." : phase === "bootout sent" ? "A bootout was sent, and whether launchd unloaded the job can't be told: setup.ts unschedule again in a moment." : `The job was unloaded; ${existsSync(plist) ? `${plist} is still there: setup.ts unschedule again` : "its plist is gone"}.`}`);
  } finally {
    if (lock?.ok) lock.release();
    if (setup?.ok) setup.release();
  }
}

/**
 * What `setup.ts verify` says of the job: a `null` mark for no job (it is optional). `ok` when the plist is exactly
 * what `setup.ts schedule` would write now (the install's tick, the stamp's Claude Code, the state directory, the log),
 * its Bun is there and the one the probes ran on, the install's tick is there, a tick would start (`startProblem`, with
 * the plist's `--publish`), and launchd has it loaded with those arguments (or shows none). Not ok (a failure)
 * otherwise: every tick would then be refused, or never start, or run something else. It never throws.
 */
export function jobReport(io: { home: string; state: string; runnerDir: string; uid: number; launchctl: Launchctl }): { ok: boolean | null; text: string } {
  const bad = (text: string): { ok: boolean; text: string } => ({ ok: false, text: `schedule: ${text}` });
  try {
    const plist = plistPath(io.home);
    const problem = fileProblem(plist, false, false);
    if (problem) return bad(problem);
    if (!existsSync(plist)) {
      const orphan = printed(io.launchctl, io.uid);
      if (orphan.state === "unknown") return bad(`there is no ${plist}, and ${orphan.why}: whether a job is loaded can't be told`);
      return orphan.state === "loaded" ? bad(`${JOB_LABEL} is loaded with no plist at ${plist}: setup.ts unschedule, then schedule (with --publish if its runs were published)`) : { ok: null, text: `schedule: no ${JOB_LABEL} (setup.ts schedule installs it)` };
    }
    let text: string;
    try {
      text = readFileSync(plist, "utf8");
    } catch (e) {
      return bad(`${plist} can't be read: ${(e as Error).message}`);
    }
    const job = readJob(text);
    if (job === null) return bad(`${plist} isn't as setup.ts schedule writes it: write it again with that (with --publish if its runs were published)`);
    const stamp = stampOf(io.state);
    if (stamp.claude === null) return bad("the probe stamp names no Claude Code: run the probes again");
    const tick = join(installPath(io.state), TICK_SCRIPT);
    // A job that holds --publish anywhere is written again with it: `setup.ts schedule` alone writes one that doesn't
    // publish. Every line below that sends the job to be written again ends with the one command, `again`; the two
    // above, which can't read the job, say "with --publish if its runs were published".
    const publish = job.argv.includes("--publish");
    // The job's Bun as the lines below name it: the plist's own word, for a terminal (review pass 5).
    const bunShown = shown(job.argv[0], 200);
    const again = `setup.ts schedule${publish ? " --publish" : ""} again`;
    const rewrite = (why: string): { ok: boolean; text: string } => bad(`${why}: ${again}`);
    // No cause is read out of the job. The plist is, or is not, what this checkout's `schedule` would write now for the
    // Bun it names; when it is not, the lines each has alone are shown. This checkout may be older or newer than the
    // install and than the job's writer, so the line says whose writing the job is compared with, and says what the
    // command does, not that it is the thing to do (review pass 4: each test offered for "should I?" was wrong in
    // some pairing of checkouts; the README says what to do when the install moves).
    const want = jobPlist({ bun: job.argv[0], install: installPath(io.state), state: io.state, claude: stamp.claude, publish, log: logPath(io.home) });
    if (text !== want) {
      const [mine, theirs] = [shownLines(linesLacking(text, want)), shownLines(linesLacking(want, text))];
      // Two cases. Neither side shows a line of its own: what differs is what a line is compared without (its indent,
      // the spaces, tabs and carriage return at its end), blank lines, or the lines' order. Or both show the same once
      // each run of white space is read as one space: the lines differ in characters a terminal draws alike, or past
      // the cut.
      const note = !mine && !theirs ? " (the same lines: the file differs in indentation, trailing spaces, line ends, blank lines or order)" : mine.replace(/\s+/gu, " ") === theirs.replace(/\s+/gu, " ") ? " (the two differ in characters that show alike, or past what is shown)" : "";
      return rewrite(`${plist} is not what this checkout's setup.ts schedule would write now. Only the job has: ${mine || "nothing"}. Only this checkout's would have: ${theirs || "nothing"}${note}. To write the job as this checkout would`);
    }
    if (!existsSync(job.argv[0]) || !statSync(job.argv[0]).isFile()) return rewrite(`the job's Bun is gone (${bunShown}), so launchd can't start a tick`);
    let bunSha: string;
    try {
      bunSha = sha256Hex(readFileSync(job.argv[0]));
    } catch (e) {
      return bad(`the job's Bun (${bunShown}) can't be read: ${shown((e as Error).message, 300)}`);
    }
    if (stamp.bunSha !== null && bunSha !== stamp.bunSha) return bad(`the job's Bun (${bunShown}) is not the one the probes ran on, so every run would be refused: run the probes again on it`);
    if (!existsSync(tick) || !statSync(tick).isFile()) return bad(`the install has no tick at ${tick}: move it to a commit that has one (setup.ts checkout)`);
    const start = startProblem(io.home, io.runnerDir, publish);
    if (start !== null) return bad(start);
    const seen = printed(io.launchctl, io.uid);
    if (seen.state === "unknown") return bad(`${seen.why}: whether the job is loaded can't be told`);
    if (seen.state === "none") return rewrite(`${plist} is written but launchd hasn't loaded it`);
    if (seen.args !== null && JSON.stringify(seen.args) !== JSON.stringify(job.argv)) return rewrite(`launchd runs other arguments than ${plist} names`);
    return { ok: true, text: `schedule: ${JOB_LABEL} loaded${seen.args === null ? " (launchd showed no arguments)" : ""}, a tick each quarter hour, ${publish ? "publishing" : "not publishing"}` };
  } catch (e) {
    return bad(`reading the job threw: ${(e as Error).message}`);
  }
}

/**
 * schedule-check.ts — the offline self-check of cut 3c-3 (SMD-4087): the schedule's launchd job (schedule.ts),
 * written, loaded, replaced, removed and read back on a temp home, with launchctl stood in for. No key, no network,
 * no signal, and no real launchctl: nothing here loads a job. CI runs it as below.
 *
 *   bun scripts/agent-runner/schedule-check.ts --self-check
 */

import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { APP_KEY_FILE } from "./github.ts";
import { TICK_LOCK, lockTick } from "./gates.ts";
import { lockFile } from "./lock.ts";
import { INSTALL_DIR, copyClaude } from "./install.ts";
import { START_FLAGS } from "./guard.ts";
import { STAMP_FILE, type Host } from "./probes.ts";
import { PROFILE_FILES, sha256Hex } from "./profile.ts";
import { DIFFERENCE_MAX, JOB_LABEL, SETTLE_MS, SETTLE_TRIES, SETUP_LOCK, TICK_MINUTES, TICK_SCRIPT, installPath, jobArgv, jobPlist, jobReport, logPath, plistPath, printedArgs, readJob, schedule, tempPathFor, unschedule, type Job, type Launchctl } from "./schedule.ts";

const UID = 501;
const MAINTAINER = "00000000-0000-4000-8000-000000000000";
/** The runner's config, as a tick reads it. */
const CONFIG = { initiative: "I", maintainerLinearId: MAINTAINER, mainCheckout: "/nonexistent", restUrl: "http://127.0.0.1:1/api" };
/** The GitHub App's part of the config, which `--publish` needs. */
const APP = { githubAppId: "5981420", githubAppInstallationId: "187225336", githubAppSlug: "ob1-agent-runner", githubAppBotUserId: "362792923" };
/** The runner's keys, of the right shapes and none real. */
const KEYS = { "brain.key": `${"ab".repeat(32)}\n`, "linear.key": `lin_api_${"k".repeat(24)}\n`, "anthropic.key": `sk-ant-${"x".repeat(24)}\n` };

/**
 * `launchctl print`'s answer for a loaded job, in its own layout: the arguments a line each, indented by two tabs; a
 * pid while it runs.
 */
const printOf = (argv: string[], pid: number | null = null): string => [`gui/${UID}/${JOB_LABEL} = {`, `\tactive count = ${pid === null ? 0 : 1}`, `\tstate = ${pid === null ? "not running" : "running"}`, ...(pid === null ? [] : [`\tpid = ${pid}`]), "", `\tprogram = ${argv[0]}`, "\targuments = {", ...argv.map((a) => `\t\t${a}`), "\t}", "", "\tenvironment = {", "\t\tPATH => /usr/bin:/bin", "\t}", "}"].join("\n");

/**
 * A stand-in launchctl, as strict as launchd: `print` of a job not loaded exits 113, a bootstrap of a loaded job 37, a
 * bootout of one not loaded 3, and a bootstrap loads the arguments of the plist as it then is. The options:
 * - `loaded`: the arguments of a job already loaded.
 * - `fail`: a bootout or a bootstrap exits 5 for its first n calls (Infinity: always).
 * - `failButLoad`, `failButUnload`: a bootstrap or a bootout exits 5 having done it all the same.
 * - `bootoutNoAnswer`: a bootout gives no answer (-1, a timeout) having done it.
 * - `lagging`: a booted-out job is still printed as loaded for that many more prints.
 * - `hiddenFirst`: a loaded job is hidden from the first n prints. `loadsAfter`: a bootstrapped job shows only after n.
 * - `printFails`: the first n prints fail, with exit 1, or with `printCode` and a timeout's words.
 * - `args`: the arguments `print` shows instead (another job's), or "none" for no arguments block (another layout).
 * - `running`: the pid of a tick the job is running, which `print` shows.
 * - `throws`: that subcommand throws, as when there is no launchctl to spawn.
 * - `onBootout`, `onBootstrap`: run inside the call, once it has done its work. They may set `later`: prints that
 *   fail, or a subcommand that throws, from then on.
 */
function fakeLaunchctl(o: { loaded?: string[]; fail?: Partial<Record<"bootout" | "bootstrap", number>>; lagging?: number; args?: string[] | "none"; failButLoad?: boolean; failButUnload?: boolean; throws?: string; running?: number; printFails?: number; printCode?: number; loadsAfter?: number; hiddenFirst?: number; bootoutNoAnswer?: boolean; onBootout?: () => void; onBootstrap?: () => void } = {}): { run: Launchctl; calls: string[][]; argv: () => string[] | null; later: { printFails: number; throws: string } } {
  let argv: string[] | null = o.loaded ?? null;
  let lag = 0;
  let unseen = o.hiddenFirst ?? 0;
  let printFails = o.printFails ?? 0;
  /** The hooks may set these: prints that fail, or a subcommand that throws, from then on. */
  const later = { printFails: 0, throws: "" };
  const calls: string[][] = [];
  const failures: Record<string, number> = { ...o.fail };
  const run: Launchctl = (args) => {
    calls.push(args);
    const sub = args[0];
    if (o.throws === sub || later.throws === sub) throw new Error(`spawn /bin/launchctl ENOENT (${sub})`);
    if (sub === "print") {
      if (later.printFails > 0) return { code: 1, out: "" };
      if (printFails > 0) {
        printFails--;
        return o.printCode === undefined ? { code: 1, out: "" } : { code: o.printCode, out: "ended by SIGTERM after 30 seconds" };
      }
      if (unseen > 0) {
        unseen--;
        return { code: 113, out: `Could not find service "${JOB_LABEL}"` };
      }
      if (lag > 0) {
        lag--;
        return { code: 0, out: printOf(["/the/old/job"]) };
      }
      if (argv === null || args[1] !== `gui/${UID}/${JOB_LABEL}`) return { code: 113, out: `Could not find service "${JOB_LABEL}" in domain for user gui: ${UID}` };
      return { code: 0, out: o.args === "none" ? `gui/${UID}/${JOB_LABEL} = {\n}` : printOf(o.args ?? argv, o.running ?? null) };
    }
    if ((failures[sub] ?? 0) > 0) {
      failures[sub]--;
      return { code: 5, out: `${sub === "bootstrap" ? "Bootstrap" : "Boot-out"} failed: 5: Input/output error` };
    }
    if (sub === "bootout") {
      if (argv === null) return { code: 3, out: "Boot-out failed: 3: No such process" };
      argv = null;
      lag = o.lagging ?? 0;
      o.onBootout?.();
      if (o.bootoutNoAnswer) return { code: -1, out: "spawnSync /bin/launchctl ETIMEDOUT, after 30 seconds" };
      return o.failButUnload ? { code: 5, out: "Boot-out failed: 5: Input/output error" } : { code: 0, out: "" };
    }
    if (sub === "bootstrap") {
      if (argv !== null || lag > 0) return { code: 37, out: "Bootstrap failed: 37: Operation already in progress" };
      const job = readJob(readFileSync(args[2], "utf8"));
      argv = job ? job.argv : ["?"];
      unseen = o.loadsAfter ?? 0;
      o.onBootstrap?.();
      return o.failButLoad ? { code: 5, out: "Bootstrap failed: 5: Input/output error" } : { code: 0, out: "" };
    }
    return { code: 64, out: "unknown subcommand" };
  };
  return { run, calls, argv: () => argv, later };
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
      console.log(`  ✗ threw: ${(e as Error).stack ?? e}`);
    }
  };
  // By its real path: macOS's temp directory is under a link (/var → /private/var), and the stamp records real paths.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "schedule-check-")));
  let homes = 0;

  /** The runner's config written to `runnerDir`: the plain one unless another is given. */
  const writeConfig = (runnerDir: string, config: object = CONFIG): void => writeFileSync(join(runnerDir, "config.json"), JSON.stringify(config), { mode: 0o600 });
  /** One of the runner's keys written to `runnerDir`, owner-only. */
  const writeKey = (runnerDir: string, name: keyof typeof KEYS): void => writeFileSync(join(runnerDir, name), KEYS[name], { mode: 0o600 });
  type Home = { home: string; state: string; runnerDir: string; install: string; bun: string; claude: Job["claude"]; host: Host; writeStamp: (over?: Record<string, unknown>) => void };
  /**
   * A home as a ready runner has it: the state directory with an install, the runner's copy of a Claude Code and a
   * probe stamp written as probes.ts writes it (real paths, the host's Bun), and the runner's directory with a config
   * and keys of the right shapes (none real).
   */
  const homeWithStamp = (): Home => {
    const home = join(root, `home-${homes++}`);
    const state = join(home, ".local", "share", "open-brain", "agent-runner");
    const runnerDir = join(home, ".config", "open-brain", "agent-runner");
    for (const d of [state, runnerDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      chmodSync(d, 0o700);
    }
    const install = join(state, INSTALL_DIR);
    mkdirSync(join(install, "scripts", "agent-runner"), { recursive: true });
    for (const f of PROFILE_FILES) writeFileSync(join(install, f), `// ${f}\n`);
    writeFileSync(join(install, TICK_SCRIPT), "// the tick\n");
    const bin = join(home, "probed-bin");
    writeFileSync(bin, "the probed binary\n", { mode: 0o755 });
    const copy = copyClaude(state, bin, "2.1.329");
    const claude = { path: copy.path, sha256: copy.sha256, version: copy.version };
    const bun = join(home, "bun");
    writeFileSync(bun, "#!/bin/sh\n# a Bun\n", { mode: 0o755 });
    const host: Host = { bunSha: sha256Hex(readFileSync(bun)), gitSha: "c".repeat(64), osBuild: "26A1" };
    const writeStamp = (over: Record<string, unknown> = {}): void => {
      const profile = Object.fromEntries(PROFILE_FILES.map((f) => [f, sha256Hex(readFileSync(join(install, f)))]));
      writeFileSync(join(state, STAMP_FILE), JSON.stringify({ at: "t", claude, host, install, profile, probes: [], ...over }));
    };
    writeStamp();
    writeConfig(runnerDir);
    for (const name of ["brain.key", "linear.key", "anthropic.key"] as const) writeKey(runnerDir, name);
    return { home, state, runnerDir, install, bun, claude, host, writeStamp };
  };
  const io = (h: Home, launchctl: Launchctl, sleeps: number[] = []) => ({ home: h.home, state: h.state, runnerDir: h.runnerDir, bun: h.bun, uid: UID, launchctl, host: null, now: new Date("2026-12-07T15:00:00Z"), sleep: (ms: number) => { sleeps.push(ms); } });
  const unio = (h: Home, launchctl: Launchctl, sleeps: number[] = []) => ({ home: h.home, state: h.state, uid: UID, launchctl, now: new Date(), sleep: (ms: number) => { sleeps.push(ms); } });
  const jobOf = (h: Home, publish = false): Job => ({ bun: h.bun, install: h.install, state: h.state, claude: h.claude, publish, log: logPath(h.home) });
  const text = (r: { lines: string[] }): string => r.lines.join("\n");
  /** The GitHub App's config, and a key for it (a fresh RSA key, none real): what `--publish` needs. */
  const withApp = (h: Home): void => {
    writeConfig(h.runnerDir, { ...CONFIG, ...APP });
    writeFileSync(join(h.runnerDir, APP_KEY_FILE), generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString(), { mode: 0o600 });
  };
  /** `setup.ts verify`'s line for the job on `h`, launchd answering through `launchctl`. */
  const verifyOf = (h: Home, launchctl: Launchctl) => jobReport({ home: h.home, state: h.state, runnerDir: h.runnerDir, uid: UID, launchctl });

  try {
    await section("the job's command line and plist (decision 1)", () => {
      const job: Job = { bun: "/u/.bun/bin/bun", install: "/s/install", state: "/s", claude: { path: "/s/claude/2.1.329", sha256: "a".repeat(64), version: "2.1.329" }, publish: false, log: "/u/Library/Logs/ob1-agent-runner.log" };
      const argv = jobArgv(job);
      ok(JSON.stringify(argv) === JSON.stringify(["/u/.bun/bin/bun", "--no-env-file", "--config=/dev/null", "--no-install", "/s/install/scripts/agent-runner/tick.ts", "--claude", "/s/claude/2.1.329", "--sha256", "a".repeat(64), "--version", "2.1.329"]), "Bun with no env file and no bunfig, on the install's tick, with the stamp's Claude Code");
      ok(jobArgv({ ...job, publish: true }).at(-1) === "--publish" && !argv.includes("--publish"), "--publish only when asked");
      const plist = jobPlist(job);
      const minutes = [...plist.matchAll(/<dict><key>Minute<\/key><integer>(\d+)<\/integer><\/dict>/g)].map((m) => Number(m[1]));
      ok(plist.includes(`<string>${JOB_LABEL}</string>`) && /<key>StartCalendarInterval<\/key>\s*<array>/.test(plist) && JSON.stringify(minutes) === JSON.stringify([0, 15, 30, 45]) && JSON.stringify(minutes) === JSON.stringify([...TICK_MINUTES]), "labelled local.ob1.agent-runner, a tick at :00, :15, :30 and :45 by the calendar (run once on waking when missed in sleep)");
      ok(!plist.includes("StartInterval<") && /<key>RunAtLoad<\/key>\s*<false\/>/.test(plist) && !plist.includes("KeepAlive"), "no StartInterval (lost in sleep), not run at load, not kept alive");
      ok(/<key>WorkingDirectory<\/key>\s*<string>\/s<\/string>/.test(plist), "its working directory is the state directory, which only the runner writes");
      ok(/<key>StandardOutPath<\/key>\s*<string>\/u\/Library\/Logs\/ob1-agent-runner\.log<\/string>/.test(plist) && /<key>StandardErrorPath<\/key>\s*<string>\/u\/Library\/Logs\/ob1-agent-runner\.log<\/string>/.test(plist), "both streams to the log");
      ok(/<key>PATH<\/key>\s*<string>\/usr\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/.test(plist), "launchd's own PATH, set");
      const comments = [...plist.matchAll(/<!--([\s\S]*?)-->/g)].map((m) => m[1]);
      ok(comments.length === 1 && !comments[0].includes("--"), "its one comment holds no double hyphen, which XML refuses there");
      const odd: Job = { ...job, install: `/s/a&b<c>"d'e` };
      const back = readJob(jobPlist(odd));
      ok(back !== null && back.argv[1 + START_FLAGS.length] === `/s/a&b<c>"d'e/scripts/agent-runner/tick.ts` && !jobPlist(odd).includes(`a&b<`), "a path with &, <, >, quotes is escaped, and read back as it was");
      ok(readJob("<plist/>") === null && readJob("not xml") === null, "a plist not as jobPlist writes it reads as none");
      ok(readJob(jobPlist(job).replace(/<key>StartCalendarInterval<\/key>\s*<array>[\s\S]*?<\/array>/, "")) === null, "so is one with no calendar interval");
      ok(readJob(jobPlist(job).replace(/<key>ProgramArguments<\/key>\s*<array>[\s\S]*?<\/array>/, "")) === null, "and one with no arguments");
      ok(JSON.stringify(printedArgs(printOf(argv, 4321))) === JSON.stringify(argv), "launchctl print's arguments are read past its pid line and before its nested blocks");
      ok(JSON.stringify(printedArgs(printOf(argv))) === JSON.stringify(argv) && printedArgs("gui/501/x = {\n}") === null && printedArgs("\targuments = {\n\t\t/a\n") === null, "launchctl print's arguments are read a line each, and an answer without them, or cut short, reads as none");
      ok(printedArgs("\targuments = {\n\t\t/a") === null && printedArgs("\targuments = {\n\t\t/a\nfoo\n\t}") === null, "so do arguments never closed, or a line among them not indented as launchctl indents them");
      const tmp = basename(tempPathFor("/u/Library/LaunchAgents/local.ob1.agent-runner.plist"));
      ok(tmp.startsWith(".") && !tmp.endsWith(".plist") && tempPathFor("/a/b.plist").startsWith("/a/"), "the plist is written through a dot-named temp file beside it, never one named .plist, so one a crash leaves is never read as a job");
      if (existsSync("/usr/bin/plutil")) {
        const file = join(root, "lint.plist");
        writeFileSync(file, jobPlist({ ...odd, publish: true }));
        const lint = Bun.spawnSync(["/usr/bin/plutil", "-lint", file], { stdout: "pipe", stderr: "pipe" });
        const parsed = JSON.parse(Bun.spawnSync(["/usr/bin/plutil", "-convert", "json", "-o", "-", file], { stdout: "pipe" }).stdout.toString()) as { ProgramArguments: string[]; StartCalendarInterval: { Minute: number }[] };
        ok(lint.exitCode === 0 && JSON.stringify(parsed.ProgramArguments) === JSON.stringify(jobArgv({ ...odd, publish: true })) && parsed.StartCalendarInterval.map((d) => d.Minute).join() === "0,15,30,45", "plutil reads it as written: its arguments and its quarter hours (macOS)");
      }
    });

    await section("setup.ts schedule: the job written and loaded", () => {
      const h = homeWithStamp();
      const lc = fakeLaunchctl();
      const done = schedule(io(h, lc.run), false);
      const plist = plistPath(h.home);
      ok(done.ok && JSON.stringify(lc.argv()) === JSON.stringify(jobArgv(jobOf(h))), "a job is written and loaded, launchd holding the plist's arguments");
      ok(lc.calls.some((c) => c[0] === "bootstrap" && c[1] === `gui/${UID}` && c[2] === plist) && !lc.calls.some((c) => c[0] === "bootout"), "bootstrapped in the user's gui domain, with no bootout when none was loaded");
      ok(readFileSync(plist, "utf8") === jobPlist(jobOf(h)), "the plist starts the install's tick on the stamp's Claude Code, with Bun as given");
      ok((statSync(plist).mode & 0o777) === 0o644, "the plist is 0644, as launchd takes a user agent's");
      ok(existsSync(logPath(h.home)) && (statSync(logPath(h.home)).mode & 0o777) === 0o600 && (statSync(join(h.home, "Library", "Logs")).mode & 0o777) === 0o700, "the log is made 0600 before launchd opens it, in a Logs directory made 0700");
      ok(text(done).includes(":00, :15, :30, :45") && text(done).includes("not publishing") && text(done).includes("2.1.329") && text(done).includes("kill switch"), "says when it ticks, that it doesn't publish, its Claude Code, and how to stop it");
      const relock = lockTick(h.state, new Date());
      ok(relock.ok, "the tick lock is let go");
      if (relock.ok) relock.release();

      const again = fakeLaunchctl({ loaded: ["/the/old/bun", "--publish"] });
      const replaced = schedule(io(h, again.run), false);
      const order = again.calls.filter((c) => c[0] !== "print").map((c) => c[0]);
      ok(replaced.ok && JSON.stringify(order) === JSON.stringify(["bootout", "bootstrap"]) && JSON.stringify(again.argv()) === JSON.stringify(jobArgv(jobOf(h))), "a job already loaded is booted out, then the new one bootstrapped");

      const umaskHome = homeWithStamp();
      const prior = process.umask(0o077);
      try {
        schedule(io(umaskHome, fakeLaunchctl().run), false);
      } finally {
        process.umask(prior);
      }
      ok((statSync(plistPath(umaskHome.home)).mode & 0o777) === 0o644, "under umask 077 too, the plist is 0644");
    });

    await section("launchd refusing, or slow", () => {
      const h = homeWithStamp();
      // A bootstrap refused: tried three times, then failed with launchd's words.
      const sleeps: number[] = [];
      const flaky = fakeLaunchctl({ fail: { bootstrap: 2 } });
      const tried = schedule(io(h, flaky.run, sleeps), false);
      ok(tried.ok && flaky.calls.filter((c) => c[0] === "bootstrap").length === 3 && sleeps.length === 2 && sleeps.every((ms) => ms === SETTLE_MS), "a bootstrap refused is tried again, three times in all, a second apart");
      const fresh = homeWithStamp();
      const refusing = fakeLaunchctl({ fail: { bootstrap: Infinity } });
      const no = schedule(io(fresh, refusing.run), false);
      ok(!no.ok && text(no).includes("Input/output error") && text(no).includes(`launchctl enable gui/${UID}/${JOB_LABEL}`) && text(no).includes("Login Items") && text(no).includes("tries it again at the next login") && !text(no).includes("Setup.ts") && readFileSync(plistPath(fresh.home), "utf8") === jobPlist(jobOf(fresh)), "one refused three times fails with launchctl's words and how to turn a disabled job on; the plist is kept");

      // Nothing changed: the bootout refused, or something refused before it.
      const before = readFileSync(plistPath(h.home), "utf8");
      const oldJob = jobArgv({ ...jobOf(h), publish: true });
      const stuck = fakeLaunchctl({ loaded: oldJob, fail: { bootout: Infinity } });
      const kept = schedule(io(h, stuck.run), false);
      ok(!kept.ok && text(kept).includes("Nothing was written. launchd may yet unload it") && !text(kept).includes("runs on") && !stuck.calls.some((c) => c[0] === "bootstrap") && readFileSync(plistPath(h.home), "utf8") === before && JSON.stringify(stuck.argv()) === JSON.stringify(oldJob), "a bootout refused changes nothing: the plist on disk and the job launchd runs stay as they were");
      const unknown = fakeLaunchctl({ loaded: jobArgv({ ...jobOf(h), publish: true }), printFails: 1 });
      const plistBefore = readFileSync(plistPath(h.home), "utf8");
      const blind = schedule(io(h, unknown.run), false);
      ok(!blind.ok && text(blind).includes("exit 1") && text(blind).includes("can't be told") && !unknown.calls.some((c) => c[0] === "bootout" || c[0] === "bootstrap") && readFileSync(plistPath(h.home), "utf8") === plistBefore, "a print that fails (exit 1) is no answer: nothing booted out, nothing written");
      if (existsSync("/usr/bin/chflags")) {
        for (const [what, path] of [["plist", plistPath(h.home)], ["log", logPath(h.home)]] as const) {
          writeFileSync(plistPath(h.home), jobPlist(jobOf(h)));
          const pinned = fakeLaunchctl({ loaded: jobArgv(jobOf(h)) });
          Bun.spawnSync(["/usr/bin/chflags", "uchg", path]);
          const refusedPinned = schedule(io(h, pinned.run), false);
          Bun.spawnSync(["/usr/bin/chflags", "nouchg", path]);
          ok(!refusedPinned.ok && text(refusedPinned).includes("can't be changed") && text(refusedPinned).includes("runs on as it was") && !pinned.calls.some((c) => c[0] === "bootout"), `the ${what} flagged immutable: refused before the bootout, the old job left running (macOS)`);
        }
      }

      // A bootout launchd finishes late, or never.
      const lag = fakeLaunchctl({ loaded: oldJob, lagging: 2 });
      const lagSleeps: number[] = [];
      const waited = schedule(io(h, lag.run, lagSleeps), false);
      ok(waited.ok && lagSleeps.length >= 2 && JSON.stringify(lag.argv()) === JSON.stringify(jobArgv(jobOf(h))), "a bootout launchd finishes late is waited on, then the new job bootstrapped");
      const never = fakeLaunchctl({ loaded: oldJob, lagging: 99 });
      const neverSleeps: number[] = [];
      const gaveUp = schedule(io(h, never.run, neverSleeps), false);
      ok(!gaveUp.ok && text(gaveUp).includes("still loaded after 5 seconds") && text(gaveUp).includes("launchd may yet unload it: wait a moment") && !never.calls.some((c) => c[0] === "bootstrap"), "one never finished is given up, nothing bootstrapped over it, saying launchd may yet unload it");
      ok(SETTLE_TRIES === 6 && SETTLE_MS === 1000 && neverSleeps.length === 5 && neverSleeps.every((ms) => ms === 1000) && never.calls.filter((c) => c[0] === "print").length === 7, "five seconds is six looks a second apart (after the look that found it loaded)");

      // The log swapped during the bootout, after it was checked.
      const raced = (name: string, swap: (log: string) => void, says: string): void => {
        const r = homeWithStamp();
        const first = fakeLaunchctl();
        schedule(io(r, first.run), false);
        const lc = fakeLaunchctl({ loaded: jobArgv(jobOf(r)), onBootout: () => swap(logPath(r.home)) });
        const done = schedule(io(r, lc.run), false);
        ok(!done.ok && text(done).includes(says) && text(done).includes("The old job was booted out and its plist deleted; no job is loaded, and none will start at the next login") && !existsSync(plistPath(r.home)) && !lc.calls.some((c) => c[0] === "bootstrap"), `${name} between the check and the open: refused, never waited on, the old job said gone`);
      };
      raced("the log swapped for a pipe", (log) => { rmSync(log); Bun.spawnSync(["mkfifo", log]); }, "changed since it was checked");
      raced("the log swapped for another name of a file", (log) => { rmSync(log); writeFileSync(`${log}.notes`, "mine\n", { mode: 0o644 }); linkSync(`${log}.notes`, log); }, "changed since it was checked");

      // What launchd shows after the bootstrap decides.
      const other = fakeLaunchctl({ args: ["/another/job"] });
      const wrong = schedule(io(h, other.run), false);
      ok(!wrong.ok && text(wrong).includes("has a job loaded with other arguments") && text(wrong).includes("unschedule --now") && !text(wrong).includes("no job is loaded"), "a bootstrap after which launchd shows other arguments fails, saying that job is loaded and how to clear it");
      const quiet = fakeLaunchctl({ args: "none" });
      const quietDone = schedule(io(h, quiet.run), false);
      ok(quietDone.ok && text(quietDone).includes("showed no arguments"), "a print with no arguments block (another launchd's layout) is judged by loaded alone, and said so");
      const halfway = fakeLaunchctl({ failButLoad: true });
      const said = schedule(io(h, halfway.run), false);
      ok(said.ok && text(said).includes("answered exit 37") && text(said).includes("but launchd has the job loaded") && halfway.calls.filter((c) => c[0] === "bootstrap").length === 2 && verifyOf(h, halfway.run).ok === true, "a bootstrap that exits non-zero but loads the job as written: done, its exit said, and verify agrees");
      const lateSleeps: number[] = [];
      const late = fakeLaunchctl({ loadsAfter: 2 });
      const lateDone = schedule(io(h, late.run, lateSleeps), false);
      ok(lateDone.ok && lateSleeps.length === 2, "a job launchd shows only a moment after its bootstrap is waited on");
      const blindAfter = fakeLaunchctl({ onBootstrap: () => { blindAfter.later.printFails = 1; } });
      const cantTell = schedule(io(h, blindAfter.run), false);
      ok(!cantTell.ok && text(cantTell).includes("can't be told") && text(cantTell).includes("verify") && !text(cantTell).includes("no job was loaded"), "a print that fails after the bootstrap: never said done, nor said not loaded");

      // The old job booted out, then a failure: each says how far it got.
      const old = jobArgv({ ...jobOf(h), publish: true });
      const outThenRefused = fakeLaunchctl({ loaded: old, fail: { bootstrap: Infinity } });
      const left = schedule(io(h, outThenRefused.run), false);
      ok(!left.ok && text(left).includes("(the old job was booted out and its plist deleted)") && text(left).includes("no job was loaded after 5 seconds") && outThenRefused.argv() === null, "the old job booted out, then the bootstrap refused: said so, no job loaded");
      const outThenThrow = fakeLaunchctl({ loaded: old, throws: "bootstrap" });
      const thrownAfter = schedule(io(h, outThenThrow.run), false);
      ok(!thrownAfter.ok && text(thrownAfter).includes("The old job was booted out and its plist deleted. The new plist is written and its bootstrap sent"), "the old job booted out, then a throw at the bootstrap: said how far it got (sent, since it may have reached launchd)");
      const st = fakeLaunchctl({ loaded: old, onBootout: () => { st.later.throws = "print"; } });
      const midSettle = schedule(io(h, st.run), false);
      ok(!midSettle.ok && text(midSettle).includes("A bootout of the old job was sent, and whether launchd unloaded it can't be told") && !text(midSettle).includes("booted out"), "a bootout answered, then a throw while it is waited on: said as sent, never as done");
      const unloadedAnyway = fakeLaunchctl({ loaded: old, failButUnload: true, fail: { bootstrap: Infinity } });
      const saidGone = schedule(io(h, unloadedAnyway.run), false);
      ok(!saidGone.ok && text(saidGone).includes("(the old job was booted out and its plist deleted)"), "a bootout that exits non-zero but unloads the job, then a refused bootstrap: the old job said booted out, as launchd shows");
      const loading = fakeLaunchctl({ loaded: old, loadsAfter: 99 });
      // A bootstrap launchd takes, answering 37 (still loading), whose job shows only later.
      const answers37: Launchctl = (a) => (a[0] === "bootstrap" ? { ...loading.run(a), code: 37, out: "Bootstrap failed: 37: Operation already in progress" } : loading.run(a));
      const stillLoading = schedule(io(h, answers37), false);
      ok(!stillLoading.ok && text(stillLoading).includes("The job may still be loading") && text(stillLoading).includes("setup.ts verify") && !text(stillLoading).includes("launchctl enable") && loading.calls.filter((c) => c[0] === "bootstrap").length === 1, "a bootstrap launchd answers as still loading (37): not tried again, no turn-it-on advice, verify named");
      const late0 = fakeLaunchctl({ loaded: old, loadsAfter: 99 });
      const late0Said = schedule(io(h, late0.run), false);
      ok(!late0Said.ok && text(late0Said).includes("The job may still be loading") && !text(late0Said).includes("launchctl enable"), "a bootstrap answered 0 whose job doesn't show in five seconds: said as maybe still loading, no turn-it-on advice");
      const otherOld = fakeLaunchctl({ loaded: old, args: ["/another/job"] });
      const otherSaid = schedule(io(h, otherOld.run), false);
      ok(!otherSaid.ok && text(otherSaid).includes("other arguments") && text(otherSaid).includes("(the old job was booted out and its plist deleted)"), "other arguments loaded after booting out the old job: both said");
      const noAnswer = fakeLaunchctl({ loaded: old, bootoutNoAnswer: true, lagging: 99 });
      const noAnswerSaid = schedule(io(h, noAnswer.run), false);
      ok(!noAnswerSaid.ok && text(noAnswerSaid).includes("launchctl bootout gave no answer (spawnSync /bin/launchctl ETIMEDOUT, after 30 seconds)") && !text(noAnswerSaid).includes("exit -1") && text(noAnswerSaid).includes("may yet unload"), "a bootout that gave no answer (timed out): said as no answer, never as an exit");

      // A throw under the tick lock.
      const thrown = schedule(io(h, fakeLaunchctl({ throws: "bootstrap" }).run), false);
      const after = lockTick(h.state, new Date());
      ok(!thrown.ok && text(thrown).includes("ENOENT") && after.ok, "a throw under the tick lock is said, not thrown, and the lock let go");
      if (after.ok) after.release();
    });

    await section("refused before anything is written", () => {
      const refusedBefore = (name: string, prepare: (h: Home) => void, says: string, publish = false, host: Host | null = null): void => {
        const h = homeWithStamp();
        prepare(h);
        // A case may put something where the plist or the log goes (a link, a directory, a pipe): it must be left as it
        // was. Only a regular file is read: a read of a pipe would wait for ever.
        const stateOf = (path: string): string | null => {
          try {
            const st = lstatSync(path);
            return st.isFile() ? readFileSync(path, "utf8") : `${st.mode}`;
          } catch {
            return null;
          }
        };
        const before = [stateOf(plistPath(h.home)), stateOf(logPath(h.home))];
        const lc = fakeLaunchctl();
        const r = schedule({ ...io(h, lc.run), host }, publish);
        const after = [stateOf(plistPath(h.home)), stateOf(logPath(h.home))];
        ok(!r.ok && text(r).includes(says) && JSON.stringify(after) === JSON.stringify(before) && lc.calls.length === 0, `${name}: refused (${says}), nothing written, launchctl never run`);
      };
      refusedBefore("a state directory others can read", (h) => chmodSync(h.state, 0o755), "chmod 700");
      refusedBefore("no probe stamp", (h) => rmSync(join(h.state, STAMP_FILE)), "no probe stamp");
      refusedBefore("a stamp naming no Claude Code version", (h) => h.writeStamp({ claude: { path: h.claude.path, sha256: h.claude.sha256 } }), "names no Claude Code");
      refusedBefore("a stamp whose Claude Code changed", (h) => { chmodSync(h.claude.path, 0o700); writeFileSync(h.claude.path, "other bytes\n"); }, "its bytes changed");
      refusedBefore("an install's probed file changed", (h) => writeFileSync(join(h.install, PROFILE_FILES[0]), "// changed\n"), "differ from the stamp");
      refusedBefore("a stamp made from another checkout", (h) => {
        const other = join(h.home, "a-worktree");
        mkdirSync(join(other, "scripts", "agent-runner"), { recursive: true });
        for (const f of PROFILE_FILES) writeFileSync(join(other, f), readFileSync(join(h.install, f)));
        h.writeStamp({ install: other });
      }, "is not the stamp's install");
      refusedBefore("a stamp made on another Bun", (h) => h.writeStamp({ host: { ...h.host, bunSha: "e".repeat(64) } }), "Bun", false, { bunSha: "b".repeat(64), gitSha: "c".repeat(64), osBuild: "26A1" });
      refusedBefore("an install with no tick", (h) => rmSync(join(h.install, TICK_SCRIPT)), "no tick at");
      refusedBefore("a runner directory others can read", (h) => chmodSync(h.runnerDir, 0o755), "chmod 700");
      refusedBefore("no config", (h) => rmSync(join(h.runnerDir, "config.json")), "no config at");
      refusedBefore("a config that is a link", (h) => { writeFileSync(join(h.home, "cfg.json"), readFileSync(join(h.runnerDir, "config.json"))); rmSync(join(h.runnerDir, "config.json")); symlinkSync(join(h.home, "cfg.json"), join(h.runnerDir, "config.json")); }, "every tick would be refused");
      refusedBefore("a config with no restUrl", (h) => writeConfig(h.runnerDir, { initiative: "I", maintainerLinearId: MAINTAINER, mainCheckout: "/nonexistent" }), "restUrl");
      refusedBefore("no brain key", (h) => rmSync(join(h.runnerDir, "brain.key")), "no brain key");
      refusedBefore("no Linear key", (h) => rmSync(join(h.runnerDir, "linear.key")), "no Linear key");
      refusedBefore("no Anthropic key", (h) => rmSync(join(h.runnerDir, "anthropic.key")), "no Anthropic key");
      refusedBefore("an Anthropic key others can read", (h) => chmodSync(join(h.runnerDir, "anthropic.key"), 0o644), "owner-only");
      refusedBefore("--publish with no App in the config", () => {}, "with --publish, every publishing tick would be refused at its start: --publish needs the GitHub App", true);
      refusedBefore("--publish with a read token that can't be read", (h) => { withApp(h); writeFileSync(join(h.runnerDir, "github.token"), "not a token\n", { mode: 0o600 }); }, "github.token doesn't hold a github key", true);
      refusedBefore("Bun not there", (h) => rmSync(h.bun), "Bun isn't a file");
      refusedBefore("Bun given by a relative path, there from here", (h) => { h.bun = relative(process.cwd(), h.bun); }, "Bun isn't a file");
      refusedBefore("the plist's path a link", (h) => { mkdirSync(join(h.home, "Library", "LaunchAgents"), { recursive: true }); symlinkSync(join(h.home, "elsewhere"), plistPath(h.home)); }, "must be a regular file, not a link");
      refusedBefore("the log's path a link", (h) => { mkdirSync(join(h.home, "Library", "Logs"), { recursive: true }); symlinkSync(join(h.home, "elsewhere"), logPath(h.home)); }, "must be a regular file, not a link");
      refusedBefore("the log another name of a file", (h) => { mkdirSync(join(h.home, "Library", "Logs"), { recursive: true }); writeFileSync(join(h.home, "notes.txt"), "mine\n"); linkSync(join(h.home, "notes.txt"), logPath(h.home)); }, "has 2 names");
      refusedBefore("LaunchAgents a link to nothing", (h) => { mkdirSync(join(h.home, "Library"), { recursive: true }); symlinkSync(join(h.home, "nowhere"), join(h.home, "Library", "LaunchAgents")); }, "a link to nothing");
      refusedBefore("the plist's path a directory", (h) => mkdirSync(plistPath(h.home), { recursive: true }), "must be a regular file");
      refusedBefore("the log's path a pipe", (h) => { mkdirSync(join(h.home, "Library", "Logs"), { recursive: true }); Bun.spawnSync(["mkfifo", logPath(h.home)]); }, "must be a regular file");
      refusedBefore("LaunchAgents a file", (h) => { mkdirSync(join(h.home, "Library"), { recursive: true }); writeFileSync(join(h.home, "Library", "LaunchAgents"), ""); }, "must be a directory");
      refusedBefore("the install's tick a directory", (h) => { rmSync(join(h.install, TICK_SCRIPT)); mkdirSync(join(h.install, TICK_SCRIPT)); }, "no tick at");
      refusedBefore("Bun a directory", (h) => { rmSync(h.bun); mkdirSync(h.bun); }, "Bun isn't a file");
      refusedBefore("LaunchAgents not writable", (h) => { mkdirSync(join(h.home, "Library", "LaunchAgents"), { recursive: true }); chmodSync(join(h.home, "Library", "LaunchAgents"), 0o500); }, "can't be written");

      const s0 = homeWithStamp();
      const setupHeld = lockFile(join(s0.state, SETUP_LOCK), "{}\n");
      const sl = fakeLaunchctl({ loaded: jobArgv(jobOf(s0)) });
      const both = [schedule(io(s0, sl.run), false), unschedule(unio(s0, sl.run), true)];
      ok(setupHeld.ok && both.every((r) => !r.ok && text(r).includes("another setup.ts schedule or unschedule is running") && text(r).includes("if none is, the filesystem may not support flock")) && !sl.calls.some((c) => c[0] !== "print") && sl.argv() !== null, "another schedule or unschedule running (the setup lock held): both refused, --now included, launchd untouched");
      if (setupHeld.ok) setupHeld.release();
      const s1 = homeWithStamp();
      mkdirSync(join(s1.state, SETUP_LOCK));
      const sl1 = fakeLaunchctl({ loaded: jobArgv(jobOf(s1)) });
      mkdirSync(join(s1.home, "Library", "LaunchAgents"), { recursive: true });
      writeFileSync(plistPath(s1.home), jobPlist(jobOf(s1)));
      const brokenSchedule = schedule(io(s1, sl1.run), false);
      const brokenNoNow = unschedule(unio(s1, sl1.run), false);
      ok(!brokenSchedule.ok && !brokenNoNow.ok && text(brokenNoNow).includes("--now unloads the job regardless") && sl1.argv() !== null, "a setup lock that can't be taken (a directory there): schedule refused, and unschedule without --now, naming --now");
      const brokenNow = unschedule(unio(s1, sl1.run), true);
      ok(brokenNow.ok && sl1.argv() === null && !existsSync(plistPath(s1.home)), "and unschedule --now unloads the job regardless");

      const pubOver = homeWithStamp();
      const running = fakeLaunchctl({ loaded: jobArgv(jobOf(pubOver)) });
      const pubRefused = schedule(io(pubOver, running.run), true);
      ok(!pubRefused.ok && text(pubRefused).includes("every publishing tick would be refused") && text(pubRefused).includes("runs on as it was") && JSON.stringify(running.argv()) === JSON.stringify(jobArgv(jobOf(pubOver))), "--publish refused over a job loaded without it: said as a publishing tick's refusal, the loaded job untouched");

      const h = homeWithStamp();
      // A second open of the lock file is a lock of its own, so one held here is held against schedule() too.
      const held = lockTick(h.state, new Date(), 4242);
      const lc = fakeLaunchctl();
      const busy = schedule(io(h, lc.run), false);
      ok(held.ok && !busy.ok && text(busy).includes("a tick is running") && text(busy).includes("once it ends") && !text(busy).includes("so this one ends") && !existsSync(plistPath(h.home)) && lc.calls.length === 0, "a tick running (the tick lock held): refused, nothing written");
      if (held.ok) held.release();
    });

    await section("an install reached through a link, and --publish", () => {
      const h = homeWithStamp();
      const linkedHome = join(root, `linked-home-${homes++}`);
      symlinkSync(h.home, linkedHome);
      const viaLink: Home = { ...h, home: linkedHome, state: join(linkedHome, ".local", "share", "open-brain", "agent-runner"), runnerDir: join(linkedHome, ".config", "open-brain", "agent-runner") };
      const lc = fakeLaunchctl();
      const done = schedule(io(viaLink, lc.run), false);
      ok(done.ok && installPath(viaLink.state) === h.install && lc.argv()?.[1 + START_FLAGS.length] === join(h.install, TICK_SCRIPT), "a home reached through a link: the install by its real path, as the stamp has it");
      ok(verifyOf(viaLink, lc.run).ok === true, "and verify, given the same home, reads it as good");

      const p = homeWithStamp();
      withApp(p);
      mkdirSync(join(p.home, "Library", "Logs"), { recursive: true });
      writeFileSync(logPath(p.home), "an earlier tick's line\n", { mode: 0o644 });
      const plc = fakeLaunchctl();
      const pub = schedule(io(p, plc.run), true);
      ok(pub.ok && plc.argv()?.at(-1) === "--publish" && text(pub).includes("publishing (--publish)"), "with the App's config and key, --publish is written into the job");
      ok((statSync(logPath(p.home)).mode & 0o777) === 0o600 && readFileSync(logPath(p.home), "utf8") === "an earlier tick's line\n", "a log others could read is made 0600, its lines kept");
      // schedule's own failure lines say how to run it again as it was run (review pass 3: each said `setup.ts schedule
      // again` to a `schedule --publish` that failed, and followed, the job came back as one that doesn't publish).
      const oldPub = plc.argv() ?? [];
      const failsPub = (name: string, lc: Launchctl, says: string): void => {
        const r = schedule(io(p, lc, []), true);
        ok(!r.ok && text(r).includes(says) && !text(r).includes("setup.ts schedule again"), `a schedule --publish that fails (${name}) says to run it again with --publish: ${says}`);
      };
      failsPub("its bootout never finishes", fakeLaunchctl({ loaded: oldPub, lagging: 99 }).run, "launchd may yet unload it: wait a moment, then setup.ts schedule --publish again.");
      failsPub("launchd shows other arguments after", fakeLaunchctl({ args: ["/another/job"] }).run, "setup.ts unschedule --now, then setup.ts schedule --publish again.");
      failsPub("the bootstrap is refused", fakeLaunchctl({ loaded: oldPub, fail: { bootstrap: Infinity } }).run, "then setup.ts schedule --publish again");
      failsPub("the job doesn't show after a bootstrap answered 0", fakeLaunchctl({ loaded: oldPub, loadsAfter: 99 }).run, "and if it shows no job, setup.ts schedule --publish again");
      const base1 = fakeLaunchctl({ loaded: oldPub });
      failsPub("the bootstrap exits 1", (a) => (a[0] === "bootstrap" ? { code: 1, out: "Bootstrap failed: 1: Operation not permitted" } : base1.run(a)), "Run setup.ts schedule --publish again");
      const thrown = fakeLaunchctl({ loaded: oldPub, onBootout: () => { thrown.later.throws = "print"; } });
      failsPub("a throw while the bootout is waited on", thrown.run, "wait a moment, then setup.ts schedule --publish again.");
      // The two failures after the old job is gone, each on a home of its own: the plist that can't be deleted, and
      // the log swapped under the bootout.
      {
        const q = homeWithStamp();
        withApp(q);
        const first = fakeLaunchctl();
        schedule(io(q, first.run), true);
        const agents = join(q.home, "Library", "LaunchAgents");
        const pinned = fakeLaunchctl({ loaded: first.argv() ?? [], onBootout: () => chmodSync(agents, 0o500) });
        const kept = schedule(io(q, pinned.run, []), true);
        chmodSync(agents, 0o700);
        ok(process.getuid?.() === 0 || (!kept.ok && text(kept).includes("setup.ts schedule --publish again once this is mended") && !text(kept).includes("setup.ts schedule again") && existsSync(plistPath(q.home))), "a schedule --publish that fails (the old plist can't be deleted) says to run it again with --publish");
        const w = homeWithStamp();
        withApp(w);
        const firstW = fakeLaunchctl();
        schedule(io(w, firstW.run), true);
        const swapped = fakeLaunchctl({ loaded: firstW.argv() ?? [], onBootout: () => { const log = logPath(w.home); rmSync(log); writeFileSync(`${log}.notes`, "mine\n", { mode: 0o644 }); linkSync(`${log}.notes`, log); } });
        const none = schedule(io(w, swapped.run, []), true);
        ok(!none.ok && text(none).includes("no job is loaded, and none will start at the next login: setup.ts schedule --publish again once this is mended") && !text(none).includes("setup.ts schedule again"), "a schedule --publish that fails (the log swapped under the bootout) says to run it again with --publish");
      }
      const off = schedule(io(p, plc.run), false);
      ok(off.ok && !plc.argv()?.includes("--publish") && verifyOf(p, plc.run).text.includes("not publishing"), "scheduled again without --publish: launchd runs it without, and verify says so");
    });

    await section("setup.ts unschedule", () => {
      const h = homeWithStamp();
      const lc = fakeLaunchctl();
      // The job written again and loaded on lc. It throws when schedule refuses, so no case runs on a job not there.
      const rearm = (): void => {
        const r = schedule(io(h, lc.run), false);
        if (!r.ok) throw new Error(`schedule refused: ${text(r)}`);
      };
      // schedule is refused while the tick lock is held or can't be taken: then the plist alone is written, by hand.
      const writePlist = (): void => writeFileSync(plistPath(h.home), jobPlist(jobOf(h)));
      rearm();
      const un = unschedule(unio(h, lc.run), false);
      ok(un.ok && lc.argv() === null && !existsSync(plistPath(h.home)) && existsSync(logPath(h.home)), "the job booted out, its plist deleted, the log kept");
      const none = unschedule(unio(h, fakeLaunchctl().run), false);
      ok(none.ok && text(none).includes("wasn't loaded") && text(none).includes("there was no"), "with no job, it says so and succeeds");
      rearm();
      const hidden = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), hiddenFirst: 1 });
      const secondLook = unschedule(unio(h, hidden.run), false);
      ok(secondLook.ok && hidden.argv() === null && text(secondLook).includes("unloaded") && !existsSync(plistPath(h.home)), "a job launchd shows only at a second look (a bootstrap it was finishing): booted out, not left loaded with no plist");
      const orphan = fakeLaunchctl({ loaded: ["/the/old/bun"] });
      const noPlist = unschedule(unio(h, orphan.run), false);
      ok(noPlist.ok && orphan.argv() === null && text(noPlist).includes("unloaded"), "a job loaded with no plist is booted out");

      rearm();
      const held = lockTick(h.state, new Date(), 4242);
      const waits = unschedule(unio(h, lc.run), false);
      ok(held.ok && !waits.ok && text(waits).includes("--now") && lc.argv() !== null && existsSync(plistPath(h.home)), "a tick running holds it back, naming --now; the job is left as it was");
      const otherPid = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), running: 999 });
      const notTheHolder = unschedule(unio(h, otherPid.run), true);
      ok(notTheHolder.ok && text(notTheHolder).includes("(pid 999) hadn't taken the tick lock") && text(notTheHolder).includes("holding the tick lock (pid 4242) wasn't the job's") && !text(notTheHolder).includes("cut off"), "--now with the lock held by a tick by hand (4242) and the job's tick just started (999): neither said cut off, the hand tick said to run on");
      writePlist();
      const byHand = unschedule(unio(h, lc.run), true);
      ok(byHand.ok && lc.argv() === null && text(byHand).includes("wasn't the job's") && !text(byHand).includes("cut off"), "--now with the lock held but the job running nothing: a tick by hand, said to run on, never said cut off");
      writePlist();
      // The job's own tick holds the tick lock: its pid is the lock's holder (4242, taken above).
      const running = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), running: 4242 });
      const stopped = unschedule(unio(h, running.run), true);
      ok(stopped.ok && running.argv() === null && text(stopped).includes("(pid 4242) was cut off (SIGTERM)") && text(stopped).includes("step 0 settles its run") && !existsSync(plistPath(h.home)), "--now with the job running a tick: booted out, that tick said cut off, and step 0 to settle its run later");
      if (held.ok) held.release();
      const fresh = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), running: 777 });
      const freshTick = unschedule(unio(h, fresh.run), false);
      ok(freshTick.ok && text(freshTick).includes("(pid 777) hadn't taken the tick lock") && !text(freshTick).includes("cut off"), "the job's tick running while the lock was free here: it hadn't the lock, so it is never said cut off");

      rearm();
      const blindLc = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), printFails: 1 });
      const blind = unschedule(unio(h, blindLc.run), false);
      ok(!blind.ok && text(blind).includes("can't be told") && !blindLc.calls.some((c) => c[0] === "bootout") && existsSync(plistPath(h.home)), "a print that fails: nothing booted out, the plist kept");

      rearm();
      rmSync(join(h.state, TICK_LOCK), { force: true });
      mkdirSync(join(h.state, TICK_LOCK));
      const broken = unschedule(unio(h, lc.run), false);
      ok(!broken.ok && text(broken).includes("--now unloads the job regardless") && lc.argv() !== null, "a tick lock that can't be taken at all holds it back too, naming --now");
      const brokenPid = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), running: 555 });
      const cantTell = unschedule(unio(h, brokenPid.run), true);
      ok(cantTell.ok && text(cantTell).includes("(pid 555) was ended; the tick lock can't be taken") && !text(cantTell).includes("cut off"), "--now with a broken tick lock and the job's tick running: said ended, whether it had a run can't be told");
      writePlist();
      const regardless = unschedule(unio(h, lc.run), true);
      ok(regardless.ok && lc.argv() === null && !existsSync(plistPath(h.home)) && !text(regardless).includes("cut off") && !text(regardless).includes("wasn't the job's"), "and --now unloads it regardless, with no tick said cut off");
      rmSync(join(h.state, TICK_LOCK), { recursive: true });

      rearm();
      const lagSleeps: number[] = [];
      const lag = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), lagging: 2 });
      const slow = unschedule(unio(h, lag.run, lagSleeps), false);
      ok(slow.ok && lagSleeps.length >= 2 && !existsSync(plistPath(h.home)), "a bootout launchd finishes late is waited on");
      rearm();
      const never = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), lagging: 99 });
      const gaveUp = unschedule(unio(h, never.run), false);
      ok(!gaveUp.ok && text(gaveUp).includes("still loaded after 5 seconds") && text(gaveUp).includes("plist is kept") && text(gaveUp).includes("launchd may yet unload it: setup.ts unschedule again in a moment") && existsSync(plistPath(h.home)), "a bootout answered but never finished: said as still unloading (launchd may yet unload it, unschedule again), not as failed, and the plist kept");
      const stuck = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), fail: { bootout: Infinity } });
      const kept = unschedule(unio(h, stuck.run), false);
      ok(!kept.ok && text(kept).includes("answered exit 5") && text(kept).includes("plist is kept") && text(kept).includes("may yet unload it") && existsSync(plistPath(h.home)), "a bootout refused keeps the plist, saying launchd may yet unload the job");
      const ro = fakeLaunchctl({ loaded: jobArgv(jobOf(h)) });
      chmodSync(join(h.home, "Library", "LaunchAgents"), 0o500);
      const cantDelete = unschedule(unio(h, ro.run), false);
      chmodSync(join(h.home, "Library", "LaunchAgents"), 0o700);
      ok(process.getuid?.() === 0 || (!cantDelete.ok && text(cantDelete).includes("can't be written") && text(cantDelete).includes("Nothing was changed") && ro.argv() !== null && existsSync(plistPath(h.home))), "a LaunchAgents directory the plist can't be deleted from: refused before the bootout, nothing changed");
      if (existsSync("/usr/bin/chflags")) {
        // A plist flagged immutable: its directory can be written, the file can't be deleted (macOS).
        const pinned = fakeLaunchctl({ loaded: jobArgv(jobOf(h)) });
        Bun.spawnSync(["/usr/bin/chflags", "uchg", plistPath(h.home)]);
        const kept = unschedule(unio(h, pinned.run), false);
        Bun.spawnSync(["/usr/bin/chflags", "nouchg", plistPath(h.home)]);
        ok(!kept.ok && text(kept).includes("can't be changed") && text(kept).includes("chflags nouchg") && text(kept).includes("runs on") && pinned.argv() !== null && !pinned.calls.some((c) => c[0] === "bootout") && existsSync(plistPath(h.home)), "a plist that can't be deleted (flagged immutable): refused before the bootout, the job left running");
      }
      // LaunchAgents made read-only during the bootout itself, after its check: the delete fails, and is said.
      const raced = fakeLaunchctl({ loaded: jobArgv(jobOf(h)), onBootout: () => chmodSync(join(h.home, "Library", "LaunchAgents"), 0o500) });
      const racedOut = unschedule(unio(h, raced.run), false);
      chmodSync(join(h.home, "Library", "LaunchAgents"), 0o700);
      ok(process.getuid?.() === 0 || (!racedOut.ok && text(racedOut).includes("unloaded") && text(racedOut).includes("couldn't be deleted") && text(racedOut).includes("next login") && raced.argv() === null && existsSync(plistPath(h.home))), "the plist's delete failing after the bootout (LaunchAgents made read-only meanwhile): the job said unloaded and the plist kept, back at the next login, never a throw");
      const throwing = unschedule(unio(h, fakeLaunchctl({ loaded: jobArgv(jobOf(h)), throws: "print" }).run), false);
      ok(!throwing.ok && text(throwing).includes("ENOENT") && text(throwing).includes("Nothing was changed"), "launchctl throwing: said, not thrown");
      rmSync(plistPath(h.home));
      symlinkSync(join(h.home, "elsewhere"), plistPath(h.home));
      const linked = unschedule(unio(h, fakeLaunchctl().run), false);
      ok(!linked.ok && text(linked).includes("not a link") && lstatSync(plistPath(h.home)).isSymbolicLink(), "a link where the plist goes is refused, never deleted");
    });

    await section("setup.ts verify's line for the job", () => {
      const h = homeWithStamp();
      const lc = fakeLaunchctl();
      const report = (launchctl: Launchctl = lc.run) => verifyOf(h, launchctl);
      const none = report();
      ok(none.ok === null && none.text.includes("setup.ts schedule installs it"), "no job: said, and no failure (it is optional)");
      const orphan = report(fakeLaunchctl({ loaded: ["/the/old/bun"] }).run);
      ok(orphan.ok === false && orphan.text.includes("loaded with no plist") && orphan.text.endsWith("setup.ts unschedule, then schedule (with --publish if its runs were published)"), "a job loaded with no plist: a failure, sent to unschedule and schedule, with --publish if its runs were published");
      const blindNone = report(fakeLaunchctl({ printFails: 1 }).run);
      ok(blindNone.ok === false && blindNone.text.includes("can't be told"), "no plist and a print that fails: a failure, never read as no job");
      schedule(io(h, lc.run), false);
      const good = report();
      ok(good.ok === true && good.text.includes("each quarter hour") && good.text.includes("not publishing"), "a loaded job as schedule writes it, on the stamp's Claude Code and Bun: good, saying whether it publishes");
      const otherArgs = report(fakeLaunchctl({ loaded: jobArgv({ ...jobOf(h), publish: true }) }).run);
      ok(otherArgs.ok === false && otherArgs.text.includes("other arguments than"), "launchd running other arguments than the plist (the plist written again since it was loaded): a failure");
      const bare = report(fakeLaunchctl({ loaded: jobArgv(jobOf(h)), args: "none" }).run);
      ok(bare.ok === true && bare.text.includes("launchd showed no arguments"), "with no arguments in print's answer, judged by loaded alone, and said so");
      withApp(h);
      schedule(io(h, lc.run), true);
      const publishing = report();
      ok(publishing.ok === true && publishing.text.endsWith(", publishing"), "a publishing job with its App: good");
      // Each line that sends a publishing job to be written again says --publish (review pass 2: six of the eight
      // there were then could say `setup.ts schedule again` and no row saw it). Verify has four such lines now: two
      // have their rows here, and the difference and a Bun that is gone have theirs below.
      const unloadedPublishing = report(fakeLaunchctl().run);
      ok(unloadedPublishing.ok === false && unloadedPublishing.text.endsWith("is written but launchd hasn't loaded it: setup.ts schedule --publish again"), "a publishing job written but not loaded: a failure, sent to setup.ts schedule --publish");
      const otherArgsPublishing = report(fakeLaunchctl({ loaded: jobArgv(jobOf(h)) }).run);
      ok(otherArgsPublishing.ok === false && otherArgsPublishing.text.includes("launchd runs other arguments than") && otherArgsPublishing.text.endsWith(" names: setup.ts schedule --publish again"), "a publishing job loaded with other arguments: a failure, sent to setup.ts schedule --publish");
      rmSync(join(h.runnerDir, APP_KEY_FILE));
      const appGone = report();
      ok(appGone.ok === false && appGone.text.includes("every tick would be refused at its start") && appGone.text.includes("App"), "a publishing job whose App key is gone since: a failure, every tick would be refused");
      writeConfig(h.runnerDir);
      schedule(io(h, lc.run), false);
      const unloaded = report(fakeLaunchctl().run);
      ok(unloaded.ok === false && unloaded.text.includes("hasn't loaded it"), "written but not loaded: a failure");

      const plist = plistPath(h.home);
      const good0 = readFileSync(plist, "utf8");
      const edited = (name: string, edit: (s: string) => string, says: string): void => {
        writeFileSync(plist, edit(good0));
        const r = report(fakeLaunchctl({ loaded: readJob(edit(good0))?.argv ?? ["?"] }).run);
        ok(edit(good0) !== good0 && r.ok === false && r.text.includes(says), `${name}: a failure (${says})`);
        writeFileSync(plist, good0);
      };
      // A plist that reads as a job and differs from what this checkout's schedule would write is said by one line,
      // which shows the lines each has alone. Each row that expects `differs` holds the line whole, from its plist's
      // path to its command; the row of two sides that show alike and the row of the cut hold its end.
      const tickPath = join(h.install, TICK_SCRIPT);
      /** A `<string>` line as the plist has it, without its indent: what the difference line shows of one. */
      const str = (value: string): string => `<string>${value}</string>`;
      const differs = (job: string, mine: string, publishing = false): string => `schedule: ${plist} is not what this checkout's setup.ts schedule would write now. Only the job has: ${job}. Only this checkout's would have: ${mine}. To write the job as this checkout would: setup.ts schedule${publishing ? " --publish" : ""} again`;
      const asPublishing = (s: string): string => s.replace("    <string>2.1.329</string>\n", "    <string>2.1.329</string>\n    <string>--publish</string>\n");
      edited("another tick", (s) => s.replace(tickPath, join(h.home, "a-worktree", TICK_SCRIPT)), differs(str(join(h.home, "a-worktree", TICK_SCRIPT)), str(tickPath)));
      edited("another Claude Code path", (s) => s.replace(`<string>${h.claude.path}</string>`, "<string>/elsewhere/claude</string>"), differs(str("/elsewhere/claude"), str(h.claude.path)));
      edited("another Claude Code checksum", (s) => s.replace(`<string>${h.claude.sha256}</string>`, `<string>${"f".repeat(64)}</string>`), differs(str("f".repeat(64)), str(h.claude.sha256)));
      edited("another Claude Code version", (s) => s.replace("<string>2.1.329</string>", "<string>2.1.330</string>"), differs(str("2.1.330"), str("2.1.329")));
      edited("written before --no-install joined the start flags", (s) => s.replace("    <string>--no-install</string>\n", ""), differs("nothing", str("--no-install")));
      // A job that publishes is sent to be written again with --publish, wherever --publish stands in it.
      edited("a publishing job written before --no-install joined", (s) => asPublishing(s).replace("    <string>--no-install</string>\n", ""), differs("nothing", str("--no-install"), true));
      edited("a publishing job with --publish moved before --claude", (s) => asPublishing(s).replace("    <string>--publish</string>\n", "").replace("    <string>--claude</string>\n", "    <string>--publish</string>\n    <string>--claude</string>\n"), differs("nothing", "nothing (the same lines: the file differs in indentation, trailing spaces, line ends, blank lines or order)", true));
      edited("a flag this checkout doesn't write, as a newer checkout's job might hold", (s) => s.replace("    <string>--no-install</string>\n", "    <string>--no-install</string>\n    <string>--fourth-flag</string>\n"), differs(str("--fourth-flag"), "nothing"));
      // A difference that is no line of its own: said as that (review pass 4).
      edited("a trailing space on one line", (s) => s.replace("    <string>--no-install</string>\n", "    <string>--no-install</string> \n"), differs("nothing", "nothing (the same lines: the file differs in indentation, trailing spaces, line ends, blank lines or order)"));
      edited("two blank lines added", (s) => s.replace("    <string>--no-install</string>\n", "    <string>--no-install</string>\n\n\n"), differs("nothing", "nothing (the same lines: the file differs in indentation, trailing spaces, line ends, blank lines or order)"));
      // The lines are shown as the file has them: no tag taken off, no entity read back, no white space closed inside
      // one (review pass 5: each of those made two different files show as one, or a difference show as none).
      edited("an empty argument added", (s) => s.replace("    <string>--no-install</string>\n", "    <string>--no-install</string>\n    <string></string>\n"), differs(str(""), "nothing"));
      edited("an argument with its tags taken off", (s) => s.replace("    <string>--no-install</string>\n", "    --no-install\n"), differs("--no-install", str("--no-install")));
      edited("a no-break space after a flag, inside its tags", (s) => s.replace("<string>--no-install</string>", "<string>--no-install\u00a0</string>"), differs(str("--no-install\u00a0"), str("--no-install")));
      edited("a no-break space for a space in the comment: the two sides show alike, and the line says so", (s) => s.replace("<!-- The agent", "<!--\u00a0The agent"), "(the two differ in characters that show alike, or past what is shown). To write the job as this checkout would: setup.ts schedule again");
      // What a hand edit can hold is shown as text for a terminal, and no more of it than DIFFERENCE_MAX: the command
      // at the line's end stays in sight (review pass 4: a line of added arguments was printed whole and raw).
      edited("an escape sequence and an entity in an argument", (s) => s.replace("    <string>--no-install</string>\n", "    <string>--no-install</string>\n    <string>\u001b[2Ja&amp;b</string>\n"), differs(str("<U+001B>[2Ja&amp;b"), "nothing"));
      {
        const many = good0.replace("    <string>--no-install</string>\n", `    <string>--no-install</string>\n${"    <string>--padding</string>\n".repeat(10_000)}`);
        writeFileSync(plist, many);
        const r = report(fakeLaunchctl({ loaded: readJob(many)?.argv ?? ["?"] }).run);
        const cut = `${`${str("--padding")} `.repeat(100).slice(0, 399)}…`;
        ok(DIFFERENCE_MAX === 400 && r.ok === false && r.text.endsWith(`Only the job has: ${cut}. Only this checkout's would have: nothing. To write the job as this checkout would: setup.ts schedule again`), "10,000 arguments added: the difference is cut at 400 characters, its last an ellipsis, and the line still ends with the command");
        writeFileSync(plist, good0);
      }
      edited("an argument added", (s) => s.replace("    <string>2.1.329</string>\n", "    <string>2.1.329</string>\n    <string>--help</string>\n"), differs(str("--help"), "nothing"));
      edited("an argument written twice", (s) => s.replace("    <string>2.1.329</string>\n", "    <string>2.1.329</string>\n    <string>2.1.329</string>\n"), differs(str("2.1.329"), "nothing"));
      edited("another working directory", (s) => s.replace(`<key>WorkingDirectory</key>\n  <string>${h.state}</string>`, "<key>WorkingDirectory</key>\n  <string>/tmp</string>"), differs(str("/tmp"), str(h.state)));
      edited("kept alive", (s) => s.replace("  <key>RunAtLoad</key>", "  <key>KeepAlive</key>\n  <true/>\n  <key>RunAtLoad</key>"), differs("<key>KeepAlive</key> <true/>", "nothing"));
      edited("an environment variable added", (s) => s.replace("    <key>PATH</key>", "    <key>DYLD_INSERT_LIBRARIES</key>\n    <string>/x.dylib</string>\n    <key>PATH</key>"), differs(`<key>DYLD_INSERT_LIBRARIES</key> ${str("/x.dylib")}`, "nothing"));
      edited("no calendar interval", (s) => s.replace(/<key>StartCalendarInterval<\/key>\s*<array>[\s\S]*?<\/array>/, ""), "isn't as setup.ts schedule writes it: write it again with that (with --publish if its runs were published)");
      const goneBun = join(h.home, "gone-bun");
      writeFileSync(plist, jobPlist({ ...jobOf(h), bun: goneBun }));
      const bunGone = report(fakeLaunchctl({ loaded: jobArgv({ ...jobOf(h), bun: goneBun }) }).run);
      ok(bunGone.ok === false && bunGone.text.includes("Bun is gone"), "a job whose Bun is gone: a failure");
      // The job's Bun is the plist's own word: named for a terminal, as the difference is (review pass 5). Three lines
      // of verify name it; the row is of the one for a Bun that is gone.
      const oddBun = join(h.home, "gone\u001b[2Jbun");
      writeFileSync(plist, jobPlist({ ...jobOf(h), bun: oddBun }));
      const bunOdd = report(fakeLaunchctl({ loaded: jobArgv({ ...jobOf(h), bun: oddBun }) }).run);
      ok(bunOdd.ok === false && bunOdd.text.includes("gone<U+001B>[2Jbun), so launchd can't start a tick") && !bunOdd.text.includes("\u001b"), "a job whose Bun's path holds an escape sequence: the path is named for a terminal, not printed raw");
      writeFileSync(plist, jobPlist({ ...jobOf(h), bun: goneBun, publish: true }));
      const bunGonePublishing = report(fakeLaunchctl({ loaded: jobArgv({ ...jobOf(h), bun: goneBun, publish: true }) }).run);
      ok(bunGonePublishing.ok === false && bunGonePublishing.text.endsWith("so launchd can't start a tick: setup.ts schedule --publish again"), "a publishing job whose Bun is gone: a failure, sent to setup.ts schedule --publish");
      const otherBun = join(h.home, "other-bun");
      writeFileSync(otherBun, "#!/bin/sh\n# another Bun\n", { mode: 0o755 });
      writeFileSync(plist, jobPlist({ ...jobOf(h), bun: otherBun }));
      const bunOther = report(fakeLaunchctl({ loaded: jobArgv({ ...jobOf(h), bun: otherBun }) }).run);
      ok(bunOther.ok === false && bunOther.text.includes("not the one the probes ran on"), "a job on another Bun than the probes': a failure");
      writeFileSync(plist, good0);
      const stampText = readFileSync(join(h.state, STAMP_FILE), "utf8");
      h.writeStamp({ claude: undefined });
      const noClaude = report();
      ok(noClaude.ok === false && noClaude.text.includes("names no Claude Code"), "a stamp naming no Claude Code: a failure");
      writeFileSync(join(h.state, STAMP_FILE), stampText);
      rmSync(join(h.install, TICK_SCRIPT));
      const noTick = report();
      ok(noTick.ok === false && noTick.text.includes("no tick at"), "an install moved to a commit with no tick: a failure");
      mkdirSync(join(h.install, TICK_SCRIPT));
      const tickDir = report();
      rmSync(join(h.install, TICK_SCRIPT), { recursive: true });
      ok(tickDir.ok === false && tickDir.text.includes("no tick at"), "a directory where the tick goes: a failure, as schedule refuses it");
      writeFileSync(join(h.install, TICK_SCRIPT), "// the tick\n");
      chmodSync(plist, 0o000);
      const unreadable = report();
      chmodSync(plist, 0o644);
      ok(process.getuid?.() === 0 || (unreadable.ok === false && unreadable.text.includes("can't be read")), "a plist that can't be read: a failure, not a throw");
      chmodSync(h.bun, 0o000);
      const bunUnread = report();
      chmodSync(h.bun, 0o755);
      ok(process.getuid?.() === 0 || (bunUnread.ok === false && bunUnread.text.includes("can't be read")), "a Bun that can't be read: a failure, not a throw");
      const threw = report(fakeLaunchctl({ loaded: jobArgv(jobOf(h)), throws: "print" }).run);
      ok(threw.ok === false && threw.text.includes("threw"), "launchctl throwing: a failure, not a throw");
      const noAnswer = report(fakeLaunchctl({ loaded: jobArgv(jobOf(h)), printFails: 1, printCode: -1 }).run);
      ok(noAnswer.ok === false && noAnswer.text.includes("gave no answer (ended by SIGTERM after 30 seconds)"), "a print that gave no answer (timed out): said so");
      rmSync(join(h.runnerDir, "anthropic.key"));
      const noAnthropic = report();
      writeKey(h.runnerDir, "anthropic.key");
      ok(noAnthropic.ok === false && noAnthropic.text.includes("every run would be refused (each tick would still run step 0)") && !noAnthropic.text.includes("every tick would be refused"), "the Anthropic key removed since: a failure said as every run's, ticks still running step 0");
      rmSync(join(h.runnerDir, "brain.key"));
      const noKey = report();
      writeKey(h.runnerDir, "brain.key");
      ok(noKey.ok === false && noKey.text.includes("every tick would be refused at its start") && noKey.text.includes("brain key"), "a key removed since: a failure, every tick would be refused");
      const blindReport = report(fakeLaunchctl({ loaded: jobArgv(jobOf(h)), printFails: 1 }).run);
      ok(blindReport.ok === false && blindReport.text.includes("can't be told"), "a print that fails: a failure, saying it can't be told");
      writeFileSync(plist, "<plist/>");
      const garbled = report();
      ok(garbled.ok === false && garbled.text.includes("isn't as setup.ts schedule writes it"), "a plist not as schedule writes it: a failure");
      rmSync(plist);
      symlinkSync(join(h.home, "elsewhere"), plist);
      const linked = report();
      ok(linked.ok === false && linked.text.includes("not a link"), "a link where the plist goes: a failure");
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
    console.error("usage: bun scripts/agent-runner/schedule-check.ts --self-check");
    process.exit(2);
  }
  process.exit(await selfCheck());
}

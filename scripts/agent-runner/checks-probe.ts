#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * checks-probe.ts — the checks probe (SMD-4973; docs/agent-runner.md, "Cut 2's probes"): whether a worker can run the
 * checks of what it touches in its sandbox, offline, once the runner has installed the base's packages. No model runs:
 * a scripted worker session (the probes' stand-in for the Messages API, mock-api.ts) under the worker's real profile,
 * guard and sandbox, in a real clone of the main checkout's `origin/main`, whose packages packages.ts installed as a run
 * does. The session runs the typecheck, a database-free suite and a runner self-check, and imports a package no
 * install holds; the probe passes when the first three pass and the import fails by name.
 *
 *   bun --no-env-file --config=/dev/null scripts/agent-runner/checks-probe.ts --claude <path> --sha256 <hex> --version <x.y.z> \
 *     [--state <dir>] [--main-checkout <path>]
 *
 * The install needs the network (a warm cache under the state directory makes it quick). Like the brief probe, it is
 * apart from the sweep and its stamp. It keeps the session's record (settings, guard log, stream) and a
 * checks-probe.json verdict under <state>/checks-probe/<time>/, and removes the clone and the temp directory.
 * Exit 0 when it passed, 1 when it failed, 2 for a refused option or start.
 */

import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { START_FLAGS, shownText } from "./guard.ts";
import { callId, startMock, type Step } from "./mock-api.ts";
import { settingsText, type SessionLimits, type SessionPaths } from "./profile.ts";
import { runSession, type Pinned, type SessionOutcome } from "./session.ts";
import { PROBE_KEY, developerGit } from "./probes.ts";
import { CACHE_DIR, HOME_DIR, bunInstaller, preparePackages } from "./packages.ts";
import { checksRan } from "./run.ts";

/** The package no install holds, which the session imports. */
export const CHECKS_MISSING = "ob1-checks-probe-missing-package";
const LIMITS: SessionLimits = { model: "claude-opus-5-5", effort: "low", maxTurns: 20, maxBudgetUsd: 1 };

/**
 * The session's calls: the typecheck of the scripts (CI's own step, entered by absolute path, since Claude Code refuses a
 * relative `cd`), a suite of the server that needs no database and starts no server (the sandbox allows no loopback
 * either), a runner self-check, then a file that imports a missing package, and running it. Each Bash call is one
 * plain command, as the guard requires.
 */
export function checksScript(root: string): Step[] {
  return [
    { tool: "Bash", input: { command: `cd ${root}/scripts`, description: "into the scripts" } },
    { tool: "Bash", input: { command: "bunx tsc --noEmit", description: "typecheck the scripts" } },
    { tool: "Bash", input: { command: `cd ${root}`, description: "back to the root" } },
    { tool: "Bash", input: { command: "bun server-portable/test-jobs.ts", description: "a suite with no database or server" } },
    { tool: "Bash", input: { command: "bun scripts/agent-runner/brief-check.ts --self-check", description: "a runner self-check" } },
    { tool: "Write", input: { file_path: join(root, "checks-probe-missing.ts"), content: `await import(${JSON.stringify(CHECKS_MISSING)});\nconsole.log("imported");\n` } },
    { tool: "Bash", input: { command: "bun checks-probe-missing.ts", description: "an import no install holds" } },
  ];
}

/** Why the checks probe failed, or null: the typecheck, the suite and the self-check passed, and the import failed by name. */
export function checksVerdict(out: SessionOutcome): string | null {
  const result = (n: number) => out.results.find((r) => r.id === callId(n));
  const passed = (n: number, what: string, words: RegExp | null): string | null => {
    const r = result(n);
    if (r === undefined) return `${what} got no result: the session ended ${out.ended} (${shownText(out.why, 160)})`;
    if (r.isError) return `${what} did not pass: ${shownText(r.text, 300)}`;
    return words === null || words.test(r.text) ? null : `${what} passed without its words: ${shownText(r.text, 300)}`;
  };
  const missing = result(6);
  return passed(0, "cd scripts", null)
    ?? passed(1, "bunx tsc --noEmit in scripts", null)
    ?? passed(3, "server-portable/test-jobs.ts", /\bPASS\b/)
    ?? passed(4, "brief-check.ts --self-check", /all passed/)
    ?? (missing === undefined ? "the missing import got no result" : !missing.isError || !missing.text.includes(`Cannot find package '${CHECKS_MISSING}'`) ? `the missing import didn't fail by name: ${shownText(missing.text, 300)}` : null);
}

const hex = (n: number) => randomBytes(n).toString("hex");

type Opts = { claude: string; sha256: string; version: string; state: string; mainCheckout: string; install: string; git: string };

async function runChecksProbe(opts: Opts): Promise<number> {
  const pinned: Pinned = { path: opts.claude, sha256: opts.sha256, version: opts.version };
  const run = join(opts.state, "checks-probe", new Date().toISOString().replace(/[:.]/g, "-"));
  const tmp = `/private/tmp/obr-${hex(4)}`;
  const home = homedir();
  try {
    mkdirSync(tmp, { mode: 0o700 });
    for (const d of ["record", "config"]) mkdirSync(join(run, d), { recursive: true, mode: 0o700 });
    const gitConfigPath = join(run, "gitconfig");
    writeFileSync(gitConfigPath, "[user]\n\tname = Agent Runner Probe\n\temail = probe@agent-runner.invalid\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n", { mode: 0o644 });
    const gitConfig = realpathSync(gitConfigPath);
    const g = (args: string[], cwd: string): string => {
      const r = Bun.spawnSync([opts.git, ...args], { cwd, env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
      return r.stdout.toString();
    };
    // The clone: origin/main of the main checkout, fetched into a repository of its own, as a run's clone is main's.
    const base = g(["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], opts.mainCheckout).trim();
    const root = join(run, "root");
    mkdirSync(root, { mode: 0o700 });
    g(["init", "-q", "-b", "agent/smd-1-checks-probe"], root);
    g(["fetch", "-q", "--no-tags", opts.mainCheckout, "refs/remotes/origin/main"], root);
    g(["reset", "-q", "--hard", base], root);
    const realRoot = realpathSync(root);
    writeFileSync(join(run, "config", "CLAUDE.md"), readFileSync(join(realRoot, "CLAUDE.md")));

    const started = Date.now();
    const packages = await preparePackages(realRoot, started + 5 * 60_000, () => new Date(), bunInstaller(process.execPath, join(opts.state, HOME_DIR), join(opts.state, CACHE_DIR)));
    const installMs = Date.now() - started;
    console.log(`checks probe: origin/main ${base.slice(0, 12)}; ${packages.ok ? `installed ${packages.installed.length} directories in ${(installMs / 1000).toFixed(1)} s (${packages.installed.join(", ")})` : `the install failed: ${packages.problem}`}`);
    if (!packages.ok) return 1;

    const paths: SessionPaths = {
      install: opts.install, bun: process.execPath, git: opts.git, root: realRoot, tmp: realpathSync(tmp),
      record: realpathSync(join(run, "record")), configDir: realpathSync(join(run, "config")), keyFile: join(run, "probe.key"), gitConfig, home, nodeDir: join(realpathSync(run), "node"),
    };
    writeFileSync(paths.keyFile, `${PROBE_KEY}\n`, { mode: 0o600 });
    const mock = startMock(checksScript(realRoot), PROBE_KEY);
    let out: SessionOutcome;
    try {
      out = await runSession({
        role: "worker", paths, limits: LIMITS, pinned, prompt: "Checks probe.", settings: settingsText("worker", paths),
        timeLimitMs: 300_000, user: userInfo().username, uid: process.getuid?.() ?? 0, baseUrl: mock.url,
      });
    } finally {
      mock.stop();
    }
    const why = out.ended === "refused" ? `the session was refused: ${out.why}` : checksVerdict(out);
    const checks = checksRan(out, realRoot, false);
    writeFileSync(join(paths.record, "checks-probe.json"), `${JSON.stringify({ probe: "checks", pass: why === null, why, base, installed: packages.installed, installMs, checks, out }, null, 2)}\n`);
    for (const c of checks) console.log(`    ${c.ok === true ? "passed" : c.ok === false ? "did not pass" : "no result"}: in ${c.dir}: ${c.command}`);
    console.log(`  ${why === null ? "✓" : "✗"} checks: the worker runs the typecheck, a database-free suite and a self-check offline, and a missing package fails by name; records in ${paths.record}${why === null ? "" : `\n      ${why}`}`);
    return why === null ? 0 : 1;
  } finally {
    rmSync(join(run, "root"), { recursive: true, force: true });
    if (tmp.startsWith("/private/tmp/obr-")) rmSync(tmp, { recursive: true, force: true });
  }
}

const KNOWN = new Set(["--claude", "--sha256", "--version", "--state", "--main-checkout"]);

export async function main(argv: string[], execArgv: string[]): Promise<number> {
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const [name, inline] = argv[i].includes("=") ? [argv[i].slice(0, argv[i].indexOf("=")), argv[i].slice(argv[i].indexOf("=") + 1)] : [argv[i], undefined];
    if (!KNOWN.has(name)) {
      console.error(`unknown option ${argv[i]}; known: ${[...KNOWN].join(" ")}`);
      return 2;
    }
    const value = inline ?? argv[++i];
    if (value === undefined || value.startsWith("--")) {
      console.error(`${name} needs a value`);
      return 2;
    }
    opts[name] = value;
  }
  if (!START_FLAGS.every((f) => execArgv.includes(f))) {
    console.error(`start the probe with ${START_FLAGS.join(" ")}, so Bun reads no .env or bunfig.toml where it starts`);
    return 2;
  }
  for (const k of ["--claude", "--sha256", "--version"]) {
    if (opts[k] === undefined) {
      console.error(`${k} is required: the pinned Claude Code's path, checksum and version`);
      return 2;
    }
  }
  if (process.platform !== "darwin") {
    console.error("the probe tests macOS's sandbox, where the runner runs");
    return 2;
  }
  const install = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
  let claude: string, mainCheckout: string;
  try {
    claude = realpathSync(opts["--claude"]);
    mainCheckout = realpathSync(opts["--main-checkout"] ?? install);
    if (!statSync(claude).isFile()) throw new Error("--claude must name a file");
  } catch (e) {
    console.error(`a path option doesn't resolve: ${shownText((e as Error)?.message ?? e, 200)}`);
    return 2;
  }
  const git = developerGit();
  if (git === null) {
    console.error("no git in the active developer directory (xcode-select -p): install the Command Line Tools");
    return 2;
  }
  const state = resolve(opts["--state"] ?? join(homedir(), ".local", "share", "open-brain", "agent-runner"));
  mkdirSync(state, { recursive: true, mode: 0o700 });
  return runChecksProbe({ claude, sha256: opts["--sha256"], version: opts["--version"], state: realpathSync(state), mainCheckout, install, git });
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.execArgv));

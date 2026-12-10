#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * suites.ts — the suites the runner runs itself, after the gate, in containers with no network (SMD-4998;
 * docs/agent-runner.md, "A run, step by step" step 7). The worker's sandbox denies loopback, and Claude Code's one switch
 * for it opens every port on the host (measured, SMD-4973), so a suite that starts a stub server on 127.0.0.1 can't run
 * there. In a container with no network, loopback is the container's own: the suite's stubs work, and nothing on the
 * host is reachable.
 *
 *   - SUITES lists them: each suite CI runs that starts a server of its own and needs no database server, with the
 *     paths whose change selects it and the directories it needs installed. run-check.ts holds the list to the
 *     workflow (each one a step CI runs, in that directory) and to the file (it starts a server).
 *   - suitesFor picks the ones a branch's changes select.
 *   - runSuites checks the branch out at the base, installs the directories the suites need there in a container (the
 *     network on, lifecycle scripts off: Linux's own packages, since the host's are macOS's), so the install reads no
 *     file of the branch's (a `.npmrc` or `.env` of its own would set the registry), then switches the checkout to the
 *     gated commit, its untracked `node_modules` kept, and runs the suites in containers with no network, CONCURRENCY at
 *     a time, within the step's deadline, each its exit, time and output's tail.
 *   - podmanRunner is the real container runner; `--probe` checks from inside such a container that the host's loopback
 *     and the internet are out of reach.
 *
 * The results go into the PR body, in the runner's words; a suite that fails doesn't stop the publish: CI is the gate.
 * Pure over an injected git and container runner, so it runs on fixtures.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GitRun } from "./gate.ts";
import { PIPE_GRACE_MS, readTail } from "./packages.ts";
import { oneLine } from "./text.ts";

/** The image the containers run: the repository's own Bun pin (deploy/compose.yaml), by digest. */
export const SUITE_IMAGE = "docker.io/oven/bun:1.4.3-alpine@sha256:629e17411f1f129dbec3af78d5af9c9f2a937435c80349437206c6b0b7422373";
/** The step's time, from the gate's pass: the checkout, the install and every suite (docs, "Limits"). */
export const SUITES_MS = 5 * 60_000;
/** How many suite containers run at once. */
export const CONCURRENCY = 3;
/** The most of a suite's output kept, from its end. */
export const TAIL_CHARS = 2000;
/** Where the containers' Linux package cache is kept, under the state directory. */
export const LINUX_CACHE_DIR = "bun-cache-linux";

/**
 * A suite the runner runs: its file and working directory (as CI runs it), the path prefixes whose change selects it,
 * and the directories it needs installed.
 */
export type Suite = { file: string; dir: string; watch: string[]; needs: string[] };

/** What every suite imports: the shared test helpers. */
const TEST_SUPPORT = "db/test-support.ts";

/**
 * The suites: each CI runs (brain-checks.yml, `bun <file>` in `dir`), each starts a stub server of its own on
 * 127.0.0.1, and none needs a database server. Measured passing in a container with no network on main at 5f993955
 * (SMD-4998). Each watches its own directory and every file or directory its file imports (run-check.ts holds that):
 * the REST core's clients watch server-portable, and test-auth, which starts every server that imports the shared
 * auth, watches recipes. test-broker's own directory is one the gate refuses a change to, so the broker's slots select
 * it.
 */
export const SUITES: Suite[] = [
  { file: "test-thoughts.ts", dir: "server-portable", watch: ["server-portable/", TEST_SUPPORT, "db/config.mjs", "db/worker-bootstrap.ts"], needs: ["server-portable"] },
  { file: "test-rest.ts", dir: "server-portable", watch: ["server-portable/", TEST_SUPPORT, "deploy/auth/layout.ts"], needs: ["server-portable"] },
  { file: "test-server.ts", dir: "server-portable", watch: ["server-portable/", TEST_SUPPORT, "db/config.mjs", "db/version.mjs", "deploy/auth/layout.ts"], needs: ["server-portable"] },
  { file: "test-client.ts", dir: "rest-client", watch: ["rest-client/", "server-portable/", TEST_SUPPORT], needs: ["rest-client", "server-portable"] },
  { file: "test-mcp.ts", dir: "mcp-server", watch: ["mcp-server/", "server-portable/", "rest-client/", TEST_SUPPORT, "deploy/auth/layout.ts"], needs: ["mcp-server", "server-portable"] },
  { file: "test-jev.ts", dir: "jev", watch: ["jev/", "server-portable/jev.ts", "server-portable/jev-contract.ts", "server-portable/embed.ts", TEST_SUPPORT], needs: ["jev"] },
  { file: "test-auth.ts", dir: "integrations", watch: ["integrations/", "server-portable/", "recipes/", TEST_SUPPORT], needs: ["integrations", "server-portable"] },
  { file: "recipes/_shared/test-gmail.mjs", dir: ".", watch: ["recipes/_shared/", "recipes/gmail-smart-pull/", "recipes/email-history-import/", TEST_SUPPORT], needs: [] },
  { file: "deploy/federated/test-broker.ts", dir: ".", watch: ["deploy/federated/", "server-portable/slots.ts"], needs: [] },
];

/** A suite's path from the repository's root, as the PR body names it. */
export const suitePath = (s: Suite): string => (s.dir === "." ? s.file : `${s.dir}/${s.file}`);

/** The suites a branch's changed paths select, in SUITES' order: a path under a watched directory, or a watched file itself. */
export function suitesFor(changed: string[], suites: Suite[] = SUITES): Suite[] {
  return suites.filter((s) => s.watch.some((w) => changed.some((p) => p.startsWith(w))));
}

/** The directories the suites need installed, each once, in order. */
export const installsFor = (suites: Suite[]): string[] => [...new Set(suites.flatMap((s) => s.needs))];

/** One container's ending: its exit code (null when it didn't run to an exit), whether its time ran out, and its output's tail. */
export type ContainerOutcome = { code: number | null; timedOut: boolean; output: string };
/** Runs one container with these `podman run` arguments, stopping it after `timeoutMs`. A test stands in for it. */
export type ContainerRun = (args: string[], timeoutMs: number) => Promise<ContainerOutcome>;

/**
 * The hardening every container takes: no capability, no new privileges, bounded processes and memory, removed at its
 * end; and an init as PID 1 (`--init`), so neither `timeout` nor the suite is PID 1: as PID 1, busybox's `timeout` ended
 * its command and the container still exited 0 (measured), and a PID 1 ignores a signal it has no handler for.
 */
export const HARDENING = ["--rm", "--init", "--cap-drop=ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", "2g"] as const;

/**
 * The install's container: the checkout and the Linux cache mounted, the network on (podman's default), and in each
 * directory `bun install --frozen-lockfile --ignore-scripts`, so it only writes files. Stops at the first failure.
 */
export function installArgs(name: string, checkout: string, cacheDir: string, dirs: string[]): string[] {
  const script = dirs.map((d) => `cd /w/${d} && bun install --frozen-lockfile --ignore-scripts --no-progress`).join(" && ");
  return [...HARDENING, "--name", name, "-v", `${checkout}:/w`, "-v", `${cacheDir}:/cache`, "-e", "BUN_INSTALL_CACHE_DIR=/cache", SUITE_IMAGE, "sh", "-c", script];
}

/**
 * A suite's container: no network at all (`--network none`, loopback its own), the checkout mounted, the suite run in
 * its directory under `timeout`, which sends SIGTERM at its limit and SIGKILL 5 s after (`-k 5`), so a container left
 * by a runner that died ends at its own limit, a suite that traps SIGTERM included.
 */
export function suiteArgs(name: string, checkout: string, suite: Suite, limitS: number): string[] {
  const workdir = suite.dir === "." ? "/w" : `/w/${suite.dir}`;
  return [...HARDENING, "--network", "none", "--name", name, "-v", `${checkout}:/w`, "-w", workdir, SUITE_IMAGE, "timeout", "-k", "5", String(Math.max(1, Math.floor(limitS))), "bun", suite.file];
}

/** How one suite went: its path, passed (exit 0), not (another exit), or null (no exit: its time ran out, or it didn't start); its time; its output's tail. */
export type SuiteResult = { suite: string; ok: boolean | null; ms: number; tail: string };
/** The step's outcome: the suites it ran; or none selected; or why it didn't run. */
export type SuitesOutcome = { kind: "ran"; results: SuiteResult[] } | { kind: "none" } | { kind: "not-run"; why: string };

/** What runSuites takes: the checkout to make and the commit and branch to make it from, the suites, the directories to install, the cache, the deadline, and the seams. */
export type SuitesInput = {
  checkout: string;
  bareRepo: string;
  branch: string;
  /** The base the branch builds on: the install runs on its files, so nothing of the branch's is read while the network is on. */
  base: string;
  head: string;
  suites: Suite[];
  installs: string[];
  cacheDir: string;
  /** The step's deadline, ms since the epoch, by `now`. */
  deadline: number;
  now: () => Date;
  git: GitRun;
  container: ContainerRun;
  /** A prefix for the containers' names, unique to the run. */
  name: string;
};

/** The last lines of a container's output, plain and capped, for the PR body. */
const tailOf = (output: string): string => output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").filter((l) => l.trim() !== "").slice(-12).join("\n").slice(-TAIL_CHARS);

/**
 * Checks the branch out (alone, from the bare repository) at the base, installs `installs` there in a container, then
 * switches the checkout to `head`, its untracked `node_modules` kept, and runs each suite in a container with no
 * network, CONCURRENCY at a time, while the deadline allows: a suite whose turn comes after it is said not to have run.
 * A checkout, install or switch that fails is `not-run`, with why.
 */
export async function runSuites(input: SuitesInput): Promise<SuitesOutcome> {
  const { checkout, bareRepo, branch, base, head, git, container, now, deadline } = input;
  if (input.suites.length === 0) return { kind: "none" };
  const clone = git(["clone", "--no-local", "--single-branch", "--branch", branch, "--no-tags", "--quiet", bareRepo, checkout]);
  if (clone.code !== 0) return { kind: "not-run", why: `the checkout failed: ${oneLine(clone.stderr, 160)}` };
  const atBase = git(["-C", checkout, "switch", "--quiet", "--detach", base]);
  if (atBase.code !== 0) return { kind: "not-run", why: `the checkout couldn't be put at the base ${base}: ${oneLine(atBase.stderr, 160)}` };
  if (input.installs.length > 0) {
    mkdirSync(input.cacheDir, { recursive: true, mode: 0o700 });
    const left = deadline - now().getTime();
    if (left <= 0) return { kind: "not-run", why: "the step's time ran out before the install" };
    let out: ContainerOutcome;
    try { out = await container(installArgs(`${input.name}-install`, checkout, input.cacheDir, input.installs), left); } catch (e) { out = { code: null, timedOut: false, output: String((e as Error)?.message ?? e) }; }
    if (out.code !== 0) return { kind: "not-run", why: `the install in a container ${out.timedOut ? "ran out of the step's time" : out.code === null ? "didn't run to an exit" : `exited ${out.code}`}: ${oneLine(tailOf(out.output), 200) || "it printed nothing"}` };
  }
  const sw = git(["-C", checkout, "switch", "--quiet", "--detach", head]);
  if (sw.code !== 0) return { kind: "not-run", why: `the checkout couldn't be put at ${head}: ${oneLine(sw.stderr, 160)}` };
  const results: SuiteResult[] = new Array(input.suites.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < input.suites.length) {
      const i = next++;
      const suite = input.suites[i];
      const left = deadline - now().getTime();
      if (left <= 1000) { results[i] = { suite: suitePath(suite), ok: null, ms: 0, tail: "not run: the step's time ran out first" }; continue; }
      const started = now().getTime();
      let out: ContainerOutcome;
      try { out = await container(suiteArgs(`${input.name}-${i}`, checkout, suite, left / 1000), left + 5000); } catch (e) { out = { code: null, timedOut: false, output: String((e as Error)?.message ?? e) }; }
      // busybox `timeout` ends the suite with 143 at its limit; the host's own limit is a backstop.
      const timedOut = out.timedOut || out.code === 143;
      results[i] = { suite: suitePath(suite), ok: timedOut || out.code === null ? null : out.code === 0, ms: now().getTime() - started, tail: timedOut ? `${tailOf(out.output)}\n(stopped at the step's time limit)`.trim() : tailOf(out.output) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, input.suites.length) }, lane));
  return { kind: "ran", results };
}

/** Where podman is looked for, in order: the installer's, Homebrew's, then /usr/local. */
export const PODMAN_PATHS = ["/opt/podman/bin/podman", "/opt/homebrew/bin/podman", "/usr/local/bin/podman"] as const;
/** The first podman binary there is, or null. */
export const findPodman = (paths: readonly string[] = PODMAN_PATHS): string | null => paths.find((p) => existsSync(p)) ?? null;

/** The most of a container's output kept while it runs. */
const OUTPUT_KEEP = 16_000;

/**
 * The real container runner: `podman run` with the arguments, its environment the runner's making (podman's and the
 * system's directories on the PATH, the home, for podman's machine connection), stopped at the time limit with
 * `podman rm -f` of the container's name (itself bounded, so a wedged machine can't hold the run) and the CLI killed.
 * The output is read as a rolling tail of OUTPUT_KEEP characters (packages.ts `readTail`), so a suite that logs
 * without end can't fill the runner's memory, and read for at most PIPE_GRACE_MS once the CLI has exited.
 */
export function podmanRunner(podman: string, home: string): ContainerRun {
  const env = { PATH: `${dirname(podman)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home };
  return async (args, timeoutMs) => {
    const name = args[args.indexOf("--name") + 1];
    const child = Bun.spawn([podman, "run", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { Bun.spawnSync([podman, "rm", "-f", "-t", "0", name], { env, stdout: "ignore", stderr: "ignore", timeout: RM_TIMEOUT_MS }); } catch { /* gone */ }
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    }, Math.max(1, Math.floor(timeoutMs)));
    const tail = { text: "" };
    let release: () => void = () => {};
    const stop = new Promise<void>((resolve) => { release = resolve; });
    const reading = Promise.all([readTail(child.stdout, tail, stop, OUTPUT_KEEP), readTail(child.stderr, tail, stop, OUTPUT_KEEP)]);
    try {
      const code = await child.exited;
      clearTimeout(timer);
      const grace = setTimeout(release, PIPE_GRACE_MS);
      await reading;
      clearTimeout(grace);
      return { code: child.signalCode ? null : code, timedOut, output: tail.text };
    } finally {
      clearTimeout(timer);
      release();
    }
  };
}

/** How long `podman rm -f` of a container past its limit may take before the runner goes on without it. */
export const RM_TIMEOUT_MS = 30_000;

/** Whether podman answers: its machine up (on macOS) and its engine reachable. The reason it doesn't, or null. */
export function podmanProblem(podman: string, home: string): string | null {
  const r = Bun.spawnSync([podman, "info", "--format", "{{.Host.Arch}}"], { env: { PATH: `${dirname(podman)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home }, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  return r.exitCode === 0 ? null : `podman doesn't answer (${oneLine(r.stderr.toString(), 160) || `exit ${r.exitCode}`}): is its machine up?`;
}

/** The probe's script, run in a suite's container: its own server answers on its loopback; the host's listener and the internet don't. */
export const PROBE_SCRIPT = (hostPort: number): string => [
  "const out = [];",
  "try { const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('own') }); out.push('own-server ' + (await (await fetch(`http://127.0.0.1:${s.port}/`)).text())); s.stop(true); } catch (e) { out.push('own-server FAILED ' + String(e).slice(0, 80)); }",
  `for (const host of ['host.containers.internal', 'host.docker.internal', '127.0.0.1']) { try { const r = await fetch('http://' + host + ':${hostPort}/', { signal: AbortSignal.timeout(4000) }); out.push('host ' + host + ' REACHED ' + (await r.text())); } catch (e) { out.push('host ' + host + ' unreachable'); } }`,
  "try { const r = await fetch('https://example.com/', { signal: AbortSignal.timeout(4000) }); out.push('internet REACHED ' + r.status); } catch (e) { out.push('internet unreachable'); }",
  "console.log(out.join('\\n'));",
].join("\n");

/** Whether the probe's output shows the container's isolation: its own server answered, and nothing outside it did. The reason it doesn't, or null. */
export function probeVerdict(output: string): string | null {
  if (!/^own-server own$/m.test(output)) return `the container's own server didn't answer on its loopback: ${oneLine(output, 200)}`;
  if (/REACHED/.test(output)) return `something outside the container answered: ${oneLine(output, 200)}`;
  if (!/internet unreachable/.test(output) || (output.match(/^host .* unreachable$/gm) ?? []).length !== 3) return `the probe's output is incomplete: ${oneLine(output, 200)}`;
  return null;
}

/** `--probe`: a listener on the host's 127.0.0.1, and a suite's container trying it and the internet. Exit 0 when the container reaches neither. */
async function probe(): Promise<number> {
  const podman = findPodman();
  if (podman === null) { console.error(`no podman at ${PODMAN_PATHS.join(", ")}`); return 2; }
  const home = process.env.HOME ?? "";
  const problem = podmanProblem(podman, home);
  if (problem) { console.error(problem); return 2; }
  const host = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("host-listener") });
  const dir = join(process.env.TMPDIR ?? "/tmp", `obr-suites-probe-${process.pid}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    await Bun.write(join(dir, "probe.ts"), PROBE_SCRIPT(host.port ?? 0));
    const out = await podmanRunner(podman, home)(suiteArgs(`obr-suites-probe-${process.pid}`, dir, { file: "probe.ts", dir: ".", watch: [], needs: [] }, 60), 90_000);
    const why = probeVerdict(out.output);
    console.log(out.output.trim());
    console.log(why === null ? "✓ the container's own loopback answers; the host's 127.0.0.1 and the internet don't" : `✗ ${why}`);
    return why === null ? 0 : 1;
  } finally {
    host.stop(true);
    Bun.spawnSync(["/bin/rm", "-rf", dir]);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--probe") process.exit(await probe());
  console.error("usage: bun --no-env-file --config=/dev/null scripts/agent-runner/suites.ts --probe");
  process.exit(2);
}

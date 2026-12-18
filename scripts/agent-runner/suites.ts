#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install
/**
 * suites.ts — the suites the runner runs itself, after the gate, in containers with no network (SMD-4998;
 * docs/agent-runner.md, "A run, step by step" step 7). The worker's sandbox denies loopback, and Claude Code's one switch
 * for it opens every port on the host (measured, SMD-4973), so a suite that starts a stub server on 127.0.0.1 can't run
 * there. In a container with no network, loopback is the container's own: the suite's stubs work, and nothing on the
 * host is reachable.
 *
 *   - SUITES lists them: each suite CI runs that starts a server of its own and needs no database server, with the
 *     directories it needs installed. run-check.ts holds the list to the workflow (each one a step CI runs, in that
 *     directory), to the file (it starts a server) and to its imports (each directory they need installed). Every one
 *     runs on every branch that passes the gate: what a suite reads or starts at run time can't be read from its text
 *     reliably (review passes 2 to 5), and all nine take 131 to 192 seconds with a warm install (measured).
 *   - runSuites checks the branch out at the base, installs every directory a listed suite needs there in a container
 *     (the network on, lifecycle scripts off: Linux's own packages, since the host's are macOS's), so the install reads no
 *     file of the branch's (a `.npmrc` or `.env` of its own would set the registry), then clones the gated commit afresh,
 *     moves only each installed `node_modules` into it, and runs the suites there in containers with no network,
 *     CONCURRENCY at a time, within the step's deadline, each its exit, time and output's tail.
 *   - podmanRunner is the real container runner; `--probe` checks from inside such a container that the host's loopback
 *     and the internet are out of reach.
 *
 * The results go into the PR body, in the runner's words; a suite that fails doesn't stop the publish: CI is the gate.
 * Pure over an injected git and container runner, so it runs on fixtures.
 */

import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GitRun } from "./gate.ts";
import { START_FLAGS, startFlagsProblem } from "./guard.ts";
import { PIPE_GRACE_MS, dirProblem, readTail, walkProblem } from "./packages.ts";
import { maskTokens, oneLine, scrubNames, scrubPaths } from "./text.ts";

/** The image the containers run: the repository's own Bun pin (deploy/compose.yaml), by digest. */
export const SUITE_IMAGE = "docker.io/oven/bun:1.4.3-alpine@sha256:629e17411f1f129dbec3af78d5af9c9f2a937435c80349437206c6b0b7422373";
/** The step's time, from the gate's pass: the checkout, the install and every suite (docs, "Limits"). */
export const SUITES_MS = 5 * 60_000;
/** How many suite containers run at once. */
export const CONCURRENCY = 3;
/** The most of a suite's output kept, from its end. */
export const TAIL_CHARS = 2000;
/**
 * How long before the step's deadline a container's own `timeout` ends its command: SIGTERM then, SIGKILL 5 s after,
 * so the container is done before the runner's own limit (the deadline) is reached, and that limit, with its
 * `podman rm`, is a backstop for a podman that doesn't answer.
 */
export const STOP_MARGIN_MS = 8000;
/** Where the containers' Linux package cache is kept, under the state directory. */
export const LINUX_CACHE_DIR = "bun-cache-linux";

/**
 * A suite the runner runs: its file and working directory (as CI runs it), the directories it needs installed, the
 * entry files it starts at run time by a working directory and a name, which no scan of its text finds (run-check.ts
 * follows their imports as its own), and about how long it takes, in seconds: the longest each took in the end-to-end
 * runs with three lanes going (passes 2 to 8), not alone, which is up to a third quicker. The longest start first, and
 * a suite starts only with that and 5 s left past the stop margin (floorMs, STOP_MARGIN_MS).
 */
export type Suite = { file: string; dir: string; needs: string[]; starts?: string[]; expectS: number };

/**
 * The suites: each CI runs (brain-checks.yml, `bun <file>` in `dir`), each starts a stub server of its own on
 * 127.0.0.1, and none needs a database server. Measured passing in a container with no network on main at 5f993955
 * (SMD-4998), each alone with its own installs. Each needs every directory whose files it reaches import a package
 * (run-check.ts holds that over the imports Bun's own scanner reads, from its file, its `starts`, and the code files it
 * names): test-server starts the MCP server, which imports the REST client; test-auth's auditor server imports it too;
 * test-mcp serves the authorization server's admin listener, whose `target.ts` imports `parseurl` (deploy/auth, since
 * SMD-4493's PR 4b-3).
 */
export const SUITES: Suite[] = [
  { file: "test-thoughts.ts", dir: "server-portable", needs: ["server-portable"], expectS: 23 },
  { file: "test-rest.ts", dir: "server-portable", needs: ["server-portable"], expectS: 24 },
  { file: "test-server.ts", dir: "server-portable", needs: ["server-portable", "mcp-server", "rest-client"], starts: ["server-portable/api.ts", "mcp-server/index.ts"], expectS: 86 },
  { file: "test-client.ts", dir: "rest-client", needs: ["rest-client", "server-portable"], expectS: 4 },
  { file: "test-mcp.ts", dir: "mcp-server", needs: ["mcp-server", "rest-client", "server-portable", "deploy/auth"], expectS: 80 },
  { file: "test-jev.ts", dir: "jev", needs: ["jev"], expectS: 2 },
  { file: "test-auth.ts", dir: "integrations", needs: ["integrations", "rest-client", "server-portable"], expectS: 4 },
  { file: "recipes/_shared/test-gmail.mjs", dir: ".", needs: [], expectS: 2 },
  { file: "deploy/federated/test-broker.ts", dir: ".", needs: [], expectS: 81 },
];

/**
 * A suite's floor: the time it needs left past the stop margin to be started, its measured length and 5 s for
 * podman's start-up. Below it, it is said not to have run rather than started only to be stopped, so a long suite late
 * in the step leaves its lane to the short ones, which still run.
 */
export const floorMs = (s: Suite): number => s.expectS * 1000 + 5000;

/** A suite's path from the repository's root, as the PR body names it. */
export const suitePath = (s: Suite): string => (s.dir === "." ? s.file : `${s.dir}/${s.file}`);

/**
 * The directories to install: every directory the suites need, each once, in SUITES' order; one suite's need another
 * shares is installed once. The warm install of all five took 22 seconds, a cold one 63; of all six, with deploy/auth,
 * 33 warm and 34 cold (measured).
 */
export const installsFor = (suites: Suite[]): string[] => [...new Set(suites.flatMap((s) => s.needs))];

/** One container's ending: its exit code (null when it didn't run to an exit), whether its time ran out, and its output's tail. */
export type ContainerOutcome = { code: number | null; timedOut: boolean; output: string };
/** Runs one container with these `podman run` arguments, stopping it after `timeoutMs`. A test stands in for it. */
export type ContainerRun = (args: string[], timeoutMs: number) => Promise<ContainerOutcome>;

/**
 * The hardening every container takes: no capability, no new privileges, bounded processes, memory and CPU, removed at
 * its end; and an init as PID 1 (`--init`), so neither `timeout` nor the suite is PID 1: as PID 1, busybox's `timeout`
 * ended its command and the container still exited 0 (measured), and a PID 1 ignores a signal it has no handler for.
 * The podman machine is the brains' too: three lanes hold at most 4.5 GB and 6 CPUs of its 15.5 GB and 8 (the most a
 * suite peaked at was 520 MB, measured), and no swap beyond the memory bound, whatever the machine has.
 */
export const HARDENING = ["--rm", "--init", "--cap-drop=ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", "1536m", "--memory-swap", "1536m", "--cpus", "2"] as const;

/**
 * What a suite's container adds: a read-only root (suiteArgs mounts its checkout read-only too), its writes only to
 * memory (a 512 MB /tmp, and the /run, /var/tmp and /dev/shm podman's `--read-only` mounts in memory too, all counted
 * in its memory bound), so a suite can fill neither the machine's disk nor the Mac's. All nine pass so (measured).
 */
export const SUITE_ONLY = ["--read-only", "--tmpfs", "/tmp:rw,size=512m,mode=1777"] as const;

/**
 * The install's container: the checkout and the Linux cache mounted, the network on (podman's default), and in each
 * directory `bun install --frozen-lockfile --ignore-scripts`, so it only writes files, under `timeout` as a suite is.
 * Stops at the first failure, saying last which directory failed (FAILED_IN), so the reason names it however much the
 * install printed before.
 */
export function installArgs(name: string, checkout: string, cacheDir: string, dirs: string[], limitS: number): string[] {
  // One stream (`exec 2>&1`), so bun's error and the line naming the directory arrive in the order the script wrote them.
  const script = `exec 2>&1; ${dirs.map((d) => `{ cd /w/${d} && bun install --frozen-lockfile --ignore-scripts --no-progress; } || { rc=$?; echo; echo "${FAILED_IN}${d} (exit $rc)"; exit $rc; }`).join(" && ")}`;
  // The checkout's .git is hidden under an empty read-only tmpfs: with the network on, nothing the install runs can plant
  // a filter driver, a hook or a worktree for a git command of the host's to act on (measured: the write is
  // refused, the host's .git untouched). `notmpcopyup`, or podman copies the .git's 200 MB into it and the start fails.
  // Its root read-only and its /tmp a bounded tmpfs, as a suite's: nothing it runs writes the podman machine's disk,
  // which the brains' Postgres shares; it writes only the checkout and the cache, both on the Mac's disk (measured: bun
  // installs so).
  return [...HARDENING, "--read-only", "--tmpfs", "/tmp:rw,size=512m,mode=1777", "--name", name, "-v", `${checkout}:/w`, "--tmpfs", "/w/.git:ro,size=4k,notmpcopyup", "-v", `${cacheDir}:/cache`, "-e", "BUN_INSTALL_CACHE_DIR=/cache", SUITE_IMAGE, "timeout", "-k", "5", String(Math.max(1, Math.floor(limitS))), "sh", "-c", script];
}

/** The line an install's script prints last when a directory's install fails: this, the directory, its exit. */
export const FAILED_IN = "== the install failed in ";

/**
 * A suite's container: no network at all (`--network none`, loopback its own), SUITE_ONLY, the checkout mounted
 * read-only, the suite run in its directory under `timeout`, which sends SIGTERM at its limit and SIGKILL 5 s after
 * (`-k 5`), so a container left by a runner that died ends at its own limit, a suite that traps SIGTERM included.
 */
export function suiteArgs(name: string, checkout: string, suite: Suite, limitS: number): string[] {
  const workdir = suite.dir === "." ? "/w" : `/w/${suite.dir}`;
  return [...HARDENING, ...SUITE_ONLY, "--network", "none", "--name", name, "-v", `${checkout}:/w:ro`, "-w", workdir, SUITE_IMAGE, "timeout", "-k", "5", String(Math.max(1, Math.floor(limitS))), "bun", suite.file];
}

/**
 * How one suite went: its path; passed (exit 0), not (another exit), or null (no exit: its time ran out, or it didn't
 * start); its time; the runner's own note on an ending that isn't an exit (fixed text), or null; and its output's tail,
 * as the container (or podman) printed it.
 */
export type SuiteResult = { suite: string; ok: boolean | null; ms: number; note: string | null; tail: string };
/** The step's outcome: the suites it ran (each said not to have run where it couldn't); or why the step didn't run. */
export type SuitesOutcome = { kind: "ran"; results: SuiteResult[] } | { kind: "not-run"; why: string };

/** What runSuites takes: the two checkouts to make and the commits and branch to make them from, the suites, the directories to install, the cache, the deadline, and the seams. */
export type SuitesInput = {
  /** The suites' checkout, a fresh clone at the gated commit. */
  checkout: string;
  /** The install's own checkout, at the base: only its directories' node_modules leave it. */
  installCheckout: string;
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
  /** The runner's home, shown as `~` where git's or podman's words name it. */
  home?: string;
  /** The run's directory, shown as `<run>` (SMD-5199 review pass 2): replaced before the home it is under, so a path in it shows as `<run>/…`, not `~/.local/…`. */
  runDir?: string;
  /** The runner's user name, shown as `<user>` where git's or podman's words or a container's output name it (SMD-5247 review pass 2): replaced in runSuites, before the cuts, so no cut leaves a piece of it. */
  hostUser?: string | null;
  /** This host's names (SMD-5270; text.ts hostNameSpellings), shown as `<host>` where hostUser is shown as `<user>`, and replaced before it. */
  hostNames?: string[];
};

/** Text cut to its last `n` code points (never half of a surrogate pair). */
const lastPoints = (t: string, n: number): string => {
  const points = Array.from(t);
  return points.length <= n ? t : points.slice(-n).join("");
};

/**
 * A container's output, plain: terminal escapes and other control characters stripped (one inside a path would hide
 * it from the scrub), a CRLF's CR too and a lone CR made a line end, tabs and newlines kept; then the host's paths
 * scrubbed and tokens masked, all before any cut.
 */
const plainOf = (output: string, scrub: (t: string) => string): string =>
  maskTokens(scrub(output.replace(/\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]?|\r(?=\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "").replace(/\r/g, "\n")));

/**
 * The last lines of a container's output, plain (plainOf) and capped, for the PR body: a line the cut splits dropped,
 * the cut by code points (the publish masks and scans again).
 */
const tailOf = (output: string, scrub: (t: string) => string): string => {
  const lines = plainOf(output, scrub).split("\n").filter((l) => l.trim() !== "").slice(-12).join("\n");
  if (Array.from(lines).length <= TAIL_CHARS) return lines;
  const cut = lastPoints(lines, TAIL_CHARS);
  const whole = cut.indexOf("\n");
  return whole === -1 ? cut : cut.slice(whole + 1);
};

/** The end of a text on one line, at most `max` code points, cut from its start. */
export function lastWords(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return Array.from(one).length > max ? `…${lastPoints(one, max - 1)}` : one;
}

/**
 * Why an install failed, for the PR body: the directory its script said it failed in (FAILED_IN, read from the whole
 * output), or null, and the end of what it printed, the script's own lines taken out wherever they landed. `scrub`
 * replaces the host's paths; the user name (`user`, SMD-5247) and the host's names (`hosts`, SMD-5270) are replaced in
 * the rest alone, after the script's own lines are read and taken out, and before the cut: the marker is the runner's
 * words and the directory it names the branch's, which a name that is one of their words (`install`, `auth`) would
 * garble (review pass 3).
 */
export function installFailure(output: string, scrub: (t: string) => string, user: string | null = null, hosts: readonly string[] = []): { dir: string | null; end: string } {
  const plain = plainOf(output, scrub);
  // FAILED_IN holds no character a pattern treats as special.
  const marker = new RegExp(String.raw`^${FAILED_IN}(\S+) \(exit (\d+)\)$`, "gm");
  const said = [...plain.matchAll(marker)].at(-1);
  const rest = scrubNames(plain.replace(marker, ""), user, hosts);
  const end = lastWords(rest.split("\n").filter((l) => l.trim() !== "").slice(-12).join("\n"), 240) || "it printed nothing";
  return { dir: said?.[1] ?? null, end };
}

/**
 * Whether a container's exit is its `timeout` ending it at its limit: once the limit has passed, whatever the exit.
 * busybox's `timeout` exits with its command's status, 143 for the SIGTERM, 137 for the SIGKILL 5 s on, and a suite
 * that traps SIGTERM may exit 0 then: none of those is a run to its end. A 137 or 143 sooner is the suite's own exit
 * (an out-of-memory kill among them): did not pass.
 */
export const atLimit = (code: number | null, ms: number, limitMs: number): boolean => code !== null && ms >= limitMs;

/** Podman's own exits (125: podman failed; 126: the command couldn't be run; 127: it wasn't found): no run of the suite. */
const PODMAN_EXITS = new Set([125, 126, 127]);

/**
 * Runs the suites on two checkouts of the branch, each alone from the bare repository: the install's, put at the base,
 * where the install runs in a container (the directories the base can install); and the suites', a fresh clone at the
 * gated commit, into which only each installed directory's `node_modules` is moved. Nothing else the install wrote,
 * with the network on, reaches the suites or a git command of the host's: no file it changed or planted (a
 * `.gitattributes`, a `.gitignore` hiding it, a `.env`, a directory made read-only). A branch that changes a path under
 * node_modules is refused first. The suites run in containers with no network, CONCURRENCY at a time, the longest
 * first, while the deadline leaves a suite its floor past the stop margin (floorMs): a suite whose turn comes after,
 * whose needs the base can't install, or whose file the gated commit lacks is said not to have run. A checkout,
 * install or move that fails is `not-run`, with why. The host's paths, its names and the user name in git's or
 * podman's words or a container's output are placeholders, put in before any cut; the runner's own words around them
 * are left as they are.
 */
export async function runSuites(input: SuitesInput): Promise<SuitesOutcome> {
  const paths = (t: string): string => scrubPaths(t, [[input.checkout, "<checkout>"], [input.installCheckout, "<install>"], [input.bareRepo, "<repository>"], [input.cacheDir, "<cache>"], [input.runDir ?? "", "<run>"], [input.home ?? "", "~"]]);
  const scrub = (t: string): string => scrubNames(paths(t), input.hostUser, input.hostNames);
  try {
    return await runSuitesRaw(input, scrub, paths);
  } catch (e) {
    return { kind: "not-run", why: `the step failed: ${oneLine(scrub(String((e as Error)?.message ?? e)), 200)}` };
  }
}

/** The step: `scrub` replaces the host's paths, its names and the user name in tools' words; `paths` replaces the paths alone, for the install's output, whose marker lines installFailure reads before the name pass. */
async function runSuitesRaw(input: SuitesInput, scrub: (t: string) => string, paths: (t: string) => string): Promise<SuitesOutcome> {
  const { checkout, installCheckout, bareRepo, branch, base, head, git, container, now, deadline } = input;
  const words = (t: string, n: number): string => oneLine(scrub(t), n);
  const cloneTo = (dest: string) => git(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "clone", "--no-local", "--single-branch", "--branch", branch, "--no-tags", "--quiet", bareRepo, dest]);
  const clone = cloneTo(installCheckout);
  if (clone.code !== 0) return { kind: "not-run", why: `the install's checkout failed: ${words(clone.stderr, 160)}` };
  // git counts ignored files as disposable: a branch that adds or changes a path under node_modules would replace what
  // the install put there, unseen. The gate doesn't refuse such a path, so the step does, before the install, in any
  // case or compatibility form (the checkout's file system may fold it: APFS folds `Node_Modules`, and `ſ` to `s`).
  // One the base tracks, as main's recipes/node_modules link, is the install's own view.
  const changed = git(["-C", installCheckout, "diff", "--name-only", "-z", "--no-renames", base, head]);
  if (changed.code !== 0) return { kind: "not-run", why: `the gated commit's changes couldn't be listed: ${words(changed.stderr, 160)}` };
  const vendored = changed.stdout.split("\0").find((p) => p.normalize("NFKC").toLowerCase().split("/").includes("node_modules"));
  if (vendored !== undefined) return { kind: "not-run", why: "the branch changes a path under node_modules, which would replace what the install put there" };
  const atBase = git(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", installCheckout, "switch", "--quiet", "--detach", base]);
  if (atBase.code !== 0) return { kind: "not-run", why: `the install's checkout couldn't be put at the base ${base}: ${words(atBase.stderr, 160)}` };
  // The runner's list can drift from the base it runs on (its install is pinned, the base is main's head): a directory
  // the base can't install, as the prepare install judges one (packages.ts dirProblem: a package.json and a bun.lock,
  // no link, no node_modules of its own), is not installed, and the suites that need it are said not to have run, with
  // why; the others run.
  const problems = new Map(input.installs.concat(input.suites.flatMap((s) => s.needs)).map((d) => [d, dirProblem(installCheckout, d)]));
  const installs = input.installs.filter((d) => problems.get(d) === null);
  const skipped = new Map<number, string>();
  input.suites.forEach((s, i) => {
    const why = s.needs.map((d) => problems.get(d)).filter((p): p is string => typeof p === "string");
    if (why.length > 0) skipped.set(i, `not run: the base can't install what it needs (${why.join("; ")})`);
  });
  if (installs.length > 0) {
    mkdirSync(input.cacheDir, { recursive: true, mode: 0o700 });
    const left = deadline - now().getTime();
    if (left <= STOP_MARGIN_MS + 1000) return { kind: "not-run", why: "the step's time ran out before the install" };
    const limitMs = Math.floor((left - STOP_MARGIN_MS) / 1000) * 1000;
    const started = now().getTime();
    let out: ContainerOutcome;
    try { out = await container(installArgs(`${input.name}-install`, installCheckout, input.cacheDir, installs, limitMs / 1000), left); } catch (e) { out = { code: null, timedOut: false, output: String((e as Error)?.message ?? e) }; }
    const failure = installFailure(out.output, paths, input.hostUser ?? null, input.hostNames);
    // Stopped by its time, the runner's own timer or the container's `timeout`: the script wrote no line of its own,
    // and one that looks like it is the packages' words.
    const stopped = out.timedOut || atLimit(out.code, now().getTime() - started, limitMs);
    const where = failure.dir === null || stopped || out.code === null ? ":" : ` in ${failure.dir}:`;
    if (out.code !== 0 || out.timedOut) return { kind: "not-run", why: `the install in a container ${stopped ? "ran out of the step's time" : out.code === null ? "didn't run to an exit" : `exited ${out.code}`}${where} ${failure.end}` };
  }
  // The suites' checkout: a fresh clone at the gated commit, which nothing the install did has touched.
  const fresh = cloneTo(checkout);
  if (fresh.code !== 0) return { kind: "not-run", why: `the checkout failed: ${words(fresh.stderr, 160)}` };
  const sw = git(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", checkout, "switch", "--quiet", "--detach", head]);
  if (sw.code !== 0) return { kind: "not-run", why: `the checkout couldn't be put at ${head}: ${words(sw.stderr, 160)}` };
  // Only each installed directory's node_modules crosses, and only as a directory (not a link the install made).
  for (const d of installs) {
    const from = join(installCheckout, d, "node_modules");
    // Every part of the path a real directory, no link anywhere on it: a link the install made at <d> would have the
    // move take a host directory named node_modules (the runner's own install is a fixed number of levels up), and the
    // cleanup then delete it. And its real path inside the install's checkout, so no other way round reaches out.
    const walked = walkProblem(installCheckout, `${d}/node_modules`, `${d}/node_modules`);
    if (walked !== null) return { kind: "not-run", why: `not moved: the install's ${walked}` };
    if (!lstatSync(from).isDirectory()) return { kind: "not-run", why: `not moved: the install's ${d}/node_modules isn't a directory` };
    if (realpathSync(from) !== join(realpathSync(installCheckout), d, "node_modules")) return { kind: "not-run", why: `not moved: the install's ${d}/node_modules resolves outside its checkout` };
    if (!existsSync(join(checkout, d)) || lstatSync(join(checkout, d)).isSymbolicLink()) return { kind: "not-run", why: `the gated commit has no directory ${d} to install into` };
    if (lstatSync(join(checkout, d, "node_modules"), { throwIfNoEntry: false }) !== undefined) return { kind: "not-run", why: `the gated commit already holds ${d}/node_modules` };
    try { renameSync(from, join(checkout, d, "node_modules")); } catch (e) { return { kind: "not-run", why: `${d}/node_modules couldn't be moved to the suites' checkout: ${words(String((e as Error)?.message ?? e), 160)}` }; }
  }
  // A suite whose file the gated commit doesn't have (the branch moved it, or the list drifted from main) is said not to
  // have run, not to have failed.
  input.suites.forEach((s, i) => {
    if (!skipped.has(i) && !existsSync(join(checkout, suitePath(s)))) skipped.set(i, "not run: the gated commit has no such file");
  });
  const results: SuiteResult[] = new Array(input.suites.length);
  for (const [i, note] of skipped) results[i] = { suite: suitePath(input.suites[i]), ok: null, ms: 0, note, tail: "" };
  // The longest first (expectS), so a slow install cuts the short ones; the results keep SUITES' order.
  const order = input.suites.map((_, i) => i).filter((i) => !skipped.has(i)).sort((a, b) => input.suites[b].expectS - input.suites[a].expectS);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < order.length) {
      const i = order[next++];
      const suite = input.suites[i];
      const left = deadline - now().getTime();
      if (left < STOP_MARGIN_MS + floorMs(suite)) { results[i] = { suite: suitePath(suite), ok: null, ms: 0, note: "not run: the step's time ran out first", tail: "" }; continue; }
      const limitMs = Math.floor((left - STOP_MARGIN_MS) / 1000) * 1000;
      const started = now().getTime();
      let out: ContainerOutcome;
      let threw = false;
      try { out = await container(suiteArgs(`${input.name}-${i}`, checkout, suite, limitMs / 1000), left); } catch (e) { threw = true; out = { code: null, timedOut: false, output: String((e as Error)?.message ?? e) }; }
      const ms = now().getTime() - started;
      const timedOut = out.timedOut || atLimit(out.code, ms, limitMs);
      // The exit stays in the note: a suite that failed just before its limit, podman's start-up counted, reads as stopped.
      const note = timedOut ? `stopped at the step's time limit${out.code !== null ? ` (exit ${out.code})` : ""}`
        : threw ? "the container didn't start"
        : out.code === null ? "no exit code"
        : PODMAN_EXITS.has(out.code) ? `podman couldn't run the suite (exit ${out.code})`
        : null;
      results[i] = { suite: suitePath(suite), ok: note !== null ? null : out.code === 0, ms, note, tail: tailOf(out.output, scrub) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, order.length) }, lane));
  return { kind: "ran", results };
}

/** Where podman is looked for, in order: the installer's, Homebrew's, then /usr/local. */
export const PODMAN_PATHS = ["/opt/podman/bin/podman", "/opt/homebrew/bin/podman", "/usr/local/bin/podman"] as const;
/** The first podman binary there is, or null. */
export const findPodman = (paths: readonly string[] = PODMAN_PATHS): string | null =>
  paths.find((p) => {
    try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; }
  }) ?? null;

/** The most of a container's output kept while it runs. */
const OUTPUT_KEEP = 16_000;

/**
 * The real container runner: `podman run` with the arguments, its environment the runner's making (podman's and the
 * system's directories on the PATH, the home, for podman's machine connection), stopped at the time limit with
 * `podman rm -f` of the container's name and the CLI killed. The rm runs beside the other lanes, not blocking them, and
 * is itself killed after `rmTimeoutMs`, so a wedged machine can't hold the run.
 * The output is read as a rolling tail of OUTPUT_KEEP characters (packages.ts `readTail`), so a suite that logs
 * without end can't fill the runner's memory, and read for at most PIPE_GRACE_MS once the CLI has exited.
 */
export function podmanRunner(podman: string, home: string, rmTimeoutMs: number = RM_TIMEOUT_MS): ContainerRun {
  const env = { PATH: `${dirname(podman)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home };
  return async (args, timeoutMs) => {
    const name = args[args.indexOf("--name") + 1];
    const child = Bun.spawn([podman, "run", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    let timedOut = false;
    let removed: Promise<unknown> = Promise.resolve();
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        const rm = Bun.spawn([podman, "rm", "-f", "-t", "0", name], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        const bound = setTimeout(() => { try { rm.kill("SIGKILL"); } catch { /* gone */ } }, rmTimeoutMs);
        removed = rm.exited.finally(() => clearTimeout(bound));
      } catch { /* podman gone */ }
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
      await removed;
      // A rolling tail that has cut starts mid-line, perhaps mid-path or mid-token: that first line is dropped.
      const output = tail.text.length >= OUTPUT_KEEP && tail.text.includes("\n") ? tail.text.slice(tail.text.indexOf("\n") + 1) : tail.text;
      return { code: child.signalCode ? null : code, timedOut, output };
    } finally {
      clearTimeout(timer);
      release();
    }
  };
}

/** How long `podman rm -f` of a container past its limit may take before the runner goes on without it. */
export const RM_TIMEOUT_MS = 30_000;

/**
 * Whether podman answers: its machine up (on macOS) and its engine reachable. The reason it doesn't, or null. podman's
 * own words in it have the home as `~`, the host's names (`hosts`, SMD-5270) as `<host>` and the user name (`user`,
 * SMD-5247 review pass 3) as `<user>`, before the cut; the runner's words around them don't.
 */
export function podmanProblem(podman: string, home: string, timeoutMs = 30_000, user: string | null = null, hosts: readonly string[] = []): string | null {
  const theirs = (t: string): string => oneLine(scrubNames(scrubPaths(t, [[home, "~"]]), user, hosts), 160);
  let r: ReturnType<typeof Bun.spawnSync>;
  try {
    r = Bun.spawnSync([podman, "info", "--format", "{{.Host.Arch}}"], { env: { PATH: `${dirname(podman)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home }, stdout: "pipe", stderr: "pipe", timeout: timeoutMs, killSignal: "SIGKILL" });
  } catch (e) {
    return `podman couldn't be run (${theirs(String((e as Error)?.message ?? e))})`;
  }
  if (r.exitCode === 0) return null;
  if (r.exitCode === null) return `podman didn't answer within ${Math.round(timeoutMs / 1000)} s: is its machine up?`;
  return `podman doesn't answer (${theirs(r.stderr?.toString() ?? "") || `exit ${r.exitCode}`}): is its machine up?`;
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
    const out = await podmanRunner(podman, home)(suiteArgs(`obr-suites-probe-${process.pid}`, dir, { file: "probe.ts", dir: ".", needs: [], expectS: 1 }, 60), 90_000);
    const why = probeVerdict(out.output);
    console.log(out.output.trim());
    console.log(why === null ? "✓ the container's own loopback answers; the host's 127.0.0.1 and the internet don't" : `✗ ${why}`);
    return why === null ? 0 : 1;
  } finally {
    host.stop(true);
    Bun.spawnSync(["/bin/rm", "-rf", dir]);
  }
}

/**
 * The command: `--probe` alone, started with the runner's three flags (SMD-5376 PR 2b; guard.ts startFlagsProblem).
 * The probe is started by hand, from wherever the operator stands, and starts podman and a server on the host's
 * loopback. The flags are asked first, whatever the arguments, as setup.ts asks them, and a start without them is
 * refused with the usage after it. So a row can start this file for real with a flag gone and an argument that is no
 * `--probe`: two checks then stand before the probe. No row starts it for real with the three: one check alone would
 * then stand before it. `run` is the probe and `err` is where a line is said, or a self-check's stand-ins for them.
 */
export async function main(argv: readonly string[], execArgv: readonly string[], run: () => Promise<number> = probe, err: (line: string) => void = console.error): Promise<number> {
  const usage = `usage: bun ${START_FLAGS.join(" ")} scripts/agent-runner/suites.ts --probe`;
  const flags = startFlagsProblem(execArgv);
  if (flags !== null) {
    err(`${flags}\n${usage}`);
    return 2;
  }
  if (argv.length !== 1 || argv[0] !== "--probe") {
    err(usage);
    return 2;
  }
  return run();
}

// Kept as written: run-check.ts reads this line as text, and holds it to be the one place here that writes the words
// it asks by. A start asked for by other words is what no row sees.
if (import.meta.main) process.exit(await main(process.argv.slice(2), process.execArgv));

#!/usr/bin/env bun
/**
 * test-forwarding-sh.ts — deploy/forwarding.sh against stub runtimes and a stub script (SMD-2929), hermetic.
 *
 * forwarding.sh is what a launcher sources to run scripts/podman-forwarding.ts around its `up`. Here a driver
 * sources a copy of the real file under `set -euo pipefail`, as canary.sh does, and calls one function as
 * canary.sh calls it. The copy stands in a scratch tree, `deploy/forwarding.sh` with a stub script at
 * `scripts/podman-forwarding.ts` beside it, since the file runs the script beside its own directory and takes no
 * other. The stub logs its arguments, prints a line and exits as told. On PATH stand a stub `docker` and a stub
 * `podman` (each logs its call; docker's `machine list` and `version` answer as the files `lists` and `server` say)
 * and links to bash, dirname, cat, rm and bun, and nothing else: the runner's own docker and podman in /usr/bin are
 * not on it. The runs' working directory, `cwd`, holds a `.env`, which the script must not be handed.
 *
 * So what is read is: when the script is run and with what, when it is not, what it is handed for its probe, what
 * each function returns for each of the script's statuses, and what it says. Two rows run the real script, in a second tree, against the stub
 * podman, which has no machine. The rest are of canary.sh: where its `up` makes the two calls, by whole lines
 * and the lines beside them; the block after the second, run with stubs for what it calls; its lines that say
 * what to probe, run on configurations of the suite's making; and canary.sh itself, run where forwarding.sh is
 * not beside it or does not parse, and so for lib.sh (SMD-4335).
 *
 *   bun deploy/test-forwarding-sh.ts
 */

import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const FORWARDING_SH = join(HERE, "forwarding.sh");
const CANARY_SH = join(HERE, "canary.sh");
const LIB_SH = join(HERE, "lib.sh");

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string): void => {
  if (cond) pass++;
  else { fail++; console.error(`  ✗ ${msg}`); }
};

// Whatever the caller's umask, the scratch tree is one this run can write and remove.
process.umask(0o022);
// resolve: under a relative TMPDIR the paths handed to bash would be read from the run's own working directory.
const T = mkdtempSync(join(resolve(tmpdir()), "forwarding-sh-"));
try {
  const bin = join(T, "bin"), tools = join(T, "tools"), noPodman = join(T, "bin-no-podman"), noBun = join(T, "tools-no-bun"), cwd = join(T, "cwd");
  for (const d of [bin, tools, noPodman, noBun, cwd]) mkdirSync(d);
  const which = (name: string) => Bun.which(name) ?? (() => { throw new Error(`${name} is not on PATH`); })();
  // rm is for canary.sh's own EXIT trap, which runs it with nothing to remove.
  for (const name of ["bash", "dirname", "cat", "rm"]) for (const d of [tools, noBun]) symlinkSync(which(name), join(d, name));
  symlinkSync(process.execPath, join(tools, "bun"));
  // No path of this run's is written into a line of shell: the stubs find the scratch tree in FWD_T.
  // The stub docker. `machine list` is refused as the docker CLI refuses it, or answered as podman answers where
  // the file `lists` is there: a podman under the name docker. `version` answers with the engine the file `server`
  // names, fails where it holds "down", and fails after its answer where the file `server-then-fails` is there.
  const DOCKER = `#!/bin/bash
echo "docker $*" >> "$FWD_T/calls"
if [ "$1" = machine ]; then
  [ -e "$FWD_T/lists" ] || { echo "unknown flag: --format" >&2; exit 125; }
  echo podman-machine-default; exit 0
fi
if [ "$1" = version ]; then
  [ "$(cat "$FWD_T/server")" != down ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
  cat "$FWD_T/server"
  [ ! -e "$FWD_T/server-then-fails" ] || exit 1
fi
`;
  // The stub podman: a machine list that is empty, so the real script finds no machine and nothing to read.
  const PODMAN = `#!/bin/bash
echo "podman $*" >> "$FWD_T/calls"
exit 0
`;
  const exe = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
  exe(join(bin, "docker"), DOCKER);
  exe(join(bin, "podman"), PODMAN);
  exe(join(noPodman, "docker"), DOCKER);
  writeFileSync(join(cwd, ".env"), "FWD_FROM_DOT_ENV=handed-on\n");
  // The trees. `stub`: forwarding.sh with the stub script beside it. `real`: with the real script, and canary.sh
  // and lib.sh. `bare`: with no script at all. `alone`: canary.sh with no forwarding.sh. `broken`: canary.sh beside
  // a forwarding.sh that holds a merge's conflict marks, which no bash parses. `nolib`: canary.sh beside a whole
  // forwarding.sh and no lib.sh. `brokenlib`: beside a whole forwarding.sh and a lib.sh with conflict marks.
  const tree = (name: string, files: Record<string, string | null>) => {
    for (const [path, from] of Object.entries(files)) {
      mkdirSync(dirname(join(T, name, path)), { recursive: true });
      if (from !== null) copyFileSync(from, join(T, name, path));
    }
  };
  tree("stub", { "deploy/forwarding.sh": FORWARDING_SH, "scripts/podman-forwarding.ts": null });
  tree("real", { "deploy/forwarding.sh": FORWARDING_SH, "deploy/canary.sh": CANARY_SH, "deploy/lib.sh": LIB_SH, "scripts/podman-forwarding.ts": join(HERE, "..", "scripts", "podman-forwarding.ts") });
  tree("bare", { "deploy/forwarding.sh": FORWARDING_SH });
  tree("alone", { "deploy/canary.sh": CANARY_SH, "deploy/lib.sh": LIB_SH });
  tree("broken", { "deploy/canary.sh": CANARY_SH, "deploy/lib.sh": LIB_SH, "deploy/forwarding.sh": null });
  // lib.sh's runtime pick and project read (SMD-4335): canary.sh beside forwarding.sh whole and no lib.sh.
  tree("nolib", { "deploy/canary.sh": CANARY_SH, "deploy/forwarding.sh": FORWARDING_SH });
  tree("brokenlib", { "deploy/canary.sh": CANARY_SH, "deploy/forwarding.sh": FORWARDING_SH, "deploy/lib.sh": null });
  writeFileSync(join(T, "brokenlib", "deploy", "lib.sh"), `<<<<<<< HEAD\n${readFileSync(LIB_SH, "utf8")}=======\n>>>>>>> theirs\n`);
  writeFileSync(join(T, "broken", "deploy", "forwarding.sh"), `<<<<<<< HEAD\n${readFileSync(FORWARDING_SH, "utf8")}=======\n>>>>>>> theirs\n`);
  // The stub script: its arguments logged, with what it holds of the working directory's .env; a line on stdout;
  // and the status the file `exit` holds.
  writeFileSync(join(T, "stub", "scripts", "podman-forwarding.ts"), `import { appendFileSync, readFileSync } from "node:fs";
const T = process.env.FWD_T as string;
appendFileSync(T + "/calls", "script " + process.argv.slice(2).join(" ") + "\\ndot-env " + (process.env.FWD_FROM_DOT_ENV ?? "not handed on") + "\\n");
console.log("a line of the script's");
process.exit(Number(readFileSync(T + "/exit", "utf8")));
`);
  const driver = join(T, "driver.sh");
  // Each function is called as canary.sh calls it: before-up as a plain statement, where set -e is in force inside
  // it and anything that fails there ends the launcher (no "returned" line then); after-up as an `if !`.
  writeFileSync(driver, `set -euo pipefail
. "$FWD_SH"
if [ "$1" = forwarding_before_up ]; then
  "$@"
  echo "returned 0"
else
  rc=0
  if ! "$@"; then rc=1; fi
  echo "returned $rc"
fi
`);

  type Run = { code: number; out: string; err: string; calls: string[] };
  type How = { lists?: boolean; server?: string; serverThenFails?: boolean; exit?: number; path?: string; tools?: string; tree?: string; sh?: string; cwd?: string; more?: Record<string, string> };
  const env = (o: How): Record<string, string> => ({ PATH: `${o.path ?? bin}:${o.tools ?? tools}`, HOME: T, TMPDIR: T, FWD_T: T, FWD_SH: o.sh ?? join(T, o.tree ?? "stub", "deploy", "forwarding.sh"), ...o.more });
  const calls = () => readFileSync(join(T, "calls"), "utf8").split("\n").filter(Boolean);
  /** One function of forwarding.sh, called: its return, what it printed, and the calls it made. */
  const call = (fn: string[], o: How = {}): Run => {
    writeFileSync(join(T, "calls"), "");
    rmSync(join(T, "lists"), { force: true });
    if (o.lists) writeFileSync(join(T, "lists"), "");
    writeFileSync(join(T, "server"), o.server ?? "Engine|containerd|runc|");
    writeFileSync(join(T, "exit"), String(o.exit ?? 0));
    rmSync(join(T, "server-then-fails"), { force: true });
    if (o.serverThenFails) writeFileSync(join(T, "server-then-fails"), "");
    const p = Bun.spawnSync(["bash", driver, ...fn], { cwd: o.cwd ?? cwd, env: env(o), stdout: "pipe", stderr: "pipe" });
    const out = p.stdout.toString();
    return { code: Number(/returned (\d+)/.exec(out)?.[1] ?? -1), out, err: p.stderr.toString(), calls: calls() };
  };
  const scriptCalls = (r: Run) => r.calls.filter((c) => c.startsWith("script "));
  const asked = (r: Run) => r.calls.filter((c) => c.startsWith("docker ") || c.startsWith("podman "));
  const PODMANS = "Podman Engine|Conmon|OCI Runtime (crun)|Engine|";
  const MACHINES = "docker machine list --format {{.Name}}", ENGINE = "docker version --format {{range .Server.Components}}{{.Name}}|{{end}}";

  // ── which engine ──
  let r = call(["forwarding_before_up", "podman"]);
  ok(r.code === 0 && scriptCalls(r).join() === "script before-up --podman podman" && r.out.includes("a line of the script's") && r.err === "", `with podman as the runtime the script's before-up is run, with that podman, and its lines shown (${JSON.stringify(r)})`);
  ok(asked(r).length === 0, "…and the runtime is asked nothing: its name says which engine it is");
  ok(r.calls.includes("dot-env not handed on"), "the script is run without the working directory's .env");
  r = call(["forwarding_before_up", "/opt/tools/podman"]);
  ok(scriptCalls(r).join() === "script before-up --podman /opt/tools/podman", `a podman given by its path is the one handed on (${JSON.stringify(r.calls)})`);
  r = call(["forwarding_before_up", "docker"], { server: PODMANS });
  ok(r.code === 0 && scriptCalls(r).join() === "script before-up --podman podman" && asked(r).join("\n") === `${MACHINES}\n${ENGINE}`, `the docker CLI pointed at podman's engine: asked for podman's machines, which it has no word for, and which engine it talks to, then the script run with the podman on PATH (${JSON.stringify(r.calls)})`);
  r = call(["forwarding_before_up", "docker"], { server: PODMANS, serverThenFails: true });
  ok(r.code === 0 && scriptCalls(r).length === 1, "…and so where the runtime names podman's engine and then fails: what it said is what is read");
  r = call(["forwarding_before_up", "docker"], { lists: true, server: "down" });
  ok(r.code === 0 && scriptCalls(r).join() === "script before-up --podman docker" && asked(r).join() === MACHINES && r.err === "", `a docker that is podman under another name, a link or a shim, lists podman's machines: the script is run with it, and its engine is not asked (${JSON.stringify(r.calls)})`);
  r = call(["forwarding_after_up", join(bin, "docker"), "ob1x-canary"], { lists: true, server: "down" });
  ok(r.code === 0 && scriptCalls(r).join() === `script after-up --project ob1x-canary --podman ${join(bin, "docker")}`, "…and by its path it is handed on by its path");
  // The stub docker on PATH would answer as podman to both questions: it is the runtime given that is asked.
  r = call(["forwarding_after_up", "/opt/shims/docker", "ob1x-canary"], { lists: true, server: PODMANS });
  ok(scriptCalls(r).length === 0 && r.code === 0 && r.out === "returned 0\n" && r.err === "", `…while a runtime by a path that is no program's answers nothing, whatever the docker on PATH would, and is no stop: nothing run, nothing said (${JSON.stringify(r)})`);
  r = call(["forwarding_before_up", "docker"]);
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.out === "returned 0\n" && r.err === "" && asked(r).join("\n") === `${MACHINES}\n${ENGINE}`, `Docker's own engine: the script is not run and nothing is said (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "docker", "ob1x-canary"]);
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.out === "returned 0\n" && r.err === "", "…nor after the up, which passes: a podman machine beside Docker holds none of this stack's networks");
  r = call(["forwarding_before_up", "docker"], { server: "down" });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.out === "returned 0\n" && r.err === "", `an engine that does not answer: not run, nothing said, and no stop under set -e (${JSON.stringify(r)})`);
  r = call(["forwarding_before_up", "docker"], { server: PODMANS, path: noPodman });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.err.includes("the engine behind docker is podman's and no podman is on PATH"), `podman's engine and no podman on PATH: said, not run, no stop (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "docker", "ob1x-canary"], { server: PODMANS, path: noPodman });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.err.includes("no podman is on PATH"), "…and after the up the same, which passes");

  // ── sourced by a relative path, in a shell whose CDPATH would have `cd` print where it went ──
  r = call(["forwarding_before_up", "podman"], { sh: "deploy/forwarding.sh", cwd: join(T, "stub"), more: { CDPATH: `${T}:${join(T, "stub")}` } });
  ok(r.code === 0 && scriptCalls(r).join() === "script before-up --podman podman" && r.err === "", `sourced by a relative path under a CDPATH that names its tree, it still finds the script beside it (${JSON.stringify(r)})`);

  // ── before the up: whatever the script says, the launcher goes on ──
  for (const exit of [1, 2, 3, 127, 137]) {
    r = call(["forwarding_before_up", "podman"], { exit });
    ok(r.code === 0 && scriptCalls(r).length === 1 && r.err.includes(`(before-up: exit ${exit}. Going on: the check once the stack is up is what holds.)`), `before-up exit ${exit}: said, and the function returns 0 (${JSON.stringify(r)})`);
  }
  r = call(["forwarding_before_up", "podman"], { tools: noBun });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.err.includes("(before-up: exit 127. Going on"), `with no bun on PATH the shell's exit 127 is said, and it goes on (${JSON.stringify(r)})`);
  r = call(["forwarding_before_up", "podman"]);
  ok(r.out.includes("before the networks are made (scripts/podman-forwarding.ts before-up):") && !r.err.includes("Going on"), "it says what it runs, and nothing more where the script exits 0");

  // ── after the up: the script's exit 3 is the stop, and nothing else is ──
  r = call(["forwarding_after_up", "podman", "ob1x-canary"]);
  ok(r.code === 0 && scriptCalls(r).join() === "script after-up --project ob1x-canary --podman podman" && r.out.includes("whether ob1x-canary's outward networks forward") && r.err === "", `after the up the script's after-up is run for the project named (${JSON.stringify(r)})`);
  ok(r.calls.includes("dot-env not handed on"), "…without the working directory's .env");
  r = call(["forwarding_after_up", "podman", "ob1x-canary", "ob1x-canary-server", "host.containers.internal:11434", "8011"]);
  ok(r.code === 0 && scriptCalls(r).join() === "script after-up --project ob1x-canary --podman podman --image ob1x-canary-server --reach host.containers.internal:11434 --port 8011", `handed an image, what to reach and a port, it hands the script's probe all three (${JSON.stringify(r.calls)})`);
  r = call(["forwarding_after_up", "podman", "ob1x-canary", "", "host.containers.internal:11434", "8011"]);
  ok(r.code === 0 && scriptCalls(r).join() === "script after-up --project ob1x-canary --podman podman --port 8011", "…with no image, the port alone: an image and what to reach go together");
  r = call(["forwarding_after_up", "podman", "ob1x-canary", "ob1x-canary-server", "", "8011"]);
  ok(scriptCalls(r).join() === "script after-up --project ob1x-canary --podman podman --port 8011", "…and so with nothing to reach");
  r = call(["forwarding_after_up", "podman", "ob1x-canary", "ob1x-canary-server", "host.containers.internal:11434", ""]);
  ok(scriptCalls(r).join() === "script after-up --project ob1x-canary --podman podman --image ob1x-canary-server --reach host.containers.internal:11434", "…and with no port, the containers alone");
  r = call(["forwarding_after_up", "docker", "ob1x-canary", "ob1x-canary-server", "host.containers.internal:11434", "8011"], { lists: true, server: "down" });
  ok(scriptCalls(r).join() === "script after-up --project ob1x-canary --podman docker --image ob1x-canary-server --reach host.containers.internal:11434 --port 8011", "a podman under another name is handed all three as podman is, under the name the launcher gave");
  r = call(["forwarding_after_up", "podman", "ob1x-canary"], { exit: 3 });
  ok(r.code === 1 && r.out.includes("a line of the script's") && !r.err.includes("Going on"), `after-up exit 3, the script's stop (no check passed after its clean, or a probe failed): the function returns 1, the script's lines shown (${JSON.stringify(r)})`);
  for (const exit of [1, 2, 4, 127, 137]) {
    r = call(["forwarding_after_up", "podman", "ob1x-canary"], { exit });
    ok(r.code === 0 && r.err.includes(`(after-up: exit ${exit}, so the check was not made. Going on.)`), `after-up exit ${exit} is a check that was not made: said, and no stop (${JSON.stringify(r)})`);
  }
  r = call(["forwarding_after_up", "podman", "ob1x-canary"], { tree: "bare" });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.err.includes("(after-up: exit 1, so the check was not made. Going on.)"), `a script bun cannot find is bun's exit 1, which is no network's: said, and no stop (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "podman", "ob1x-canary"], { tools: noBun });
  ok(r.code === 0 && r.err.includes("(after-up: exit 127, so the check was not made. Going on.)"), "…and so is no bun on PATH");

  // ── the real script, which is the one beside the file's directory ──
  r = call(["forwarding_before_up", "podman"], { tree: "real" });
  ok(r.code === 0 && r.out.includes("no podman machine is running here: nothing to read") && r.calls.some((c) => c.startsWith("podman machine list --format ")) && r.err === "", `the real script, run against a podman with no machine: it says there is nothing to read (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "podman", "ob1x-canary"], { tree: "real" });
  ok(r.code === 0 && r.out.includes("nothing to read") && r.err === "", "…and after the up the same: no machine is no stop");

  // ── where canary.sh's up makes the two calls: whole lines of it and the lines beside them, so a call commented
  // out, put under a condition on its own line, or put inside an `if` around it alone, is not one ──
  const lines = readFileSync(CANARY_SH, "utf8").split("\n");
  const only = (re: RegExp, what: string) => {
    const hits = lines.flatMap((l, i) => (re.test(l) ? [i] : []));
    ok(hits.length === 1, `canary.sh holds exactly one line that is ${what} (${hits.length})`);
    return hits[0] ?? -1;
  };
  const guard = only(/^if ! \{ \[ -f "\$HERE\/forwarding\.sh" \] && \[ -r "\$HERE\/forwarding\.sh" \] && "\$BASH" -n "\$HERE\/forwarding\.sh"; \}; then$/, "the test that forwarding.sh is beside it and parses");
  const sourced = only(/^\. "\$HERE\/forwarding\.sh"$/, "the sourcing of forwarding.sh");
  const before = only(/^forwarding_before_up "\$RUNTIME"$/, "the call before the up");
  const forwarder = only(/^canary_compose up -d --no-deps forwarder$/, "the forwarder's up");
  const after = only(/^if ! forwarding_after_up "\$RUNTIME" "\$CANARY" "\$PROBE_IMAGE" "\$PROBE_REACH" "\$PORT"; then$/, "the call after the up, with what its probe needs");
  const wait = only(/^ready\(\) \{ /, "the wait's test for the canary's answer");
  ok(guard >= 0 && guard < sourced && sourced < before && forwarder < after && after < wait, "canary.sh tests for the file, sources it, cleans, and checks after its forwarder is up and before its wait for the canary's answer");
  ok(lines.slice(guard + 1, guard + 4).join("\n").replace(/echo "[^"]*"/, "echo") === '  echo >&2\n  exit 2\nfi' && /^# shellcheck source=/.test(lines[guard + 4] ?? "") && guard + 5 === sourced, "…the test ending the run with a line and exit 2, and the file sourced straight after it");
  ok((lines[before - 1] ?? "").startsWith("# ") && lines.slice(before + 1, before + 4).join("\n") === '\nsay "canary Postgres"\ncanary_compose up -d --wait postgres', "…the cleanup standing between its comment and the Postgres's up, with nothing around it alone");
  // Every call of canary_compose that can make a network, anywhere on a line that is not a comment. One comes
  // before the cleanup: `down --volumes` starting the canary's Postgres on its internal network, in a branch
  // that never reaches `up`.
  const making = lines.flatMap((l, i) => (!l.trim().startsWith("#") && /\bcanary_compose (up|run|create|start)\b/.test(l) ? [i] : []));
  const earlier = making.filter((i) => i < before).map((i) => lines[i].trim());
  ok(earlier.join("\n") === "canary_compose up -d --wait postgres >&2" && lines[making.find((i) => i > before) ?? 0] === "canary_compose up -d --wait postgres", `the cleanup comes before the first network of \`up\`, its Postgres's (before it: ${JSON.stringify(earlier)})`);
  ok(making.filter((i) => i > before && i < after).length === 7 && lines.slice(forwarder + 1, after).every((l) => l.startsWith("#")), "…and the check after the last of the stack's seven, with nothing between the forwarder's up and it");

  // ── the block after the second call, run: canary.sh's own lines, with stubs for the two things they call ──
  const end = lines.findIndex((l, i) => i > after && l === "fi");
  const harness = join(T, "after-block.sh");
  writeFileSync(harness, `set -euo pipefail
ADVISED=""; RERUN="up --refresh"; COORD_SAID=" The coordinator's line."; RUNTIME=docker; CANARY=ob1x-canary
PROBE_IMAGE=ob1x-canary-server; PROBE_REACH=host.containers.internal:11434; PORT=8011
trap 'echo "advised=$ADVISED" >> "$FWD_T/calls"' EXIT
canary_compose() { echo "compose $*" >> "$FWD_T/calls"; return "$COMPOSE_RC"; }
forwarding_after_up() { echo "after $*" >> "$FWD_T/calls"; return "$AFTER_RC"; }
${lines.slice(after, end + 1).join("\n")}
echo "went on"
`);
  const block = (afterRc: number, composeRc = 0) => {
    writeFileSync(join(T, "calls"), "");
    const p = Bun.spawnSync(["bash", harness], { cwd, env: { ...env({}), AFTER_RC: String(afterRc), COMPOSE_RC: String(composeRc) }, stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), calls: calls().join("\n") };
  };
  let b = block(0);
  ok(end > after && b.code === 0 && b.out === "went on\n" && b.err === "" && b.calls === "after docker ob1x-canary ob1x-canary-server host.containers.internal:11434 8011\nadvised=", `where the check passes canary.sh goes on to its wait, with nothing stopped and nothing said (${JSON.stringify(b)})`);
  b = block(1);
  ok(b.code === 1 && b.out === "" && b.calls === "after docker ob1x-canary ob1x-canary-server host.containers.internal:11434 8011\ncompose stop api mcp app\nadvised=1", `where it fails canary.sh stops the canary's servers and exits 1, its own advice given (${JSON.stringify(b)})`);
  ok(b.err.includes("a network of the canary failed its check after the up (the lines above say which and how: it forwarded nothing and no check after the clean passed, or a container on it did not reach the host, or the canary's port sent nothing back)") && b.err.includes("re-run up --refresh. The coordinator's line."), "…saying what the script found, which re-run, and what it said of the coordinator");
  b = block(1, 1);
  ok(b.code === 1 && b.out === "" && b.calls.endsWith("advised=1"), "…and exits 1 so where the stop itself fails");

  // ── what canary.sh hands the probe: its own lines that read the canary's configuration, run on configurations
  // of this suite's making. They are the one python3 program in the file that reads `compose config` for the api. ──
  const text = lines.join("\n");
  const from = text.indexOf("canary_compose config --format json 2>/dev/null | python3 -c '"), to = text.indexOf("')\" || { echo \"could not read the canary's configuration", from);
  const program = text.slice(text.indexOf("'", from) + 1, to);
  // canary.sh needs python3 for these lines, and so does this: named here, where one that is missing is said.
  const python3 = which("python3");
  const says = (image: unknown, url: unknown) => {
    const config = { services: { api: { ...(image === undefined ? {} : { image }), environment: url === undefined ? {} : { OB1_LLM_BASE_URL: url } } } };
    const q = Bun.spawnSync([python3, "-c", program], { stdin: Buffer.from(JSON.stringify(config)), stdout: "pipe", stderr: "pipe" });
    return q.exitCode === 0 ? q.stdout.toString().split("\n").filter((l) => /^(IMAGE|REACH)=/.test(l)).join(" ") : `exit ${q.exitCode}: ${q.stderr.toString().slice(-200)}`;
  };
  ok(from > 0 && to > from && !program.includes("'"), "canary.sh reads the canary's configuration with one program, which holds no apostrophe to end its word");
  ok(says("ob1x-canary-server", "http://host.containers.internal:11434/v1") === "IMAGE=ob1x-canary-server REACH=host.containers.internal:11434", `a provider on the host is what the probe is to reach, from the api's own image (${says("ob1x-canary-server", "http://host.containers.internal:11434/v1")})`);
  ok(says("i", "http://host.docker.internal/v1") === "IMAGE=i REACH=host.docker.internal:80" && says("i", "https://host.containers.internal/v1") === "IMAGE=i REACH=host.containers.internal:443", "…at its scheme's port where the URL names none");
  ok(says("i", "https://api.example.com/v1") === "IMAGE=i REACH=host.containers.internal:1" && says("i", "http://10.0.0.7:8080/v1") === "IMAGE=i REACH=host.containers.internal:1", "a provider elsewhere is no measure of this network: the host itself, at a port nothing listens on");
  ok(says("i", "ftp://host.containers.internal/v1") === "IMAGE=i REACH=host.containers.internal:1" && says("i", "host.containers.internal:11434") === "IMAGE=i REACH=host.containers.internal:1", "…and so is a provider on the host whose URL gives no port a scheme implies: never a port that is no port");
  ok(says("i", undefined) === "IMAGE=i REACH=host.containers.internal:1" && says("i", "http://host.containers.internal:x/v1") === "IMAGE=i REACH=host.containers.internal:1" && says(undefined, "http://host.containers.internal:11434/v1") === "IMAGE= REACH=host.containers.internal:11434", "…and so with no provider or one whose port is no number; an api with no image leaves the image empty");
  const kept = lines.findIndex((l) => /^unreachable="\$\(grep -v -e '\^OTLP=' -e '\^IMAGE=' -e '\^REACH=' <<<"\$said" \|\| true\)"$/.test(l));
  ok(kept > 0 && lines[kept + 1] === `PROBE_IMAGE="$(sed -n 's/^IMAGE=//p' <<<"$said")"` && lines[kept + 2] === `PROBE_REACH="$(sed -n 's/^REACH=//p' <<<"$said")"` && kept < before, "…the two lines kept for the probe and out of what the canary could not dial, before the up");

  // ── canary.sh, run: without a forwarding.sh beside it that parses, no verb passes ──
  const canary = (name: string) => Bun.spawnSync(["bash", join(T, name, "deploy", "canary.sh"), "names"], { cwd, env: env({}), stdout: "pipe", stderr: "pipe" });
  let c = canary("alone");
  ok(c.exitCode === 2 && c.stdout.toString() === "" && c.stderr.toString().includes("deploy/forwarding.sh is not beside canary.sh"), `canary.sh without forwarding.sh beside it is exit 2, saying so (${c.exitCode}: ${c.stderr.toString().slice(0, 200)})`);
  c = canary("broken");
  ok(c.exitCode === 2 && c.stdout.toString() === "" && c.stderr.toString().includes("or this bash cannot parse it") && /forwarding\.sh: line \d+: /.test(c.stderr.toString()), `…and beside one that does not parse it is exit 2 too, bash's own line above its own (${c.exitCode}: ${c.stderr.toString().slice(0, 300)})`);
  c = canary("real");
  ok(c.exitCode === 2 && !c.stderr.toString().includes("forwarding.sh") && !c.stderr.toString().includes("lib.sh") && c.stderr.toString().includes("no env file at"), `…and with the file whole beside it, it goes on to its own first refusal (${c.exitCode}: ${c.stderr.toString().slice(0, 200)})`);
  c = canary("nolib");
  ok(c.exitCode === 2 && c.stdout.toString() === "" && c.stderr.toString().includes("deploy/lib.sh is not beside canary.sh"), `…and without lib.sh beside it, exit 2, saying so (SMD-4335) (${c.exitCode}: ${c.stderr.toString().slice(0, 200)})`);
  // Under bash 3.2 a `.` of a file it cannot parse ends canary.sh through its EXIT trap with status 0, so the guard's
  // `bash -n` is what turns a lib.sh with conflict marks into a refusal (review pass 1).
  c = canary("brokenlib");
  ok(c.exitCode === 2 && c.stdout.toString() === "" && c.stderr.toString().includes("deploy/lib.sh is not beside canary.sh") && c.stderr.toString().includes("or this bash cannot parse it") && /lib\.sh: line \d+: /.test(c.stderr.toString()), `…and beside one that does not parse, exit 2 too, bash's own line above its own (${c.exitCode}: ${c.stderr.toString().slice(0, 300)})`);
  ok(Bun.spawnSync(["bash", "-n", CANARY_SH]).exitCode === 0 && Bun.spawnSync(["bash", "-n", FORWARDING_SH]).exitCode === 0 && Bun.spawnSync(["bash", "-n", LIB_SH]).exitCode === 0, "the three files parse");
} finally {
  rmSync(T, { recursive: true, force: true });
}

console.log(`test-forwarding-sh: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

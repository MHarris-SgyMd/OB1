#!/usr/bin/env bun
/**
 * test-forwarding-sh.ts — deploy/forwarding.sh against stub runtimes and a stub script (SMD-2929), hermetic.
 *
 * forwarding.sh is what a launcher sources to run scripts/podman-forwarding.ts around its `up`. Here a driver
 * sources the real file under `set -euo pipefail`, as canary.sh does, and calls one function as canary.sh calls it. On its PATH stand a
 * stub `docker` and a stub `podman` (each logs its call; docker's `version` answers as the file `server` says) and
 * links to the few tools the file needs, and nothing else: the runner's own docker and podman in /usr/bin are not
 * on it. FORWARDING_SCRIPT names a stub script that logs its arguments, prints a line and exits as told.
 *
 * So what is read is: when the script is run and with what, when it is not, what the function returns for each
 * of the script's statuses, and what it says. One row runs the real script against the stub podman; one reads
 * canary.sh for where its `up` calls the two functions.
 *
 *   bun deploy/test-forwarding-sh.ts
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const FORWARDING_SH = join(HERE, "forwarding.sh");

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string): void => {
  if (cond) pass++;
  else { fail++; console.error(`  ✗ ${msg}`); }
};

const T = mkdtempSync(join(tmpdir(), "forwarding-sh-"));
try {
  const bin = join(T, "bin"), tools = join(T, "tools"), noPodman = join(T, "bin-no-podman");
  for (const d of [bin, tools, noPodman]) mkdirSync(d);
  const which = (name: string) => Bun.which(name) ?? (() => { throw new Error(`${name} is not on PATH`); })();
  for (const name of ["bash", "grep", "dirname"]) symlinkSync(which(name), join(tools, name));
  symlinkSync(process.execPath, join(tools, "bun"));
  // The stub docker: `version` answers with the engine the file `server` names, or fails where it holds "down".
  const DOCKER = `#!/bin/bash
echo "docker $*" >> "${T}/calls"
if [ "$1" = version ]; then
  [ "$(cat "${T}/server")" != down ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
  cat "${T}/server"
fi
`;
  // The stub podman: a machine list that is empty, so the real script finds no machine and nothing to read.
  const PODMAN = `#!/bin/bash
echo "podman $*" >> "${T}/calls"
exit 0
`;
  const exe = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };
  exe(join(bin, "docker"), DOCKER);
  exe(join(bin, "podman"), PODMAN);
  exe(join(noPodman, "docker"), DOCKER);
  symlinkSync(which("cat"), join(tools, "cat"));
  // The stub script: its arguments logged, a line on stdout, and the status the file `exit` holds.
  const stub = join(T, "stub-script.ts");
  writeFileSync(stub, `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(T, "calls"))}, "script " + process.argv.slice(2).join(" ") + "\\n");
console.log("a line of the script's");
process.exit(Number(readFileSync(${JSON.stringify(join(T, "exit"))}, "utf8")));
`);
  const driver = join(T, "driver.sh");
  // Each function is called as canary.sh calls it: before-up as a plain statement, where set -e is in force inside
  // it and anything that fails there ends the launcher (no "returned" line then); after-up as an `if !`.
  writeFileSync(driver, `set -euo pipefail
. ${JSON.stringify(FORWARDING_SH)}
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
  /** One function of forwarding.sh, called: its return, what it printed, and the calls it made. */
  const call = (fn: string[], o: { server?: string; exit?: number; path?: string; script?: string | null } = {}): Run => {
    writeFileSync(join(T, "calls"), "");
    writeFileSync(join(T, "server"), o.server ?? "Engine|containerd|runc|");
    writeFileSync(join(T, "exit"), String(o.exit ?? 0));
    const env: Record<string, string> = { PATH: `${o.path ?? bin}:${tools}`, HOME: T, TMPDIR: T };
    if (o.script !== null) env.FORWARDING_SCRIPT = o.script ?? stub;
    const p = Bun.spawnSync(["bash", driver, ...fn], { env, stdout: "pipe", stderr: "pipe" });
    const out = p.stdout.toString();
    return { code: Number(/returned (\d+)/.exec(out)?.[1] ?? -1), out, err: p.stderr.toString(), calls: readFileSync(join(T, "calls"), "utf8").split("\n").filter(Boolean) };
  };
  const scriptCalls = (r: Run) => r.calls.filter((c) => c.startsWith("script "));
  const PODMANS = "Podman Engine|Conmon|OCI Runtime (crun)|Engine|";

  // ── which engine ──
  let r = call(["forwarding_before_up", "podman"]);
  ok(r.code === 0 && scriptCalls(r).join() === "script before-up --podman podman" && r.out.includes("a line of the script's") && r.err === "", `with podman as the runtime the script's before-up is run, with that podman, and its lines shown (${JSON.stringify(r)})`);
  ok(!r.calls.some((c) => c.startsWith("docker ") || c.startsWith("podman ")), "…and the runtime is asked nothing: its name says which engine it is");
  r = call(["forwarding_before_up", "/opt/tools/podman"]);
  ok(scriptCalls(r).join() === "script before-up --podman /opt/tools/podman", `a podman given by its path is the one handed on (${JSON.stringify(r.calls)})`);
  r = call(["forwarding_before_up", "docker"], { server: PODMANS });
  ok(r.code === 0 && scriptCalls(r).join() === "script before-up --podman podman" && r.calls[0].startsWith("docker version --format "), `the docker CLI pointed at podman's engine: asked which engine it is, then the script run with the podman on PATH (${JSON.stringify(r.calls)})`);
  r = call(["forwarding_before_up", "docker"]);
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.out === "returned 0\n" && r.err === "", `Docker's own engine: the script is not run and nothing is said (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "docker", "ob1x-canary"]);
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.out === "returned 0\n" && r.err === "", "…nor after the up, which passes: a podman machine beside Docker holds none of this stack's networks");
  r = call(["forwarding_before_up", "docker"], { server: "down" });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.out === "returned 0\n" && r.err === "", `an engine that does not answer: not run, nothing said, and no stop under set -e (${JSON.stringify(r)})`);
  r = call(["forwarding_before_up", "docker"], { server: PODMANS, path: noPodman });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.err.includes("the engine behind docker is podman's and no podman is on PATH"), `podman's engine and no podman on PATH: said, not run, no stop (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "docker", "ob1x-canary"], { server: PODMANS, path: noPodman });
  ok(r.code === 0 && scriptCalls(r).length === 0 && r.err.includes("no podman is on PATH"), "…and after the up the same, which passes");

  // ── before the up: whatever the script says, the launcher goes on ──
  for (const exit of [1, 2]) {
    r = call(["forwarding_before_up", "podman"], { exit });
    ok(r.code === 0 && scriptCalls(r).length === 1 && r.err.includes(`(before-up: exit ${exit}. Going on: the check once the stack is up is what holds.)`), `before-up exit ${exit}: said, and the function returns 0 (${JSON.stringify(r)})`);
  }
  r = call(["forwarding_before_up", "podman"]);
  ok(r.out.includes("before the networks are made (scripts/podman-forwarding.ts before-up):") && !r.err.includes("Going on"), "it says what it runs, and nothing more where the script exits 0");

  // ── after the up: 1 is the stop, and only 1 ──
  r = call(["forwarding_after_up", "podman", "ob1x-canary"]);
  ok(r.code === 0 && scriptCalls(r).join() === "script after-up --project ob1x-canary --podman podman" && r.out.includes("whether ob1x-canary's outward networks forward") && r.err === "", `after the up the script's after-up is run for the project named (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "podman", "ob1x-canary"], { exit: 1 });
  ok(r.code === 1 && r.out.includes("a line of the script's"), `after-up exit 1, a network that still forwards nothing: the function returns 1, the script's lines shown (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "podman", "ob1x-canary"], { exit: 2 });
  ok(r.code === 0 && r.err.includes("(after-up: exit 2, so the check was not made. Going on.)"), `after-up exit 2, a check that could not be made: said, and no stop (${JSON.stringify(r)})`);

  // ── the real script, found beside this directory when FORWARDING_SCRIPT is not set ──
  r = call(["forwarding_before_up", "podman"], { script: null });
  ok(r.code === 0 && r.out.includes("no podman machine is running here: nothing to read") && r.calls.some((c) => c.startsWith("podman machine list --format ")) && r.err === "", `the real script, run against a podman with no machine: it says there is nothing to read (${JSON.stringify(r)})`);
  r = call(["forwarding_after_up", "podman", "ob1x-canary"], { script: null });
  ok(r.code === 0 && r.out.includes("nothing to read"), "…and after the up the same: no machine is no stop");

  // ── where canary.sh's up calls them, by reading it ──
  const canary = readFileSync(join(HERE, "canary.sh"), "utf8");
  const at = (text: string) => { const i = canary.indexOf(text); ok(i >= 0 && canary.indexOf(text, i + 1) < 0, `canary.sh holds exactly one ${JSON.stringify(text)}`); return i; };
  const sourced = at('. "$HERE/forwarding.sh"'), before = at('forwarding_before_up "$RUNTIME"'), firstUp = at('say "canary Postgres"\ncanary_compose up -d --wait postgres');
  const lastUp = at("canary_compose up -d --no-deps forwarder\n"), after = at('if ! forwarding_after_up "$RUNTIME" "$CANARY"; then'), wait = at('ready() { [ "$(curl -s --max-time 5');
  ok(sourced < before && before < firstUp && firstUp < lastUp && lastUp < after && after < wait, "canary.sh sources the file, cleans before its Postgres comes up (the run's first network), and checks after its forwarder is up and before its wait for the canary's answer");
  ok(canary.slice(after, wait).includes("canary_compose stop api mcp app") && canary.slice(after, wait).includes("exit 1"), "…and where the check still fails it stops the canary's servers and exits 1");
  ok(Bun.spawnSync(["bash", "-n", join(HERE, "canary.sh")]).exitCode === 0 && Bun.spawnSync(["bash", "-n", FORWARDING_SH]).exitCode === 0, "both files parse");
} finally {
  rmSync(T, { recursive: true, force: true });
}

console.log(`test-forwarding-sh: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

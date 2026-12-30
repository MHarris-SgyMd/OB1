#!/usr/bin/env bun
/**
 * test-h2o-install.ts — jev/h2o/install.sh against stubs (SMD-5704), hermetic: no network, no launchd, no model.
 *
 * Each row gets a sandbox: a copy of the script beside copies of the files it pins, a home, and stubs first on
 * PATH for `uname`, `curl` and `launchctl`. The Python is a stub too, inside an archive the stub `curl` serves, so
 * the script's own sha256 check, unpacking and calls into the environment all run. The copy of the script
 * differs from the real one in one line, the archive's pinned sha256, which the suite sets to its stub archive's:
 * the script takes no setting that moves a pin.
 *
 * The stubs answer as the real things do where the script reads them: `launchctl print` by exit code and a
 * `last exit code` line, `/health` as `ok`, `/info` as serve.py's compact JSON, pip by exit code. What a row
 * decides is in files under the sandbox's `state/`: whether the weights are cached, which plists can't start,
 * what `/info` names.
 *
 * Nothing here can reach the machine's own launchd or tier. PATH is the stubs and a directory of links to the
 * tools the script may use, with no system directory on it (macOS keeps the real `launchctl` in /bin), and the
 * suite stops before its first row unless `launchctl`, `curl` and `uname` resolve to the stubs. Every row that
 * installs names a label and a port of the suite's own; the tier's real label is used by `--check` alone.
 *
 *   cd jev && bun test-h2o-install.ts
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(p, "utf8");
const REAL = {
  script: read(join(HERE, "h2o", "install.sh")),
  requirements: read(join(HERE, "h2o", "requirements-macos-arm64.txt")),
  template: read(join(HERE, "h2o", "com.openbrain.h2o-tier.plist.example")),
  serve: read(join(HERE, "h2o", "serve.py")),
  contract: read(join(HERE, "contract.py")),
};

let pass = 0;
let fail = 0;
const ok = (cond: boolean, msg: string): void => {
  if (cond) pass++;
  else { fail++; console.error(`  ✗ ${msg}`); }
};

const pin = (name: string): string => {
  const m = [...REAL.script.matchAll(new RegExp(`^${name}=(\\S+)$`, "gm"))];
  if (m.length !== 1) throw new Error(`install.sh sets ${name} ${m.length} times, not once`);
  return m[0][1];
};
const PYTHON_VERSION = pin("PYTHON_VERSION");
const PYTHON_BUILD = pin("PYTHON_BUILD");
const PYTHON_SHA256 = pin("PYTHON_SHA256");
const MODEL_REVISION = pin("MODEL_REVISION");
const WEIGHTS_SHA256 = pin("WEIGHTS_SHA256");
const PINNED_INFO = `{"contract":"ob1-jev/1","model":{"name":"h2o-lightning-4b","source":"h2oai/h2o-lightning-4b","revision":"${MODEL_REVISION}","weights_sha256":"${WEIGHTS_SHA256}","calibrator_sha256":"c","rules":"r"},"kinds":["binary","choice"]}`;

// Resolved: the script names its own files by their real path, and macOS's temporary directory is under a link.
const root = realpathSync(mkdtempSync(join(tmpdir(), "ob1-test-h2o-install-")));
const cleanup = () => rmSync(root, { recursive: true, force: true });
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { cleanup(); process.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const)[sig]); });

// ── the stubs ─────────────────────────────────────────────────────────────────────────────────────────────────────
// The stub Python. Its state directory is written into it: the script runs the weights' fetch under `env -i`.
const pythonStub = (state: string): string => `#!/bin/bash
S='${state}'
envroot="$(cd "$(dirname "$0")/../.." && pwd)"
line="python"; for a in "$@"; do case "$a" in *"
"*) line="$line <program>" ;; *) line="$line $a" ;; esac; done
printf '%s\\n' "$line" >> "$S/calls"
case "$*" in
  *"sys.version_info"*) cat "$S/python-version" ;;
  *"-m pip install"*)
    [ ! -e "$S/pip-fails" ] || exit 1
    req="\${!#}"
    awk '/^[A-Za-z0-9]/ { split($1, a, "=="); n = tolower(a[1]); gsub(/[-_.]+/, "-", n); print n "==" a[2] }' "$req" > "$envroot/installed" ;;
  *"importlib.metadata"*) cat "$envroot/installed"; [ ! -e "$S/extra-package" ] || cat "$S/extra-package" ;;
  *"import torch"*) [ ! -e "$S/import-fails" ] || exit 1 ;;
  *"serve.snapshot()"*)
    printf 'fetch offline=%s home=%s hfhome=%s serve=%s\\n' "\${HF_HUB_OFFLINE:-0}" "$HOME" "\${HF_HOME:-unset}" "\${!#}" >> "$S/calls"
    if [ "\${HF_HUB_OFFLINE:-0}" = 1 ]; then [ -e "$S/snap/model.safetensors" ] || [ -e "$S/snap-without-weights" ] || exit 1
    else [ ! -e "$S/fetch-fails" ] || exit 1; mkdir -p "$S/snap"; : > "$S/snap/model.safetensors"; fi
    echo "some library's warning line"; echo "$S/snap" ;;
  *) echo "the stub python was asked something it does not know: $*" >> "$S/unexpected"; exit 9 ;;
esac
`;

const UNAME_STUB = `#!/bin/bash
case "$1" in -s) cat "$S/uname-s" ;; -m) cat "$S/uname-m" ;; *) echo "uname $*" >> "$S/unexpected" ;; esac
`;

// curl: the Python's archive, /health and /info. A loaded plist that holds a line of state/cannot-start starts no
// tier; with nothing loaded, state/squatter is another process on the port.
const CURL_STUB = `#!/bin/bash
url="\${!#}"
printf 'curl %s\\n' "$url" >> "$S/calls"
serving() {
  if [ -e "$S/loaded" ]; then ! { [ -s "$S/cannot-start" ] && grep -q -F -f "$S/cannot-start" "$S/loaded"; }
  else [ -e "$S/squatter" ]; fi
}
case "$url" in
  *python-build-standalone*)
    out=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done
    [ ! -e "$S/download-fails" ] || exit 22
    cp "$S/py.tar.gz" "$out" ;;
  */health) serving || exit 7; printf ok ;;
  */info) serving || exit 7; cat "$S/info" ;;
  *) echo "curl $*" >> "$S/unexpected"; exit 9 ;;
esac
`;

// launchctl: print, bootout, bootstrap. A plist that can't start has exited with 78 by the time it is printed.
const LAUNCHCTL_STUB = `#!/bin/bash
printf 'launchctl %s\\n' "$*" >> "$S/calls"
case "$1" in
  print)
    [ -e "$S/loaded" ] || exit 113
    printf 'gui/501/x = {\\n\\tstate = running\\n\\tpid = 4242\\n'
    if [ -s "$S/cannot-start" ] && grep -q -F -f "$S/cannot-start" "$S/loaded" && [ ! -e "$S/hangs" ]; then printf '\\tlast exit code = 78: EX_CONFIG\\n'
    else printf '\\tlast exit code = (never exited)\\n'; fi
    echo '}' ;;
  bootout) [ -e "$S/loaded" ] || exit 3; [ -e "$S/stuck" ] || rm -f "$S/loaded" ;;
  bootstrap)
    [ ! -e "$S/loaded" ] || exit 37
    if [ -s "$S/refused" ] && grep -q -F -f "$S/refused" "$3"; then exit 5; fi
    cp "$3" "$S/loaded" ;;
  *) echo "launchctl $*" >> "$S/unexpected"; exit 9 ;;
esac
`;

// ── a sandbox ─────────────────────────────────────────────────────────────────────────────────────────────────────
// The tools the script and the stubs may use, linked into one directory: PATH holds it and the stubs, and no
// system directory, so a `launchctl` or `curl` the suite did not write is not found at all.
const TOOLS = join(root, "tools");
mkdirSync(TOOLS);
for (const name of ["awk", "sed", "diff", "cmp", "tar", "gzip", "env", "id", "shasum", "sha256sum", "cut", "tr", "head", "tail", "dirname", "basename", "wc", "sort", "grep", "cat", "cp", "mv", "rm", "mkdir", "date", "sleep", "chmod"]) {
  const at = ["/usr/bin", "/bin"].map((d) => join(d, name)).find((f) => existsSync(f));
  if (at) symlinkSync(at, join(TOOLS, name));
}
/** The label and port every installing row uses: never the tier's own. */
const LABEL = "test.ob1.h2o-install";
const PORT = "8922";
const REAL_LABEL = "com.openbrain.h2o-tier";

type Box = { sb: string; state: string; repo: string; script: string; home: string; dir: string; agents: string; log: string; plist: string; label: string; env: Record<string, string> };
let boxN = 0;
const sandbox = (o: { label?: string; name?: string } = {}): Box => {
  const sb = join(root, o.name ?? `box${++boxN}`);
  const state = join(sb, "state");
  const repo = join(sb, "repo");
  const home = join(sb, "home");
  const bin = join(sb, "bin");
  for (const d of [state, join(repo, "jev", "h2o"), home, bin]) mkdirSync(d, { recursive: true });
  // The stub Python's archive, in the layout of python-build-standalone's: python/bin/python3.14.
  const stage = join(sb, "stage", "python", "bin");
  mkdirSync(stage, { recursive: true });
  const py = join(stage, `python${PYTHON_VERSION.split(".").slice(0, 2).join(".")}`);
  writeFileSync(py, pythonStub(state));
  chmodSync(py, 0o755);
  const tgz = join(state, "py.tar.gz");
  const tar = Bun.spawnSync(["tar", "-czf", tgz, "-C", join(sb, "stage"), "python"]);
  if (tar.exitCode !== 0) throw new Error(`tar: ${tar.stderr.toString()}`);
  const sum = new Bun.CryptoHasher("sha256").update(readFileSync(tgz)).digest("hex");
  writeFileSync(join(repo, "jev", "h2o", "install.sh"), REAL.script.replace(`PYTHON_SHA256=${PYTHON_SHA256}`, `PYTHON_SHA256=${sum}`));
  writeFileSync(join(repo, "jev", "h2o", "serve.py"), REAL.serve);
  writeFileSync(join(repo, "jev", "h2o", "requirements-macos-arm64.txt"), REAL.requirements);
  writeFileSync(join(repo, "jev", "h2o", "com.openbrain.h2o-tier.plist.example"), REAL.template);
  writeFileSync(join(repo, "jev", "contract.py"), REAL.contract);
  for (const [name, text] of [["uname", UNAME_STUB], ["curl", CURL_STUB], ["launchctl", LAUNCHCTL_STUB]] as const) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(state, "uname-s"), "Darwin\n");
  writeFileSync(join(state, "uname-m"), "arm64\n");
  writeFileSync(join(state, "python-version"), `${PYTHON_VERSION}\n`);
  writeFileSync(join(state, "info"), PINNED_INFO);
  writeFileSync(join(state, "calls"), "");
  const label = o.label ?? LABEL;
  const agents = join(home, "Library", "LaunchAgents");
  return {
    sb, state, repo, script: join(repo, "jev", "h2o", "install.sh"), home, dir: join(home, ".local", "share", "open-brain", "h2o-tier"), agents,
    log: join(home, "Library", "Logs", `${label}.log`), plist: join(agents, `${label}.plist`), label,
    // HF_HOME: a cache the caller's shell names is not the agent's, so the fetch must not see it.
    env: { PATH: `${bin}:${TOOLS}`, HOME: home, TMPDIR: sb, S: state, HF_HOME: "/elsewhere" },
  };
};
type Result = { code: number; out: string; err: string; calls: string[]; unexpected: string };
/** Run the script. `real` leaves the label and the port at the script's defaults, the tier's own, and is for `--check` alone. */
const run = (b: Box, args: string[] = [], o: { real?: boolean; umask?: string } = {}): Result => {
  if (o.real && !args.includes("--check")) throw new Error("the tier's own label is for --check alone");
  writeFileSync(join(b.state, "calls"), "");
  const all = o.real ? ["--wait", "2", ...args] : ["--wait", "2", "--label", b.label, "--port", PORT, ...args];
  const argv = o.umask ? ["/bin/bash", "-c", `umask ${o.umask}; exec /bin/bash "$0" "$@"`, b.script, ...all] : ["/bin/bash", b.script, ...all];
  const p = Bun.spawnSync(argv, { env: b.env, cwd: b.sb, stdout: "pipe", stderr: "pipe" });
  const u = join(b.state, "unexpected");
  return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString(), calls: read(join(b.state, "calls")).split("\n").filter(Boolean), unexpected: existsSync(u) ? read(u) : "" };
};
const set = (b: Box, name: string, text = "1\n"): void => writeFileSync(join(b.state, name), text);
const unset = (b: Box, name: string): void => rmSync(join(b.state, name), { force: true });
const dirs = (b: Box, prefix: string): string[] => existsSync(b.dir) ? readdirSync(b.dir).filter((n) => n.startsWith(prefix)).sort() : [];
const backups = (b: Box): string[] => existsSync(join(b.dir, "backups")) ? readdirSync(join(b.dir, "backups")).sort() : [];
const called = (r: Result, start: string): string[] => r.calls.filter((c) => c.startsWith(start));
/** Every file under a directory with its size and modification time: what "changes nothing" is read against. */
const tree = (d: string): string => {
  if (!existsSync(d)) return "(absent)";
  const out: string[] = [];
  const walk = (p: string): void => {
    for (const n of readdirSync(p).sort()) {
      const f = join(p, n);
      const st = statSync(f);
      if (st.isDirectory()) { out.push(`${f}/`); walk(f); } else out.push(`${f} ${st.size} ${st.mtimeMs}`);
    }
  };
  walk(d);
  return out.join("\n");
};
const xml = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
/** The template filled as the script is meant to fill it, written here from the template alone. */
const filled = (b: Box, env: string, app: string, port = PORT, log = b.log, label = b.label): string =>
  REAL.template.replaceAll("__LABEL__", xml(label)).replaceAll("__PYTHON__", xml(join(b.dir, env, "python", "bin", "python3.14")))
    .replaceAll("__SERVE_PY__", xml(join(b.dir, app, "serve.py"))).replaceAll("__PORT__", port).replaceAll("__LOG__", xml(log));
const lint = (file: string): boolean => !existsSync("/usr/bin/plutil") || Bun.spawnSync(["/usr/bin/plutil", "-lint", file]).exitCode === 0;

// ── the suite's own guard: the stubs are what a row's PATH finds ──────────────────────────────────────────────────
{
  const b = sandbox({ name: "guard" });
  const found = Bun.spawnSync(["/bin/bash", "-c", "command -v launchctl; command -v curl; command -v uname"], { env: b.env }).stdout.toString().trim().split("\n");
  const bin = join(b.sb, "bin");
  if (found.length !== 3 || !found.every((f) => dirname(f) === bin)) throw new Error(`the stubs are not what PATH finds (${found}): stopping before any row runs the script`);
  ok(true, "launchctl, curl and uname resolve to the stubs");
}

// ── what the script pins, held to the files beside it ─────────────────────────────────────────────────────────────
{
  const names = REAL.requirements.split("\n").filter((l) => /^[A-Za-z0-9]/.test(l));
  ok(names.length === 52 && names.every((l) => /^[A-Za-z0-9._-]+==[0-9][^\s]* \\$/.test(l)), `the list: 52 packages, each an exact version (${names.length})`);
  const blocks = REAL.requirements.split(/\n(?=[A-Za-z0-9])/).slice(1);
  ok(blocks.length === 52 && blocks.every((bl) => /^\S+ \\\n( {4}--hash=sha256:[0-9a-f]{64}( \\)?\n?)+$/.test(bl)), "the list: every package carries hashes and nothing else");
  ok(new Set(names.map((l) => l.split("==")[0].toLowerCase().replace(/[-_.]+/g, "-"))).size === 52, "the list: no package twice");
  ok(/^# .*CPython 3\.14\.11/m.test(REAL.requirements) && PYTHON_VERSION === "3.14.11", "the list's header names the Python the script pins");
  for (const k of ["__LABEL__", "__PYTHON__", "__SERVE_PY__", "__PORT__", "__LOG__"]) ok(REAL.template.includes(k), `the template holds ${k}`);
  ok(/<array>\s*<string>__PYTHON__<\/string>\s*<string>-I<\/string>\s*<string>__SERVE_PY__<\/string>\s*<\/array>/.test(REAL.template), "the template runs the Python isolated, on serve.py alone");
  ok(/<key>HF_HUB_OFFLINE<\/key>\s*<string>1<\/string>/.test(REAL.template), "the template starts the tier offline");
  ok(!/<!--(?:(?!-->)[\s\S])*__[A-Z_]+__(?:(?!-->)[\s\S])*-->/.test(REAL.template), "no placeholder inside a comment, where a path holding -- would end the plist's XML");
  ok(REAL.serve.includes('REVISION = os.environ.get("H2O_REVISION", "v1.2.3")'), "serve.py's default revision is v1.2.3, the tag the script's commit is");
}

// ── refusals: exit 2, nothing made, nothing asked of the network or launchd ────────────────────────────────────────
for (const [args, words, prep] of [
  [["--port", "0"], "--port is a port number", null],
  [["--port", "65536"], "--port is a port number", null],
  [["--port", "80a"], "--port is a port number", null],
  [["--wait", "0"], "--wait is a number of seconds", null],
  [["--label", "a b"], "--label is letters", null],
  [["--label", ""], "--label is letters", null],
  [["--dir", "relative/dir"], "is not an absolute path", null],
  [["--agents", "agents"], "is not an absolute path", null],
  [["--log", "a\nb"], "is not an absolute path", null],
  [["--log", "/a\nb"], "a path holds a line break", null],
  [["--dir"], "--dir takes a value", null],
  [["--frobnicate"], "no option --frobnicate", null],
  [[], "this is Linux x86_64", (b: Box) => { set(b, "uname-s", "Linux\n"); set(b, "uname-m", "x86_64\n"); }],
  [[], "this is Darwin x86_64", (b: Box) => set(b, "uname-m", "x86_64\n")],
  [[], "contract.py is not a readable file", (b: Box) => rmSync(join(b.repo, "jev", "contract.py"))],
  [[], "requirements-macos-arm64.txt is not a readable file", (b: Box) => rmSync(join(b.repo, "jev", "h2o", "requirements-macos-arm64.txt"))],
  [[], "launchctl is not on PATH", (b: Box) => rmSync(join(b.sb, "bin", "launchctl"))],
] as [string[], string, ((b: Box) => void) | null][]) {
  for (const mode of [[], ["--check"]]) {
    const b = sandbox();
    prep?.(b);
    const r = run(b, [...mode, ...args]);
    const why = `${JSON.stringify(args)}${mode.length ? " --check" : ""}${prep ? `, ${words}` : ""}`;
    ok(r.code === 2 && r.err.includes(words), `${why}: exit 2, said (${r.code}: ${r.err.trim()})`);
    ok(!existsSync(b.dir) && !existsSync(b.agents) && called(r, "curl").length === 0 && called(r, "launchctl").length === 0 && called(r, "python").length === 0, `${why}: nothing made, nothing asked`);
  }
}
{
  const b = sandbox();
  const r = run(b, ["--help"]);
  ok(r.code === 0 && r.out.includes("--check") && r.out.includes("--wait SECONDS") && !r.out.includes("set -euo") && !/^#/m.test(r.out), `--help: the header's text, exit 0 (${r.code})`);
  ok(!existsSync(b.dir) && r.calls.length === 0, "--help: nothing made, nothing asked");
}

// ── a first install ───────────────────────────────────────────────────────────────────────────────────────────────
{
  const b = sandbox();
  const c0 = run(b, ["--check"]);
  ok(c0.code === 1 && (c0.out.match(/DIFFERS/g) ?? []).length === 7 && c0.out.includes("not as pinned"), `check, nothing installed: exit 1, all seven rows differ (${c0.code})`);
  ok(!existsSync(b.dir) && !existsSync(b.agents), "check, nothing installed: nothing made");

  const r = run(b);
  ok(r.code === 0 && r.unexpected === "", `install: exit 0 (${r.code}: ${r.err.trim()} ${r.unexpected})`);
  const [env] = dirs(b, "env-");
  const [app] = dirs(b, "app-");
  ok(dirs(b, "env-").length === 1 && /^env-[0-9a-f]{12}$/.test(env) && dirs(b, "app-").length === 1 && /^app-[0-9a-f]{12}$/.test(app), `install: one environment and one copy, each named by an id (${dirs(b, "")})`);
  ok(existsSync(join(b.dir, env, ".complete")) && !existsSync(join(b.dir, env, "python.tar.gz")), "install: the environment is marked whole, its archive gone");
  const fetched = called(r, "curl").filter((c) => c.includes("python-build-standalone"));
  ok(fetched.length === 1 && fetched[0] === `curl https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_BUILD}/cpython-${PYTHON_VERSION}%2B${PYTHON_BUILD}-aarch64-apple-darwin-install_only.tar.gz`, `install: the Python fetched once, the pinned build (${fetched})`);
  const pip = called(r, "python -I -m pip install");
  const req = join(b.repo, "jev", "h2o", "requirements-macos-arm64.txt");
  ok(pip.length === 1 && pip[0] === `python -I -m pip install --isolated --quiet --disable-pip-version-check --no-input --no-deps --require-hashes --only-binary :all: -r ${req}`, `install: pip once, isolated, by hash, wheels only, no dependencies of its own choosing (${pip})`);
  ok(read(join(b.dir, app, "serve.py")) === REAL.serve && read(join(b.dir, app, "contract.py")) === REAL.contract && readdirSync(join(b.dir, app)).length === 2, "install: serve.py and contract.py copied, nothing else beside them");
  const fetches = r.calls.filter((c) => c.startsWith("fetch "));
  ok(fetches.length === 2 && fetches[0].startsWith("fetch offline=1 ") && fetches[1].startsWith("fetch offline=0 "), `install, weights not cached: asked offline, then fetched (${fetches})`);
  ok(fetches.every((f) => f.includes(`home=${b.home} hfhome=unset serve=${join(b.dir, app, "serve.py")}`)), "install: the fetch runs the copy of serve.py, with the home and none of the caller's cache settings");
  ok(read(b.plist) === filled(b, env, app), "install: the plist is the template with its five placeholders filled");
  ok(lint(b.plist) && (statSync(b.plist).mode & 0o777) === 0o644, "install: plutil reads the plist, mode 644");
  ok(read(join(b.state, "loaded")) === read(b.plist), "install: the plist is what launchd was given");
  const order = r.calls.filter((c) => /^launchctl (bootout|bootstrap)/.test(c) || c.includes("pip install") || c.startsWith("fetch offline=0"));
  ok(order.length === 4 && order[0].includes("pip install") && order[1].startsWith("fetch") && order[2].startsWith("launchctl bootout gui/") && order[3] === `launchctl bootstrap gui/${process.getuid?.()} ${b.plist}`, `install: the environment, the weights, then the switch (${order.map((c) => c.slice(0, 40))})`);
  ok(backups(b).length === 0, "install with no plist before: nothing to back up");
  ok(r.out.includes(`revision ${MODEL_REVISION}`) && r.out.includes(`weights ${WEIGHTS_SHA256}`), "install: says the revision and weights the tier answered");
  ok(existsSync(dirname(b.log)), "install: the log's directory is there for launchd");

  // check: as pinned, and it changes nothing
  const before = tree(b.home);
  const c = run(b, ["--check"]);
  ok(c.code === 0 && (c.out.match(/ ok /g) ?? []).length === 7 && !c.out.includes("DIFFERS") && c.out.includes("as pinned."), `check after install: exit 0, seven rows ok (${c.code}: ${c.out})`);
  ok(tree(b.home) === before, "check: no file made, changed or touched");
  ok(c.calls.every((x) => /^(launchctl print |curl http:\/\/127\.0\.0\.1:8922\/(health|info)$|python -I -c )/.test(x)) && !c.calls.some((x) => /pip|snapshot|fetch/.test(x)), `check: asks launchd and the tier, loads and fetches nothing (${c.calls})`);

  // The tier's own label and port are the defaults, with the log's own name: read through --check alone.
  const none = run(b, ["--check"], { real: true });
  ok(none.code === 1 && none.out.includes(`plist        DIFFERS  ${join(b.agents, `${REAL_LABEL}.plist`)} is not there`) && none.calls.some((x) => x.startsWith("launchctl print gui/") && x.endsWith(`/${REAL_LABEL}`)) && none.calls.includes("curl http://127.0.0.1:8022/health"),
    `check with no label or port named: the tier's own label, plist and port (${none.out})`);
  writeFileSync(join(b.agents, `${REAL_LABEL}.plist`), filled(b, env, app, "8022", join(b.home, "Library", "Logs", "ob1-h2o-tier.log"), REAL_LABEL));
  ok(/plist +ok/.test(run(b, ["--check"], { real: true }).out), "the tier's own label logs to ob1-h2o-tier.log, as it always has");
  rmSync(join(b.agents, `${REAL_LABEL}.plist`));

  // a second install: nothing to do
  const whole = tree(b.home);
  const again = run(b);
  ok(again.code === 0 && again.out.includes("Nothing to do"), `install again: exit 0, nothing to do (${again.code})`);
  ok(called(again, "launchctl boot").length === 0 && called(again, "python -I -m pip").length === 0 && !again.calls.some((x) => x.includes("python-build-standalone")) && backups(b).length === 0, "install again: the tier is not restarted, nothing fetched or installed, no backup");
  ok(again.calls.filter((x) => x.startsWith("fetch ")).join() === `fetch offline=1 home=${b.home} hfhome=unset serve=${join(b.dir, app, "serve.py")}`, "install again, weights cached: asked offline alone");
  ok(tree(b.home) === whole && read(b.plist) === filled(b, env, app), "install again: no file made, changed or touched");

  // ── the environment's Python removed: check names the path, install repairs it ──────────────────────────────────
  const py = join(b.dir, env, "python", "bin", "python3.14");
  rmSync(join(b.dir, env, "python"), { recursive: true });
  const gone = run(b, ["--check"]);
  ok(gone.code === 1 && gone.out.includes(`python       DIFFERS  ${py} is not there`) && gone.out.includes("packages     DIFFERS  not read"), `Python removed, check: exit 1, names the missing path (${gone.out})`);
  ok(/serve\.py +ok/.test(gone.out) && /plist +ok/.test(gone.out) && /tier +ok/.test(gone.out), "Python removed, check: what still matches still reads ok (the process outlives its files)");
  const fix = run(b);
  const aside = dirs(b, `${env}.broken-`);
  ok(fix.code === 0 && aside.length === 1 && existsSync(py) && existsSync(join(b.dir, env, ".complete")), `Python removed, install: made again, the damaged directory moved aside, exit 0 (${fix.code}: ${fix.err.trim()})`);
  ok(called(fix, "python -I -m pip install").length === 1 && called(fix, "launchctl bootout").length === 1 && called(fix, "launchctl bootstrap").length === 1, "Python removed, install: installed again, and the tier started again though the plist did not change");
  ok(backups(b).length === 1 && read(join(b.dir, "backups", backups(b)[0])) === filled(b, env, app), "Python removed, install: the plist in place was copied first");
  ok(run(b, ["--check"]).code === 0, "Python removed, install: check reads as pinned again");

  // ── a package that is not the pinned one ────────────────────────────────────────────────────────────────────────
  const inst = join(b.dir, env, "installed");
  const pinned = read(inst);
  writeFileSync(inst, pinned.replace("numpy==2.6.0", "numpy==2.5.9").replace(/^torch==.*\n/m, ""));
  set(b, "extra-package", "left-pad==1.0.0\n");
  const drift = run(b, ["--check"]);
  ok(drift.code === 1 && /python +ok/.test(drift.out) && /packages +DIFFERS .*numpy==2\.6\.0 pinned; .*numpy==2\.5\.9 installed/.test(drift.out) && drift.out.includes("torch==2.14.0 pinned") && drift.out.includes("left-pad==1.0.0 installed"),
    `packages drifted, check: exit 1, names each: a version moved, one missing, one unpinned (${drift.out})`);
  unset(b, "extra-package");
  const redo = run(b);
  ok(redo.code === 0 && dirs(b, `${env}.broken-`).length === 2 && read(inst) === pinned, `packages drifted, install: the environment made again (${redo.code}: ${redo.err.trim()})`);

  // ── a copy that is no longer the checkout's file ────────────────────────────────────────────────────────────────
  for (const f of ["serve.py", "contract.py"]) {
    const copy = join(b.dir, app, f);
    const was = read(copy);
    writeFileSync(copy, `${was}\n# edited where it was installed\n`);
    const c = run(b, ["--check"]);
    ok(c.code === 1 && c.out.includes(`${copy} is not this checkout's ${f}`), `an installed ${f} edited in place, check: exit 1, said (${c.out})`);
    const r = run(b);
    ok(r.code === 0 && read(copy) === was && called(r, "launchctl bootstrap").length === 1, `an installed ${f} edited in place, install: copied again and the tier started again (${r.code}: ${r.err.trim()})`);
  }

  // ── another Python than the pinned one ──────────────────────────────────────────────────────────────────────────
  set(b, "python-version", "3.14.10\n");
  const ver = run(b, ["--check"]);
  ok(ver.code === 1 && ver.out.includes(`is Python 3.14.10, not the pinned ${PYTHON_VERSION}`), `another Python version, check: exit 1, says both (${ver.out})`);
  set(b, "python-version", `${PYTHON_VERSION}\n`);

  // ── serve.py moves in the checkout ──────────────────────────────────────────────────────────────────────────────
  const oldPlist = read(b.plist);
  writeFileSync(join(b.repo, "jev", "h2o", "serve.py"), `${REAL.serve}\n# a later serve.py\n`);
  const moved = run(b, ["--check"]);
  ok(moved.code === 1 && /python +ok/.test(moved.out) && /packages +ok/.test(moved.out) && /serve\.py +DIFFERS .*app-[0-9a-f]{12}\/serve\.py is not there/.test(moved.out) && /plist +DIFFERS .* 2 line\(s\) differ/.test(moved.out),
    `serve.py moved, check: the environment ok, serve.py and the plist differ (${moved.out})`);
  const nb = backups(b).length;
  const up = run(b);
  const apps = dirs(b, "app-");
  const app2 = apps.find((a) => a !== app) ?? "";
  ok(up.code === 0 && apps.length === 2 && dirs(b, "env-").filter((e) => !e.includes(".broken-")).length === 1, `serve.py moved, install: a second copy, the same environment (${up.code}: ${apps})`);
  ok(read(join(b.dir, app, "serve.py")) === REAL.serve && read(join(b.dir, app2, "serve.py")).endsWith("# a later serve.py\n"), "serve.py moved, install: the earlier copy is untouched, so the plist it replaced still runs what it ran");
  ok(called(up, "python -I -m pip install").length === 0 && !up.calls.some((x) => x.includes("python-build-standalone")), "serve.py moved, install: the environment is not made again");
  ok(read(b.plist) === filled(b, env, app2) && backups(b).length === nb + 1 && read(join(b.dir, "backups", backups(b).at(-1) ?? "")) === oldPlist, "serve.py moved, install: the new plist in place, the old one copied byte for byte");
  ok(up.out.includes(`no longer used by this plist: ${join(b.dir, app)}`), "serve.py moved, install: says which directory the plist no longer uses");

  // ── a plist that can't start: the old one is put back ───────────────────────────────────────────────────────────
  const good = read(b.plist);
  writeFileSync(join(b.repo, "jev", "h2o", "serve.py"), `${REAL.serve}\n# a serve.py that exits at its start\n`);
  set(b, "cannot-start", "PLACEHOLDER\n");
  const dry = run(b, ["--check"]);
  const app3id = /(app-[0-9a-f]{12})\/serve\.py is not there/.exec(dry.out)?.[1] ?? "none";
  set(b, "cannot-start", `${app3id}\n`);
  const nb2 = backups(b).length;
  const bad = run(b);
  ok(bad.code === 1 && bad.err.includes("exited with code 78 at its start") && bad.err.includes("the plist it replaced is back") && bad.err.includes("the tier it starts answers"), `a plist that can't start: exit 1, says the code and that the old plist is back (${bad.code}: ${bad.err.trim()})`);
  ok(read(b.plist) === good && read(join(b.state, "loaded")) === good, "a plist that can't start: the old plist is in place, byte for byte, and loaded");
  ok(backups(b).length === nb2 + 1 && readdirSync(b.agents).join() === `${b.label}.plist`, "a plist that can't start: one backup more, no stray file beside the plist");
  const boots = bad.calls.filter((x) => /^launchctl boot/.test(x)).map((x) => x.split(" ")[1]);
  ok(boots.join() === "bootout,bootstrap,bootout,bootstrap", `a plist that can't start: unloaded, the new loaded, unloaded, the old loaded (${boots})`);
  // It gives up when the program has exited, not at the end of --wait.
  const t78 = Date.now();
  const quick = run(b, ["--wait", "40"]);
  ok(quick.code === 1 && quick.err.includes("exited with code 78") && Date.now() - t78 < 20_000, `a program that has exited is not waited on for --wait's 40 s (${Date.now() - t78} ms)`);
  const after = run(b, ["--check"]);
  ok(after.code === 1 && after.out.includes("tier         ok") && /plist +DIFFERS/.test(after.out), `after it: the old tier answers, and check says the plist is not this checkout's (${after.out})`);

  // the same, with a tier that neither answers nor exits: it waits --wait, then puts the old one back
  set(b, "hangs");
  const t0 = Date.now();
  const hung = run(b);
  ok(hung.code === 1 && hung.err.includes("did not answer within 2 s") && read(b.plist) === good && Date.now() - t0 >= 2000, `a tier that never answers: waited, exit 1, the old plist back (${hung.code}: ${hung.err.trim()})`);
  unset(b, "hangs");

  // /info names other weights
  unset(b, "cannot-start");
  set(b, "info", PINNED_INFO.replace(WEIGHTS_SHA256, "0".repeat(64)));
  const w = run(b);
  ok(w.code === 1 && w.err.includes(`does not name the pinned weights ${WEIGHTS_SHA256}`) && read(b.plist) === good, `a tier answering other weights: exit 1, said, the old plist back (${w.code}: ${w.err.trim()})`);
  set(b, "info", PINNED_INFO.replace(MODEL_REVISION, "f".repeat(40)));
  const rv = run(b, ["--check"]);
  ok(rv.code === 1 && rv.out.includes(`does not name the pinned revision ${MODEL_REVISION}`), `check, a tier at another revision: exit 1, said (${rv.out})`);
  set(b, "info", JSON.stringify(JSON.parse(PINNED_INFO), null, 1));
  ok(run(b, ["--check"]).out.includes("does not name the pinned revision"), "check, /info in another form than serve.py's: read as not pinned, never as fine");
  set(b, "info", PINNED_INFO);

  // launchd refuses the new plist
  set(b, "refused", `${app3id}\n`);
  const ref = run(b);
  ok(ref.code === 1 && ref.err.includes("launchd would not load") && read(b.plist) === good && read(join(b.state, "loaded")) === good, `launchd refuses the new plist: exit 1, the old one back and loaded (${ref.code}: ${ref.err.trim()})`);
  unset(b, "refused");

  // the agent will not unload
  set(b, "stuck");
  const st = run(b);
  ok(st.code === 1 && st.err.includes("would not unload") && read(b.plist) === good, `the agent will not unload: exit 1, the old plist's bytes back (${st.code}: ${st.err.trim()})`);
  unset(b, "stuck");

  // and with nothing in the way, the same command goes through
  const fine = run(b);
  ok(fine.code === 0 && read(b.plist) === filled(b, env, app3id), `the same install with nothing in the way: exit 0 (${fine.code}: ${fine.err.trim()})`);

  // Everything as pinned but the tier's answer: that is not "nothing to do".
  set(b, "info", PINNED_INFO.replace(WEIGHTS_SHA256, "0".repeat(64)));
  const drifted = run(b);
  ok(drifted.code === 1 && !drifted.out.includes("Nothing to do") && called(drifted, "launchctl bootstrap").length >= 1 && drifted.err.includes("does not name the pinned weights"), `the plist as pinned over a tier answering other weights: started again, and exit 1 when it still does (${drifted.code}: ${drifted.out})`);
  set(b, "info", PINNED_INFO);
}

// ── a caller's umask does not reach the plist ─────────────────────────────────────────────────────────────────────
for (const umask of ["002", "077"]) {
  const b = sandbox();
  const r = run(b, [], { umask });
  ok(r.code === 0 && (statSync(b.plist).mode & 0o777) === 0o644, `under umask ${umask}: the plist is mode 644, which launchd loads (${r.code}: ${existsSync(b.plist) ? (statSync(b.plist).mode & 0o777).toString(8) : "none"})`);
}

// ── an offline answer that names a directory without the weights is not "cached" ──────────────────────────────────
{
  const b = sandbox();
  mkdirSync(join(b.state, "snap"));
  set(b, "snap-without-weights");
  const r = run(b);
  const fetches = r.calls.filter((c) => c.startsWith("fetch "));
  ok(r.code === 0 && fetches.length === 2 && fetches[1].startsWith("fetch offline=0 ") && r.out.includes("weights: fetched."), `a cache holding the revision but not its weights: fetched (${r.code}: ${fetches})`);
}

// ── a first install that fails leaves no plist ────────────────────────────────────────────────────────────────────
{
  const b = sandbox();
  set(b, "cannot-start", "env-\n");
  const r = run(b);
  ok(r.code === 1 && r.err.includes("there was no plist before this run, so none is left") && !existsSync(b.plist) && !existsSync(join(b.state, "loaded")), `a first install whose tier can't start: exit 1, no plist left, nothing loaded (${r.code}: ${r.err.trim()})`);
  ok(dirs(b, "env-").length === 1 && existsSync(join(b.dir, dirs(b, "env-")[0], ".complete")), "and the environment it made is kept for the next run");
}

// ── another process on the port ───────────────────────────────────────────────────────────────────────────────────
{
  const b = sandbox();
  set(b, "squatter");
  const r = run(b);
  ok(r.code === 1 && r.err.includes("another process holds the port") && !existsSync(b.plist) && called(r, "launchctl bootstrap").length === 0, `something else answers on the port: exit 1, nothing loaded (${r.code}: ${r.err.trim()})`);
}

// ── failures before the switch: the plist and the agent are never touched ─────────────────────────────────────────
for (const [why, flag, words, envLeft] of [
  ["the Python can't be fetched", "download-fails", "could not be fetched from github.com", false],
  ["pip fails", "pip-fails", "could not be installed as pinned", false],
  ["the environment does not import", "import-fails", "does not import what serve.py needs", false],
  ["the weights can't be fetched", "fetch-fails", "the weights could not be fetched", true],
] as const) {
  const b = sandbox();
  mkdirSync(b.agents, { recursive: true });
  writeFileSync(b.plist, "a plist made by hand\n");
  set(b, "loaded", "a plist made by hand\n");
  set(b, flag);
  const r = run(b);
  ok(r.code === 1 && r.err.includes(words), `${why}: exit 1, said (${r.code}: ${r.err.trim()})`);
  ok(read(b.plist) === "a plist made by hand\n" && read(join(b.state, "loaded")) === "a plist made by hand\n" && called(r, "launchctl boot").length === 0 && backups(b).length === 0, `${why}: the plist and the agent untouched`);
  ok(dirs(b, "env-").length === (envLeft ? 1 : 0) && (envLeft || r.err.includes("removed the unfinished")), `${why}: ${envLeft ? "the finished environment kept" : "no unfinished environment left"} (${dirs(b, "env-")})`);
  unset(b, flag);
  const again = run(b);
  ok(again.code === 0 && backups(b).length === 1 && read(join(b.dir, "backups", backups(b)[0])) === "a plist made by hand\n", `${why}, then run again: exit 0, the hand-made plist copied before it was replaced (${again.code}: ${again.err.trim()})`);
}
{
  // An archive that is not the pinned one is not unpacked.
  const b = sandbox();
  writeFileSync(join(b.state, "py.tar.gz"), "not the archive\n");
  const r = run(b);
  ok(r.code === 1 && r.err.includes(`not the pinned`) && r.err.includes("not unpacked") && dirs(b, "env-").length === 0 && called(r, "python").length === 0, `an archive with another sha256: exit 1, not unpacked, nothing run from it (${r.code}: ${r.err.trim()})`);
}
{
  // A build killed part-way leaves a directory with no mark: the next run moves it aside and builds whole.
  const b = sandbox();
  const first = run(b);
  const [env] = dirs(b, "env-");
  rmSync(join(b.dir, env, ".complete"));
  const c = run(b, ["--check"]);
  ok(first.code === 0 && c.code === 1 && c.out.includes("is a build that did not finish"), `an environment with no mark, check: a build that did not finish (${c.out})`);
  const r = run(b);
  ok(r.code === 0 && dirs(b, `${env}.broken-`).length === 1 && existsSync(join(b.dir, env, ".complete")), `an environment with no mark, install: moved aside and made whole (${r.code})`);
}

// ── the plist's edit: values that XML or a pattern would read ─────────────────────────────────────────────────────
{
  const b = sandbox({ label: "test.ob1.tier-2_b" });
  const dir = join(b.sb, "a&b <c> | \\1 & d");
  const agents = join(b.sb, "agents & more");
  const log = join(b.sb, "logs", "a<b>&.log");
  const r = run(b, ["--dir", dir, "--agents", agents, "--log", log]);
  const plist = join(agents, `${b.label}.plist`);
  ok(r.code === 0, `odd paths: exit 0 (${r.code}: ${r.err.trim()})`);
  const text = existsSync(plist) ? read(plist) : "";
  const env = readdirSync(dir).find((n) => n.startsWith("env-")) ?? "";
  const app = readdirSync(dir).find((n) => n.startsWith("app-")) ?? "";
  const want = REAL.template.replaceAll("__LABEL__", b.label).replaceAll("__PYTHON__", xml(join(dir, env, "python", "bin", "python3.14")))
    .replaceAll("__SERVE_PY__", xml(join(dir, app, "serve.py"))).replaceAll("__PORT__", PORT).replaceAll("__LOG__", xml(log));
  ok(text === want, "odd paths: each value written once where its placeholder stood, & < > escaped, a backslash and a bar kept as they are");
  ok(text.includes("a&amp;b &lt;c&gt; | \\1 &amp; d") && !text.includes("a&b <c>") && lint(plist), "odd paths: escaped, and plutil reads the plist");
  ok((text.match(new RegExp(`<string>${PORT}</string>`, "g")) ?? []).length === 1 && text.includes(`<string>${b.label}</string>`) && (text.match(new RegExp(xml(log).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length === 2, "odd paths: the port once, the label, the log for both streams");
  ok(r.calls.includes(`curl http://127.0.0.1:${PORT}/health`) && r.calls.some((c) => c.startsWith(`launchctl bootout gui/`) && c.endsWith(`/${b.label}`)), "another label and port: asked of that port and that label");
  ok(!existsSync(b.dir) && !existsSync(b.plist), "another directory: nothing made in the default one");
  const c = run(b, ["--dir", dir, "--agents", agents, "--log", log, "--check"]);
  ok(c.code === 0, `odd paths, check: as pinned (${c.code}: ${c.out})`);
  ok(run(b, ["--dir", dir, "--agents", agents, "--log", log, "--check", "--port", "8930"]).out.includes("2 line(s) differ"), "check with another port: the plist differs by that line");
  ok(run(b, ["--dir", dir, "--agents", agents, "--check"]).out.includes(`4 line(s) differ`), "check with the log left to its default, <label>.log: the plist differs by its two log lines");
}

// ── a signal during the wait puts the old plist back ──────────────────────────────────────────────────────────────
{
  const b = sandbox();
  mkdirSync(b.agents, { recursive: true });
  writeFileSync(b.plist, "a plist made by hand\n");
  set(b, "loaded", "a plist made by hand\n");
  set(b, "cannot-start", "env-\n");
  set(b, "hangs");
  const p = Bun.spawn(["/bin/bash", b.script, "--wait", "60", "--label", b.label, "--port", PORT], { env: b.env, cwd: b.sb, stdout: "pipe", stderr: "pipe" });
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !read(join(b.state, "calls")).includes("launchctl bootstrap")) await Bun.sleep(50);
  await Bun.sleep(300);
  p.kill("SIGTERM");
  const code = await p.exited;
  const err = await new Response(p.stderr).text();
  ok(code === 143 && err.includes("stopped before the new tier had answered") && read(b.plist) === "a plist made by hand\n" && read(join(b.state, "loaded")) === "a plist made by hand\n", `SIGTERM while it waits for the new tier: exit 143, the old plist back and loaded (${code}: ${err.trim()})`);
}

console.log(`test-h2o-install: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

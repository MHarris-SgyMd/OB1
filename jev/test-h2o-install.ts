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
 * The stubs answer as the real things do where the script reads them. `launchctl print` is in the form macOS 27
 * gave four throwaway agents on 2026-12-29: one tab before `path`, `state`, `program` and `last exit code`, two
 * before each argument, `spawn scheduled` with `last exit code = 78: EX_CONFIG` for a program that can't be run and
 * `last terminating signal = Killed: 9` for one that was killed. `/health` is `ok`, `/info` serve.py's compact
 * JSON, pip an exit code. What a row decides is in files under the sandbox's `state/`: whether the weights are
 * cached, which plists can't start, what `/info` names; the comment on each stub names the files it reads, and
 * what a stub is asked and does not know goes to `state/unexpected`.
 *
 * Nothing here can reach the machine's own launchd or tier. PATH is the stubs and a directory of links to the
 * tools the script may use, with no system directory on it (macOS keeps the real `launchctl` in /bin), and the
 * suite stops before its first row unless `launchctl`, `curl` and `uname` resolve to the stubs. The script gives
 * one program the system's PATH, the Python it asks for the weights under `env -i`: that is the stub Python, which
 * calls neither `launchctl` nor `curl`. Every row that installs names a label and a port of the suite's own; the
 * tier's real label is used by `--check` alone.
 *
 *   cd jev && bun test-h2o-install.ts
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
// The stub Python. Its state directory is written into it: the script asks for the weights under `env -i`. Each
// call goes to state/calls, an argument of several lines as `<program>`. Its version is state/python-version. pip
// fails under state/pip-fails; else it notes the config file it was given (state/pip-config) and writes the list's
// names and versions as `installed` in the environment, which the packages' listing answers, state/extra-package
// after it. The import of what serve.py needs fails under state/import-fails. A snapshot notes what it was asked
// (a `fetch` line in state/calls, state/fetch-env) and answers state/snaps/<revision> after a line of some
// library's: offline it fails unless the weights are there or state/snap-without-weights is, and under
// state/snap-other-name answers another commit's directory; online it fails under state/fetch-fails, else makes
// the directory, and the weights in it unless state/fetch-empty is there. Anything else: state/unexpected, exit 9.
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
    printf '%s\\n' "\${PIP_CONFIG_FILE:-unset}" >> "$S/pip-config"
    req="\${!#}"
    awk '/^[A-Za-z0-9]/ { split($1, a, "=="); n = tolower(a[1]); gsub(/[-_.]+/, "-", n); print n "==" a[2] }' "$req" > "$envroot/installed" ;;
  *"importlib.metadata"*) cat "$envroot/installed"; [ ! -e "$S/extra-package" ] || cat "$S/extra-package" ;;
  *"import torch"*) [ ! -e "$S/import-fails" ] || exit 1 ;;
  *"serve.snapshot()"*)
    printf 'fetch offline=%s home=%s hfhome=%s serve=%s\\n' "\${HF_HUB_OFFLINE:-0}" "$HOME" "\${HF_HOME:-unset}" "\${!#}" >> "$S/calls"
    # As the cache does: a snapshot's directory is named by the revision asked for, the tag when none is given.
    snap="$S/snaps/\${H2O_REVISION:-v1.2.3}"
    printf '%s token=%s\\n' "\${H2O_REVISION:-none}" "\${HF_HUB_DISABLE_IMPLICIT_TOKEN:-unset}" >> "$S/fetch-env"
    # state/snap-other-name: the cache answers offline with a snapshot of another name, as a moved tag's would be.
    if [ "\${HF_HUB_OFFLINE:-0}" = 1 ] && [ -e "$S/snap-other-name" ]; then mkdir -p "$S/snaps/another-commit"; : > "$S/snaps/another-commit/model.safetensors"; echo "$S/snaps/another-commit"; exit 0; fi
    [ "\${HF_HUB_OFFLINE:-0}" = 1 ] || rm -f "$S/snap-other-name"
    if [ "\${HF_HUB_OFFLINE:-0}" = 1 ]; then [ -e "$snap/model.safetensors" ] || [ -e "$S/snap-without-weights" ] || exit 1
    else [ ! -e "$S/fetch-fails" ] || exit 1; mkdir -p "$snap"; [ -e "$S/fetch-empty" ] || : > "$snap/model.safetensors"; fi
    echo "some library's warning line"; echo "$snap" ;;
  *) echo "the stub python was asked something it does not know: $*" >> "$S/unexpected"; exit 9 ;;
esac
`;

// uname: -s and -m, from state/uname-s and state/uname-m.
const UNAME_STUB = `#!/bin/bash
case "$1" in -s) cat "$S/uname-s" ;; -m) cat "$S/uname-m" ;; *) echo "uname $*" >> "$S/unexpected" ;; esac
`;

// curl: the Python's archive, /health and /info; each call goes to state/calls, and the arguments of a /health or
// an /info to state/curl-args. The archive is state/py.tar.gz: state/download-fails ends the download with 22, and
// state/download-hold keeps it waiting. A loaded plist that holds a line of state/cannot-start starts no tier;
// with nothing loaded, state/squatter is another process on the port. /health answers `ok`, or state/health-text
// when that is there; /info answers state/info.
const CURL_STUB = `#!/bin/bash
url="\${!#}"
printf 'curl %s\\n' "$url" >> "$S/calls"
case "$url" in */health|*/info) printf '%s\\n' "$*" >> "$S/curl-args" ;; esac
serving() {
  if [ -e "$S/loaded" ]; then ! { [ -s "$S/cannot-start" ] && grep -q -F -f "$S/cannot-start" "$S/loaded"; }
  else [ -e "$S/squatter" ]; fi
}
case "$url" in
  *python-build-standalone*)
    out=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done
    [ ! -e "$S/download-fails" ] || exit 22
    # state/download-hold: the download waits until the row lets it go, a minute at most: an install whose suite
    # was killed outright fails its download then, where it would wait for ever.
    n=0; while [ -e "$S/download-hold" ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n + 1)); done
    [ ! -e "$S/download-hold" ] || exit 28
    cp "$S/py.tar.gz" "$out" ;;
  */health) serving || exit 7; if [ -e "$S/health-text" ]; then cat "$S/health-text"; else printf ok; fi ;;
  */info) serving || exit 7; cat "$S/info" ;;
  *) echo "curl $*" >> "$S/unexpected"; exit 9 ;;
esac
`;

// launchctl: print, bootout, bootstrap; each call goes to state/calls. state/loaded is the plist launchd holds and
// state/loaded-path where it was loaded from: `print` gives its program and arguments and, when it names one, its
// port (`JEV_PORT => N`, in an environment block that holds a `state` and a `path` of its own, two tabs in). A
// plist that can't start (it holds a line of state/cannot-start) is `spawn scheduled`, ended with 78 or, under
// state/killed, by a signal; under state/hangs it runs and never answers. state/agent-state is the state said,
// whatever the plist. An unload takes three seconds under state/slow-bootout, returns two seconds before the job
// is gone under state/late-unload, and leaves the job under state/stuck. A load is refused once under
// state/refuse-once, and every time for a plist that holds a line of state/refused. A load records the plist's
// real path, as launchd gave it for a plist loaded through a link, a doubled slash and a dot-dot (2026-12-29).
const LAUNCHCTL_STUB = `#!/bin/bash
printf 'launchctl %s\\n' "$*" >> "$S/calls"
case "$1" in
  print)
    [ -e "$S/loaded" ] || exit 113
    bad=0; if [ -s "$S/cannot-start" ] && grep -q -F -f "$S/cannot-start" "$S/loaded" && [ ! -e "$S/hangs" ]; then bad=1; fi
    state=running; [ "$bad" = 0 ] || state="spawn scheduled"; [ ! -e "$S/agent-state" ] || state="$(cat "$S/agent-state")"
    printf '%s = {\\n\\tactive count = 1\\n\\tpath = %s\\n\\ttype = LaunchAgent\\n\\tstate = %s\\n\\n' "$2" "$(cat "$S/loaded-path" 2>/dev/null)" "$state"
    args="$(awk '/<key>ProgramArguments<\\/key>/ { f = 1; next } f && /<\\/array>/ { exit } f && /<string>/ { sub(/^[^<]*<string>/, ""); sub(/<\\/string>.*$/, ""); print }' "$S/loaded" | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&amp;/\\&/g')"
    if [ -n "$args" ]; then
      printf '\\tprogram = %s\\n\\targuments = {\\n' "$(printf '%s\\n' "$args" | head -n 1)"
      printf '%s\\n' "$args" | while IFS= read -r a; do printf '\\t\\t%s\\n' "$a"; done
      printf '\\t}\\n\\n'
    fi
    port="$(awk '/<key>JEV_PORT<\\/key>/ { f = 1; next } f { sub(/^[^<]*<string>/, ""); sub(/<\\/string>.*$/, ""); print; exit }' "$S/loaded")"
    printf '\\tenvironment = {\\n\\t\\tstate = active\\n\\t\\tpath = /elsewhere\\n'
    [ -z "$port" ] || printf '\\t\\tJEV_PORT => %s\\n' "$port"
    printf '\\t}\\n\\truns = 1\\n'
    if [ "$bad" = 0 ]; then printf '\\tpid = 4242\\n\\tlast exit code = (never exited)\\n'
    elif [ -e "$S/killed" ]; then printf '\\tlast terminating signal = Killed: 9\\n'
    else printf '\\tlast exit code = 78: EX_CONFIG\\n'; fi
    echo '}' ;;
  bootout) [ -e "$S/loaded" ] || exit 3; [ ! -e "$S/slow-bootout" ] || sleep 3
    # state/late-unload: the call returns and the job is gone two seconds later.
    if [ -e "$S/late-unload" ]; then ( sleep 2; rm -f "$S/loaded" "$S/loaded-path" ) > /dev/null 2>&1 &
    elif [ ! -e "$S/stuck" ]; then rm -f "$S/loaded" "$S/loaded-path"; fi ;;
  bootstrap)
    [ ! -e "$S/loaded" ] || exit 37
    if [ -e "$S/refuse-once" ]; then rm -f "$S/refuse-once"; exit 5; fi
    if [ -s "$S/refused" ] && grep -q -F -f "$S/refused" "$3"; then exit 5; fi
    # launchd reports the plist's real path: links followed, a doubled slash and a dot-dot gone.
    cp "$3" "$S/loaded"; printf '%s/%s\\n' "$(cd -P "$(dirname "$3")" && pwd -P)" "$(basename "$3")" > "$S/loaded-path" ;;
  *) echo "launchctl $*" >> "$S/unexpected"; exit 9 ;;
esac
`;

// ── a sandbox ─────────────────────────────────────────────────────────────────────────────────────────────────────
// The tools the script and the stubs may use, linked into one directory: PATH holds it and the stubs, and no
// system directory, so a `launchctl` or `curl` the suite did not write is not found at all.
const TOOLS = join(root, "tools");
mkdirSync(TOOLS);
for (const name of ["awk", "sed", "diff", "cmp", "tar", "gzip", "env", "id", "shasum", "sha256sum", "cut", "tr", "head", "tail", "dirname", "basename", "wc", "sort", "grep", "cat", "cp", "mv", "rm", "mkdir", "date", "sleep", "chmod", "ln", "readlink"]) {
  const at = ["/usr/bin", "/bin"].map((d) => join(d, name)).find((f) => existsSync(f));
  if (at) symlinkSync(at, join(TOOLS, name));
}
/** The label and port every installing row uses: never the tier's own. */
const LABEL = "test.ob1.h2o-install";
const PORT = "8922";
const REAL_LABEL = "com.openbrain.h2o-tier";
const URL_ = `http://127.0.0.1:${PORT}`;

type Box = { sb: string; state: string; repo: string; script: string; home: string; dir: string; agents: string; log: string; plist: string; label: string; env: Record<string, string> };
let boxN = 0;
const sandbox = (o: { label?: string; name?: string; noPython?: boolean } = {}): Box => {
  const sb = join(root, o.name ?? `box${++boxN}`);
  const state = join(sb, "state");
  const repo = join(sb, "repo");
  const home = join(sb, "home");
  const bin = join(sb, "bin");
  for (const d of [state, join(repo, "jev", "h2o"), home, bin]) mkdirSync(d, { recursive: true });
  // The stub Python's archive, in the layout of python-build-standalone's: python/bin/python3.14.
  const stage = join(sb, "stage", "python", "bin");
  mkdirSync(stage, { recursive: true });
  const py = join(stage, o.noPython ? "another-program" : `python${PYTHON_VERSION.split(".").slice(0, 2).join(".")}`);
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
    // HF_HOME: a cache the caller's shell names is not the agent's, so the weights' step must not see it.
    env: { PATH: `${bin}:${TOOLS}`, HOME: home, TMPDIR: sb, S: state, HF_HOME: "/elsewhere" },
  };
};
type Result = { code: number; out: string; err: string; calls: string[]; unexpected: string };
/** What a stub was asked and did not know, by sandbox: read after every run, and held empty by the last row. */
const askedUnknown = new Map<string, string>();
type RunOpts = { real?: boolean; umask?: string; shell?: string; env?: Record<string, string>; script?: string; cwd?: string };
/**
 * Run the script. `real` leaves the label and the port at the script's defaults, the tier's own, and is for
 * `--check` alone. `shell` is what follows the command in a shell line of the row's own: `>&- 2>&-`, `2>&1 | true`.
 */
const run = (b: Box, args: string[] = [], o: RunOpts = {}): Result => {
  if (o.real && !args.includes("--check")) throw new Error("the tier's own label is for --check alone");
  writeFileSync(join(b.state, "calls"), "");
  const all = o.real ? ["--wait", "2", ...args] : ["--wait", "2", "--label", b.label, "--port", PORT, ...args];
  const prefix = o.umask ? `umask ${o.umask}; ` : "";
  const script = o.script ?? b.script;
  const argv = o.umask || o.shell ? ["/bin/bash", "-c", `${prefix}/bin/bash "$0" "$@" ${o.shell ?? ""}`, script, ...all] : ["/bin/bash", script, ...all];
  const p = Bun.spawnSync(argv, { env: { ...b.env, ...o.env }, cwd: o.cwd ?? b.sb, stdout: "pipe", stderr: "pipe" });
  const u = join(b.state, "unexpected");
  const unexpected = existsSync(u) ? read(u) : "";
  if (unexpected) askedUnknown.set(b.sb, unexpected);
  return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString(), calls: read(join(b.state, "calls")).split("\n").filter(Boolean), unexpected };
};
const set = (b: Box, name: string, text = "1\n"): void => writeFileSync(join(b.state, name), text);
const unset = (b: Box, name: string): void => rmSync(join(b.state, name), { force: true });
/** An agent already loaded under the row's label, from a plist of this text at this path. */
const preload = (b: Box, text: string, path = b.plist): void => {
  if (path === b.plist) { mkdirSync(b.agents, { recursive: true }); writeFileSync(b.plist, text); }
  set(b, "loaded", text);
  set(b, "loaded-path", `${path}\n`);
};
/** Something is at the path, a link that points nowhere included. */
const there = (p: string): boolean => { try { lstatSync(p); return true; } catch { return false; } };
const lockOf = (b: Box): string => join(b.dir, "install.lock");
const loadedText = (b: Box): string | null => existsSync(join(b.state, "loaded")) ? read(join(b.state, "loaded")) : null;
const dirs = (b: Box, prefix: string): string[] => existsSync(b.dir) ? readdirSync(b.dir).filter((n) => n.startsWith(prefix)).sort() : [];
const backups = (b: Box): string[] => existsSync(join(b.dir, "backups")) ? readdirSync(join(b.dir, "backups")).sort() : [];
const called = (r: Result, start: string): string[] => r.calls.filter((c) => c.startsWith(start));
const boots = (r: Result): string => r.calls.filter((x) => /^launchctl boot/.test(x)).map((x) => x.split(" ")[1]).join();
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
const pyOf = (b: Box, env: string, dir = b.dir): string => join(dir, env, "python", "bin", "python3.14");
const serveOf = (b: Box, app: string, dir = b.dir): string => join(dir, app, "h2o", "serve.py");
/** The template with each placeholder filled once, in one pass: a value that holds a placeholder's name is not filled again. */
const fill = (v: { label: string; python: string; serve: string; port: string; log: string }): string =>
  REAL.template.replace(/__(LABEL|PYTHON|SERVE_PY|PORT|LOG|REVISION)__/g, (_, k: string) => ({ LABEL: xml(v.label), PYTHON: xml(v.python), SERVE_PY: xml(v.serve), PORT: v.port, LOG: xml(v.log), REVISION: MODEL_REVISION })[k] ?? "");
/** The template filled as the script is meant to fill it, written here from the template alone. */
const filled = (b: Box, env: string, app: string, port = PORT, log = b.log, label = b.label): string =>
  fill({ label, python: pyOf(b, env), serve: serveOf(b, app), port, log });
/** The environment and the copies a plist names, as directory names. */
const named = (plist: string): { env: string; app: string } => ({
  env: /\/(env-[0-9a-f]{12}(?:-\d+)?)\/python\//.exec(plist)?.[1] ?? "none",
  app: /\/(app-[0-9a-f]{12}(?:-\d+)?)\/h2o\/serve\.py/.exec(plist)?.[1] ?? "none",
});
/** Tags balanced and nested, no bare & or < in text: what a plist must be before plutil would read it. */
const wellFormed = (text: string): boolean => {
  const body = text.replace(/<\?xml[^>]*\?>/, "").replace(/<!DOCTYPE[^>]*>/, "").replace(/<!--[\s\S]*?-->/g, "");
  const open: string[] = [];
  let at = 0;
  for (const m of body.matchAll(/<(\/?)([A-Za-z][A-Za-z0-9]*)([^<>]*?)(\/?)>/g)) {
    const between = body.slice(at, m.index);
    if (between.includes("<") || between.includes(">") || /&(?!(amp|lt|gt|quot|apos);)/.test(between)) return false;
    at = (m.index ?? 0) + m[0].length;
    if (m[4]) continue;
    if (!m[1]) open.push(m[2]); else if (open.pop() !== m[2]) return false;
  }
  return open.length === 0 && body.slice(at).trim() === "";
};
/** plutil's reading where there is one (macOS); everywhere, the XML's own shape. */
const lint = (file: string): boolean => wellFormed(read(file)) && (!existsSync("/usr/bin/plutil") || Bun.spawnSync(["/usr/bin/plutil", "-lint", file]).exitCode === 0);
// A plist made by hand, naming its port as the live one does: a job that names none serves serve.py's default, 8022.
const HAND = `a plist made by hand\n<key>JEV_PORT</key>\n<string>${PORT}</string>\n`;
/** Wait until the stubs' log holds the text. A row whose script never gets there fails, and its script is stopped. */
const seen = async (b: Box, text: string, p: { kill: (sig?: number | NodeJS.Signals) => void }): Promise<boolean> => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (read(join(b.state, "calls")).includes(text)) return true;
    await Bun.sleep(50);
  }
  ok(false, `the script never reached "${text}" in 20 s`);
  p.kill("SIGKILL");
  return false;
};

// ── the suite's own guard: the stubs are what a row's PATH finds ──────────────────────────────────────────────────
{
  const b = sandbox({ name: "guard" });
  const found = Bun.spawnSync(["/bin/bash", "-c", "command -v launchctl; command -v curl; command -v uname"], { env: b.env }).stdout.toString().trim().split("\n");
  const bin = join(b.sb, "bin");
  if (found.length !== 3 || !found.every((f) => dirname(f) === bin)) throw new Error(`the stubs are not what PATH finds (${found}): stopping before any row runs the script`);
  // No assertion: the suite does not run past this unless it holds.
}

// ── what the script pins, held to the files beside it ─────────────────────────────────────────────────────────────
{
  const names = REAL.requirements.split("\n").filter((l) => /^[A-Za-z0-9]/.test(l));
  ok(names.length === 52 && names.every((l) => /^[A-Za-z0-9._-]+==[0-9][^\s]* \\$/.test(l)), `the list: 52 packages, each an exact version (${names.length})`);
  const blocks = REAL.requirements.split(/\n(?=[A-Za-z0-9])/).slice(1);
  ok(blocks.length === 52 && blocks.every((bl) => /^\S+ \\\n( {4}--hash=sha256:[0-9a-f]{64}( \\)?\n?)+$/.test(bl)), "the list: every package carries hashes and nothing else");
  ok(new Set(names.map((l) => l.split("==")[0].toLowerCase().replace(/[-_.]+/g, "-"))).size === 52, "the list: no package twice");
  ok(/^# .*CPython 3\.14\.11/m.test(REAL.requirements) && PYTHON_VERSION === "3.14.11", "the list's header names the Python the script pins");
  for (const k of ["__LABEL__", "__PYTHON__", "__SERVE_PY__", "__PORT__", "__LOG__", "__REVISION__"]) ok(REAL.template.includes(k), `the template holds ${k}`);
  ok(/<key>H2O_REVISION<\/key>\s*<string>__REVISION__<\/string>/.test(REAL.template) && /^[0-9a-f]{40}$/.test(MODEL_REVISION), "the template starts the tier at the model's commit, which the script pins as forty hex digits and no tag");
  ok(/<array>\s*<string>__PYTHON__<\/string>\s*<string>-I<\/string>\s*<string>__SERVE_PY__<\/string>\s*<\/array>/.test(REAL.template), "the template runs the Python isolated, on serve.py alone");
  ok(/<key>HF_HUB_OFFLINE<\/key>\s*<string>1<\/string>/.test(REAL.template), "the template starts the tier offline");
  ok(!/<!--(?:(?!-->)[\s\S])*__[A-Z_]+__(?:(?!-->)[\s\S])*-->/.test(REAL.template), "no placeholder inside a comment, where a path holding -- would end the plist's XML");
  ok(REAL.serve.includes('REVISION = os.environ.get("H2O_REVISION", "v1.2.3")'), "serve.py's default revision is v1.2.3, the tag the script's commit is");
  ok(REAL.serve.includes('(here / "contract.py", here.parent / "contract.py")'), "serve.py reads contract.py beside itself and one directory up: the two places the copies' layout keeps inside its own directory");
}

// ── refusals before launchd is read: exit 2, nothing made, nothing asked of the network or of launchd ─────────────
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
  [["--dir", "/"], "not the root directory", null],
  [["--agents", "/etc/hosts"], "--agents can't be resolved", null],
  [["--agents", "/etc/hosts/sub/agents"], "--agents can't be resolved", null],
  [["--agents", "/"], "not the root directory", null],
  [["--dir", "/etc/hosts/"], "--dir can't be resolved", null],
  [["--agents", "/nowhere-at-all/../x"], "--agents can't be resolved", null],
  [["--dir", "/nowhere-at-all/./x"], "--dir can't be resolved", null],
  [["--frobnicate"], "no option --frobnicate", null],
  [[], "this is Linux x86_64", (b: Box) => { set(b, "uname-s", "Linux\n"); set(b, "uname-m", "x86_64\n"); }],
  [[], "this is Darwin x86_64", (b: Box) => set(b, "uname-m", "x86_64\n")],
  [[], "contract.py is not a readable file", (b: Box) => rmSync(join(b.repo, "jev", "contract.py"))],
  [[], "requirements-macos-arm64.txt is not a readable file", (b: Box) => rmSync(join(b.repo, "jev", "h2o", "requirements-macos-arm64.txt"))],
  [[], "launchctl is not on PATH", (b: Box) => rmSync(join(b.sb, "bin", "launchctl"))],
  [[], "HOME is not set", (b: Box) => { b.env.HOME = ""; }],
  [[], "--dir can't be resolved", (b: Box) => { symlinkSync("/nowhere/at/all", join(b.sb, "home", ".local")); }],
  [[], "not as root", (b: Box) => { writeFileSync(join(b.sb, "bin", "id"), "#!/bin/bash\necho 0\n"); chmodSync(join(b.sb, "bin", "id"), 0o755); }],
] as [string[], string, ((b: Box) => void) | null][]) {
  for (const mode of [[], ["--check"]]) {
    const b = sandbox();
    prep?.(b);
    const r = run(b, [...mode, ...args]);
    const why = `${JSON.stringify(args)}${mode.length ? " --check" : ""}${prep ? `, ${words}` : ""}`;
    ok(r.code === 2 && r.err.includes(words), `${why}: exit 2, said (${r.code}: ${r.err.trim()})`);
    ok(!existsSync(b.dir) && !existsSync(b.agents) && r.calls.length === 0, `${why}: nothing made, nothing asked`);
  }
}
// ── --help, and a check under a directory whose name holds the rows' own words ────────────────────────────────────
{
  const b = sandbox();
  const r = run(b, ["--help"]);
  ok(r.code === 0 && r.out.includes("--check") && r.out.includes("--wait SECONDS") && !r.out.includes("set -euo") && !/^#/m.test(r.out), `--help: the header's text, exit 0 (${r.code})`);
  ok(!existsSync(b.dir) && r.calls.length === 0, "--help: nothing made, nothing asked");
  b.env.HOME = "";
  ok(run(b, ["--help"]).code === 0, "--help with no HOME: still the text");
}
{
  // A row is placed by what its line is about, not by words a path can hold.
  const b = sandbox();
  const c = run(b, ["--check", "--dir", join(b.sb, "contract.py packages| the packages of x")]);
  ok(c.code === 1 && /python +DIFFERS/.test(c.out) && /serve\.py +DIFFERS/.test(c.out) && (c.out.match(/DIFFERS/g) ?? []).length === 8, `check on a directory whose name holds the rows' own words: every row still differs (${c.out})`);
}
// ── refusals once launchd has been read: exit 2, nothing made ─────────────────────────────────────────────────────
{
  // A plist that is a symbolic link is refused: replacing it would leave a file where the link was.
  const b = sandbox();
  mkdirSync(b.agents, { recursive: true });
  writeFileSync(join(b.sb, "elsewhere.plist"), HAND);
  symlinkSync(join(b.sb, "elsewhere.plist"), b.plist);
  const r = run(b);
  ok(r.code === 2 && r.err.includes("is a symbolic link") && lstatSync(b.plist).isSymbolicLink() && !existsSync(b.dir) && read(join(b.sb, "elsewhere.plist")) === HAND, `a plist that is a symbolic link: refused, the link and its file as they were (${r.code}: ${r.err.trim()})`);
}
{
  // The label is launchd's key. One loaded from another plist is another tier's: an install would unload it.
  const b = sandbox();
  preload(b, HAND, "/elsewhere/LaunchAgents/other.plist");
  const r = run(b);
  ok(r.code === 2 && r.err.includes(`${b.label} is loaded from /elsewhere/LaunchAgents/other.plist`) && r.err.includes("name another --label"), `a label loaded from another plist: refused, exit 2 (${r.code}: ${r.err.trim()})`);
  ok(!existsSync(b.dir) && !existsSync(b.plist) && loadedText(b) === HAND && r.calls.every((c) => c.startsWith("launchctl print ")), `a label loaded from another plist: nothing made, the agent left loaded, launchd only read (${r.calls})`);
  const c = run(b, ["--check"]);
  ok(c.code === 1 && /agent +DIFFERS +.* is loaded from \/elsewhere\/LaunchAgents\/other\.plist, not /.test(c.out), `a label loaded from another plist, check: said (${c.out})`);
}

{
  // A job launchd holds from this very path, whose plist file is gone: nothing could be put back, so nothing is begun.
  const b = sandbox();
  preload(b, HAND);
  rmSync(b.plist);
  const r = run(b);
  ok(r.code === 2 && r.err.includes("that file is gone") && loadedText(b) === HAND && !existsSync(b.dir) && r.calls.every((c) => c.startsWith("launchctl print ")), `a loaded agent whose plist file is gone: refused, the agent left running (${r.code}: ${r.err.trim()})`);
}

// ── a first install, and what follows on one machine ──────────────────────────────────────────────────────────────
{
  const b = sandbox();
  const c0 = run(b, ["--check"]);
  ok(c0.code === 1 && (c0.out.match(/DIFFERS/g) ?? []).length === 8 && c0.out.includes("not as pinned"), `check, nothing installed: exit 1, all eight rows differ (${c0.code}: ${c0.out})`);
  ok(!existsSync(b.dir) && !existsSync(b.agents) && !c0.out.includes("not used by"), "check, nothing installed: nothing made, and nothing said to be unused");

  // The first install is asked with a leading zero on both numbers: read as decimal, 08 is 8 and no arithmetic error.
  const r = run(b, ["--wait", "08", "--port", `0${PORT}`]);
  ok(r.code === 0 && r.unexpected === "" && boots(r) === "bootout,bootstrap", `install, --wait 08 and the port with a leading zero: exit 0, unloaded and loaded (${r.code}: ${r.err.trim()} ${r.unexpected} ${boots(r)})`);
  const env = dirs(b, "env-")[0] ?? "none";
  const app = dirs(b, "app-")[0] ?? "none";
  ok(dirs(b, "env-").length === 1 && /^env-[0-9a-f]{12}$/.test(env) && dirs(b, "app-").length === 1 && /^app-[0-9a-f]{12}$/.test(app), `install: one environment and one copy, each named by an id (${dirs(b, "")})`);
  ok(existsSync(join(b.dir, env, ".complete")) && !existsSync(join(b.dir, env, "python.tar.gz")), "install: the environment is marked whole, its archive gone");
  const fetched = called(r, "curl").filter((c) => c.includes("python-build-standalone"));
  ok(fetched.length === 1 && fetched[0] === `curl https://github.com/astral-sh/python-build-standalone/releases/download/${PYTHON_BUILD}/cpython-${PYTHON_VERSION}%2B${PYTHON_BUILD}-aarch64-apple-darwin-install_only.tar.gz`, `install: the Python fetched once, the pinned build (${fetched})`);
  const pip = called(r, "python -I -m pip install");
  const req = join(b.repo, "jev", "h2o", "requirements-macos-arm64.txt");
  ok(pip.length === 1 && pip[0] === `python -I -m pip install --isolated --quiet --disable-pip-version-check --no-input --no-deps --require-hashes --only-binary :all: -r ${req}`, `install: pip once, isolated, by hash, wheels only, no dependencies of its own choosing (${pip})`);
  ok(read(serveOf(b, app)) === REAL.serve && read(join(b.dir, app, "contract.py")) === REAL.contract && readdirSync(join(b.dir, app)).sort().join() === "contract.py,h2o" && readdirSync(join(b.dir, app, "h2o")).join() === "serve.py",
    "install: serve.py and contract.py copied as a checkout lays them, h2o/serve.py under contract.py, nothing else beside them");
  const fetches = r.calls.filter((c) => c.startsWith("fetch "));
  ok(fetches.map((f) => f.split(" ")[1]).join() === "offline=1,offline=0,offline=1", `install, weights not cached: asked of the cache, fetched, asked of the cache again (${fetches.map((f) => f.split(" ")[1])})`);
  ok(fetches.every((f) => f.includes(`home=${b.home} hfhome=unset serve=${serveOf(b, app)}`)), "install: the weights are asked for through the copy of serve.py, with the home and none of the caller's cache settings");
  const fetchEnv = read(join(b.state, "fetch-env")).trim().split("\n");
  ok(fetchEnv.length === 3 && fetchEnv.every((l) => l.startsWith(`${MODEL_REVISION} `)) && fetchEnv[1] === `${MODEL_REVISION} token=1`, `install: the weights are asked for by the model's commit each time, and fetched with no token of the user's (${fetchEnv})`);
  ok(read(join(b.state, "pip-config")).trim() === "/dev/null", "install: pip is given no config file, the caller's or the machine's");
  ok(read(b.plist) === filled(b, env, app), "install: the plist is the template with its six placeholders filled");
  ok(lint(b.plist) && (statSync(b.plist).mode & 0o777) === 0o644, "install: plutil reads the plist, mode 644");
  ok(loadedText(b) === read(b.plist) && read(join(b.state, "loaded-path")).trim() === b.plist, "install: the plist is what launchd was given");
  const order = r.calls.filter((c) => /^launchctl (bootout|bootstrap)/.test(c) || c.includes("pip install") || c.startsWith("fetch offline=0"));
  ok(order.length === 4 && order[0].includes("pip install") && order[1].startsWith("fetch") && order[2].startsWith("launchctl bootout gui/") && order[3] === `launchctl bootstrap gui/${process.getuid?.()} ${b.plist}`, `install: the environment, the weights, then the switch (${order.map((c) => c.slice(0, 40))})`);
  ok(backups(b).length === 0 && !r.out.includes("not used by"), "install with no plist before: nothing to back up, and nothing said to be unused");
  ok(r.out.includes(`revision ${MODEL_REVISION}`) && r.out.includes(`weights ${WEIGHTS_SHA256}`), "install: says the revision and weights the tier answered");
  ok(existsSync(dirname(b.log)), "install: the log's directory is there for launchd");
  ok(!there(lockOf(b)), "install: its lock is gone when it ends");
  const curlArgs = read(join(b.state, "curl-args")).split("\n").filter(Boolean);
  ok(curlArgs.length > 0 && curlArgs.every((a) => a.startsWith("-q -s --noproxy * -m ")), `install: the tier is asked with no proxy and no settings file of the caller's (${curlArgs[0]})`);

  // check: as pinned, and it changes nothing
  const before = tree(b.home);
  const c = run(b, ["--check"]);
  ok(c.code === 0 && (c.out.match(/ ok /g) ?? []).length === 8 && !c.out.includes("DIFFERS") && c.out.includes("as pinned."), `check after install: exit 0, eight rows ok (${c.code}: ${c.out})`);
  ok(run(b, ["--check"], { shell: "2>&1 | true; exit ${PIPESTATUS[0]}" }).code === 0 && run(b, ["--check"], { shell: ">&- 2>&-" }).code === 0, "check with nobody reading it, or its output closed: the same verdict, exit 0");
  ok(tree(b.home) === before, "check: no file made, changed or touched");
  ok(run(b, ["--check", "--agents", `${b.agents}/`, "--dir", `${b.dir}//`]).code === 0 && run(b, ["--agents", `${b.agents}/`, "--dir", `${b.dir}/`]).out.includes("Nothing to do"), "a slash at the end of --agents or --dir: the same directories, as pinned, nothing to do");
  // launchd reports a plist's real path, so the same directory named through a link, a doubled slash or a `..` is the same.
  symlinkSync(b.home, join(b.sb, "home-link"));
  for (const agents of [join(b.sb, "home-link", "Library", "LaunchAgents"), `${dirname(b.agents)}//LaunchAgents`, `${b.agents}/../LaunchAgents`]) {
    const viaDir = agents.includes("home-link") ? join(b.sb, "home-link", ".local", "share", "open-brain", "h2o-tier") : b.dir;
    const c1 = run(b, ["--check", "--agents", agents, "--dir", viaDir]);
    const r1 = run(b, ["--agents", agents, "--dir", viaDir]);
    ok(c1.code === 0 && r1.code === 0 && r1.out.includes("Nothing to do"), `--agents as ${agents.slice(b.sb.length)}: the same plist and the same agent, as pinned, nothing to do (${c1.code}, ${r1.code}: ${r1.err.trim()})`);
  }
  // Run by a relative path, with a CDPATH that finds its directory: `cd` then prints where it went, into the path read.
  const viaCdpath = run(b, [], { script: "h2o/install.sh", cwd: join(b.repo, "jev"), env: { CDPATH: join(b.repo, "jev") } });
  ok(viaCdpath.code === 0 && viaCdpath.out.includes("Nothing to do"), `run by a relative path under a CDPATH of the caller's: the paths the script reads are its own (${viaCdpath.code}: ${viaCdpath.err.trim()})`);
  ok(c.calls.every((x) => /^(launchctl print |curl http:\/\/127\.0\.0\.1:8922\/(health|info)$|python -I -B -c |fetch offline=1 )/.test(x)), `check: reads launchd, the tier and the cache; installs, fetches and loads nothing, and writes no bytecode (${c.calls})`);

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
  ok(again.code === 0 && again.out.includes("Nothing to do"), `install again: exit 0, nothing to do (${again.code}: ${again.err.trim()})`);
  ok(called(again, "launchctl boot").length === 0 && called(again, "python -I -m pip").length === 0 && !again.calls.some((x) => x.includes("python-build-standalone")) && backups(b).length === 0, "install again: the tier is not restarted, nothing fetched or installed, no backup");
  ok(again.calls.filter((x) => x.startsWith("fetch ")).join() === `fetch offline=1 home=${b.home} hfhome=unset serve=${serveOf(b, app)}`, "install again, weights cached: the cache asked once, nothing fetched");
  ok(tree(b.home) === whole && read(b.plist) === filled(b, env, app), "install again: no file made, changed or touched");

  // The same label asked for on another port is a second tier that forgot its --label: the first is not unloaded.
  const moved8930 = run(b, ["--port", "8930", "--dir", join(b.sb, "trial")]);
  ok(moved8930.code === 2 && moved8930.err.includes(`serves port ${PORT}, and this install would move it to port 8930`) && moved8930.err.includes("name another --label") && loadedText(b) === read(b.plist) && !existsSync(join(b.sb, "trial")) && boots(moved8930) === "",
    `a loaded label asked for on another port: refused, nothing made, the tier left running (${moved8930.code}: ${moved8930.err.trim()})`);

  ok(new RegExp(`agent +DIFFERS +${b.label.replaceAll(".", "\\.")} serves port ${PORT}, not 8930`).test(run(b, ["--check", "--port", "8930"]).out), "a loaded label asked about on another port, check: the agent row says which port it serves");

  {
    // The port is read as a number: a job whose plist says 08922 serves 8922, and is this install's own.
    const held = read(join(b.state, "loaded"));
    set(b, "loaded", held.replace(`<string>${PORT}</string>`, `<string>0${PORT}</string>`));
    ok(run(b, ["--check"]).out.includes("agent        ok"), "a loaded job whose port has a leading zero: the same port");
    // Six characters are still a number, and white space around one is not part of it (serve.py's int() drops it).
    set(b, "loaded", held.replace(`<string>${PORT}</string>`, `<string>00${PORT}</string>`));
    ok(run(b, ["--check"]).out.includes("agent        ok"), "a loaded job whose port is written with six digits: the same port");
    set(b, "loaded", held.replace(`<string>${PORT}</string>`, `<string> ${PORT} </string>`));
    ok(run(b, ["--check"]).out.includes("agent        ok"), "a loaded job whose port has white space around it: the same port");
    // A port that is no number is said as it is written, never handed to the shell's arithmetic, which would end the run.
    set(b, "loaded", held.replace(`<string>${PORT}</string>`, "<string>80a</string>"));
    const word = run(b, ["--check"]);
    ok(word.code === 1 && new RegExp(`agent +DIFFERS .* serves port 80a, not ${PORT}`).test(word.out) && /tier +ok/.test(word.out), `a loaded job whose port is no number, check: said as written, and the rows after it are read (${word.code}: ${word.out} ${word.err.trim()})`);
    // A job that names no port serves serve.py's default, 8022: asked for on 8922 it would be moved, and is not.
    set(b, "loaded", held.replace(/\s*<key>JEV_PORT<\/key>\s*<string>\d+<\/string>/, ""));
    const none = run(b);
    ok(none.code === 2 && none.err.includes(`serves port 8022, and this install would move it to port ${PORT}`), `a loaded job that names no port, asked for on another: refused as serving 8022 (${none.code}: ${none.err.trim()})`);
    set(b, "loaded", held);
  }

  {
    // A plist that only lacks a line of the template's is counted by that line, not as differing by none.
    const whole2 = read(b.plist);
    writeFileSync(b.plist, whole2.replace(/^.*<integer>30<\/integer>\n/m, ""));
    ok(/plist +DIFFERS .* 1 line\(s\) differ/.test(run(b, ["--check"]).out), "a plist that lacks one line of the template's, check: one line differs");
    writeFileSync(b.plist, whole2.replace("<key>RunAtLoad</key>", "<key>Nice</key>\n  <integer>5</integer>\n  <key>RunAtLoad</key>"));
    ok(/plist +DIFFERS .* 2 line\(s\) differ/.test(run(b, ["--check"]).out), "a plist with two lines more than the template's, check: two lines differ");
    writeFileSync(b.plist, whole2);
  }

  // The file edited under an agent that runs the pinned plist: launchd is as pinned, the file is not.
  writeFileSync(b.plist, read(b.plist).replace("<integer>30</integer>", "<integer>31</integer>"));
  const edited = run(b);
  ok(edited.code === 0 && !edited.out.includes("Nothing to do") && read(b.plist) === filled(b, env, app) && boots(edited) === "bootout,bootstrap", `the plist file edited under a pinned agent: written again and loaded (${edited.code}: ${boots(edited)})`);
  rmSync(join(b.dir, "backups"), { recursive: true });

  // A copy a killed run left half-made is removed by the next install, which holds the lock: the first name's or a
  // counted one's. No other name is the script's to remove: other words for an id, an id of another length, a name
  // that goes on after the pid, a link of such a name.
  mkdirSync(join(b.dir, `${app}.new.4242`, "h2o"), { recursive: true });
  mkdirSync(join(b.dir, `${app}-2.new.4243`, "h2o"), { recursive: true });
  const notItsOwn = ["app-notes.new.2026", "app-0123.new.7", `${app}0.new.5`, `${app}.new.4242.keep`];
  for (const n of notItsOwn) mkdirSync(join(b.dir, n));
  const aside = join(b.sb, "linked-aside");
  mkdirSync(aside);
  symlinkSync(aside, join(b.dir, `${app}.new.4244`));
  const tidy = run(b);
  ok(tidy.code === 0 && tidy.out.includes("Nothing to do") && !existsSync(join(b.dir, `${app}.new.4242`)) && tidy.out.includes("which a run that was killed left unfinished"), `a half-made copy left by a killed run: removed, said (${tidy.code}: ${dirs(b, "app-")})`);
  ok(!existsSync(join(b.dir, `${app}-2.new.4243`)), `a half-made copy of a counted name: removed too (${dirs(b, "app-")})`);
  ok(notItsOwn.every((n) => existsSync(join(b.dir, n))), `a directory that only looks like a half-made copy (other words, a shorter or a longer id, a name that goes on after the pid): left (${dirs(b, "app-")})`);
  ok(there(join(b.dir, `${app}.new.4244`)) && existsSync(aside), "a link of a half-made copy's name: left, and what it points at");
  for (const n of notItsOwn) rmSync(join(b.dir, n), { recursive: true });
  rmSync(join(b.dir, `${app}.new.4244`));

  // ── what launchd holds, not what the file says ──────────────────────────────────────────────────────────────────
  // The plist on disk is the pinned one, but the job launchd holds was loaded from an older text.
  const pinnedPlist = read(b.plist);
  set(b, "loaded", pinnedPlist.replace(pyOf(b, env), "/old/python"));
  const stale = run(b, ["--check"]);
  ok(stale.code === 1 && /plist +ok/.test(stale.out) && /agent +DIFFERS +under .* launchd runs \/old\/python, not /.test(stale.out), `launchd holding an older job under a pinned plist, check: the plist ok, the agent not (${stale.out})`);
  const reload = run(b);
  ok(reload.code === 0 && !reload.out.includes("Nothing to do") && boots(reload) === "bootout,bootstrap" && loadedText(b) === pinnedPlist, `launchd holding an older job, install: loaded again (${reload.code}: ${boots(reload)})`);
  // The same program on another copy of serve.py is another job too.
  set(b, "loaded", pinnedPlist.replace(serveOf(b, app), "/old/h2o/serve.py"));
  ok(/agent +DIFFERS +under .* launchd runs .* on another serve\.py than /.test(run(b, ["--check"]).out) && !run(b).out.includes("Nothing to do") && loadedText(b) === pinnedPlist, "launchd holding the pinned Python on another serve.py: the agent differs, and an install loads it again");
  set(b, "agent-state", "spawn scheduled\n");
  const idle = run(b, ["--check"]);
  ok(idle.code === 1 && /agent +DIFFERS +.* is loaded and not running \(state: spawn scheduled\)/.test(idle.out), `an agent loaded and not running, check: said (${idle.out})`);
  unset(b, "agent-state");

  set(b, "health-text", "not ok");
  ok(/tier +DIFFERS +.*\/health does not answer/.test(run(b, ["--check"]).out), "something on the port that does not say ok, check: not the tier's answer");
  unset(b, "health-text");

  // ── the weights gone from the cache under a running tier ────────────────────────────────────────────────────────
  rmSync(join(b.state, "snaps", MODEL_REVISION, "model.safetensors"));
  const noW = run(b, ["--check"]);
  ok(noW.code === 1 && /weights +DIFFERS +the weights are not whole/.test(noW.out) && /tier +ok/.test(noW.out), `weights gone from the cache, check: said, though the running tier still answers (${noW.out})`);
  const refetch = run(b);
  ok(refetch.code === 0 && refetch.out.includes("weights: fetched.") && run(b, ["--check"]).code === 0, `weights gone from the cache, install: fetched again (${refetch.code}: ${refetch.err.trim()})`);

  // ── the environment's Python removed: check names the path, install makes another ───────────────────────────────
  rmSync(join(b.dir, env, "python"), { recursive: true });
  const gone = run(b, ["--check"]);
  ok(gone.code === 1 && gone.out.includes(`python       DIFFERS  ${pyOf(b, env)} is not there`) && gone.out.includes("packages     DIFFERS  not read"), `Python removed, check: exit 1, names the missing path (${gone.out})`);
  ok(!gone.out.includes("not used by"), "Python removed, check: the damaged directory is the one the live plist and launchd run, and is not said to be unused");
  ok(/serve\.py +ok/.test(gone.out) && /tier +ok/.test(gone.out) && !gone.out.includes("more of this id"), "Python removed, check: what still matches still reads ok (the process outlives its files), and one damaged directory is not counted as more");
  const nb0 = backups(b).length;
  const fix = run(b);
  const env2 = `${env}-2`;
  ok(fix.code === 0 && dirs(b, "env-").join() === `${env},${env2}` && existsSync(pyOf(b, env2)) && existsSync(join(b.dir, env2, ".complete")), `Python removed, install: an environment made under the next name, exit 0 (${fix.code}: ${fix.err.trim()} ${dirs(b, "env-")})`);
  ok(!existsSync(join(b.dir, env, "python")) && existsSync(join(b.dir, env, ".complete")) && existsSync(join(b.dir, env, "installed")), "Python removed, install: the damaged directory is left exactly as it was");
  ok(called(fix, "python -I -m pip install").length === 1 && boots(fix) === "bootout,bootstrap" && read(b.plist) === filled(b, env2, app), "Python removed, install: the plist names the new environment, and the tier is started from it");
  ok(backups(b).length === nb0 + 1 && read(join(b.dir, "backups", backups(b).at(-1) ?? "")) === pinnedPlist, "Python removed, install: the plist in place was copied first");
  ok(fix.out.includes(`not used by ${b.label}: ${join(b.dir, env)} (a plist in ${join(b.dir, "backups")} still names it`), "Python removed, install: says which directory the label no longer uses, and that a copied plist still names it");
  const listed = run(b, ["--check"]);
  rmSync(join(b.dir, "backups"), { recursive: true });
  const again2 = run(b);
  ok(listed.out.includes("(a tier whose plist is somewhere else than") && !run(b, ["--check", "--dir", join(b.sb, "an-empty-dir")]).out.includes("a tier whose plist is somewhere else"), "the list ends with what it cannot see, and nothing is said where nothing is listed");
  ok(listed.out.includes(`not used by ${b.label}: ${join(b.dir, env)} (a plist in`) && again2.out.includes("Nothing to do") && again2.out.includes(`not used by ${b.label}: ${join(b.dir, env)} (no plist in ${b.agents} or in ${join(b.dir, "backups")} names it: it can go`),
    "check and a run with nothing to do list it too; with the copied plists gone, it can go");
  ok(!listed.out.includes(`not used by ${b.label}: ${join(b.dir, env2)}`) && !again2.out.includes(`not used by ${b.label}: ${join(b.dir, env2)}`), "the environment the plist runs is never listed");
  ok(run(b, ["--check"]).code === 0, "Python removed, install: check reads as pinned again");

  // The directory the script called unused is removed, as it said it could be: the one the plist runs is past the gap.
  {
    const keep = join(b.sb, "kept-aside");
    Bun.spawnSync(["mv", join(b.dir, env), keep]);
    const c9 = run(b, ["--check"]);
    const r9 = run(b);
    ok(c9.code === 0 && r9.code === 0 && r9.out.includes("Nothing to do") && boots(r9) === "" && called(r9, "python -I -m pip").length === 0 && dirs(b, "env-").join() === env2,
      `the unused first environment removed: the plist's own is still found, as pinned, nothing to do (${c9.code}, ${r9.code}: ${dirs(b, "env-")} ${c9.out})`);
    // Two as pinned: the first name made whole again beside the one the plist runs. The tier stays where it is.
    Bun.spawnSync(["cp", "-R", join(b.dir, env2), join(b.dir, env)]);
    const c10 = run(b, ["--check"]);
    const r10 = run(b);
    ok(c10.code === 0 && r10.out.includes("Nothing to do") && boots(r10) === "" && read(b.plist) === filled(b, env2, app) && c10.out.includes(`not used by ${b.label}: ${join(b.dir, env)} `) && !c10.out.includes(`not used by ${b.label}: ${join(b.dir, env2)}`),
      `two environments as pinned: the one the plist names is kept, the tier is not moved, and the other is the one listed as unused (${c10.code}: ${boots(r10)})`);
    rmSync(join(b.dir, env), { recursive: true });
    Bun.spawnSync(["mv", keep, join(b.dir, env)]);
  }

  // ── a package that is not the pinned one, and a rebuild that fails ──────────────────────────────────────────────
  const inst = join(b.dir, env2, "installed");
  const pinned = read(inst);
  const driftedList = pinned.replace("numpy==2.6.0", "numpy==2.5.9").replace(/^torch==.*\n/m, "");
  writeFileSync(inst, driftedList);
  set(b, "extra-package", "left-pad==1.0.0\n");
  const drift = run(b, ["--check"]);
  ok(drift.code === 1 && /python +ok/.test(drift.out) && /packages +DIFFERS .*numpy==2\.6\.0 pinned; .*numpy==2\.5\.9 installed/.test(drift.out) && drift.out.includes("torch==2.14.0 pinned") && drift.out.includes("left-pad==1.0.0 installed"),
    `packages drifted, check: exit 1, names each: a version moved, one missing, one unpinned (${drift.out})`);
  ok(drift.out.includes(`python       ok       ${PYTHON_VERSION} at ${pyOf(b, env2)}`) && drift.out.includes(`the packages of ${join(b.dir, env2)} are not`) && drift.out.includes("(1 more of this id in"), "packages drifted, check: the rows name the directory the problem is in, not the name an install would make next, and count the other damaged one");
  unset(b, "extra-package");
  // The rebuild fails: the environment the plist runs must still be there, as it was.
  set(b, "pip-fails");
  const plistBefore = read(b.plist);
  const failed = run(b);
  ok(failed.code === 1 && failed.err.includes("could not be installed as pinned") && existsSync(pyOf(b, env2)) && read(inst) === driftedList && existsSync(join(b.dir, env2, ".complete")),
    `packages drifted and the rebuild fails: exit 1, the environment the plist runs untouched (${failed.code}: ${failed.err.trim()})`);
  ok(!existsSync(join(b.dir, `${env}-3`)) && read(b.plist) === plistBefore && loadedText(b) === plistBefore && boots(failed) === "", "packages drifted and the rebuild fails: the unfinished build removed, the plist and the agent untouched");
  unset(b, "pip-fails");
  const redo = run(b);
  const env3 = `${env}-3`;
  ok(redo.code === 0 && read(b.plist) === filled(b, env3, app) && read(inst) === driftedList && read(join(b.dir, env3, "installed")) === pinned, `packages drifted, install: another environment made, the drifted one left as it was (${redo.code}: ${redo.err.trim()})`);

  // ── an installed copy that is no longer the checkout's file ─────────────────────────────────────────────────────
  let appNow = app;
  for (const f of ["h2o/serve.py", "contract.py"]) {
    const copy = join(b.dir, appNow, f);
    const edited = `${read(copy)}\n# edited where it was installed\n`;
    writeFileSync(copy, edited);
    const c1 = run(b, ["--check"]);
    ok(c1.code === 1 && c1.out.includes(`${copy} is not this checkout's ${f.split("/").at(-1)}`), `an installed ${f} edited in place, check: exit 1, said (${c1.out})`);
    if (f === "contract.py") ok(c1.out.includes(`serve.py     ok       ${serveOf(b, appNow)}`) && c1.out.includes("(1 more of this id in") && c1.out.includes("not this checkout's either)"), "an installed contract.py edited, check: the serve.py row names the copy that is there, and the other edited copy is counted");
    else ok(!c1.out.includes("more of this id"), "one edited copy is not counted as more");
    const r1 = run(b);
    const next = named(read(b.plist)).app;
    ok(r1.code === 0 && next !== appNow && read(copy) === edited && read(serveOf(b, next)) === REAL.serve && read(join(b.dir, next, "contract.py")) === REAL.contract && boots(r1) === "bootout,bootstrap",
      `an installed ${f} edited in place, install: copied under the next name, the edited copy left as it was, the tier started from the new one (${r1.code}: ${r1.err.trim()} ${next})`);
    appNow = next;
  }
  {
    // Two copies as this checkout has them: the first made whole again beside the one the plist runs. The tier stays.
    writeFileSync(serveOf(b, app), REAL.serve);
    const c2 = run(b, ["--check"]);
    const r2 = run(b);
    ok(c2.code === 0 && r2.out.includes("Nothing to do") && boots(r2) === "" && named(read(b.plist)).app === appNow && appNow !== app, `two copies as pinned: the one the plist names is kept, and the tier is not moved (${c2.code}: ${boots(r2)} ${named(read(b.plist)).app})`);
    writeFileSync(serveOf(b, app), `${REAL.serve}\n# edited where it was installed\n`);
  }
  {
    // A second contract.py beside serve.py is one serve.py would compare, and refuse if it differed.
    const extra = join(b.dir, appNow, "h2o", "contract.py");
    writeFileSync(extra, "another\n");
    ok(run(b, ["--check"]).out.includes(`${extra} is a second contract.py`), "a second contract.py beside the copy of serve.py, check: said");
    rmSync(extra);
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
  ok(moved.code === 1 && /python +ok/.test(moved.out) && /packages +ok/.test(moved.out) && /serve\.py +DIFFERS .*app-[0-9a-f]{12}\/h2o\/serve\.py is not there/.test(moved.out) && /plist +DIFFERS .* 1 line\(s\) differ/.test(moved.out),
    `serve.py moved, check: the environment ok, serve.py and the plist differ (${moved.out})`);
  const nb = backups(b).length;
  const envsBefore = dirs(b, "env-").join();
  const up = run(b);
  const app2 = named(read(b.plist)).app;
  ok(up.code === 0 && app2 !== appNow && dirs(b, "env-").join() === envsBefore, `serve.py moved, install: another copy, the same environment (${up.code}: ${app2})`);
  ok(read(serveOf(b, appNow)) === REAL.serve && read(serveOf(b, app2)).endsWith("# a later serve.py\n"), "serve.py moved, install: the earlier copy is untouched, so the plist it replaced still runs what it ran");
  ok(called(up, "python -I -m pip install").length === 0 && !up.calls.some((x) => x.includes("python-build-standalone")), "serve.py moved, install: the environment is not made again");
  ok(read(b.plist) === filled(b, env3, app2) && backups(b).length === nb + 1 && read(join(b.dir, "backups", backups(b).at(-1) ?? "")) === oldPlist, "serve.py moved, install: the new plist in place, the old one copied byte for byte");
  ok(up.out.includes(`not used by ${b.label}: ${join(b.dir, appNow)} `), "serve.py moved, install: says which directory the label no longer uses");
  ok(!moved.out.includes(`not used by ${b.label}: ${join(b.dir, appNow)}`), "serve.py moved, check: the copy the live plist runs is not said to be unused, though this checkout pins another");
  ok(/agent +DIFFERS +under .* launchd runs .* on another serve\.py than [^:]*$/m.test(moved.out) && !moved.out.includes("was loaded before"), "serve.py moved, check: the agent row says what launchd runs, and gives no cause it does not know");
  // Another label's plist in the same --agents names a directory here: a second tier sharing --dir. Not unused.
  {
    const theirs = join(b.agents, "test.ob1.another-tier.plist");
    writeFileSync(theirs, oldPlist.replace(b.label, "test.ob1.another-tier"));
    const c2 = run(b, ["--check"]);
    ok(!c2.out.includes(`not used by ${b.label}: ${join(b.dir, appNow)}`), "a copy another label's plist names, beside this one: not said to be unused");
    rmSync(theirs);
  }
  // launchd still running a copy the plist file no longer names: not unused either.
  {
    const held = read(join(b.state, "loaded"));
    set(b, "loaded", oldPlist);
    ok(!run(b, ["--check"]).out.includes(`not used by ${b.label}: ${join(b.dir, appNow)}`), "a copy launchd's job still runs, the plist file having moved on: not said to be unused");
    set(b, "loaded", held);
  }
  ok(up.out.indexOf("Nothing serves") > 0 && up.out.indexOf("Nothing serves") < up.out.indexOf("agent: loaded"), "serve.py moved, install: says the tier is down from the unload, before it unloads");

  // ── what each id names: the copies' covers contract.py, the environment's the Python's pins ─────────────────────
  {
    const appsBefore = dirs(b, "app-").join();
    writeFileSync(join(b.repo, "jev", "contract.py"), `${REAL.contract}\n# a later contract.py\n`);
    const r1 = run(b);
    const appC = named(read(b.plist)).app;
    ok(r1.code === 0 && !appsBefore.split(",").includes(appC) && /^app-[0-9a-f]{12}$/.test(appC) && read(join(b.dir, appC, "contract.py")).endsWith("# a later contract.py\n") && read(join(b.dir, app2, "contract.py")) === REAL.contract,
      `contract.py moved in the checkout: another copy under an id of its own, the earlier one untouched (${r1.code}: ${appC})`);
    writeFileSync(join(b.repo, "jev", "contract.py"), REAL.contract);
    const later = join(b.repo, "jev", "h2o", "install-later-python.sh");
    writeFileSync(later, read(b.script).replace(`PYTHON_BUILD=${PYTHON_BUILD}`, "PYTHON_BUILD=20270101"));
    const r2 = run(b, [], { script: later });
    const envP = named(read(b.plist)).env;
    ok(r2.code === 0 && !envsBefore.split(",").includes(envP) && /^env-[0-9a-f]{12}$/.test(envP) && r2.calls.some((c) => c.includes("/download/20270101/cpython-")) && read(serveOf(b, named(read(b.plist)).app)).endsWith("# a later serve.py\n"),
      `the Python's pin moved in the script: another environment under an id of its own, fetched as that build (${r2.code}: ${envP})`);
    rmSync(later);
    const back = run(b);
    ok(back.code === 0 && read(b.plist) === filled(b, env3, app2), `the checkout as it was: the earlier environment and copy are found again, none made (${back.code}: ${back.err.trim()})`);
  }

  // ── a plist that can't start: the old one is put back ───────────────────────────────────────────────────────────
  const good = read(b.plist);
  writeFileSync(join(b.repo, "jev", "h2o", "serve.py"), `${REAL.serve}\n# a serve.py that exits at its start\n`);
  const dry = run(b, ["--check"]);
  const app3 = /(app-[0-9a-f]{12})\/h2o\/serve\.py is not there/.exec(dry.out)?.[1] ?? "none";
  set(b, "cannot-start", `${app3}/\n`);
  const nb2 = backups(b).length;
  const bad = run(b);
  ok(bad.code === 1 && bad.err.includes("ended at its start, with code 78") && bad.err.includes(`the plist it replaced is back at ${b.plist} and loaded, and ${URL_} answers.`), `a plist that can't start: exit 1, says the code and that the old plist is back and answers (${bad.code}: ${bad.err.trim()})`);
  ok(read(b.plist) === good && loadedText(b) === good && !bad.err.includes("stopped before"), "a plist that can't start: the old plist is in place, byte for byte, and loaded; the reason is said once");
  ok(backups(b).length === nb2 + 1 && readdirSync(b.agents).join() === `${b.label}.plist`, "a plist that can't start: one backup more, no stray file beside the plist");
  ok(boots(bad) === "bootout,bootstrap,bootout,bootstrap", `a plist that can't start: unloaded, the new loaded, unloaded, the old loaded (${boots(bad)})`);
  // It gives up when the program has ended, not at the end of --wait.
  const t78 = Date.now();
  const quick = run(b, ["--wait", "40"]);
  ok(quick.code === 1 && quick.err.includes("with code 78") && Date.now() - t78 < 20_000, `a program that has ended is not waited on for --wait's 40 s (${Date.now() - t78} ms)`);
  // Killed by a signal, launchd gives no exit code: that is an end too.
  set(b, "killed");
  const tk = Date.now();
  const killed = run(b, ["--wait", "40"]);
  ok(killed.code === 1 && killed.err.includes("ended at its start, with signal Killed: 9") && read(b.plist) === good && Date.now() - tk < 20_000, `a program killed by a signal: read as ended, not waited on (${killed.code}: ${killed.err.trim()})`);
  unset(b, "killed");
  const after = run(b, ["--check"]);
  ok(after.code === 1 && after.out.includes("tier         ok") && /plist +DIFFERS/.test(after.out), `after it: the old tier answers, and check says the plist is not this checkout's (${after.out})`);

  // With its output gone the script still puts the old plist back: closed, and a pipe whose reader has left.
  for (const [why, shell] of [["standard output and error closed", ">&- 2>&-"], ["its output a pipe nobody reads", "2>&1 | true"]] as const) {
    // Held to its length and its lock as well as its result: bash keeps the text a failed write could not send
    // and hands it to the shell's next $(…), where the tier's "ok" and the lock's pid then read as something else.
    const tq = Date.now();
    const rr = run(b, ["--wait", "30"], { shell });
    ok(read(b.plist) === good && loadedText(b) === good && boots(rr) === "bootout,bootstrap,bootout,bootstrap", `a plist that can't start, ${why}: the old plist back and loaded all the same (${boots(rr)})`);
    ok(!there(lockOf(b)) && Date.now() - tq < 15_000, `a plist that can't start, ${why}: the run ends as it does when it is read, at once and with its lock gone (${Date.now() - tq} ms, lock ${there(lockOf(b)) ? "left" : "gone"})`);
  }

  // the same, with a tier that neither answers nor ends: it waits --wait, then puts the old one back
  set(b, "hangs");
  const t0 = Date.now();
  const hung = run(b);
  ok(hung.code === 1 && hung.err.includes("did not answer within 2 s") && read(b.plist) === good && Date.now() - t0 >= 1000, `a tier that never answers: waited, exit 1, the old plist back (${hung.code}: ${hung.err.trim()})`);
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

  // The old plist is put back and loaded, and its tier does not come up either: said as it is.
  {
    set(b, "cannot-start", `${app3}/\n${named(good).app}/\n`);
    const dead = run(b);
    ok(dead.code === 1 && read(b.plist) === good && loadedText(b) === good && dead.err.includes(`is back at ${b.plist} and loaded, and ${URL_} does NOT answer: see `), `the old tier does not come back up either: its plist back and loaded, and that it does not answer said (${dead.code}: ${dead.err.trim()})`);
    unset(b, "cannot-start");
  }

  // launchd refuses the new plist, each of the three times it is asked
  set(b, "refused", `${app3}/\n`);
  const ref = run(b);
  ok(ref.code === 1 && ref.err.includes("launchd would not load") && called(ref, "launchctl bootstrap").length === 4 && read(b.plist) === good && loadedText(b) === good, `launchd refuses the new plist: asked three times, exit 1, the old one back and loaded (${ref.code}: ${ref.err.trim()})`);
  unset(b, "refused");

  // the agent will not unload
  set(b, "stuck");
  const st = run(b);
  ok(st.code === 1 && st.err.includes("would not unload") && read(b.plist) === good && st.err.includes(`launchd still holds the job it would not unload, and ${URL_} answers.`) && st.err.includes(`launchctl bootstrap gui/${process.getuid?.()} ${b.plist}`) && !st.err.includes("would NOT load"),
    `the agent will not unload: exit 1, the old plist's bytes back, what launchd still holds is said, with the two commands that run the plist (${st.code}: ${st.err.trim()})`);
  unset(b, "stuck");

  // a load refused once, straight after the unload, is asked again
  set(b, "refuse-once");
  const fine = run(b);
  ok(fine.code === 0 && read(b.plist) === filled(b, env3, app3) && called(fine, "launchctl bootstrap").length === 2, `a load launchd refuses once: asked again, exit 0 (${fine.code}: ${fine.err.trim()})`);

  // Everything as pinned but the tier's answer: that is not "nothing to do".
  set(b, "info", PINNED_INFO.replace(WEIGHTS_SHA256, "0".repeat(64)));
  const drifted = run(b);
  ok(drifted.code === 1 && !drifted.out.includes("Nothing to do") && called(drifted, "launchctl bootstrap").length >= 1 && drifted.err.includes("does not name the pinned weights"), `the plist as pinned over a tier answering other weights: started again, and exit 1 when it still does (${drifted.code}: ${drifted.out})`);
  set(b, "info", PINNED_INFO);

  // The old plist can't be loaded again: said at once, with where it is.
  const nowPlist = read(b.plist);
  writeFileSync(join(b.repo, "jev", "h2o", "serve.py"), `${REAL.serve}\n# one more serve.py\n`);
  const app4 = /(app-[0-9a-f]{12})\/h2o\/serve\.py is not there/.exec(run(b, ["--check"]).out)?.[1] ?? "none";
  set(b, "cannot-start", `${app4}/\n`);
  set(b, "refused", `${app3}/\n`);
  const tl = Date.now();
  const lost = run(b, ["--wait", "40"]);
  ok(Date.now() - tl < 25_000 && lost.code === 1 && lost.err.includes(`the plist it replaced is back at ${b.plist}, and launchd would NOT load it`) && read(b.plist) === nowPlist && loadedText(b) === null, `the old plist refused by launchd on the way back: said at once, its bytes in place (${lost.code}: ${lost.err.trim()})`);
}

// ── a first install that fails leaves no plist ────────────────────────────────────────────────────────────────────
{
  const b = sandbox();
  set(b, "cannot-start", "env-\n");
  const r = run(b);
  ok(r.code === 1 && r.err.includes("there was no plist before this run, so none is left") && !existsSync(b.plist) && loadedText(b) === null, `a first install whose tier can't start: exit 1, no plist left, nothing loaded (${r.code}: ${r.err.trim()})`);
  ok(dirs(b, "env-").length === 1 && existsSync(join(b.dir, dirs(b, "env-")[0], ".complete")), "and the environment it made is kept for the next run");
  ok(!run(b, ["--check"]).out.includes("not used by"), "and that environment, which no plist names yet, is the one this checkout pins: not said to be unused");
}

{
  // A first install whose tier can't start, and launchd will not unload it: no plist is left, and that is said.
  const b = sandbox();
  set(b, "cannot-start", "env-\n");
  set(b, "stuck");
  const r = run(b);
  ok(r.code === 1 && !existsSync(b.plist) && r.err.includes("launchd still holds the job this run loaded") && r.err.includes("launchctl bootout gui/"), `a first install that fails and will not unload: no plist left, the job launchd still holds named with the command that removes it (${r.code}: ${r.err.trim()})`);
}

// ── the way back reads the port of the plist it puts back ─────────────────────────────────────────────────────────
{
  // An unloaded tier moved to another port, and the move fails: the old plist comes back, and its own port is the one read.
  const b = sandbox();
  const first = run(b);
  const was = read(b.plist);
  unset(b, "loaded"); unset(b, "loaded-path");
  writeFileSync(join(b.repo, "jev", "h2o", "serve.py"), `${REAL.serve}\n# a serve.py for another port\n`);
  const next = /(app-[0-9a-f]{12})\/h2o\/serve\.py is not there/.exec(run(b, ["--check", "--port", "8930"]).out)?.[1] ?? "none";
  set(b, "cannot-start", `${next}/\n`);
  const r = run(b, ["--port", "8930"]);
  ok(first.code === 0 && r.code === 1 && read(b.plist) === was && loadedText(b) === was && r.err.includes(`and loaded, and ${URL_} answers.`) && !r.err.includes("http://127.0.0.1:8930 answers"),
    `a move to another port that fails: the old plist back and loaded, and it is the old port that is read (${r.code}: ${r.err.trim()})`);
}

{
  // The plist put back names no port: its tier serves serve.py's own, 8022, and that is where the way back reads.
  const b = sandbox();
  mkdirSync(b.agents, { recursive: true });
  writeFileSync(b.plist, "a plist made by hand, naming no port\n");
  set(b, "cannot-start", "env-\n");
  const r = run(b);
  ok(r.code === 1 && read(b.plist) === "a plist made by hand, naming no port\n" && r.err.includes("and loaded, and http://127.0.0.1:8022 answers.") && !r.err.includes(`${URL_} answers`),
    `a plist that names no port put back: it is 8022 that is read (${r.code}: ${r.err.trim().split("\n").at(-1)})`);
}

// A hand-made plist may keep the key and its string on one line, or name a port that is no number: the first is read
// as the number it is, and the second leaves the run's own port, the old plist loaded all the same.
for (const [port, url, what] of [
  ["<key>JEV_PORT</key><string>08931</string>", "http://127.0.0.1:8931", "its port on the key's own line, with a zero before it: it is 8931 that is read"],
  ["<key>JEV_PORT</key>\n<string>80a</string>", URL_, "a port that is no number: loaded all the same, and the run's own port is read"],
] as const) {
  const b = sandbox();
  const hand = `a plist made by hand\n${port}\n`;
  mkdirSync(b.agents, { recursive: true });
  writeFileSync(b.plist, hand);
  set(b, "cannot-start", "env-\n");
  const r = run(b);
  ok(r.code === 1 && read(b.plist) === hand && loadedText(b) === hand && r.err.includes(`and loaded, and ${url} answers.`), `a plist put back with ${what} (${r.code}: ${r.err.trim().split("\n").at(-1)})`);
}

// ── the port answers as pinned while the agent just loaded is not running: that answer is another process's ───────
{
  const b = sandbox();
  set(b, "agent-state", "spawn scheduled\n");
  const r = run(b);
  ok(r.code === 1 && r.err.includes("answers as pinned, but not from this agent") && !existsSync(b.plist), `a pinned answer on the port while the agent is not running: exit 1, not taken for the tier (${r.code}: ${r.err.trim()})`);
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
  ["the fetch ends well and the cache is still not whole", "fetch-empty", "still not whole in the cache", true],
] as const) {
  const b = sandbox();
  preload(b, HAND);
  set(b, flag);
  const r = run(b);
  ok(r.code === 1 && r.err.includes(words), `${why}: exit 1, said (${r.code}: ${r.err.trim()})`);
  ok(read(b.plist) === HAND && loadedText(b) === HAND && boots(r) === "" && backups(b).length === 0, `${why}: the plist and the agent untouched`);
  ok(dirs(b, "env-").length === (envLeft ? 1 : 0) && (envLeft || r.err.includes("removed the unfinished")) && !there(lockOf(b)), `${why}: ${envLeft ? "the finished environment kept" : "no unfinished environment left"}, the lock gone (${dirs(b, "")})`);
  unset(b, flag);
  const again = run(b);
  ok(again.code === 0 && backups(b).length === 1 && read(join(b.dir, "backups", backups(b)[0])) === HAND, `${why}, then run again: exit 0, the hand-made plist copied before it was replaced (${again.code}: ${again.err.trim()})`);
}
{
  // An archive that is not the pinned one is not unpacked.
  const b = sandbox();
  writeFileSync(join(b.state, "py.tar.gz"), "not the archive\n");
  const r = run(b);
  ok(r.code === 1 && r.err.includes(`not the pinned`) && r.err.includes("not unpacked") && dirs(b, "env-").length === 0 && called(r, "python").length === 0, `an archive with another sha256: exit 1, not unpacked, nothing run from it (${r.code}: ${r.err.trim()})`);
}
{
  // A build killed part-way leaves a directory with no mark: it is never taken for whole, and never built over.
  const b = sandbox();
  const first = run(b);
  const [env] = dirs(b, "env-");
  rmSync(join(b.dir, env, ".complete"));
  const c = run(b, ["--check"]);
  ok(first.code === 0 && c.code === 1 && c.out.includes("is a build that did not finish"), `an environment with no mark, check: a build that did not finish (${c.out})`);
  const r = run(b);
  ok(r.code === 0 && dirs(b, "env-").join() === `${env},${env}-2` && !existsSync(join(b.dir, env, ".complete")) && named(read(b.plist)).env === `${env}-2`, `an environment with no mark, install: another made, that one left (${r.code}: ${dirs(b, "env-")})`);
}
{
  // A plist in place that can't be copied is not replaced.
  const b = sandbox();
  preload(b, HAND);
  mkdirSync(b.dir, { recursive: true });
  writeFileSync(join(b.dir, "backups"), "a file where the backups go\n");
  const r = run(b);
  ok(r.code === 1 && read(b.plist) === HAND && loadedText(b) === HAND && boots(r) === "" && readdirSync(b.agents).join() === `${b.label}.plist`, `the backups directory can't be made: exit 1, the plist not replaced, no stray file beside it, the agent untouched (${r.code}: ${r.err.trim()})`);
}
{
  // The environment is read once more after it is made: a build that ends with other packages is not kept.
  const b = sandbox();
  set(b, "extra-package", "left-pad==1.0.0\n");
  const r = run(b);
  ok(r.code === 1 && r.err.includes("the environment just made is not as pinned") && r.err.includes("left-pad==1.0.0 installed") && dirs(b, "env-").length === 0 && !existsSync(b.plist), `a build that ends with a package the list does not hold: exit 1, removed (${r.code}: ${r.err.trim()})`);
}
{
  // An archive of the right sha256 that holds no Python where one is meant to be.
  const b = sandbox({ noPython: true });
  const r = run(b);
  ok(r.code === 1 && r.err.includes("holds no python/bin/python3.14") && dirs(b, "env-").length === 0, `an archive with no Python in it: exit 1, said, removed (${r.code}: ${r.err.trim()})`);
}

// ── one install at a time in a directory ──────────────────────────────────────────────────────────────────────────
{
  const b = sandbox();
  mkdirSync(b.dir, { recursive: true });
  // A process of the row's own stands for the other run: the suite's own pid is 1 where it is a container's first.
  const other = Bun.spawn(["sleep", "120"], { env: b.env });
  symlinkSync(String(other.pid), lockOf(b));
  const held = run(b);
  ok(held.code === 1 && held.err.includes(`${lockOf(b)} is there (pid ${other.pid}, which is running)`) && dirs(b, "env-").length === 0 && readlinkSync(lockOf(b)) === String(other.pid), `a lock whose run is alive: exit 1, nothing made, the lock left (${held.code}: ${held.err.trim()})`);
  ok(run(b, ["--check"]).code === 1 && readlinkSync(lockOf(b)) === String(other.pid), "check does not wait on the lock or take it");
  other.kill();
  await other.exited;
  rmSync(lockOf(b));
  // A lock is never taken over: what a killed run left is the operator's to remove, and the message says what it is.
  for (const [why, make, words] of [
    ["a pid nothing has", () => symlinkSync("2147483646", lockOf(b)), "pid 2147483646, which is gone"],
    ["no pid in it", () => symlinkSync("not a pid", lockOf(b)), "it names no run"],
    ["pid 0, which would ask after this run's own group", () => symlinkSync("0", lockOf(b)), "it names no run"],
    ["a directory of that name", () => mkdirSync(lockOf(b)), "it names no run"],
  ] as const) {
    make();
    const r = run(b);
    ok(r.code === 1 && r.err.includes(words) && r.err.includes("remove it and run this again") && there(lockOf(b)) && dirs(b, "env-").length === 0 && (!lstatSync(lockOf(b)).isDirectory() || readdirSync(lockOf(b)).length === 0),
      `a lock left behind (${why}): not taken over, exit 1, said what it is and what to do, nothing made (${r.code}: ${r.err.trim()})`);
    rmSync(lockOf(b), { recursive: true });
  }
  ok(run(b).code === 0 && !there(lockOf(b)), "with the lock removed, the install goes through and leaves none");
  chmodSync(b.dir, 0o500);
  const ro = run(b);
  chmodSync(b.dir, 0o755);
  if (process.getuid?.() !== 0) ok(ro.code === 1 && ro.err.includes("install.lock could not be made") && !ro.err.includes("is there ("), `a directory that can't be written: the lock could not be made, said as that (${ro.code}: ${ro.err.trim()})`);
}
{
  // Two at once: the second is refused while the first is in its download, and the first ends well.
  const b = sandbox();
  set(b, "download-hold");
  const a = Bun.spawn(["/bin/bash", b.script, "--wait", "2", "--label", b.label, "--port", PORT], { env: b.env, cwd: b.sb, stdout: "pipe", stderr: "pipe" });
  if (!(await seen(b, "python-build-standalone", a))) unset(b, "download-hold");
  // A limit on the second run: without the lock it would enter the held download too, and the suite would wait for ever.
  const second = Bun.spawnSync(["/bin/bash", b.script, "--wait", "2", "--label", b.label, "--port", PORT], { env: b.env, cwd: b.sb, stdout: "pipe", stderr: "pipe", timeout: 30_000, killSignal: "SIGKILL" });
  const envs = dirs(b, "env-");
  const during = run(b, ["--check"]);
  ok(during.out.includes("an install is at work in") && !during.out.includes("not used by"), `a check while an install is at work: says so, and lists no directory as unused, the one being filled least of all (${during.out.split("\n").slice(-4).join(" | ")})`);
  unset(b, "download-hold");
  const code = await a.exited;
  ok(second.exitCode === 1 && second.stderr.toString().includes("which is running): one install runs in a directory at a time") && envs.length === 1, `a second install while the first is in its download: refused, the first's build left alone (${second.exitCode}: ${second.stderr.toString().trim()})`);
  ok(code === 0 && dirs(b, "env-").length === 1 && existsSync(join(b.dir, dirs(b, "env-")[0], ".complete")) && !there(lockOf(b)), `and the first ends well, its environment whole (${code})`);
}

// ── a plist that can't be read, and names already taken ───────────────────────────────────────────────────────────
{
  // A plist that can't be read is said so, not counted as differing by no lines.
  const b = sandbox();
  mkdirSync(b.agents, { recursive: true });
  writeFileSync(b.plist, HAND);
  chmodSync(b.plist, 0o000);
  const c = run(b, ["--check"]);
  if (process.getuid?.() !== 0) ok(c.code === 1 && c.out.includes(`${b.plist} can't be read`) && !c.out.includes("line(s) differ"), `check, a plist it can't read: said (${c.out})`);
  chmodSync(b.plist, 0o644);
}

{
  // A name already taken by something that is no directory is passed over like a damaged one: a file, a link to nowhere.
  // (The ids are this sandbox's own: its script pins its own stub archive.)
  const b = sandbox();
  const first = run(b);
  const { env, app } = named(read(b.plist));
  const other = join(b.sb, "another-dir");
  mkdirSync(other);
  symlinkSync("/nowhere/at/all", join(other, env));
  writeFileSync(join(other, app), "a file of the copies' name\n");
  writeFileSync(join(other, `${env}-2`), "a file of the environment's next name\n");
  const r = run(b, ["--dir", other]);
  const now = named(read(b.plist));
  ok(first.code === 0 && r.code === 0 && now.env === `${env}-3` && now.app === `${app}-2` && read(b.plist).includes(`${other}/`) && lstatSync(join(other, env)).isSymbolicLink() && read(join(other, `${env}-2`)).startsWith("a file") && read(join(other, app)).startsWith("a file"),
    `the environment's name a link to nowhere, its next a file, the copies' a file: the names after them are made, those three left (${r.code}: ${r.err.trim()} ${now.env} ${now.app})`);
  // The other way about for the copies: their name a link to nowhere.
  const third = join(b.sb, "a-third-dir");
  mkdirSync(third);
  symlinkSync("/nowhere/at/all", join(third, app));
  const r3 = run(b, ["--dir", third]);
  ok(r3.code === 0 && named(read(b.plist)).app === `${app}-2` && lstatSync(join(third, app)).isSymbolicLink(), `the copies' name a link to nowhere: the next name is made, the link left (${r3.code}: ${r3.err.trim()})`);
}
{
  // Two installs that copy a plist in the same second: the second copy takes a name of its own. The clock is a stub.
  const b = sandbox();
  writeFileSync(join(b.sb, "bin", "date"), "#!/bin/bash\necho 20270101T000000Z\n");
  chmodSync(join(b.sb, "bin", "date"), 0o755);
  preload(b, HAND);
  const r1 = run(b);
  const firstNew = read(b.plist);
  writeFileSync(join(b.repo, "jev", "h2o", "serve.py"), `${REAL.serve}\n# a later serve.py\n`);
  const r2 = run(b);
  ok(r1.code === 0 && r2.code === 0 && backups(b).join() === `${b.label}.plist.20270101T000000Z,${b.label}.plist.20270101T000000Z-2` && read(join(b.dir, "backups", backups(b)[0])) === HAND && read(join(b.dir, "backups", backups(b)[1])) === firstNew,
    `two plists copied in one second: two copies, the first not written over (${r1.code}, ${r2.code}: ${backups(b)})`);
}
{
  // Ninety-nine names all taken by something not as pinned: refused, with nothing made.
  const b = sandbox();
  const first = run(b);
  const { env, app } = named(read(b.plist));
  for (const [kind, name, words] of [["environments", env, "holds 99 environments for these pins"], ["copies", app, "holds 99 copies of this serve.py"]] as const) {
    const full = join(b.sb, `full-of-${kind}`);
    mkdirSync(full);
    for (let n = 1; n <= 99; n++) writeFileSync(join(full, n === 1 ? name : `${name}-${n}`), "taken\n");
    for (const mode of [[], ["--check"]]) {
      const r = run(b, [...mode, "--dir", full]);
      ok(first.code === 0 && r.code === 2 && r.err.includes(words) && readdirSync(full).length === 99, `ninety-nine ${kind} and none as pinned${mode.length ? ", check" : ""}: refused, nothing made (${r.code}: ${r.err.trim().slice(0, 160)})`);
    }
  }
}
// ── the switch: an unload that is late, a signal as the plist goes in, a plist that can't be put back ─────────────
{
  // An unload that returns before the job is gone is waited on.
  const b = sandbox();
  preload(b, HAND);
  set(b, "late-unload");
  const r = run(b, ["--wait", "10"]);
  ok(r.code === 0 && loadedText(b) === read(b.plist), `a job still held for two seconds after the unload returns: waited on, then loaded (${r.code}: ${r.err.trim()})`);
}
for (const before of [true, false]) {
  // A signal that lands as the plist is replaced: the replacing is already marked, so it is put back.
  const b = sandbox();
  if (before) preload(b, HAND);
  const mv = join(b.sb, "bin", "mv");
  writeFileSync(mv, `#!/bin/bash\n"${join(TOOLS, "mv")}" "$@"; rc=$?\ncase "\${!#}" in *.plist) kill -TERM $PPID ;; esac\nexit $rc\n`);
  chmodSync(mv, 0o755);
  const r = run(b);
  if (before) ok(r.code === 143 && read(b.plist) === HAND && loadedText(b) === HAND && r.err.includes("stopped before the new tier had answered") && boots(r) === "" && r.err.includes("launchd was not asked to unload anything") && readdirSync(b.agents).join() === `${b.label}.plist`,
    `SIGTERM as the plist is replaced: exit 143, the old plist back by one move, and the running agent never unloaded (${r.code}: ${boots(r)}: ${r.err.trim()})`);
  else ok(r.code === 143 && !there(b.plist) && loadedText(b) === null && boots(r) === "" && r.err.includes("this run started nothing") && readdirSync(b.agents).length === 0,
    `SIGTERM as a first plist is put in place: exit 143, no plist left, nothing loaded (${r.code}: ${r.err.trim()})`);
}

for (const stuck of [false, true]) {
  // The plist can't be put back (its directory is made unwritable as the new one goes in): said with where the copy
  // is, and what this run loaded is unloaded, or said to be still held when it will not unload.
  const b = sandbox();
  preload(b, HAND);
  set(b, "cannot-start", "env-\n");
  const mv = join(b.sb, "bin", "mv");
  writeFileSync(mv, `#!/bin/bash\n"${join(TOOLS, "mv")}" "$@"; rc=$?\ncase "\${!#}" in *.plist) chmod 500 "$(dirname "\${!#}")"${stuck ? '; : > "$S/stuck"' : ""} ;; esac\nexit $rc\n`);
  chmodSync(mv, 0o755);
  const r = run(b);
  chmodSync(b.agents, 0o755);
  const copy = backups(b)[0] ?? "none";
  if (process.getuid?.() !== 0) ok(r.code === 1 && r.err.includes(`could NOT be put back: it is at ${join(b.dir, "backups", copy)}`) && read(join(b.dir, "backups", copy)) === HAND && readdirSync(b.agents).join() === `${b.label}.plist`
    && (stuck ? r.err.includes("launchd still holds what this run loaded") && loadedText(b) !== null : r.err.includes("what this run loaded is unloaded") && loadedText(b) === null),
    `the plist can't be put back${stuck ? ", and the new job will not unload" : ""}: exit 1, the copy named and whole, and what launchd holds said as it is (${r.code}: ${r.err.trim().split("\n").at(-1)})`);
}

// ── a caller's umask does not reach what an install makes ─────────────────────────────────────────────────────────
for (const umask of ["002", "077"]) {
  const b = sandbox();
  const r = run(b, [], { umask });
  ok(r.code === 0 && (statSync(b.plist).mode & 0o777) === 0o644, `under umask ${umask}: the plist is mode 644, which launchd loads (${r.code}: ${existsSync(b.plist) ? (statSync(b.plist).mode & 0o777).toString(8) : "none"})`);
  const made = join(b.dir, dirs(b, "env-")[0] ?? "none", "installed");
  ok(existsSync(made) && (statSync(made).mode & 0o777) === 0o644 && (statSync(join(b.dir, dirs(b, "app-")[0] ?? "none", "contract.py")).mode & 0o022) === 0, `under umask ${umask}: what the agent runs is the user's alone to write, and readable (${existsSync(made) ? (statSync(made).mode & 0o777).toString(8) : "none"})`);
  const madeDirs = [b.dir, join(b.dir, dirs(b, "env-")[0] ?? "none"), join(b.dir, dirs(b, "app-")[0] ?? "none", "h2o"), join(b.dir, "backups")].filter((d) => existsSync(d));
  ok(madeDirs.length >= 3 && madeDirs.every((d) => (statSync(d).mode & 0o777) === 0o755), `under umask ${umask}: the directories it makes are anyone's to enter and the user's alone to write (${madeDirs.map((d) => (statSync(d).mode & 0o777).toString(8))})`);
}

// ── an offline answer without the weights, or with another commit's snapshot, is not "cached" ─────────────────────
{
  const b = sandbox();
  mkdirSync(join(b.state, "snaps", MODEL_REVISION), { recursive: true });
  set(b, "snap-without-weights");
  const r = run(b);
  const fetches = r.calls.filter((c) => c.startsWith("fetch "));
  ok(r.code === 0 && fetches.map((f) => f.split(" ")[1]).join() === "offline=1,offline=0,offline=1" && r.out.includes("weights: fetched."), `a cache holding the revision but not its weights: fetched (${r.code}: ${fetches.map((f) => f.split(" ")[1])})`);
}

{
  // The cache answers with a snapshot that holds weights and is not the pinned commit's: not the model, so fetched.
  const b = sandbox();
  set(b, "snap-other-name");
  const r = run(b);
  const fetches = r.calls.filter((c) => c.startsWith("fetch "));
  ok(r.code === 0 && fetches.map((f) => f.split(" ")[1]).join() === "offline=1,offline=0,offline=1" && r.out.includes("weights: fetched."), `a cache that answers with another commit's snapshot: not taken for the model, fetched (${r.code}: ${fetches.map((f) => f.split(" ")[1])})`);
  set(b, "snap-other-name");
  ok(/weights +DIFFERS/.test(run(b, ["--check"]).out), "and a check reads such a cache as not holding the model");
}

// ── the tier's directory as the hand-made tier left it: a contract.py of another day beside the copies' directories
{
  const b = sandbox();
  mkdirSync(b.dir, { recursive: true });
  writeFileSync(join(b.dir, "contract.py"), "an older contract.py, which the hand-made serve.py beside it still reads\n");
  writeFileSync(join(b.dir, "serve.py"), "the hand-made serve.py\n");
  const r = run(b);
  const { app } = named(existsSync(b.plist) ? read(b.plist) : "");
  ok(r.code === 0 && app !== "none" && read(serveOf(b, app)) === REAL.serve && read(join(b.dir, app, "contract.py")) === REAL.contract && !existsSync(join(b.dir, app, "h2o", "contract.py")) && read(join(b.dir, "contract.py")).startsWith("an older") && read(join(b.dir, "serve.py")) === "the hand-made serve.py\n",
    `a contract.py of another day in the tier's directory: the copy of serve.py is two directories below it, where serve.py does not look, and it is left alone (${r.code}: ${r.err.trim()})`);
}

// ── the plist's edit: values that XML or a pattern would read ─────────────────────────────────────────────────────
{
  const b = sandbox({ label: "test.ob1.tier-2_b" });
  const dir = join(b.sb, "a&b <c> | \\1 & d [x]* $HOME 'q' __PORT__ __LOG__");
  const agents = join(b.sb, "agents & more");
  const log = join(b.sb, "logs", "a<b>&.log");
  const r = run(b, ["--dir", dir, "--agents", agents, "--log", log]);
  const plist = join(agents, `${b.label}.plist`);
  ok(r.code === 0, `odd paths: exit 0 (${r.code}: ${r.err.trim()})`);
  const text = existsSync(plist) ? read(plist) : "";
  const env = existsSync(dir) ? readdirSync(dir).find((n) => n.startsWith("env-")) ?? "" : "";
  const app = existsSync(dir) ? readdirSync(dir).find((n) => n.startsWith("app-")) ?? "" : "";
  const want = fill({ label: b.label, python: pyOf(b, env, dir), serve: serveOf(b, app, dir), port: PORT, log });
  ok(text === want, "odd paths: each value written once where its placeholder stood, & < > escaped; a backslash, a bar, brackets, a star, a dollar and quotes kept as they are");
  ok(text.includes("a&amp;b &lt;c&gt; | \\1 &amp; d [x]* $HOME 'q' __PORT__ __LOG__/") && !text.includes("a&b <c>") && lint(plist), "odd paths: escaped, a placeholder's name inside a value left as it is, and plutil reads the plist");
  ok((text.match(new RegExp(`<string>${PORT}</string>`, "g")) ?? []).length === 1 && text.includes(`<string>${b.label}</string>`) && (text.match(new RegExp(xml(log).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length === 2, "odd paths: the port once, the label, the log for both streams");
  ok(r.calls.includes(`curl ${URL_}/health`) && r.calls.some((c) => c.startsWith(`launchctl bootout gui/`) && c.endsWith(`/${b.label}`)), "another label and port: asked of that port and that label");
  ok(!existsSync(b.dir) && !existsSync(b.plist), "another directory: nothing made in the default one");
  const c = run(b, ["--dir", dir, "--agents", agents, "--log", log, "--check"]);
  ok(c.code === 0, `odd paths, check: as pinned, the agent's program and argument read back through them (${c.code}: ${c.out})`);
  ok(run(b, ["--dir", dir, "--agents", agents, "--log", log]).out.includes("Nothing to do"), "odd paths, install again: nothing to do");
  ok(run(b, ["--dir", dir, "--agents", agents, "--log", log, "--check", "--port", "8930"]).out.includes("1 line(s) differ"), "check with another port: the plist differs by that line");
  ok(run(b, ["--dir", dir, "--agents", agents, "--check"]).out.includes(`2 line(s) differ`), "check with the log left to its default, <label>.log: the plist differs by its two log lines");

  // A plist holds such a path escaped, and that is how a directory's name is looked for in one.
  {
    // Two as pinned, the plist naming the second of each: the tier stays where it is.
    for (const n of [env, app]) Bun.spawnSync(["mv", join(dir, n), join(dir, `${n}-2`)]);
    const second = text.replaceAll(`/${env}/`, `/${env}-2/`).replaceAll(`/${app}/`, `/${app}-2/`);
    writeFileSync(plist, second);
    set(b, "loaded", second);
    for (const n of [env, app]) Bun.spawnSync(["cp", "-R", join(dir, `${n}-2`), join(dir, n)]);
    const r2 = run(b, ["--dir", dir, "--agents", agents, "--log", log]);
    ok(second !== text && r2.code === 0 && r2.out.includes("Nothing to do") && boots(r2) === "" && read(plist) === second, `odd paths, two environments and two copies as pinned: the ones the plist names are kept, and the tier is not moved (${r2.code}: ${boots(r2)} ${r2.err.trim()})`);
    // A directory another label's plist names, beside this one, is in use; one that nothing names is not.
    mkdirSync(join(dir, "app-000000000000", "h2o"), { recursive: true });
    mkdirSync(join(dir, "env-000000000000"));
    writeFileSync(join(agents, "test.ob1.another.plist"), `<string>${xml(join(dir, "app-000000000000"))}/h2o/serve.py</string>\n`);
    const c2 = run(b, ["--dir", dir, "--agents", agents, "--log", log, "--check"]);
    ok(c2.out.includes(`not used by ${b.label}: ${join(dir, "env-000000000000")} `) && !c2.out.includes(`not used by ${b.label}: ${join(dir, "app-000000000000")} `), `odd paths: a directory another label's plist names is not said to be unused, and one nothing names is (${c2.out})`);
  }
}

// ── a signal while the old agent is being unloaded: the plist is already replaced, so it is put back ──────────────
{
  const b = sandbox();
  preload(b, HAND);
  set(b, "slow-bootout");
  const p = Bun.spawn(["/bin/bash", b.script, "--wait", "60", "--label", b.label, "--port", PORT], { env: b.env, cwd: b.sb, stdout: "pipe", stderr: "pipe" });
  await seen(b, "launchctl bootout", p);
  unset(b, "slow-bootout");
  p.kill("SIGHUP");
  const code = await p.exited;
  const err = await new Response(p.stderr).text();
  ok(code === 129 && read(b.plist) === HAND && loadedText(b) === HAND && err.includes("stopped before the new tier had answered"), `SIGHUP while the old agent is being unloaded: exit 129, the old plist back and loaded once the unload has ended (${code}: ${err.trim()})`);
}

// ── a signal during the wait puts the old plist back, and a second one does not cut that short ────────────────────
for (const [second, first] of [[false, "SIGTERM"], [false, "SIGINT"], [false, "SIGQUIT"], [true, "SIGTERM"]] as const) {
  const b = sandbox();
  preload(b, HAND);
  set(b, "cannot-start", "env-\n");
  set(b, "hangs");
  const p = Bun.spawn(["/bin/bash", b.script, "--wait", "8", "--label", b.label, "--port", PORT], { env: b.env, cwd: b.sb, stdout: "pipe", stderr: "pipe" });
  await seen(b, "launchctl bootstrap", p);
  await Bun.sleep(300);
  // With `stuck` the way back takes its 8 s of waiting for the unload: time for a second signal to land in it.
  if (second) set(b, "stuck");
  p.kill(first);
  if (second) { await Bun.sleep(3000); p.kill("SIGTERM"); p.kill("SIGINT"); p.kill("SIGHUP"); p.kill("SIGQUIT"); }
  const code = await p.exited;
  const err = await new Response(p.stderr).text();
  const want = first === "SIGINT" ? 130 : first === "SIGQUIT" ? 131 : 143;
  const why = second ? "SIGTERM while it waits, then SIGTERM, SIGINT, SIGHUP and SIGQUIT while it puts the old plist back" : `${first} while it waits for the new tier`;
  ok(code === want && err.includes("stopped before the new tier had answered") && read(b.plist) === HAND, `${why}: exit ${want}, the old plist back (${code}: ${err.trim()})`);
  if (!second) ok(loadedText(b) === HAND, `${why}: and loaded`);
}

ok(askedUnknown.size === 0, `no stub was asked something it does not know, in any run of the script (${[...askedUnknown.values()].join(" ").trim()})`);

console.log(`test-h2o-install: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

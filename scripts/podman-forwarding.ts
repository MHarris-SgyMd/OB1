#!/usr/bin/env bun
/**
 * podman-forwarding.ts — a podman machine's leaked no-forwarding files (netavark#1497, SMD-2929): the read that
 * names an outward network whose bridge forwards nothing, and the cleanup.
 *
 * netavark writes /run/sysctl.d/10-netavark-<bridge>.conf with `forwarding = 0` for an internal network and leaves
 * the file behind when the network is removed. A later OUTWARD network that takes the same bridge name (podmanN)
 * comes up with forwarding off: its containers reach nothing on the host, its published ports answer nothing, and
 * `up -d` exits 0 with every container healthy inside. Every `down` of a stack with internal networks leaks a few;
 * /run is a tmpfs, so left alone they go only at a restart of the machine.
 *
 *   bun scripts/podman-forwarding.ts check [--project NAME]   # reads only
 *   bun scripts/podman-forwarding.ts clean [--dry-run]        # writes inside the machine
 *   bun scripts/podman-forwarding.ts --self-check             # both, against a stub podman and a made-up machine
 *
 * check   For each outward network (of compose project NAME, or every one): its bridge and whether it forwards.
 *         Exit 1 names each one that does not, and each not yet up whose bridge name carries a no-forwarding file,
 *         which would come up without forwarding; and where NAME is no network's project at all. It also counts
 *         the no-forwarding files on names no network holds.
 * clean   Removes the netavark files of bridge names no network holds. On a bridge that outward networks alone
 *         name it removes a no-forwarding file, and where the bridge is up and does not forward (with a file or
 *         without) sets forwarding back to 1. It never touches the file or the forwarding of a bridge an internal
 *         network names: 0 is right there. Then it reads again, and exits 1 if anything it meant to do is not
 *         done or an outward network still does not forward. --dry-run says what it would do and writes nothing.
 *
 * Options: --podman PATH (default `podman`); --machine NAME (default podman's default machine).
 *
 * The networks, the files and each bridge's forwarding are read together, inside the machine, as the user podman
 * logs in as: one engine and one moment, whatever connection the host's podman is set to. clean writes a moment
 * later, so a network made or removed in between is judged by what was read. What cannot be read is refused: a
 * network list that is not podman's, or a network in it this cannot place, is exit 2 and nothing is written.
 *
 * Exit 0 also where there is nothing for this to read, said in a line: podman is not installed; podman is run as
 * root, which has no machine; no machine is running; the machine is rootless, where netavark writes no such file.
 * The fault itself is not a machine's alone (the issue has it on rootful Linux hosts), but this reads a machine and
 * nothing else. Exit 2 is a usage error, or podman or the machine failing: never a pass.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KNOWN: Record<string, "value" | "flag"> = { "--project": "value", "--podman": "value", "--machine": "value", "--dry-run": "flag", "--self-check": "flag" };
const VERBS = ["check", "clean"];
const USAGE = "usage: bun scripts/podman-forwarding.ts check [--project NAME] | clean [--dry-run] | --self-check    (either verb: [--podman PATH] [--machine NAME])";
type Opts = { error?: string; verb?: string; [name: string]: string | true | undefined };

/** One verb, and options before or after it, each once. */
export function parseArgs(argv: string[]): Opts {
  const out: Opts = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) {
      if (!VERBS.includes(tok)) return { error: `unknown verb ${tok}; known: ${VERBS.join(", ")}` };
      if (out.verb) return { error: `one verb, not ${out.verb} and ${tok}` };
      out.verb = tok;
      continue;
    }
    const eq = tok.indexOf("=");
    const name = eq > 0 ? tok.slice(0, eq) : tok;
    const kind = KNOWN[name];
    if (!kind) return { error: `unknown option ${tok}; known: ${Object.keys(KNOWN).join(" ")}` };
    if (out[name] !== undefined) return { error: `${name} is given twice` };
    if (kind === "flag") {
      if (eq > 0) return { error: `${name} takes no value` };
      out[name] = true;
      continue;
    }
    const value = eq > 0 ? tok.slice(eq + 1) : argv[++i];
    if (value === undefined || value === "" || value.startsWith("--")) return { error: `${name} needs a value` };
    out[name] = value;
  }
  if (out["--dry-run"] && out.verb !== "clean") return { error: "--dry-run goes with clean" };
  if (out["--project"] && out.verb !== "check") return { error: "--project goes with check: clean looks at every network, since a file is stale only where no network at all holds its bridge" };
  return out;
}

/**
 * A bridge's name as this takes one into a path and a command inside the machine: letters, digits, `_`, `.` and
 * `-`, fifteen at most, and none of the names /proc/sys/net/ipv4/conf keeps for itself or a path does.
 */
const NOT_A_BRIDGE = new Set(["all", "default", "lo", ".", ".."]);
export const isBridge = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_.-]{1,15}$/.test(s) && !NOT_A_BRIDGE.has(s);
export type Net = { name: string; bridge: string; internal: boolean; project: string | null };

/**
 * `podman network ls --format json`, its bridge networks. Anything this cannot place throws, with why: a file is
 * stale only where no network holds its bridge, so a network left out would have its file removed.
 */
export function parseNetworks(json: string): Net[] {
  let list: unknown;
  try { list = JSON.parse(json); } catch { throw new Error("the network list is not JSON"); }
  if (!Array.isArray(list) || list.length === 0) throw new Error("the network list is no list, or an empty one (podman always has its own network)");
  const nets: Net[] = [];
  for (const n of list as Record<string, unknown>[]) {
    if (typeof n !== "object" || n === null || typeof n.name !== "string" || typeof n.driver !== "string") throw new Error("a network in the list has no name or no driver");
    if (n.driver !== "bridge") {
      // macvlan and ipvlan networks have no bridge of netavark's making, and no file.
      if (n.driver === "macvlan" || n.driver === "ipvlan") continue;
      throw new Error(`network ${n.name} has a driver this does not know (${n.driver})`);
    }
    if (typeof n.internal !== "boolean") throw new Error(`network ${n.name} does not say whether it is internal`);
    if (!isBridge(n.network_interface)) throw new Error(`network ${n.name} has a bridge whose name this cannot take (${JSON.stringify(n.network_interface)})`);
    const project = (n.labels as Record<string, unknown> | null | undefined)?.["com.docker.compose.project"];
    nets.push({ name: n.name, bridge: n.network_interface, internal: n.internal, project: typeof project === "string" ? project : null });
  }
  return nets;
}

/**
 * What is read inside the machine, in one go: who reads, the networks, every netavark file by its bridge with
 * whether it turns IPv4 forwarding off as netavark writes that, and every interface's forwarding.
 */
export const READ_SCRIPT = `printf 'uid\\t%s\\n' "$(id -u)"
echo networks-begin
podman network ls --format json || echo networks-failed
echo
echo networks-end
for f in /run/sysctl.d/10-netavark-*.conf; do
  [ -e "$f" ] || continue
  b=\${f##*/10-netavark-}; b=\${b%.conf}
  if grep -Eq '^net/ipv4/conf/[^/]+/forwarding[[:space:]]*=[[:space:]]*0[[:space:]]*$' "$f"; then v=0; else v=other; fi
  printf 'file\\t%s\\t%s\\n' "$b" "$v"
done
for d in /proc/sys/net/ipv4/conf/*/; do
  [ -e "$d/forwarding" ] || continue
  b=\${d%/}; b=\${b##*/}
  printf 'forwarding\\t%s\\t%s\\n' "$b" "$(cat "$d/forwarding")"
done
echo read-whole
`;
export type Machine = { uid: string; networks: string | null; files: Map<string, "0" | "other">; odd: string[]; forwarding: Map<string, string> };

/** READ_SCRIPT's output; null where its last line is missing (the read was cut short). `odd` are netavark files whose names are no bridge's. */
export function parseMachine(out: string): Machine | null {
  const lines = out.replace(/\r/g, "").split("\n");
  while (lines.length && lines.at(-1) === "") lines.pop();
  if (lines.at(-1) !== "read-whole") return null;
  const from = lines.indexOf("networks-begin"), to = lines.indexOf("networks-end");
  if (from < 0 || to < from) return null;
  const block = lines.slice(from + 1, to);
  const m: Machine = { uid: "", networks: block.includes("networks-failed") ? null : block.join("\n"), files: new Map(), odd: [], forwarding: new Map() };
  for (const line of [...lines.slice(0, from), ...lines.slice(to + 1)]) {
    const [kind, name, value] = line.split("\t");
    if (kind === "uid") m.uid = name ?? "";
    else if (kind === "file") { if (isBridge(name)) m.files.set(name, value === "0" ? "0" : "other"); else m.odd.push(name ?? ""); }
    else if (kind === "forwarding" && isBridge(name)) m.forwarding.set(name, value ?? "");
  }
  return m;
}

export type Verdict = { net: Net; state: "forwards" | "does not forward" | "not up, and would not forward" | "not up"; note: string };
/** Each outward network's state, and the no-forwarding files on names no network holds. */
export function assess(nets: Net[], m: Machine, project?: string): { verdicts: Verdict[]; staleNoForwarding: string[] } {
  const verdicts: Verdict[] = [];
  for (const net of nets) {
    if (net.internal || (project !== undefined && net.project !== project)) continue;
    const f = m.forwarding.get(net.bridge), file = m.files.get(net.bridge) === "0";
    const shared = nets.find((n) => n.internal && n.bridge === net.bridge);
    const state = f === undefined ? (file ? "not up, and would not forward" : "not up") : f === "1" ? "forwards" : "does not forward";
    const note = shared ? ` (internal network ${shared.name} names this bridge too, so clean leaves it alone: one of the two has to go)`
      : state === "forwards" && file ? " (a no-forwarding file still sits on its name, which clean removes)" : "";
    verdicts.push({ net, state, note });
  }
  const held = new Set(nets.map((n) => n.bridge));
  return { verdicts, staleNoForwarding: [...m.files].filter(([b, v]) => v === "0" && !held.has(b)).map(([b]) => b).sort(byNumber) };
}
const failing = (v: Verdict) => v.state === "does not forward" || v.state === "not up, and would not forward";
const byNumber = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export type Plan = { stale: string[]; unfile: string[]; forward: string[] };
/**
 * What clean does: `stale`, the files of bridges no network holds; `unfile`, the no-forwarding files on bridges
 * outward networks alone name; `forward`, those of such bridges that are up and whose forwarding is set back to 1.
 * A bridge an internal network names is in none of them.
 */
export function plan(nets: Net[], m: Machine): Plan {
  const held = new Set(nets.map((n) => n.bridge));
  // Podman gives each network a bridge of its own; one an internal network names too is left alone.
  const internal = new Set(nets.filter((n) => n.internal).map((n) => n.bridge));
  const mine = [...held].filter((b) => !internal.has(b));
  return {
    stale: [...m.files.keys()].filter((b) => !held.has(b)).sort(byNumber),
    unfile: mine.filter((b) => m.files.get(b) === "0").sort(byNumber),
    forward: mine.filter((b) => m.forwarding.has(b) && m.forwarding.get(b) !== "1").sort(byNumber),
  };
}
const planned = (p: Plan) => p.stale.length + p.unfile.length + p.forward.length;

/**
 * The plan as the commands run inside the machine. Every name in it has passed isBridge. It ends 0 whatever a
 * line did: what was done is read afterwards, not taken from its status or its output.
 */
export function writeScript(p: Plan): string {
  const lines: string[] = [];
  for (const b of [...p.stale, ...p.unfile]) lines.push(`rm -f /run/sysctl.d/10-netavark-${b}.conf`);
  for (const b of p.forward) lines.push(`echo 1 > /proc/sys/net/ipv4/conf/${b}/forwarding`);
  lines.push("exit 0");
  return `${lines.join("\n")}\n`;
}

type Ran = { code: number; out: string; err: string; missing: boolean };
function run(podman: string, args: string[], stdin?: string): Ran {
  try {
    // The environment as it is now: Bun hands a child the one this process started with unless told.
    const p = Bun.spawnSync([podman, ...args], { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe", env: process.env, timeout: 120_000 });
    return { code: p.exitCode ?? 124, out: p.stdout.toString(), err: p.stderr.toString(), missing: false };
  } catch (e) {
    return { code: 127, out: "", err: (e as Error).message, missing: (e as { code?: string }).code === "ENOENT" };
  }
}
/** What a failed call said, in one line: the last line of its stderr, where the cause stands after any warning. */
const why = (r: Ran) => `exit ${r.code}${r.err.trim() ? `: ${r.err.trim().split("\n").at(-1)}` : ""}`;

class Stop extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

/** The networks and the machine's files, or a Stop: 0 where there is nothing for this to read, 2 where podman or the machine fails or says what this cannot place. */
function read(podman: string, name: string | undefined, say: (line: string) => void): { nets: Net[]; machine: Machine } {
  const list = run(podman, ["machine", "list", "--format", "{{.Running}}"]);
  if (list.missing) throw new Stop(0, `${podman} is not installed here: no podman machine, nothing to read`);
  if (list.code !== 0 && /as root/.test(list.err)) throw new Stop(0, "podman is run as root here, which has no machine: nothing to read (a rootful Linux host can have this fault in its own /run/sysctl.d, which this does not read)");
  if (list.code !== 0) throw new Stop(2, `${podman} machine list failed (${why(list)})`);
  if (!list.out.split("\n").some((l) => l.trim() === "true")) throw new Stop(0, "no podman machine is running here: nothing to read (a rootful Linux host can have this fault in its own /run/sysctl.d, which this does not read)");
  const ssh = run(podman, ["machine", "ssh", ...(name ? [name] : []), "--", "sh", "-s"], READ_SCRIPT);
  // Whole by its last line, whatever ssh's status: a read cut short lacks it.
  const machine = parseMachine(ssh.out);
  if (!machine) throw new Stop(2, `the machine could not be read (${podman} machine ssh ${why(ssh)})`);
  if (machine.uid !== "0") throw new Stop(0, "the machine is rootless (podman logs in as an ordinary user): netavark writes no such file there, and there is nothing to read");
  if (machine.networks === null) throw new Stop(2, "podman inside the machine could not list its networks");
  let nets: Net[];
  try { nets = parseNetworks(machine.networks); } catch (e) { throw new Stop(2, `${(e as Error).message}: this reads nothing it cannot place, and nothing was written`); }
  for (const f of machine.odd) say(`a netavark file whose name is no bridge's is left where it is (${JSON.stringify(f)})`);
  return { nets, machine };
}

const CLEAN = "bun scripts/podman-forwarding.ts clean";
const line = (v: Verdict) => `${v.net.name}: bridge ${v.net.bridge}, ${v.state}${v.note}`;
/** check and clean, printing through `say`; the exit status. */
export function main(opts: Opts, say: (line: string) => void): number {
  const podman = typeof opts["--podman"] === "string" ? opts["--podman"] : "podman";
  const name = typeof opts["--machine"] === "string" ? opts["--machine"] : undefined;
  const project = typeof opts["--project"] === "string" ? opts["--project"] : undefined;
  const dry = opts["--dry-run"] === true;
  try {
    let { nets, machine } = read(podman, name, say);
    let undone = 0;
    if (opts.verb === "clean") {
      const p = plan(nets, machine);
      const of = (b: string) => nets.filter((n) => n.bridge === b).map((n) => n.name).join(", ");
      for (const b of p.stale) say(`${dry ? "would remove" : "removing"} the file of ${b}, which no network holds`);
      for (const b of p.unfile) say(`${dry ? "would remove" : "removing"} the no-forwarding file of ${b}, the bridge of outward network ${of(b)}`);
      for (const b of p.forward) say(`${dry ? "would set" : "setting"} forwarding back to 1 on ${b}, the bridge of outward network ${of(b)}`);
      if (planned(p) === 0) say("nothing to clean");
      else if (dry) say("a dry run: nothing was written");
      else {
        const w = run(podman, ["machine", "ssh", ...(name ? [name] : []), "--", "sudo", "-n", "sh", "-s"], writeScript(p));
        if (w.code !== 0) say(`the write could not be run inside the machine (${podman} machine ssh ${why(w)})`);
        else if (w.err.trim()) say(`inside the machine: ${w.err.trim().split("\n").slice(0, 3).join(" | ")}`);
        ({ nets, machine } = read(podman, name, say));
        // What was meant and is still to do: the same plan, read again.
        const left = plan(nets, machine);
        const still = [...p.stale.filter((b) => left.stale.includes(b)).map((b) => `the file of ${b}`), ...p.unfile.filter((b) => left.unfile.includes(b)).map((b) => `the no-forwarding file of ${b}`), ...p.forward.filter((b) => left.forward.includes(b)).map((b) => `forwarding on ${b}`)];
        undone = still.length;
        if (undone) say(`not done: ${still.join(", ")}`);
        if (w.code !== 0) return 2;
      }
    }
    if (opts.verb === "check" && project !== undefined && !nets.some((n) => n.project === project)) {
      say(`no network carries compose project ${project}: is the name right? (${[...new Set(nets.map((n) => n.project).filter((x): x is string => x !== null))].sort().join(", ") || "none has a project"})`);
      return 1;
    }
    const { verdicts, staleNoForwarding } = assess(nets, machine, opts.verb === "check" ? project : undefined);
    const bad = verdicts.filter(failing);
    // check lists every outward network; clean those still failing, but for a dry run, whose plan has named each
    // it would mend already: there only the ones in no plan (a bridge an internal network names too).
    if (opts.verb === "check") for (const v of verdicts) say(line(v));
    else for (const v of bad) if (!dry || v.note) say(line(v));
    const scope = project === undefined || opts.verb !== "check" ? "" : ` of project ${project}`;
    if (opts.verb === "check" && verdicts.length === 0) say(`no outward network${scope} to check`);
    if (staleNoForwarding.length) say(`${staleNoForwarding.length} bridge name(s) no network holds carry a no-forwarding file (${staleNoForwarding.slice(0, 8).join(", ")}${staleNoForwarding.length > 8 ? ", …" : ""}): the next outward network to take one comes up without forwarding.${opts.verb === "check" ? ` \`${CLEAN}\` removes them.` : ""}`);
    if (bad.length) {
      const down = bad.filter((v) => v.state === "does not forward").length, doomed = bad.length - down;
      const still = opts.verb === "clean" && !dry ? "still " : "";
      if (down) say(`${down} outward network(s)${scope} ${still}without forwarding: their containers reach nothing on the host and their published ports answer nothing (netavark#1497).`);
      if (doomed) say(`${doomed} outward network(s)${scope} not up yet ${still}on a bridge name with a no-forwarding file: each would come up without forwarding.`);
      if (opts.verb === "check" && bad.some((v) => !v.note)) say(`\`${CLEAN}\` removes the files and sets forwarding back on, with nothing taken down.`);
      return opts.verb === "clean" && dry ? 0 : 1;
    }
    if (verdicts.length) say(`${verdicts.length} outward network(s)${scope}: every bridge that is up forwards`);
    return undone ? 1 : 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    say(e.message);
    return e.code;
  }
}

/**
 * A stub podman whose machine is a directory. `machine ssh` runs the script it is handed with /run/sysctl.d and
 * /proc/sys under that directory, and with `id` and `podman` answering as the machine's would: the networks are
 * read inside the machine, as the tool reads them.
 */
const STUB = `#!/bin/sh
S="$STUB_DIR"
echo "$*" >> "$S/calls"
unexpected() { echo "stub podman: unexpected call: $*" >&2; exit 97; }
case "$1 $2" in
  "machine list")
    [ "$*" = "machine list --format {{.Running}}" ] || unexpected "$@"
    [ ! -e "$S/list-fails" ] || { cat "$S/list-fails" >&2; exit 125; }
    cat "$S/machine" ;;
  "machine ssh")
    [ ! -e "$S/ssh-fails" ] || { echo "Warning: Permanently added '[localhost]:49152' (ED25519) to the list of known hosts." >&2; echo "ssh: connect to host localhost port 49152: Connection refused" >&2; exit 255; }
    shift 2
    name=""; if [ "$1" != "--" ]; then name="$1"; shift; fi
    [ "$1" = "--" ] && shift
    [ "$name" = "$(cat "$S/machine-name")" ] || { echo "Error: $name: VM does not exist" >&2; exit 125; }
    root=no; if [ "$1" = sudo ]; then root=yes; shift; [ "$1" = "-n" ] && shift; fi
    [ "$1 $2" = "sh -s" ] && [ $# -eq 2 ] || unexpected "$@"
    script="$(cat)"
    # A write needs root in the machine: one sent without sudo fails as it would for an ordinary user there.
    case "$script" in *"rm -f"*|*"> /proc"*) [ "$root" = yes ] || { echo "sh: permission denied" >&2; exit 1; }; [ ! -e "$S/sudo-fails" ] || { echo "sudo: a password is required" >&2; exit 1; } ;; esac
    {
      printf 'id() { cat "%s/uid"; }\\n' "$S"
      printf 'podman() { [ "$*" = "network ls --format json" ] || { echo "stub: unexpected podman $* inside the machine" >&2; return 97; }; [ ! -e "%s/networks-fail" ] || return 125; cat "%s/networks.json"; }\\n' "$S" "$S"
      printf '%s\\n' "$script" | sed "s#/run/sysctl.d#$S/root/run/sysctl.d#g; s#/proc/sys#$S/root/proc/sys#g"
    } | sh ;;
  *) unexpected "$@" ;;
esac
`;
const NO_FORWARDING = (b: string) => `# autogenerated by netavark\nnet/ipv4/conf/${b}/forwarding = 0\nnet/ipv4/conf/${b}/rp_filter = 2\n`;
const OUTWARD_FILE = (b: string) => `# autogenerated by netavark\nnet/ipv4/ip_forward = 1\nnet/ipv4/conf/${b}/route_localnet = 1\nnet/ipv4/conf/${b}/rp_filter = 2\n`;

function selfCheck(): number {
  let passed = 0, failed = 0;
  const ok = (cond: boolean, what: string) => {
    if (cond) passed++; else failed++;
    console.log(`  ${cond ? "✓" : "✗"} ${what}`);
  };
  // The files the stub writes are read by `sh` whatever the caller's umask.
  process.umask(0o022);
  let dir = "";
  try {
    // The stub puts this path where the machine's own paths stand in a script, and those hold only plain
    // characters: where the temporary directory's name holds others, /tmp is used.
    dir = mkdtempSync(join(/^[A-Za-z0-9_.\/-]+$/.test(tmpdir()) ? tmpdir() : "/tmp", "podman-forwarding-"));
    const podman = join(dir, "podman");
    writeFileSync(podman, STUB, { mode: 0o755 });
    chmodSync(podman, 0o755);
    process.env.STUB_DIR = dir;
    const sysctl = join(dir, "root", "run", "sysctl.d"), conf = join(dir, "root", "proc", "sys", "net", "ipv4", "conf");
    const net = (name: string, bridge: unknown, internal: unknown, project: string | null = name.split("_")[0]) =>
      ({ name, driver: "bridge", network_interface: bridge, internal, ...(project ? { labels: { "com.docker.compose.project": project } } : {}) });
    const own = net("podman", "podman0", false, null);
    /** A machine: `files` are the netavark files by bridge, `up` the bridges that exist with their forwarding. */
    const machine = (nets: unknown[], files: Record<string, string>, up: Record<string, string>) => {
      rmSync(join(dir, "root"), { recursive: true, force: true });
      mkdirSync(sysctl, { recursive: true });
      writeFileSync(join(sysctl, "01-coreos-printk.conf"), "kernel.printk = 4\n");
      for (const [b, body] of Object.entries(files)) writeFileSync(join(sysctl, `10-netavark-${b}.conf`), body);
      for (const [b, f] of Object.entries({ all: "1", default: "1", lo: "1", podman0: "1", ...up })) { mkdirSync(join(conf, b), { recursive: true }); writeFileSync(join(conf, b, "forwarding"), `${f}\n`); }
      writeFileSync(join(dir, "networks.json"), JSON.stringify([own, ...nets], null, 2));
      writeFileSync(join(dir, "machine"), "true\n");
      writeFileSync(join(dir, "machine-name"), "\n");
      writeFileSync(join(dir, "uid"), "0\n");
      for (const f of ["ssh-fails", "sudo-fails", "list-fails", "networks-fail"]) rmSync(join(dir, f), { force: true });
    };
    const go = (...argv: string[]) => {
      const lines: string[] = [];
      writeFileSync(join(dir, "calls"), "");
      const opts = parseArgs(argv.includes("--podman") ? argv : [...argv, "--podman", podman]);
      const code = opts.error ? (lines.push(opts.error), 2) : main(opts, (l) => lines.push(l));
      return { code, out: lines.join("\n"), calls: readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean) };
    };
    const filesNow = () => readdirSync(sysctl).filter((f) => f.startsWith("10-netavark-")).map((f) => f.slice(12, -5)).sort(byNumber).join(" ");
    const fwd = (b: string) => readFileSync(join(conf, b, "forwarding"), "utf8").trim();
    const READ = "machine ssh -- sh -s", WRITE = "machine ssh -- sudo -n sh -s", LIST = "machine list --format {{.Running}}";
    // a: a sound stack. b: the fault (an outward network on a name with a leaked file). c: an outward network not
    // up yet on such a name. d: an outward bridge that reads 0 with no file. podman7 and podman8: files of names no
    // network holds, one of each kind. j_mac: a network that is no bridge, its interface one of the bridges.
    const NETS = [net("a_egress", "podman3", false), net("a_data", "podman4", true), net("b_egress", "podman5", false), net("c_edge", "podman6", false), net("d_egress", "podman9", false), net("hand-made", "podman10", false, null), { name: "j_mac", driver: "macvlan", network_interface: "podman9", internal: false }];
    const FILES = { podman3: OUTWARD_FILE("podman3"), podman4: NO_FORWARDING("podman4"), podman5: NO_FORWARDING("podman5"), podman6: NO_FORWARDING("podman6"), podman7: NO_FORWARDING("podman7"), podman8: OUTWARD_FILE("podman8") };
    const UP = { podman3: "1", podman4: "0", podman5: "0", podman9: "0", podman10: "1" };
    const ALL = "podman3 podman4 podman5 podman6 podman7 podman8";

    console.log("[check]");
    machine(NETS, FILES, UP);
    let r = go("check");
    ok(r.code === 1 && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("c_edge: bridge podman6, not up, and would not forward") && r.out.includes("d_egress: bridge podman9, does not forward"), "an outward network whose bridge reads 0, with a leaked file or without, and one not up on a name with a leaked file, are named and exit 1");
    ok(r.out.includes("a_egress: bridge podman3, forwards\n") && r.out.includes("hand-made: bridge podman10, forwards\n") && r.out.includes("podman: bridge podman0, forwards\n") && !r.out.includes("a_data") && !r.out.includes("j_mac"), "a sound outward network is said to forward, a network of no project too; an internal one is not listed, since 0 is right for it, nor one that is no bridge");
    ok(r.out.includes("2 outward network(s) without forwarding: their containers reach nothing on the host") && r.out.includes("1 outward network(s) not up yet on a bridge name with a no-forwarding file: each would come up without forwarding.") && r.out.includes("`bun scripts/podman-forwarding.ts clean` removes the files and sets forwarding back on"), "it counts those that do not forward apart from those that would not, and names the cleanup");
    ok(r.out.includes("1 bridge name(s) no network holds carry a no-forwarding file (podman7)"), "the no-forwarding files on names no network holds are counted where networks fail too, and a stale file of the outward kind is not among them");
    ok(r.calls.join("|") === `${LIST}|${READ}` && filesNow() === ALL && fwd("podman5") === "0", "check asks whether a machine runs and reads once inside it, not as root, and writes nothing");
    r = go("check", "--project", "a");
    ok(r.code === 0 && r.out.includes("1 outward network(s) of project a: every bridge that is up forwards") && !r.out.includes("b_egress") && !r.out.includes("podman: bridge"), "--project looks at that project's networks alone");
    r = go("check", "--project=a");
    ok(r.code === 0 && r.out.includes("of project a:"), "…given with = as with a space");
    machine([net("k_data", "podman4", true)], { podman4: NO_FORWARDING("podman4") }, { podman4: "0" });
    r = go("check", "--project", "k");
    ok(r.code === 0 && r.out.includes("no outward network of project k to check"), "a project whose networks are all internal is said to have no outward one, and passes");
    r = go("check", "--project", "open-brian");
    ok(r.code === 1 && r.out.includes("no network carries compose project open-brian: is the name right? (k)"), "a project no network carries is exit 1, with the projects there are: a misspelt name is no pass");
    machine([net("e_edge", "podman6", false)], {}, {});
    r = go("check");
    ok(r.code === 0 && r.out.includes("e_edge: bridge podman6, not up\n") && !r.out.includes("would not forward"), "an outward network not up yet on a clean name passes");
    machine([net("e_edge", "podman6", false)], { podman6: OUTWARD_FILE("podman6") }, {});
    ok(go("check").code === 0, "…and so does one that is down with its own file of the outward kind: a stopped stack");
    machine([net("c_edge", "podman6", false)], { podman6: NO_FORWARDING("podman6") }, {});
    r = go("check");
    ok(r.code === 1 && !r.out.includes("without forwarding:") && r.out.includes("1 outward network(s) not up yet on a bridge name with a no-forwarding file"), "a network not up on a name with a leaked file fails by itself, with no network down");
    machine([net("m_edge", "podman5", false)], { podman5: NO_FORWARDING("podman5") }, { podman5: "1" });
    r = go("check");
    ok(r.code === 0 && r.out.includes("m_edge: bridge podman5, forwards (a no-forwarding file still sits on its name, which clean removes)"), "a bridge mended by hand, its file still there, passes and is told of the file");
    machine([net("n_edge", "podman5", false)], { podman5: "# net/ipv4/conf/podman5/forwarding = 0\nnet/ipv6/conf/podman5/forwarding = 0\nnet/ipv4/conf/podman5/mc_forwarding = 0\nnet/ipv4/conf/podman5/forwarding = 01\n" }, {});
    ok(go("check").code === 0, "a file is a no-forwarding file by netavark's own line alone: not by a comment, an IPv6 key, another key that ends the same, or another value");

    console.log("[clean]");
    machine(NETS, FILES, UP);
    r = go("clean", "--dry-run");
    ok(r.code === 0 && filesNow() === ALL && fwd("podman5") === "0" && fwd("podman9") === "0" && r.calls.join("|") === `${LIST}|${READ}`, "a dry run writes nothing and asks nothing as root");
    ok(r.out.includes("would remove the file of podman7, which no network holds") && r.out.includes("would remove the file of podman8, which no network holds") && r.out.includes("would remove the no-forwarding file of podman5, the bridge of outward network b_egress") && r.out.includes("would remove the no-forwarding file of podman6, the bridge of outward network c_edge") && r.out.includes("would set forwarding back to 1 on podman5") && r.out.includes("would set forwarding back to 1 on podman9, the bridge of outward network d_egress") && r.out.includes("a dry run: nothing was written"), "it says each thing it would do");
    ok(!r.out.includes("podman4") && !r.out.includes("podman3") && !r.out.includes("forwarding back to 1 on podman6") && !r.out.includes("b_egress: bridge"), "…and nothing for a live internal network, a sound outward one, or the forwarding of a bridge that is not up; nor does it list again what its plan has named");
    r = go("clean");
    ok(r.code === 0 && filesNow() === "podman3 podman4" && fwd("podman5") === "1" && fwd("podman9") === "1", "clean removes the files of names no network holds and the no-forwarding files on outward bridges, and sets to 1 the forwarding of each outward bridge that is up and read 0, with a file or without");
    ok(fwd("podman4") === "0" && readFileSync(join(sysctl, "10-netavark-podman4.conf"), "utf8") === NO_FORWARDING("podman4") && readFileSync(join(sysctl, "10-netavark-podman3.conf"), "utf8") === OUTWARD_FILE("podman3") && existsSync(join(sysctl, "01-coreos-printk.conf")) && fwd("podman3") === "1" && fwd("all") === "1" && fwd("lo") === "1", "a live internal network's file and its forwarding of 0 are as they were, and so are a sound outward network's file and every file that is not netavark's");
    ok(r.calls.join("|") === `${LIST}|${READ}|${WRITE}|${LIST}|${READ}` && r.out.includes("6 outward network(s): every bridge that is up forwards") && !r.out.includes("not done"), "it writes once, as root, reads again after, and says every outward bridge that is up forwards");
    r = go("clean");
    ok(r.code === 0 && r.out.includes("nothing to clean") && r.calls.join("|") === `${LIST}|${READ}`, "run again it has nothing to clean and asks nothing as root");
    ok(go("check").code === 0, "check passes after it");
    machine([net("f_edge", "podman5", false), net("f_also", "podman5", true)], { podman5: NO_FORWARDING("podman5") }, { podman5: "0" });
    r = go("clean");
    ok(filesNow() === "podman5" && fwd("podman5") === "0" && r.code === 1 && r.out.includes("nothing to clean") && r.out.includes("f_edge: bridge podman5, does not forward (internal network f_also names this bridge too, so clean leaves it alone: one of the two has to go)") && r.out.includes("1 outward network(s) still without forwarding"), "a bridge an internal network names too is left alone, and the outward network on it is named with why: exit 1");
    r = go("clean", "--dry-run");
    ok(r.code === 0 && r.out.includes("f_edge: bridge podman5, does not forward (internal network f_also"), "…and a dry run names it too, since it is in no plan");
    r = go("check");
    ok(r.code === 1 && !r.out.includes("removes the files and sets forwarding back on"), "…and check does not send the operator to a cleanup that would leave it");
    machine(NETS, FILES, UP);
    rmSync(join(sysctl, "10-netavark-podman7.conf"));
    mkdirSync(join(sysctl, "10-netavark-podman7.conf"));
    r = go("clean");
    ok(r.code === 1 && r.out.includes("not done: the file of podman7") && r.out.includes("inside the machine: rm:") && filesNow() === "podman3 podman4 podman7" && fwd("podman5") === "1", "a line of the write that fails is exit 1, with what was not done and the machine's own reason; the lines after it still ran");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write could not be run inside the machine (") && r.out.includes("a password is required") && r.out.includes("not done: the file of podman7, the file of podman8, the no-forwarding file of podman5") && filesNow() === ALL, "a write the machine refuses is exit 2, with its reason and all that was not done");

    console.log("[one engine, and nothing it cannot place]");
    machine(NETS, FILES, UP);
    ok(!go("check").calls.some((c) => c.startsWith("network ")) && !go("clean", "--dry-run").calls.some((c) => c.startsWith("network ")), "the networks are never asked of the host's podman, whose connection may be another engine's: they are read inside the machine with the files");
    for (const [what, nets, says] of [
      ["a network that does not say whether it is internal", [net("a_data", "podman4", "true")], "network a_data does not say whether it is internal"],
      ["a network with no internal field", [{ name: "a_data", driver: "bridge", network_interface: "podman4" }], "network a_data does not say whether it is internal"],
      ["a network with no driver", [{ name: "a_data", network_interface: "podman4", internal: true }], "a network in the list has no name or no driver"],
      ["a driver in another case", [{ ...net("a_data", "podman4", true), driver: "Bridge" }], "network a_data has a driver this does not know (Bridge)"],
      ["a bridge name with a space before it", [net("a_data", " podman4", true)], 'network a_data has a bridge whose name this cannot take (" podman4")'],
      ["a bridge named for every interface", [net("x_edge", "all", false)], 'network x_edge has a bridge whose name this cannot take ("all")'],
      ["a bridge name that is a command", [net("x_edge", "a;id", false)], 'network x_edge has a bridge whose name this cannot take ("a;id")'],
      ["a bridge name that is a substitution", [net("x_edge", "$(id)", false)], "has a bridge whose name this cannot take"],
      ["a network that is no object", [1], "a network in the list has no name or no driver"],
    ] as const) {
      machine([...nets], { podman4: NO_FORWARDING("podman4"), podman7: NO_FORWARDING("podman7") }, { podman4: "0", all: "0" });
      r = go("clean");
      ok(r.code === 2 && r.out.includes(says) && r.out.includes("nothing was written") && filesNow() === "podman4 podman7" && fwd("all") === "0" && !r.calls.includes(WRITE), `${what}: exit 2, said, and nothing written, the internal network's file least of all`);
    }
    for (const [what, body] of [["an empty list", "[]"], ["no list", "{}"], ["no JSON", "Error: unable to connect"], ["a list with keys of another case", '[{"Name":"podman","Driver":"bridge"}]']] as const) {
      machine(NETS, FILES, UP);
      writeFileSync(join(dir, "networks.json"), body);
      r = go("clean");
      ok(r.code === 2 && filesNow() === ALL && !r.calls.includes(WRITE) && go("check").code === 2, `a network list that is ${what}: exit 2 for clean and for check, and nothing written`);
    }
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "networks-fail"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("podman inside the machine could not list its networks") && filesNow() === ALL, "podman failing inside the machine is exit 2, and nothing is written");
    machine(NETS, FILES, UP);
    writeFileSync(join(sysctl, "10-netavark-a;touch PWNED;.conf"), NO_FORWARDING("x"));
    mkdirSync(join(conf, "b;touch PWNED;"));
    writeFileSync(join(conf, "b;touch PWNED;", "forwarding"), "0\n");
    r = go("clean");
    ok(r.code === 0 && r.out.includes(`a netavark file whose name is no bridge's is left where it is ("a;touch PWNED;")`) && existsSync(join(sysctl, "10-netavark-a;touch PWNED;.conf")) && !existsSync(join(dir, "PWNED")) && !existsSync("PWNED"), "a file and an interface inside the machine whose names are commands reach no command: the file is named and left");
    ok(!isBridge("a;id") && !isBridge("$(id)") && !isBridge("a b") && !isBridge("a/b") && !isBridge("") && !isBridge("sixteen-letters-x") && !isBridge("all") && !isBridge("default") && !isBridge("lo") && !isBridge(".") && !isBridge("..") && !isBridge(7) && isBridge("podman12") && isBridge("br-1a2b3c4d5e6f") && isBridge("my_net.1"), "a bridge's name: letters, digits, _ . and -, fifteen at most, and not the names the kernel or a path keeps");
    ok(parseMachine("uid\t0\nnetworks-begin\n[]\nnetworks-end\nfile\ta;id\t0\nforwarding\t$(id)\t0\nfile\tpodman5\t0\nread-whole\n")?.files.size === 1 && parseMachine("uid\t0\nnetworks-begin\n[]\nnetworks-end\nforwarding\ta;id\t0\nread-whole\n")?.forwarding.size === 0, "a line of the read naming a file or an interface that is no bridge's is dropped before any plan");
    ok(writeScript({ stale: ["podman7"], unfile: ["podman5"], forward: ["podman5"] }) === "rm -f /run/sysctl.d/10-netavark-podman7.conf\nrm -f /run/sysctl.d/10-netavark-podman5.conf\necho 1 > /proc/sys/net/ipv4/conf/podman5/forwarding\nexit 0\n", "the write is one rm for each file and one echo for each bridge, and ends 0: what it did is read afterwards");

    console.log("[where there is nothing to read, and where reading fails]");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "false\n");
    r = go("check");
    ok(r.code === 0 && r.out.includes("no podman machine is running here: nothing to read") && r.calls.join("|") === LIST, "no running podman machine: said, exit 0, and nothing else asked");
    r = go("clean");
    ok(r.code === 0 && r.calls.join("|") === LIST && filesNow() === ALL, "…for clean too, which writes nothing");
    writeFileSync(join(dir, "machine"), "false\ntrue\n");
    ok(go("check").code === 1, "of several machines one running is enough, whichever line it is on");
    const lines: string[] = [];
    ok(main(parseArgs(["check", "--podman", join(dir, "no-such-podman")]), (l) => lines.push(l)) === 0 && lines.join("").includes("is not installed here"), "no podman at all: said, exit 0");
    writeFileSync(join(dir, "not-a-program"), "");
    r = go("check", "--podman", join(dir, "not-a-program"));
    ok(r.code === 2 && !r.out.includes("not installed"), "a podman that is there and cannot be run is exit 2, not taken for none");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "list-fails"), 'Error: cannot run command "podman machine list" as root\n');
    r = go("check");
    ok(r.code === 0 && r.out.includes("podman is run as root here, which has no machine"), "podman run as root, which has no machine: said, exit 0");
    writeFileSync(join(dir, "list-fails"), "Error: unknown command \"machine\" for \"docker\"\n");
    r = go("check");
    ok(r.code === 2 && r.out.includes("machine list failed (exit 125: Error: unknown command"), "podman failing for any other reason is exit 2 with its reason, not a pass");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "uid"), "1000\n");
    r = go("clean");
    ok(r.code === 0 && r.out.includes("the machine is rootless") && filesNow() === ALL && !r.calls.includes(WRITE), "a rootless machine, where netavark writes no such file: said, exit 0, nothing written");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "ssh-fails"), "");
    r = go("check");
    ok(r.code === 2 && r.out.includes("the machine could not be read (") && r.out.includes("exit 255: ssh: connect to host localhost port 49152: Connection refused"), "a machine that cannot be reached is exit 2 with ssh's own reason, the last line it gave, not a pass");
    ok(parseMachine("uid\t0\nnetworks-begin\n[]\nnetworks-end\nfile\tpodman5\t0\n") === null && parseMachine("uid\t0\nfile\tpodman5\t0\nread-whole\n") === null && parseMachine("uid\t0\r\nnetworks-begin\r\n[]\r\nnetworks-end\r\nfile\tpodman5\t0\r\nread-whole\r\n")?.files.get("podman5") === "0", "a read without its last line, or without the networks, is no read; carriage returns are dropped");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine-name"), "other\n");
    ok(go("check").code === 2 && go("check", "--machine", "other").code === 1 && go("clean", "--machine=other").code === 0 && filesNow() === "podman3 podman4", "--machine names the machine to read and to write in; without it, a machine that is not the default one is exit 2");

    console.log("[arguments]");
    for (const [argv, says] of [[["purge"], "unknown verb purge"], [["check", "clean"], "one verb"], [["check", "--dry-run"], "--dry-run goes with clean"], [["clean", "--project", "a"], "--project goes with check"], [["check", "--project"], "--project needs a value"], [["check", "--all"], "unknown option --all"], [["clean", "--dry-run=yes"], "--dry-run takes no value"], [["check", "--project", "a", "--project", "b"], "--project is given twice"], [["check", "--machine="], "--machine needs a value"]] as const)
      ok(parseArgs([...argv]).error?.includes(says) === true, `${argv.join(" ")}: refused (${says})`);
    ok(parseArgs(["--project=a", "check"]).verb === "check" && parseArgs(["--project=a", "check"])["--project"] === "a" && parseArgs(["clean", "--dry-run"])["--dry-run"] === true && parseArgs([]).verb === undefined, "an option may come before the verb; no verb is none");
  } catch (e) {
    // A row that reads a file the tool should have left, and finds none, is a failed row: the tally still comes.
    ok(false, `a row threw: ${String((e as Error).message ?? e).split("\n")[0]}`);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  console.log(`podman-forwarding: ${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) { console.error(`${opts.error}\n${USAGE}`); process.exit(2); }
  if (opts["--self-check"]) process.exit(selfCheck());
  if (!opts.verb) { console.error(USAGE); process.exit(2); }
  process.exit(main(opts, (line) => console.log(line)));
}

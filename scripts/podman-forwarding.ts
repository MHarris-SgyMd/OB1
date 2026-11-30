#!/usr/bin/env bun
/**
 * podman-forwarding.ts — a podman machine's leaked no-forwarding files (netavark#1497, SMD-2929): the read that
 * names an outward network whose bridge forwards nothing, and the cleanup.
 *
 * netavark writes /run/sysctl.d/10-netavark-<bridge>.conf with `forwarding = 0` for an internal network and leaves
 * the file behind when the network is removed. A later OUTWARD network that takes the same bridge name (podmanN)
 * comes up with forwarding off: its containers reach nothing on the host, its published ports answer nothing, and
 * `up -d` exits 0 with every container healthy inside. Every `down` of a stack with internal networks leaks a few;
 * /run is a tmpfs, so only a restart of the machine clears them.
 *
 *   bun scripts/podman-forwarding.ts check [--project NAME]   # reads only
 *   bun scripts/podman-forwarding.ts clean [--dry-run]        # writes inside the machine
 *   bun scripts/podman-forwarding.ts --self-check             # both, against a stub podman and a made-up machine
 *
 * check   For each outward network (of compose project NAME, or every one): its bridge and whether it forwards.
 *         Exit 1 names each one that does not, and each not yet up whose bridge name carries a leaked file, which
 *         would come up without forwarding. It also counts the leaked files on names no network holds.
 * clean   Removes the files of bridges no network holds. On an outward network's bridge it removes a
 *         `forwarding = 0` file and sets forwarding back to 1. It never touches a live internal network's file,
 *         nor its forwarding, which 0 is right for. Then it reads again, and exits 1 if an outward network still
 *         does not forward. --dry-run says what it would do and writes nothing.
 *
 * Options: --podman PATH (default `podman`). Where podman is not installed, or no podman machine is running, there
 * is nothing to read: both say so and exit 0, so a script may call them on any host. Exit 2 is a usage error, or a
 * machine that could not be read or written.
 *
 * The networks are read on the host and the files inside the machine, a moment apart, and clean writes a moment
 * after that: a network made or removed in between is judged by the list as it was read.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KNOWN: Record<string, "value" | "flag"> = { "--project": "value", "--podman": "value", "--dry-run": "flag", "--self-check": "flag" };
const VERBS = ["check", "clean"];
type Opts = { error?: string; verb?: string; [name: string]: string | true | undefined };

/** One verb, and options before or after it. */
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

/** A bridge's name as the kernel allows an interface's: what goes into a path and a command inside the machine. */
const BRIDGE = /^[A-Za-z0-9_.-]{1,15}$/;
export type Net = { name: string; bridge: string; internal: boolean; project: string | null };

/** `podman network ls --format json`, its bridge networks. One whose bridge name is no interface name is left out and named. */
export function parseNetworks(json: string): { nets: Net[]; skipped: string[] } {
  const nets: Net[] = [], skipped: string[] = [];
  const list = JSON.parse(json) as { name?: unknown; driver?: unknown; network_interface?: unknown; internal?: unknown; labels?: Record<string, unknown> | null }[];
  for (const n of list) {
    if (n.driver !== "bridge" || typeof n.name !== "string") continue;
    if (typeof n.network_interface !== "string" || !BRIDGE.test(n.network_interface)) { skipped.push(n.name); continue; }
    const project = n.labels?.["com.docker.compose.project"];
    nets.push({ name: n.name, bridge: n.network_interface, internal: n.internal === true, project: typeof project === "string" ? project : null });
  }
  return { nets, skipped };
}

/** What is read inside the machine: every netavark file by its bridge, and every interface's forwarding. */
export const READ_SCRIPT = `for f in /run/sysctl.d/10-netavark-*.conf; do
  [ -e "$f" ] || continue
  b=\${f##*/10-netavark-}; b=\${b%.conf}
  if grep -Eq 'forwarding[[:space:]]*=[[:space:]]*0' "$f"; then v=0; else v=other; fi
  printf 'file\\t%s\\t%s\\n' "$b" "$v"
done
for d in /proc/sys/net/ipv4/conf/*/; do
  [ -e "$d/forwarding" ] || continue
  b=\${d%/}; b=\${b##*/}
  printf 'forwarding\\t%s\\t%s\\n' "$b" "$(cat "$d/forwarding")"
done
echo read-whole
`;
export type Machine = { files: Map<string, "0" | "other">; forwarding: Map<string, string> };

/** READ_SCRIPT's output; null where its last line is missing (the read was cut short). */
export function parseMachine(out: string): Machine | null {
  const files = new Map<string, "0" | "other">(), forwarding = new Map<string, string>();
  const lines = out.replace(/\r/g, "").split("\n").filter(Boolean);
  if (lines.at(-1) !== "read-whole") return null;
  for (const line of lines) {
    const [kind, bridge, value] = line.split("\t");
    if (!bridge || !BRIDGE.test(bridge)) continue;
    if (kind === "file") files.set(bridge, value === "0" ? "0" : "other");
    else if (kind === "forwarding") forwarding.set(bridge, value ?? "");
  }
  return { files, forwarding };
}

export type Verdict = { net: Net; state: "forwards" | "does not forward" | "not up, and would not forward" | "not up" };
/** Each outward network's state, and the leaked files on names no network holds. */
export function assess(nets: Net[], m: Machine, project?: string): { verdicts: Verdict[]; staleNoForwarding: string[] } {
  const verdicts: Verdict[] = [];
  for (const net of nets) {
    if (net.internal || (project !== undefined && net.project !== project)) continue;
    const f = m.forwarding.get(net.bridge);
    const state = f === undefined ? (m.files.get(net.bridge) === "0" ? "not up, and would not forward" : "not up") : f === "1" ? "forwards" : "does not forward";
    verdicts.push({ net, state });
  }
  const held = new Set(nets.map((n) => n.bridge));
  return { verdicts, staleNoForwarding: [...m.files].filter(([b, v]) => v === "0" && !held.has(b)).map(([b]) => b).sort(byNumber) };
}
const failing = (v: Verdict) => v.state === "does not forward" || v.state === "not up, and would not forward";
const byNumber = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export type Plan = { stale: string[]; unfile: string[]; forward: string[] };
/**
 * What clean does: `stale`, the files of bridges no network holds; `unfile`, the no-forwarding files on outward
 * networks' bridges; `forward`, the outward bridges whose forwarding is set back to 1. A live internal network's
 * bridge is in none of them.
 */
export function plan(nets: Net[], m: Machine): Plan {
  const held = new Set(nets.map((n) => n.bridge));
  // The bridges outward networks alone name. Podman gives each network its own; one an internal network names
  // too is left alone.
  const internal = new Set(nets.filter((n) => n.internal).map((n) => n.bridge));
  const mine = [...held].filter((b) => !internal.has(b));
  return {
    stale: [...m.files.keys()].filter((b) => !held.has(b)).sort(byNumber),
    unfile: mine.filter((b) => m.files.get(b) === "0").sort(byNumber),
    forward: mine.filter((b) => m.forwarding.has(b) && m.forwarding.get(b) !== "1").sort(byNumber),
  };
}

/**
 * The plan as the commands run inside the machine, each saying what it did. Every name in it has passed BRIDGE.
 * Whether it did what was meant is read afterwards, not taken from its output.
 */
export function writeScript(p: Plan): string {
  const lines: string[] = [];
  for (const b of p.stale) lines.push(`rm -f /run/sysctl.d/10-netavark-${b}.conf && printf 'removed\\t${b}\\n'`);
  for (const b of p.unfile) lines.push(`rm -f /run/sysctl.d/10-netavark-${b}.conf && printf 'removed\\t${b}\\n'`);
  for (const b of p.forward) lines.push(`echo 1 > /proc/sys/net/ipv4/conf/${b}/forwarding && printf 'forwarding\\t${b}\\n'`);
  return `${lines.join("\n")}\n`;
}

type Ran = { code: number; out: string; err: string; missing: boolean };
function run(podman: string, args: string[], stdin?: string): Ran {
  try {
    // The environment as it is now: Bun hands a child the one this process started with unless told.
    const p = Bun.spawnSync([podman, ...args], { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe", env: process.env });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), missing: false };
  } catch (e) {
    return { code: 127, out: "", err: (e as Error).message, missing: true };
  }
}

class Stop extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

/** The networks and the machine's files, or a Stop: 0 where there is no podman machine to read, 2 where one could not be read. */
function read(podman: string, say: (line: string) => void): { nets: Net[]; machine: Machine } {
  const list = run(podman, ["machine", "list", "--format", "{{.Running}}"]);
  if (list.missing) throw new Stop(0, `${podman} is not installed here: no podman machine, nothing to read`);
  if (list.code !== 0) throw new Stop(2, `${podman} machine list failed: ${list.err.trim()}`);
  if (!list.out.split("\n").some((l) => l.trim() === "true")) throw new Stop(0, "no podman machine is running here: nothing to read (on Linux the engine's networks are the host's own, and this fault is a podman machine's)");
  const ls = run(podman, ["network", "ls", "--format", "json"]);
  if (ls.code !== 0) throw new Stop(2, `${podman} network ls failed: ${ls.err.trim()}`);
  let parsed: ReturnType<typeof parseNetworks>;
  try { parsed = parseNetworks(ls.out); } catch { throw new Stop(2, `${podman} network ls --format json gave no list`); }
  for (const name of parsed.skipped) say(`${name}: its bridge has no name an interface can have; left out`);
  const ssh = run(podman, ["machine", "ssh", "--", "sh", "-s"], READ_SCRIPT);
  const machine = ssh.code === 0 ? parseMachine(ssh.out) : null;
  if (!machine) throw new Stop(2, `the machine could not be read (${podman} machine ssh exited ${ssh.code}${ssh.err.trim() ? `: ${ssh.err.trim().split("\n")[0]}` : ""})`);
  return { nets: parsed.nets, machine };
}

const CLEAN = "bun scripts/podman-forwarding.ts clean";
/** check and clean, printing through `say`; the exit status. */
export function main(opts: Opts, say: (line: string) => void): number {
  const podman = typeof opts["--podman"] === "string" ? opts["--podman"] : "podman";
  const project = typeof opts["--project"] === "string" ? opts["--project"] : undefined;
  try {
    let { nets, machine } = read(podman, say);
    if (opts.verb === "clean") {
      const p = plan(nets, machine);
      const dry = opts["--dry-run"] === true;
      for (const b of p.stale) say(`${dry ? "would remove" : "removing"} the file of ${b}, which no network holds`);
      for (const b of p.unfile) say(`${dry ? "would remove" : "removing"} the no-forwarding file of ${b}, the bridge of outward network ${nets.find((n) => n.bridge === b)?.name}`);
      for (const b of p.forward) say(`${dry ? "would set" : "setting"} forwarding back to 1 on ${b}, the bridge of outward network ${nets.find((n) => n.bridge === b)?.name}`);
      const n = p.stale.length + p.unfile.length + p.forward.length;
      if (n === 0) say("nothing to clean");
      if (dry || n === 0) {
        if (dry && n > 0) say("a dry run: nothing was written");
      } else {
        const w = run(podman, ["machine", "ssh", "--", "sudo", "-n", "sh", "-s"], writeScript(p));
        const done = w.out.replace(/\r/g, "").split("\n").filter(Boolean);
        if (w.code !== 0) {
          say(`the write inside the machine did not finish (${podman} machine ssh exited ${w.code}${w.err.trim() ? `: ${w.err.trim().split("\n")[0]}` : ""}); ${done.length ? `done before it stopped: ${done.join(", ").replace(/\t/g, " ")}` : "nothing was done"}`);
          return 2;
        }
        ({ nets, machine } = read(podman, say));
      }
    }
    const { verdicts, staleNoForwarding } = assess(nets, machine, opts.verb === "check" ? project : undefined);
    const bad = verdicts.filter(failing);
    if (opts.verb === "check") for (const v of verdicts) say(`${v.net.name}: bridge ${v.net.bridge}, ${v.state}`);
    // A dry run has named each already, as what it would do.
    else if (opts["--dry-run"] !== true) for (const v of bad) say(`${v.net.name}: bridge ${v.net.bridge}, ${v.state}`);
    const scope = project === undefined || opts.verb !== "check" ? "" : ` of project ${project}`;
    if (opts.verb === "check" && verdicts.length === 0) say(`no outward network${scope} to check`);
    if (bad.length) {
      const down = bad.filter((v) => v.state === "does not forward").length, doomed = bad.length - down;
      const still = opts.verb === "clean" && opts["--dry-run"] !== true ? "still " : "";
      if (down) say(`${down} outward network(s)${scope} ${still}without forwarding: their containers reach nothing on the host and their published ports answer nothing (netavark#1497).`);
      if (doomed) say(`${doomed} outward network(s)${scope} not up yet ${still}on a bridge name with a leaked no-forwarding file: each would come up without forwarding.`);
      if (opts.verb === "check") say(`\`${CLEAN}\` mends them in place.`);
      return opts.verb === "clean" && opts["--dry-run"] === true ? 0 : 1;
    }
    if (verdicts.length) say(`${verdicts.length} outward network(s)${scope}: every bridge that is up forwards`);
    if (staleNoForwarding.length) say(`${staleNoForwarding.length} bridge name(s) no network holds carry a leaked no-forwarding file (${staleNoForwarding.slice(0, 8).join(", ")}${staleNoForwarding.length > 8 ? ", …" : ""}): the next outward network to take one comes up without forwarding. \`${CLEAN}\` removes them.`);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    say(e.message);
    return e.code;
  }
}

/** A stub podman whose machine is a directory: `machine ssh` runs the script it is handed with /run/sysctl.d and /proc/sys under that directory. */
const STUB = `#!/bin/sh
S="$STUB_DIR"
echo "$*" >> "$S/calls"
case "$1 $2" in
  "machine list") cat "$S/machine" ;;
  "network ls") [ "$*" = "network ls --format json" ] || { echo "stub podman: unexpected call: $*" >&2; exit 97; }; cat "$S/networks.json" ;;
  "machine ssh")
    [ ! -e "$S/ssh-fails" ] || { echo "ssh: connect to host localhost port 49152: Connection refused" >&2; exit 255; }
    shift 2; [ "$1" = "--" ] && shift
    root=no; if [ "$1" = sudo ]; then root=yes; shift; [ "$1" = "-n" ] && shift; fi
    [ "$1 $2" = "sh -s" ] && [ $# -eq 2 ] || { echo "stub podman: unexpected ssh command: $*" >&2; exit 97; }
    script="$(cat)"
    # A write needs root in the machine: one sent without sudo fails as it would there.
    case "$script" in *"rm -f"*|*"> /proc"*) [ "$root" = yes ] || { echo "sh: permission denied" >&2; exit 1; } ;; esac
    [ ! -e "$S/write-fails" ] || case "$script" in *"rm -f"*) script="$(printf '%s\\n' "$script" | sed -n '1p'); exit 1" ;; esac
    printf '%s\\n' "$script" | sed "s#/run/sysctl.d#$S/root/run/sysctl.d#g; s#/proc/sys#$S/root/proc/sys#g" | sh ;;
  *) echo "stub podman: unexpected call: $*" >&2; exit 97 ;;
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
  // No space in the path: the stub puts it where the machine's own paths stand in a script, and those hold none.
  const dir = mkdtempSync(join(tmpdir(), "podman-forwarding-"));
  try {
    const podman = join(dir, "podman");
    writeFileSync(podman, STUB, { mode: 0o755 });
    chmodSync(podman, 0o755);
    process.env.STUB_DIR = dir;
    const sysctl = join(dir, "root", "run", "sysctl.d"), conf = join(dir, "root", "proc", "sys", "net", "ipv4", "conf");
    const net = (name: string, bridge: string, internal: boolean, project: string | null = name.split("_")[0]) =>
      ({ name, driver: "bridge", network_interface: bridge, internal, labels: project ? { "com.docker.compose.project": project } : null });
    /** A machine: `files` are the netavark files by bridge, `up` the bridges that exist with their forwarding. */
    const machine = (nets: object[], files: Record<string, string>, up: Record<string, string>) => {
      rmSync(join(dir, "root"), { recursive: true, force: true });
      mkdirSync(sysctl, { recursive: true });
      writeFileSync(join(sysctl, "01-coreos-printk.conf"), "kernel.printk = 4\n");
      for (const [b, body] of Object.entries(files)) writeFileSync(join(sysctl, `10-netavark-${b}.conf`), body);
      for (const [b, f] of Object.entries({ all: "1", default: "1", lo: "1", ...up })) { mkdirSync(join(conf, b), { recursive: true }); writeFileSync(join(conf, b, "forwarding"), `${f}\n`); }
      writeFileSync(join(dir, "networks.json"), JSON.stringify(nets));
      writeFileSync(join(dir, "machine"), "true\n");
      writeFileSync(join(dir, "calls"), "");
      for (const f of ["ssh-fails", "write-fails"]) rmSync(join(dir, f), { force: true });
    };
    const go = (...argv: string[]) => {
      const lines: string[] = [];
      writeFileSync(join(dir, "calls"), "");
      const opts = parseArgs([...argv, "--podman", podman]);
      const code = opts.error ? (lines.push(opts.error), 2) : main(opts, (l) => lines.push(l));
      return { code, out: lines.join("\n"), calls: readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean) };
    };
    const filesNow = () => readdirSync(sysctl).filter((f) => f.startsWith("10-netavark-")).map((f) => f.slice(12, -5)).sort(byNumber).join(" ");
    const fwd = (b: string) => readFileSync(join(conf, b, "forwarding"), "utf8").trim();
    // a: a sound stack. b: the fault (an outward network on a name with a leaked file). c: an outward network not
    // up yet on such a name. d: an outward bridge that reads 0 with no file. podman7 and podman8: files of names no
    // network holds, one of each kind.
    const NETS = [net("a_egress", "podman3", false), net("a_data", "podman4", true), net("b_egress", "podman5", false), net("c_edge", "podman6", false), net("d_egress", "podman9", false), net("hand-made", "podman10", false, null), { name: "j_mac", driver: "macvlan", network_interface: "podman9", internal: false }];
    const FILES = { podman3: OUTWARD_FILE("podman3"), podman4: NO_FORWARDING("podman4"), podman5: NO_FORWARDING("podman5"), podman6: NO_FORWARDING("podman6"), podman7: NO_FORWARDING("podman7"), podman8: OUTWARD_FILE("podman8") };
    const UP = { podman3: "1", podman4: "0", podman5: "0", podman9: "0", podman10: "1" };

    console.log("[check]");
    machine(NETS, FILES, UP);
    let r = go("check");
    ok(r.code === 1 && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("c_edge: bridge podman6, not up, and would not forward") && r.out.includes("d_egress: bridge podman9, does not forward"), "an outward network whose bridge reads 0, with a leaked file or without, and one not up on a name with a leaked file, are named and exit 1");
    ok(r.out.includes("a_egress: bridge podman3, forwards") && r.out.includes("hand-made: bridge podman10, forwards") && !r.out.includes("a_data") && !r.out.includes("j_mac"), "a sound outward network is said to forward, a network of no project too; an internal one is not listed, since 0 is right for it, nor one that is no bridge");
    ok(r.out.includes("2 outward network(s) without forwarding: their containers reach nothing on the host") && r.out.includes("1 outward network(s) not up yet on a bridge name with a leaked no-forwarding file: each would come up without forwarding.") && r.out.includes("`bun scripts/podman-forwarding.ts clean` mends them in place"), "it counts those that do not forward apart from those that would not, and names the cleanup");
    ok(r.calls.join("|") === "machine list --format {{.Running}}|network ls --format json|machine ssh -- sh -s" && filesNow() === "podman3 podman4 podman5 podman6 podman7 podman8" && fwd("podman5") === "0", "check asks three things, none as root, and writes nothing");
    r = go("check", "--project", "a");
    ok(r.code === 0 && r.out.includes("1 outward network(s) of project a: every bridge that is up forwards") && !r.out.includes("b_egress"), "--project looks at that project's networks alone");
    ok(r.out.includes("1 bridge name(s) no network holds carry a leaked no-forwarding file (podman7)") && !r.out.includes("podman8,"), "it counts the leaked no-forwarding files on names no network holds, and not a stale file of the outward kind");
    r = go("check", "--project", "nobody");
    ok(r.code === 0 && r.out.includes("no outward network of project nobody to check"), "a project with no outward network is said to have none");
    machine([net("e_edge", "podman6", false)], {}, {});
    r = go("check");
    ok(r.code === 0 && r.out.includes("e_edge: bridge podman6, not up") && !r.out.includes("would not forward"), "an outward network not up yet on a clean name passes");

    console.log("[clean]");
    machine(NETS, FILES, UP);
    r = go("clean", "--dry-run");
    ok(r.code === 0 && filesNow() === "podman3 podman4 podman5 podman6 podman7 podman8" && fwd("podman5") === "0" && fwd("podman9") === "0" && !r.calls.some((c) => c.includes("sudo")), "a dry run writes nothing and asks nothing as root");
    ok(r.out.includes("would remove the file of podman7, which no network holds") && r.out.includes("would remove the file of podman8, which no network holds") && r.out.includes("would remove the no-forwarding file of podman5, the bridge of outward network b_egress") && r.out.includes("would remove the no-forwarding file of podman6, the bridge of outward network c_edge") && r.out.includes("would set forwarding back to 1 on podman5") && r.out.includes("would set forwarding back to 1 on podman9, the bridge of outward network d_egress") && r.out.includes("a dry run: nothing was written"), "it says each thing it would do");
    ok(!r.out.includes("podman4") && !r.out.includes("podman3,") && !/would [a-z ]+podman6[^,]*forwarding back/.test(r.out) && !r.out.includes("forwarding back to 1 on podman6"), "…and nothing for a live internal network, a sound outward one, or the forwarding of a bridge that is not up");
    r = go("clean");
    ok(r.code === 0 && filesNow() === "podman3 podman4" && fwd("podman5") === "1" && fwd("podman9") === "1", "clean removes the files of names no network holds and the no-forwarding files on outward bridges, and sets those bridges' forwarding to 1");
    ok(fwd("podman4") === "0" && readFileSync(join(sysctl, "10-netavark-podman4.conf"), "utf8") === NO_FORWARDING("podman4") && readFileSync(join(sysctl, "10-netavark-podman3.conf"), "utf8") === OUTWARD_FILE("podman3") && existsSync(join(sysctl, "01-coreos-printk.conf")) && fwd("podman3") === "1" && fwd("all") === "1", "a live internal network's file and its forwarding of 0 are as they were, and so are a sound outward network's file and every file that is not netavark's");
    ok(r.calls.filter((c) => c.startsWith("machine ssh")).join("|") === "machine ssh -- sh -s|machine ssh -- sudo -n sh -s|machine ssh -- sh -s" && r.out.includes("5 outward network(s): every bridge that is up forwards"), "it writes once, as root, reads again after, and says every outward bridge that is up forwards");
    r = go("clean");
    ok(r.code === 0 && r.out.includes("nothing to clean") && r.calls.filter((c) => c.includes("sudo")).length === 0, "run again it has nothing to clean and asks nothing as root");
    ok(go("check").code === 0, "check passes after it");
    machine([net("f_edge", "podman5", false), net("f_also", "podman5", true)], { podman5: NO_FORWARDING("podman5") }, { podman5: "0" });
    r = go("clean");
    ok(filesNow() === "podman5" && fwd("podman5") === "0" && r.code === 1 && r.out.includes("1 outward network(s) still without forwarding"), "a bridge an internal network names too is left alone, and the outward network on it is said still not to forward: exit 1");

    console.log("[where there is nothing to read, and where reading fails]");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "false\n");
    r = go("check");
    ok(r.code === 0 && r.out.includes("no podman machine is running here: nothing to read") && r.calls.length === 1, "no running podman machine: said, exit 0, and nothing else asked");
    r = go("clean");
    ok(r.code === 0 && r.calls.length === 1 && filesNow() === "podman3 podman4 podman5 podman6 podman7 podman8", "…for clean too, which writes nothing");
    const none = parseArgs(["check", "--podman", join(dir, "no-such-podman")]);
    const noneLines: string[] = [];
    ok(main(none, (l) => noneLines.push(l)) === 0 && noneLines.join("").includes("is not installed here"), "no podman at all: said, exit 0");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "ssh-fails"), "");
    r = go("check");
    ok(r.code === 2 && r.out.includes("the machine could not be read (") && r.out.includes("Connection refused"), "a machine that cannot be reached is exit 2 with ssh's own reason, not a pass");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "write-fails"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write inside the machine did not finish") && r.out.includes("done before it stopped: removed podman7"), "a write cut short is exit 2, and says what was done before it stopped");
    ok(parseMachine("file\tpodman5\t0\nforwarding\tpodman5\t0\n") === null && parseMachine(`file\tpodman5\t0\r\nread-whole\r\n`)?.files.get("podman5") === "0", "a read without its last line is no read; carriage returns are dropped");

    console.log("[names and arguments]");
    machine([net("g_edge", "podman5; rm -rf /", false), net("h_edge", "a-name-longer-than-an-interface", false), net("i_edge", "podman6", false), { name: "j_mac", driver: "macvlan", network_interface: "eth0", internal: false }], { podman5: NO_FORWARDING("podman5") }, { podman6: "1" });
    r = go("clean");
    ok(r.out.includes("g_edge: its bridge has no name an interface can have; left out") && r.out.includes("h_edge: its bridge") && !r.out.includes("j_mac") && r.code === 0 && filesNow() === "", "a bridge name that is no interface's is left out and named, and never reaches a command; a network that is no bridge is passed over");
    ok(writeScript({ stale: ["podman7"], unfile: ["podman5"], forward: ["podman5"] }) === "rm -f /run/sysctl.d/10-netavark-podman7.conf && printf 'removed\\tpodman7\\n'\nrm -f /run/sysctl.d/10-netavark-podman5.conf && printf 'removed\\tpodman5\\n'\necho 1 > /proc/sys/net/ipv4/conf/podman5/forwarding && printf 'forwarding\\tpodman5\\n'\n", "the write is one rm for each file and one echo for each bridge, and nothing else");
    for (const [argv, says] of [[["purge"], "unknown verb purge"], [["check", "clean"], "one verb"], [["check", "--dry-run"], "--dry-run goes with clean"], [["clean", "--project", "a"], "--project goes with check"], [["check", "--project"], "--project needs a value"], [["check", "--all"], "unknown option --all"], [["clean", "--dry-run=yes"], "--dry-run takes no value"]] as const)
      ok(parseArgs([...argv]).error?.includes(says) === true, `${argv.join(" ")}: refused (${says})`);
    ok(parseArgs(["--project=a", "check"]).verb === "check" && parseArgs(["--project=a", "check"])["--project"] === "a", "an option may come before the verb, with = or a space");
  } catch (e) {
    // A row that reads a file the tool should have left, and finds none, is a failed row: the tally still comes.
    ok(false, `a row threw: ${String((e as Error).message ?? e).split("\n")[0]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`podman-forwarding: ${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

if (import.meta.main) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) { console.error(opts.error); process.exit(2); }
  if (opts["--self-check"]) process.exit(selfCheck());
  if (!opts.verb) { console.error("usage: bun scripts/podman-forwarding.ts check [--project NAME] | clean [--dry-run] | --self-check"); process.exit(2); }
  process.exit(main(opts, (line) => console.log(line)));
}

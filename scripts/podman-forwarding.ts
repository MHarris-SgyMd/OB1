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
 *         done or an outward network still does not forward. --dry-run says what it would do, writes nothing,
 *         and is exit 0 whatever it names.
 *
 * Options: --podman PATH (default `podman`); --machine NAME (default podman-machine-default, the one podman
 * enters when none is named).
 *
 * The networks, the files and each bridge's forwarding are read together, inside the machine, as the user podman
 * logs in as: one engine and one moment, whatever connection the host's podman is set to. clean writes a moment
 * later, so a network made or removed in between is judged by what was read: the read after the write names a
 * bridge an internal network took meanwhile, and where forwarding was set on one, sets it back to 0. What cannot
 * be read is refused: a network list that is not podman's, or a network in it this cannot place, is exit 2 and
 * nothing is written.
 *
 * Exit 0 also where there is nothing for this to read, said in a line: podman is not installed (the default
 * `podman`; a --podman PATH that is not there is exit 2); podman is run as root, which has no machine; the machine
 * is not running; the machine's login is not root and it holds no netavark file (netavark writes none for a
 * rootless engine). The fault itself is not a machine's alone (the issue has it on rootful Linux hosts), but this
 * reads a machine and nothing else. Exit 2 is a usage error, or podman or the machine failing, at any point of a
 * run: never a pass.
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
/** A name or a label as printed: itself where it is plain text, quoted where it holds anything a terminal would act on. */
const shown = (text: string) => (/^[\x21-\x7e]+$/.test(text) ? text : JSON.stringify(text));
export const isBridge = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_.-]{1,15}$/.test(s) && !NOT_A_BRIDGE.has(s);
export type Net = { name: string; bridge: string; internal: boolean; project: string | null };

/**
 * `podman network ls --format json`, its bridge networks. Anything this cannot place throws, with why: a file is
 * stale only where no network holds its bridge, so a network left out would have its file removed.
 */
export function parseNetworks(json: string): { nets: Net[]; projects: string[] } {
  let list: unknown;
  try { list = JSON.parse(json); } catch { throw new Error("the network list is not JSON"); }
  if (!Array.isArray(list) || list.length === 0) throw new Error("the network list is no list, or an empty one (podman always has its own network)");
  const nets: Net[] = [], projects = new Set<string>();
  for (const n of list as Record<string, unknown>[]) {
    if (typeof n !== "object" || n === null || typeof n.name !== "string" || typeof n.driver !== "string") throw new Error("a network in the list has no name or no driver");
    const project = (n.labels as Record<string, unknown> | null | undefined)?.["com.docker.compose.project"];
    if (typeof project === "string") projects.add(project);
    if (n.driver !== "bridge") {
      // macvlan and ipvlan networks have no bridge of netavark's making, and no file.
      if (n.driver === "macvlan" || n.driver === "ipvlan") continue;
      throw new Error(`network ${shown(n.name)} has a driver this does not know (${shown(n.driver)})`);
    }
    // A bridge netavark does not manage is the operator's own: it writes no file for one and sets nothing on it.
    if ((n.options as Record<string, unknown> | null | undefined)?.mode === "unmanaged") continue;
    if (typeof n.internal !== "boolean") throw new Error(`network ${shown(n.name)} does not say whether it is internal`);
    if (!isBridge(n.network_interface)) throw new Error(`network ${shown(n.name)} has a bridge whose name this cannot take (${JSON.stringify(n.network_interface)})`);
    nets.push({ name: n.name, bridge: n.network_interface, internal: n.internal, project: typeof project === "string" ? project : null });
  }
  return { nets, projects: [...projects].sort() };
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

/**
 * READ_SCRIPT's output, or null where it is not that, line for line: the uid first, one block of networks, then
 * file and forwarding lines alone, and its last line. A read cut short, or one with anything else in it, is no read.
 * `odd` are netavark files whose names are no bridge's.
 */
export function parseMachine(out: string): Machine | null {
  const lines = out.replace(/\r/g, "").split("\n");
  while (lines.length && lines.at(-1) === "") lines.pop();
  const uid = /^uid\t(\d+)$/.exec(lines[0] ?? "")?.[1];
  const to = lines.indexOf("networks-end");
  if (uid === undefined || lines[1] !== "networks-begin" || to < 2 || lines.at(-1) !== "read-whole") return null;
  if (lines.filter((l) => l === "networks-begin" || l === "networks-end" || l === "read-whole").length !== 3) return null;
  const block = lines.slice(2, to);
  const m: Machine = { uid, networks: block.includes("networks-failed") ? null : block.join("\n"), files: new Map(), odd: [], forwarding: new Map() };
  for (const line of lines.slice(to + 1, -1)) {
    // A name may hold a tab, which only root could have put there: the value is the last field, the name the rest.
    const parts = line.split("\t"), kind = parts[0], name = parts.slice(1, -1).join("\t"), value = parts.at(-1) ?? "";
    if (parts.length < 3 || (kind !== "file" && kind !== "forwarding")) return null;
    if (kind === "file") { if (isBridge(name)) m.files.set(name, value === "0" ? "0" : "other"); else m.odd.push(name); }
    else if (isBridge(name)) m.forwarding.set(name, value);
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
    const note = shared ? ` (internal network ${shown(shared.name)} names this bridge too, so clean leaves it alone: one of the two has to go)`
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
const why = (r: Ran) => (r.code === 124 ? "no answer in two minutes" : `exit ${r.code}${r.err.trim() ? `: ${r.err.trim().split("\n").at(-1)}` : ""}`);

class Stop extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

const DEFAULT_MACHINE = "podman-machine-default";
const ELSEWHERE = "a rootful Linux host can have this fault in its own /run/sysctl.d, which this does not read";
type Read = { nets: Net[]; projects: string[]; machine: Machine };
/**
 * The networks and the machine's files, or a Stop: 0 where there is nothing for this to read, 2 where podman or the
 * machine fails or says what this cannot place. `explicit` is a --podman PATH; `name` a --machine NAME.
 */
function read(podman: string, explicit: boolean, name: string | undefined): Read {
  const list = run(podman, ["machine", "list", "--format", "{{.Name}}\t{{.Running}}"]);
  if (list.missing && explicit) throw new Stop(2, `--podman ${podman}: there is no such program`);
  if (list.missing) throw new Stop(0, `${podman} is not installed here: no podman machine, nothing to read`);
  if (list.code !== 0 && /cannot run command "[^"]*" as root/.test(list.err)) throw new Stop(0, `podman is run as root here, which has no machine: nothing to read (${ELSEWHERE})`);
  if (list.code !== 0) throw new Stop(2, `${podman} machine list failed (${why(list)})`);
  // `machine ssh` takes a word that is no machine's name for the command to run, in the default machine: a name
  // is held to the list before it is handed over.
  const machines = list.out.split("\n").filter(Boolean).map((l) => { const [n, r] = l.split("\t"); return { name: (n ?? "").replace(/\*$/, ""), running: r?.trim() === "true" }; });
  const target = name ?? DEFAULT_MACHINE, running = machines.filter((m) => m.running).map((m) => m.name);
  if (name !== undefined && !machines.some((m) => m.name === name)) throw new Stop(2, `--machine ${shown(name)}: no podman machine has that name (${machines.map((m) => shown(m.name)).join(", ") || "there is none"})`);
  if (!running.includes(target)) {
    if (name === undefined && running.length) throw new Stop(2, `the default machine, ${DEFAULT_MACHINE}, is not running, and ${running.map(shown).join(", ")} is: name the one to read with --machine`);
    throw new Stop(0, `${name === undefined ? "no podman machine is running here" : `podman machine ${shown(name)} is not running`}: nothing to read (${ELSEWHERE})`);
  }
  const ssh = run(podman, ["machine", "ssh", ...(name ? [name] : []), "--", "sh", "-s"], READ_SCRIPT);
  // Whole by its lines, whatever ssh's status: a read cut short lacks its last one.
  const machine = parseMachine(ssh.out);
  if (!machine) throw new Stop(2, `the machine could not be read (${podman} machine ssh ${why(ssh)})`);
  if (machine.uid !== "0") {
    // netavark writes these files for root's engine alone. A login that is not root reads its own engine's
    // networks, so files that are there all the same are another engine's, which this cannot place.
    if (machine.files.size + machine.odd.length === 0) throw new Stop(0, "the machine's login is not root (a rootless machine) and it holds no netavark file: nothing to read");
    throw new Stop(2, "the machine's login is not root (a rootless machine), and it holds netavark files all the same: root's engine has been used on it, whose networks this login does not list. `podman machine set --rootful` makes root the login");
  }
  if (machine.networks === null) throw new Stop(2, `podman inside the machine could not list its networks (${why(ssh)})`);
  try { return { ...parseNetworks(machine.networks), machine }; } catch (e) { throw new Stop(2, `${(e as Error).message}: this reads nothing it cannot place`); }
}

const CLEAN = "bun scripts/podman-forwarding.ts clean";
const line = (v: Verdict) => `${shown(v.net.name)}: bridge ${v.net.bridge}, ${v.state}${v.note}`;
const inside = (lines: string[]) => `${lines.join("\n")}\nexit 0\n`;
/** check and clean, printing through `say`; the exit status. */
export function main(opts: Opts, say: (line: string) => void): number {
  const explicit = typeof opts["--podman"] === "string";
  const podman = explicit ? (opts["--podman"] as string) : "podman";
  const name = typeof opts["--machine"] === "string" ? opts["--machine"] : undefined;
  const project = typeof opts["--project"] === "string" ? opts["--project"] : undefined;
  const dry = opts["--dry-run"] === true;
  const asRoot = (script: string) => run(podman, ["machine", "ssh", ...(name ? [name] : []), "--", "sudo", "-n", "sh", "-s"], script);
  let wrote = false;
  try {
    let { nets, projects, machine } = read(podman, explicit, name);
    for (const f of machine.odd) say(`a netavark file whose name is no bridge's is left where it is (${JSON.stringify(f)})`);
    let amiss = false;
    if (opts.verb === "clean") {
      const p = plan(nets, machine);
      const of = (b: string) => nets.filter((n) => n.bridge === b).map((n) => shown(n.name)).join(", ");
      for (const b of p.stale) say(`${dry ? "would remove" : "removing"} the file of ${b}, which no network holds`);
      for (const b of p.unfile) say(`${dry ? "would remove" : "removing"} the no-forwarding file of ${b}, the bridge of outward network ${of(b)}`);
      for (const b of p.forward) say(`${dry ? "would set" : "setting"} forwarding back to 1 on ${b}, the bridge of outward network ${of(b)}`);
      if (planned(p) === 0) say("nothing to clean");
      else if (dry) say("a dry run: nothing was written");
      else {
        wrote = true;
        const w = asRoot(writeScript(p));
        if (w.code !== 0) say(`the write's call failed (${podman} machine ssh ${why(w)})`);
        else if (w.err.trim()) say(`inside the machine: ${w.err.trim().split("\n").slice(0, 3).join(" | ")}`);
        ({ nets, projects, machine } = read(podman, explicit, name));
        // A network made between the read and the write was judged by the read. Where an internal one now names
        // a bridge whose forwarding was set to 1, it is set back: 0 is what keeps that network in.
        const tookIt = new Map(nets.filter((n) => n.internal).map((n) => [n.bridge, shown(n.name)]));
        const flipped = p.forward.filter((b) => tookIt.has(b) && machine.forwarding.get(b) === "1");
        for (const b of [...p.stale, ...p.unfile]) if (tookIt.has(b) && !machine.files.has(b)) { amiss = true; say(`internal network ${tookIt.get(b)} took ${b} between the read and the write, and the file removed there was by then its own: its forwarding reads ${machine.forwarding.get(b) ?? "nothing yet"}, and netavark writes the file again when the network is next set up`); }
        if (flipped.length) {
          amiss = true;
          for (const b of flipped) say(`internal network ${tookIt.get(b)} took ${b} between the read and the write, and forwarding was set to 1 on it: setting it back to 0`);
          const back = asRoot(inside(flipped.map((b) => `echo 0 > /proc/sys/net/ipv4/conf/${b}/forwarding`)));
          ({ nets, projects, machine } = read(podman, explicit, name));
          const open = flipped.filter((b) => machine.forwarding.get(b) === "1");
          if (back.code !== 0 || open.length) say(`NOT set back${back.code !== 0 ? ` (${why(back)})` : ""}: ${open.join(", ") || "unread"}. Inside the machine, as root: ${open.map((b) => `echo 0 > /proc/sys/net/ipv4/conf/${b}/forwarding`).join("; ")}`);
        }
        // What was meant and is still to do: the same plan, read again.
        const left = plan(nets, machine);
        const still = [...p.stale.filter((b) => left.stale.includes(b)).map((b) => `the file of ${b}`), ...p.unfile.filter((b) => left.unfile.includes(b)).map((b) => `the no-forwarding file of ${b}`), ...p.forward.filter((b) => left.forward.includes(b)).map((b) => `forwarding on ${b}`)];
        if (still.length) { amiss = true; say(`not done: ${still.join(", ")}`); }
        if (w.code !== 0) { if (!still.length) say("nothing it meant to do is left undone, all the same"); return 2; }
      }
    }
    if (opts.verb === "check" && project !== undefined && !projects.includes(project)) {
      say(`no network carries compose project ${shown(project)}: is the name right? (${projects.map(shown).join(", ") || "none has a project"})`);
      return 1;
    }
    const { verdicts, staleNoForwarding } = assess(nets, machine, opts.verb === "check" ? project : undefined);
    const bad = verdicts.filter(failing);
    // check lists every outward network; clean those still failing, but for a dry run, whose plan has named each
    // it would mend already: there only the ones in no plan (a bridge an internal network names too).
    if (opts.verb === "check") for (const v of verdicts) say(line(v));
    else for (const v of bad) if (!dry || v.note) say(line(v));
    const scope = project === undefined || opts.verb !== "check" ? "" : ` of project ${shown(project)}`;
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
    return amiss ? 1 : 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    // Before a write a refusal has changed nothing. After one, a machine that cannot be read back is a failure
    // whatever the reason: what the write did is unknown.
    if (wrote) { say(`after the write the machine could not be read back: ${e.message}`); return 2; }
    say(e.code === 2 && opts.verb === "clean" && !dry ? `${e.message}; nothing was written` : e.message);
    return e.code;
  }
}

/**
 * A stub podman whose machine is a directory. `machine ssh` runs the script it is handed with /run/sysctl.d and
 * /proc/sys under that directory, and with `id` and `podman` answering as the machine's would: the networks are
 * read inside the machine, as the tool reads them. A file named on-write is run once, before the first write:
 * what another session does between the tool's read and its write.
 */
const STUB = `#!/bin/sh
S="$STUB_DIR"
echo "$*" >> "$S/calls"
unexpected() { echo "stub podman: unexpected call: $*" >&2; exit 97; }
case "$1 $2" in
  "machine list")
    [ "$*" = "machine list --format {{.Name}}	{{.Running}}" ] || unexpected "$@"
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
    after=0
    case "$script" in *"rm -f"*|*"> /proc"*)
      # A write needs root in the machine: one sent without sudo fails as it would for an ordinary user there.
      [ "$root" = yes ] || { echo "sh: permission denied" >&2; exit 1; }
      if [ -e "$S/on-write" ]; then mv "$S/on-write" "$S/on-write.ran"; sh "$S/on-write.ran"; fi
      [ ! -e "$S/sudo-fails" ] || { echo "sudo: a password is required" >&2; exit 1; }
      [ ! -e "$S/write-then-255" ] || after=255 ;;
    esac
    {
      printf 'id() { cat "%s/uid"; }\\n' "$S"
      printf 'podman() { [ "$*" = "network ls --format json" ] || { echo "stub: unexpected podman $* inside the machine" >&2; return 97; }; [ ! -e "%s/networks-fail" ] || { echo "Error: cannot open the network store" >&2; return 125; }; cat "%s/networks.json"; }\\n' "$S" "$S"
      printf '%s\\n' "$script" | sed "s#/run/sysctl.d#$S/root/run/sysctl.d#g; s#/proc/sys#$S/root/proc/sys#g"
    } | sh
    [ "$after" = 0 ] || exit "$after" ;;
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
  // The files this writes for the stub and its machine are read by `sh` whatever the caller's umask.
  process.umask(0o022);
  const pathWas = process.env.PATH;
  let dir = "";
  try {
    // The stub puts this path where the machine's own paths stand in a script, and those hold only plain
    // characters and neither of the two paths it rewrites: where the temporary directory's name is not so, /tmp.
    const base = tmpdir();
    dir = mkdtempSync(join(/^[A-Za-z0-9_.\/-]+$/.test(base) && !/\/(proc\/sys|run\/sysctl\.d)/.test(base) ? base : "/tmp", "podman-forwarding-"));
    const podman = join(dir, "podman");
    writeFileSync(podman, STUB, { mode: 0o755 });
    chmodSync(podman, 0o755);
    process.env.STUB_DIR = dir;
    const sysctl = join(dir, "root", "run", "sysctl.d"), conf = join(dir, "root", "proc", "sys", "net", "ipv4", "conf");
    const net = (name: string, bridge: unknown, internal: unknown, project: string | null = name.split("_")[0]) =>
      ({ name, driver: "bridge", network_interface: bridge, internal, ...(project ? { labels: { "com.docker.compose.project": project } } : {}) });
    const own = net("podman", "podman0", false, null);
    const networks = (nets: unknown[]) => writeFileSync(join(dir, "networks.json"), JSON.stringify([own, ...nets], null, 2));
    /** A machine: `files` are the netavark files by bridge, `up` the bridges that exist with their forwarding. */
    const machine = (nets: unknown[], files: Record<string, string>, up: Record<string, string>) => {
      rmSync(join(dir, "root"), { recursive: true, force: true });
      mkdirSync(sysctl, { recursive: true });
      writeFileSync(join(sysctl, "01-coreos-printk.conf"), "kernel.printk = 4\n");
      for (const [b, body] of Object.entries(files)) writeFileSync(join(sysctl, `10-netavark-${b}.conf`), body);
      for (const [b, f] of Object.entries({ all: "1", default: "1", lo: "1", podman0: "1", ...up })) { mkdirSync(join(conf, b), { recursive: true }); writeFileSync(join(conf, b, "forwarding"), `${f}\n`); }
      networks(nets);
      writeFileSync(join(dir, "machine"), "podman-machine-default\ttrue\n");
      writeFileSync(join(dir, "machine-name"), "\n");
      writeFileSync(join(dir, "uid"), "0\n");
      for (const f of ["ssh-fails", "sudo-fails", "list-fails", "networks-fail", "on-write", "on-write.ran", "write-then-255"]) rmSync(join(dir, f), { force: true });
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
    const READ = "machine ssh -- sh -s", WRITE = "machine ssh -- sudo -n sh -s", LIST = "machine list --format {{.Name}}\t{{.Running}}";
    // a: a sound stack. b: the fault (an outward network on a name with a leaked file). c: an outward network not
    // up yet on such a name. d: an outward bridge that reads 0 with no file. podman7 and podman8: files of names no
    // network holds, one of each kind. j_mac: a network that is no bridge, its interface one of the bridges.
    const NETS = [net("a_egress", "podman3", false), net("a_data", "podman4", true), net("b_egress", "podman5", false), net("c_edge", "podman6", false), net("d_egress", "podman9", false), net("hand-made", "podman10", false, null), { name: "j_mac", driver: "macvlan", network_interface: "podman9", internal: false, labels: { "com.docker.compose.project": "j" } }];
    const FILES = { podman3: OUTWARD_FILE("podman3"), podman4: NO_FORWARDING("podman4"), podman5: NO_FORWARDING("podman5"), podman6: NO_FORWARDING("podman6"), podman7: NO_FORWARDING("podman7"), podman8: OUTWARD_FILE("podman8") };
    const UP = { podman3: "1", podman4: "0", podman5: "0", podman9: "0", podman10: "1" };
    const ALL = "podman3 podman4 podman5 podman6 podman7 podman8";
    const STALE = "1 bridge name(s) no network holds carry a no-forwarding file (podman7)";

    console.log("[check]");
    machine(NETS, FILES, UP);
    let r = go("check");
    ok(r.code === 1 && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("c_edge: bridge podman6, not up, and would not forward") && r.out.includes("d_egress: bridge podman9, does not forward"), "an outward network whose bridge reads 0, with a leaked file or without, and one not up on a name with a leaked file, are named and exit 1");
    ok(r.out.includes("a_egress: bridge podman3, forwards\n") && r.out.includes("hand-made: bridge podman10, forwards\n") && r.out.includes("podman: bridge podman0, forwards\n") && !r.out.includes("a_data") && !r.out.includes("j_mac"), "a sound outward network is said to forward, a network of no project too; an internal one is not listed, since 0 is right for it, nor one that is no bridge");
    ok(r.out.includes("2 outward network(s) without forwarding: their containers reach nothing on the host") && r.out.includes("1 outward network(s) not up yet on a bridge name with a no-forwarding file: each would come up without forwarding.") && r.out.includes("`bun scripts/podman-forwarding.ts clean` removes the files and sets forwarding back on"), "it counts those that do not forward apart from those that would not, and names the cleanup");
    ok(r.out.includes(`${STALE}: the next outward network to take one comes up without forwarding. \`bun scripts/podman-forwarding.ts clean\` removes them.`), "the no-forwarding files on names no network holds are counted where networks fail, with the cleanup, and a stale file of the outward kind is not among them");
    ok(r.calls.join("|") === `${LIST}|${READ}` && filesNow() === ALL && fwd("podman5") === "0", "check asks which machines run and reads once inside one, not as root, and writes nothing");
    r = go("check", "--project", "a");
    ok(r.code === 0 && r.out.includes("1 outward network(s) of project a: every bridge that is up forwards") && !r.out.includes("b_egress") && !r.out.includes("podman: bridge"), "--project looks at that project's networks alone, and passes where they forward though another's do not");
    ok(r.out.includes(STALE), "…and counts the files on names no network holds where no network fails, too");
    r = go("check", "--project=b");
    ok(r.code === 1 && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("1 outward network(s) of project b without forwarding") && !r.out.includes("c_edge") && !r.out.includes("d_egress"), "--project, with = as with a space, fails for its own project's network that does not forward, and names no other's");
    r = go("check", "--project", "j");
    ok(r.code === 0 && r.out.includes("no outward network of project j to check"), "a project whose one network is no bridge is known, and has no outward bridge network to check");
    machine([net("k_data", "podman4", true)], { podman4: NO_FORWARDING("podman4") }, { podman4: "0" });
    r = go("check", "--project", "k");
    ok(r.code === 0 && r.out.includes("no outward network of project k to check"), "a project whose networks are all internal is said to have no outward one, and passes");
    r = go("check", "--project", "open-brian");
    ok(r.code === 1 && r.out.includes("no network carries compose project open-brian: is the name right? (k)"), "a project no network carries is exit 1, with the projects there are: a misspelt name is no pass");
    machine([net("e_edge", "podman6", false)], {}, {});
    r = go("check");
    ok(r.code === 0 && r.out.includes("e_edge: bridge podman6, not up\n") && !r.out.includes("would not forward") && !r.out.includes("no bridge's"), "an outward network not up yet on a clean name passes, on a machine with no netavark file at all");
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
    machine([{ ...net("u_edge", "podman5", false), options: { mode: "unmanaged" } }, net("v\tedge", "podman6", false)], { podman5: NO_FORWARDING("podman5") }, { podman5: "0", podman6: "1" });
    r = go("check");
    ok(r.code === 0 && !r.out.includes("u_edge") && r.out.includes('"v\\tedge": bridge podman6, forwards'), "a bridge netavark does not manage is passed over; a network's name that is not plain text is shown quoted");

    console.log("[clean]");
    machine(NETS, FILES, UP);
    r = go("clean", "--dry-run");
    ok(r.code === 0 && filesNow() === ALL && fwd("podman5") === "0" && fwd("podman9") === "0" && r.calls.join("|") === `${LIST}|${READ}`, "a dry run writes nothing and asks nothing as root, and is exit 0 though networks fail");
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
    ok(r.code === 1 && r.out.includes("not done: the file of podman7") && r.out.includes("inside the machine: rm:") && filesNow() === "podman3 podman4 podman7" && fwd("podman5") === "1", "a file that will not go is exit 1, with what was not done and the machine's own reason; the lines after it still ran");
    machine(NETS, FILES, UP);
    rmSync(join(conf, "podman5", "forwarding"));
    mkdirSync(join(conf, "podman5", "forwarding"));
    r = go("clean");
    ok(r.code === 1 && r.out.includes("not done: forwarding on podman5") && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("1 outward network(s) still without forwarding") && fwd("podman9") === "1" && filesNow() === "podman3 podman4", "a bridge whose forwarding will not be set is exit 1: what was not done, the network by name, and that it still does not forward");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write's call failed (") && r.out.includes("a password is required") && r.out.includes("not done: the file of podman7, the file of podman8, the no-forwarding file of podman5, the no-forwarding file of podman6, forwarding on podman5, forwarding on podman9") && filesNow() === ALL, "a write the machine refuses is exit 2, with its reason and all that was not done, files and forwarding");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "write-then-255"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write's call failed (") && r.out.includes("nothing it meant to do is left undone, all the same") && filesNow() === "podman3 podman4", "a write whose call fails after doing everything is exit 2 still, and says nothing is left");

    console.log("[between the read and the write]");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    writeFileSync(join(dir, "on-write"), `cp "${join(dir, "then.json")}" "${join(dir, "networks.json")}"\n`);
    writeFileSync(join(dir, "then.json"), JSON.stringify([own, net("q_data", "podman5", true)]));
    r = go("clean");
    ok(r.code === 1 && fwd("podman5") === "0" && r.out.includes("internal network q_data took podman5 between the read and the write, and forwarding was set to 1 on it: setting it back to 0") && !r.out.includes("NOT set back"), "an internal network that takes a bridge between the read and the write has its forwarding set back to 0, said, exit 1");
    machine([], { podman7: NO_FORWARDING("podman7") }, {});
    writeFileSync(join(dir, "on-write"), `cp "${join(dir, "then.json")}" "${join(dir, "networks.json")}"\n`);
    writeFileSync(join(dir, "then.json"), JSON.stringify([own, net("q_data", "podman7", true)]));
    r = go("clean");
    ok(r.code === 1 && filesNow() === "" && r.out.includes("internal network q_data took podman7 between the read and the write, and the file removed there was by then its own"), "an internal network that takes a stale name between the two is told of the file removed from under it, exit 1");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write"), `printf 'podman-machine-default\\tfalse\\n' > "${join(dir, "machine")}"\n`);
    r = go("clean");
    ok(r.code === 2 && r.out.includes("after the write the machine could not be read back: no podman machine is running here"), "a machine that stops after the write is exit 2, not the pass a stopped machine is before one");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write"), `printf 'podman-machine-default\\tfalse\\n' > "${join(dir, "machine")}"\n`);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write's call failed") && r.out.includes("after the write the machine could not be read back") && filesNow() === ALL, "…and so is one that stops as the write fails");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write"), `echo '[1]' > "${join(dir, "networks.json")}"\n`);
    r = go("clean");
    ok(r.code === 2 && r.out.includes("after the write the machine could not be read back: a network in the list has no name or no driver") && !r.out.includes("nothing was written"), "a network list that cannot be placed after the write is exit 2, and is not said to have written nothing");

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
      ok(r.code === 2 && r.out.includes(says) && r.out.includes("this reads nothing it cannot place; nothing was written") && filesNow() === "podman4 podman7" && fwd("all") === "0" && !r.calls.includes(WRITE), `${what}: exit 2, said, and nothing written, the internal network's file least of all`);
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
    ok(r.code === 2 && r.out.includes("podman inside the machine could not list its networks (exit 0: Error: cannot open the network store); nothing was written") && filesNow() === ALL, "podman failing inside the machine is exit 2 with its reason, and nothing is written");
    machine(NETS, FILES, UP);
    writeFileSync(join(sysctl, "10-netavark-a;touch PWNED;.conf"), NO_FORWARDING("x"));
    writeFileSync(join(sysctl, "10-netavark-podman5\t0.conf"), NO_FORWARDING("podman5"));
    r = go("clean");
    ok(r.code === 0 && r.out.includes(`a netavark file whose name is no bridge's is left where it is ("a;touch PWNED;")`) && r.out.includes(`is left where it is ("podman5\\t0")`) && existsSync(join(sysctl, "10-netavark-a;touch PWNED;.conf")) && existsSync(join(sysctl, "10-netavark-podman5\t0.conf")) && !existsSync(join(dir, "PWNED")) && !existsSync("PWNED") && r.out.split("\n").filter((l) => l.includes("PWNED")).length === 1, "a file inside the machine whose name is a command, or holds a tab, reaches no command: it is named once and left");
    ok(!isBridge("a;id") && !isBridge("$(id)") && !isBridge("a b") && !isBridge("a/b") && !isBridge("a\tb") && !isBridge("") && !isBridge("sixteen-letters-x") && !isBridge("all") && !isBridge("default") && !isBridge("lo") && !isBridge(".") && !isBridge("..") && !isBridge(7) && isBridge("podman12") && isBridge("br-1a2b3c4d5e6f") && isBridge("my_net.1"), "a bridge's name: letters, digits, _ . and -, fifteen at most, and not the names the kernel or a path keeps");
    const WHOLE = (lines: string) => `uid\t0\nnetworks-begin\n[]\nnetworks-end\n${lines}read-whole\n`;
    ok(parseMachine(WHOLE("file\ta;id\t0\nforwarding\t$(id)\t0\nfile\tpodman5\t0\n"))?.files.size === 1 && parseMachine(WHOLE("forwarding\ta;id\t0\n"))?.forwarding.size === 0, "a line of the read naming a file or an interface that is no bridge's is dropped before any plan");
    ok(writeScript({ stale: ["podman7"], unfile: ["podman5"], forward: ["podman5"] }) === "rm -f /run/sysctl.d/10-netavark-podman7.conf\nrm -f /run/sysctl.d/10-netavark-podman5.conf\necho 1 > /proc/sys/net/ipv4/conf/podman5/forwarding\nexit 0\n", "the write is one rm for each file and one echo for each bridge, and ends 0: what it did is read afterwards");

    console.log("[the read, line for line]");
    for (const [what, text] of [
      ["without its last line", "uid\t0\nnetworks-begin\n[]\nnetworks-end\nfile\tpodman5\t0\n"],
      ["without the networks", "uid\t0\nfile\tpodman5\t0\nread-whole\n"],
      ["without the uid", "networks-begin\n[]\nnetworks-end\nread-whole\n"],
      ["whose uid is empty", WHOLE("").replace("uid\t0", "uid\t")],
      ["whose uid is no number", WHOLE("").replace("uid\t0", "uid\troot")],
      ["with a line before the uid", `Last login: today\n${WHOLE("")}`],
      ["with a second block of networks before the first", `uid\t0\nnetworks-begin\n[]\nnetworks-end\n${WHOLE("").replace("uid\t0\n", "")}`],
      ["with the networks' end twice", WHOLE("networks-end\n")],
      ["with a line of no kind it knows", WHOLE("uid\t1000\n")],
      ["with a line after its last", `${WHOLE("")}more\n`],
      ["given twice over", WHOLE("") + WHOLE("")],
    ] as const) ok(parseMachine(text) === null, `a read ${what} is no read`);
    ok(parseMachine(WHOLE("file\tpodman5\t0\n").replace(/\n/g, "\r\n"))?.files.get("podman5") === "0" && parseMachine(WHOLE(""))?.uid === "0", "carriage returns are dropped, and a whole read is read");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "uid"), "\n");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the machine could not be read") && !r.out.includes("rootless") && filesNow() === ALL, "a machine that does not say who reads is exit 2, not taken for a rootless one");

    console.log("[where there is nothing to read, and where reading fails]");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\n");
    r = go("check");
    ok(r.code === 0 && r.out.includes("no podman machine is running here: nothing to read") && r.calls.join("|") === LIST, "no running podman machine: said, exit 0, and nothing else asked");
    r = go("clean");
    ok(r.code === 0 && r.calls.join("|") === LIST && filesNow() === ALL, "…for clean too, which writes nothing");
    writeFileSync(join(dir, "machine"), "");
    ok(go("check").code === 0, "…and where there is no machine at all");
    writeFileSync(join(dir, "machine"), "other\tfalse\npodman-machine-default\ttrue\n");
    ok(go("check").code === 1, "the default machine is read where it runs, on whichever line it stands: after a stopped one…");
    writeFileSync(join(dir, "machine"), "podman-machine-default\ttrue\nother\tfalse\n");
    ok(go("check").code === 1, "…or before it");
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\nother\ttrue\n");
    r = go("check");
    ok(r.code === 2 && r.out.includes("the default machine, podman-machine-default, is not running, and other is: name the one to read with --machine") && r.calls.join("|") === LIST, "the default machine stopped beside a running one is exit 2, with the word to name it: podman would enter the stopped one");
    writeFileSync(join(dir, "machine-name"), "other\n");
    ok(go("check", "--machine", "other").code === 1 && go("clean", "--machine=other").code === 0 && filesNow() === "podman3 podman4", "--machine names the machine to read and to write in");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "podman-machine-default\ttrue\nother\tfalse\n");
    r = go("clean", "--machine", "other");
    ok(r.code === 0 && r.out.includes("podman machine other is not running: nothing to read") && r.calls.join("|") === LIST, "a named machine that is not running: said, exit 0, though another runs");
    r = go("clean", "--machine", "env");
    ok(r.code === 2 && r.out.includes("--machine env: no podman machine has that name (podman-machine-default, other)") && r.calls.join("|") === LIST && filesNow() === ALL, "a name that is no machine's is exit 2 before anything is handed to podman, which would take it for a command to run in the default machine");
    process.env.PATH = join(dir, "nowhere");
    const lines: string[] = [];
    const bare = main(parseArgs(["check"]), (l) => lines.push(l));
    process.env.PATH = pathWas;
    ok(bare === 0 && lines.join("").includes("podman is not installed here"), "no podman on PATH: said, exit 0");
    r = go("check", "--podman", join(dir, "no-such-podman"));
    ok(r.code === 2 && r.out.includes("there is no such program"), "a --podman PATH that is not there is exit 2: a mistyped path is no pass");
    writeFileSync(join(dir, "not-a-program"), "");
    r = go("check", "--podman", join(dir, "not-a-program"));
    ok(r.code === 2 && !r.out.includes("not installed"), "a podman that is there and cannot be run is exit 2, not taken for none");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "list-fails"), 'Error: cannot run command "podman machine list" as root\n');
    r = go("check");
    ok(r.code === 0 && r.out.includes("podman is run as root here, which has no machine"), "podman run as root, which has no machine: said, exit 0");
    writeFileSync(join(dir, "list-fails"), "Error: unable to connect: was podman started as rootless?\n");
    r = go("check");
    ok(r.code === 2 && r.out.includes("machine list failed (exit 125: Error: unable to connect"), "podman failing for any other reason is exit 2 with its reason, not a pass, whatever word of root it holds");
    machine([net("a_egress", "podman3", false)], {}, { podman3: "1" });
    writeFileSync(join(dir, "uid"), "1000\n");
    r = go("clean");
    ok(r.code === 0 && r.out.includes("the machine's login is not root (a rootless machine) and it holds no netavark file: nothing to read") && !r.calls.includes(WRITE), "a rootless machine with no netavark file: said, exit 0, nothing written");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "uid"), "1000\n");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("it holds netavark files all the same: root's engine has been used on it") && filesNow() === ALL && !r.calls.includes(WRITE) && go("check").code === 2, "a rootless login on a machine that holds netavark files is exit 2: they are root's engine's, whose networks that login does not list");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "ssh-fails"), "");
    r = go("check");
    ok(r.code === 2 && r.out.includes("the machine could not be read (") && r.out.includes("exit 255: ssh: connect to host localhost port 49152: Connection refused"), "a machine that cannot be reached is exit 2 with ssh's own reason, the last line it gave, not a pass");

    console.log("[arguments]");
    for (const [argv, says] of [[["purge"], "unknown verb purge"], [["check", "clean"], "one verb"], [["check", "--dry-run"], "--dry-run goes with clean"], [["clean", "--project", "a"], "--project goes with check"], [["check", "--project"], "--project needs a value"], [["check", "--project", "--dry-run"], "--project needs a value"], [["check", "--all"], "unknown option --all"], [["clean", "--dry-run=yes"], "--dry-run takes no value"], [["check", "--project", "a", "--project", "b"], "--project is given twice"], [["check", "--machine="], "--machine needs a value"]] as const)
      ok(parseArgs([...argv]).error?.includes(says) === true, `${argv.join(" ")}: refused (${says})`);
    ok(parseArgs(["--project=a", "check"]).verb === "check" && parseArgs(["--project=a", "check"])["--project"] === "a" && parseArgs(["clean", "--dry-run"])["--dry-run"] === true && parseArgs([]).verb === undefined, "an option may come before the verb; no verb is none");
  } catch (e) {
    // A row that reads a file the tool should have left, and finds none, is a failed row: the tally still comes.
    ok(false, `a row threw: ${String((e as Error).message ?? e).split("\n")[0]}`);
  } finally {
    process.env.PATH = pathWas;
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

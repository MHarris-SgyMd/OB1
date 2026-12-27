#!/usr/bin/env bun
/**
 * podman-forwarding.ts — a podman machine's leaked no-forwarding files (netavark#1497, SMD-2929): the read that
 * names an outward network whose bridge forwards nothing, and the cleanup.
 *
 * netavark writes /run/sysctl.d/10-netavark-<bridge>.conf with `forwarding = 0` for an internal network and leaves
 * the file behind when the network is removed. A later OUTWARD network that takes the same bridge name (podmanN)
 * comes up with forwarding off: its containers reach nothing on the host, its published ports answer nothing, and
 * `up -d` exits 0 with every container healthy inside. Every `down` of a stack with internal networks leaks a few;
 * /run is a tmpfs, so left alone one goes at a restart of the machine, or when an outward network that took its
 * name is torn down.
 *
 *   bun scripts/podman-forwarding.ts check [--project NAME]   # reads only
 *   bun scripts/podman-forwarding.ts clean [--dry-run]        # writes inside the machine
 *   bun scripts/podman-forwarding.ts before-up                # what a launcher runs before its `up`
 *   bun scripts/podman-forwarding.ts after-up --project NAME  # and after it
 *   bun scripts/podman-forwarding.ts probe --project NAME --image IMAGE --reach HOST:PORT --port N   # what the stack sees
 *   bun scripts/podman-forwarding.ts --self-check             # every verb, against a stub podman and a made-up machine
 *
 * check   For each outward bridge network netavark manages (of compose project NAME, or every one): its bridge
 *         and whether it forwards. Exit 1 names each one that does not, and each not yet up whose bridge name
 *         carries a no-forwarding file, which would come up without forwarding; and where NAME is no network's
 *         project at all. It also counts the no-forwarding files on names no network holds. A bridge netavark
 *         does not manage (mode=unmanaged) is the operator's own: it is not listed or mended, and it holds no
 *         name, so a netavark file on its name is a leaked one.
 * clean   Removes the netavark files of bridge names no network holds. On a bridge that outward networks alone
 *         name it removes a no-forwarding file, and where the bridge is up and does not forward (with a file or
 *         without) sets forwarding back to 1. By what it read, it touches neither the file nor the forwarding of
 *         a bridge an internal network names: 0 is right there. Then it reads again, and exits 1 if anything it
 *         meant to do is not done, an outward network still does not forward, or a name no network holds
 *         carries a no-forwarding file yet (one another stack's `down` has left since its read). Exit 1 means
 *         run it again, unless it names a bridge an internal network names too, where one of the two networks
 *         has to go, or a file that will not go. Where stacks come and go all the time it may not settle, and
 *         another file can come the moment a run ends: check after the `up` is what holds a network to
 *         forwarding. --dry-run says what it would do, writes nothing, and is exit 0 whatever it names.
 * before-up, after-up   What a stack's launcher runs around its `up`, so the rule is in one place. before-up is
 *         clean, run again while it exits 1, three times at most; its status is the last run's, and a launcher
 *         goes on to its `up` whatever that is, since a file can leak the moment after. after-up is check for
 *         project NAME, the stack just brought up, and where that fails, one clean and the check again, whatever
 *         the clean's own status. That second check decides: exit 0 where it passes, and 3 where it does not,
 *         which is a network of that stack still not forwarding, or a check that could not be made (the machine
 *         not read, nothing there to read any more, the stack's networks gone) and so the first one standing.
 *         3 and not 1, which is also what bun gives a script it could not run; a launcher stops on it. Where
 *         the first check could not be made it is exit 2; so too where it finds no network on the machine
 *         carrying NAME, the stack being on another engine: said, and nothing is written.
 * probe   Beside the read, what the stack itself would see. With --image IMAGE --reach HOST:PORT: on each outward
 *         network of project NAME, a throwaway container from IMAGE opens one connection to HOST:PORT. IMAGE is
 *         one the machine holds already and that holds bun: the stack's own server image. A connection that
 *         opens reaches; one refused at once is no silence, which is what a network that forwards nothing
 *         gives, and passes too; five seconds with no answer says it does not reach. A container with no
 *         route to the address was not probed: that is no fault of forwarding. With --port N: this host asks
 *         127.0.0.1:N for a byte, three times at most, and a port that takes the connection and sends nothing
 *         back in seven seconds is what a published port gives where its network forwards nothing. Each of
 *         the two is made whatever became of the other. Exit 1 where a network does not reach or the port is
 *         silent; 2 where a probe could not be made and none failed (the image not there, a name that did not
 *         resolve, no route, nothing listening on the port yet); 0 otherwise. The script writes nothing: each
 *         container is removed as it ends, and the engine makes and removes what a run needs. after-up takes
 *         the same options and probes once a check has read the stack's networks forwarding: a probe that
 *         fails is its exit 3 too, and one that could not be made is said and is no stop. Where its check
 *         had nothing to read it makes no probe.
 *
 * Options: --podman PATH (default `podman`); --machine NAME (default podman-machine-default, the one podman
 * enters when none is named). Run it as the user whose machine it is, not under sudo: root has no podman machine.
 * It is written for podman 5.5 and later. Before that the login is the default connection's user, and a named
 * machine's is its ordinary user whatever the machine, so a rootful machine can be taken for a rootless one.
 *
 * The networks, the files and each bridge's forwarding are read by one script, inside the machine, as the user
 * podman logs in as: one engine and, to that script's few milliseconds, one moment, whatever connection the
 * host's podman is set to. clean writes a moment later, so a network made or removed in between is judged by what
 * was read. Where the read after the write finds that an internal network has taken a bridge whose forwarding this
 * run set to 1, and it reads 1 still, a second write sets it back to 0: exit 1. A file removed from a name an
 * internal network has taken meanwhile is not put back: once a bridge is made its file is a record, and netavark
 * writes it again when it next makes the bridge. What cannot be read is refused: a network list that is not
 * podman's, or a network in it this cannot place, is exit 2, and nothing is written where that is the first read.
 *
 * Exit 0 also where there is nothing for this to read, said in a line: podman is not installed (the default
 * `podman`; a --podman PATH that is not there is exit 2); podman is run as root, which has no machine; the machine
 * is neither running nor starting (the default one stopped while another runs is exit 2: name it); the machine's
 * login is not root and it holds no netavark file (netavark writes none for a rootless engine; a login that is not
 * root on a machine that holds some is exit 2). The fault itself is not a machine's alone (the issue has it on
 * rootful Linux hosts), but this reads a machine and nothing else. Exit 2 is a usage error, or podman or the
 * machine failing, at any point of a run, either write's own call included: never a pass (after-up, once its
 * first check has failed, answers such a failure with its 3). A call is given two minutes and then killed, which
 * is such a failure whatever status it leaves; the probe's own call is given thirty seconds a network and fifteen
 * more. A fault of this script's own is exit 2 too, said in a line. One exception to both, the probe after-up
 * makes once its check has passed: podman or the machine failing there, or a fault of this script's own, is a
 * probe not made, said, and no stop. And the verb probe asks its port of this host whatever became of the machine.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const KNOWN: Record<string, "value" | "flag"> = { "--project": "value", "--podman": "value", "--machine": "value", "--image": "value", "--reach": "value", "--port": "value", "--dry-run": "flag", "--self-check": "flag" };
const VERBS = ["check", "clean", "before-up", "after-up", "probe"];
const PROBES = "[--image IMAGE --reach HOST:PORT] [--port N]";
const USAGE = `usage: bun scripts/podman-forwarding.ts check [--project NAME] | clean [--dry-run] | before-up | after-up --project NAME ${PROBES} | probe --project NAME ${PROBES} | --self-check    (any verb: [--podman PATH] [--machine NAME])`;
/** What goes into the probe's script unquoted is held to its form first: a network's name, an image's, a host's. */
const IS_NETWORK = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/, IS_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._\/:@-]*$/, IS_HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;
/** A host that is the probe's own container: a connection to it crosses no network, and says nothing of one. */
const IS_OWN = /^(localhost|127(\.[0-9]+){1,3})$/i;
const isPort = (text: string) => /^[1-9][0-9]{0,4}$/.test(text) && Number(text) <= 65535;
/** --reach's two halves, or null: a host's name or an IPv4 address, a colon, a port. */
const reachOf = (text: string): { host: string; port: string } | null => {
  const at = text.lastIndexOf(":"), host = text.slice(0, at), port = text.slice(at + 1);
  return at > 0 && IS_HOST.test(host) && isPort(port) ? { host, port } : null;
};
type Opts = { error?: string; verb?: string; [name: string]: string | true | undefined };

/** One verb at most, and options before or after it, each once. */
function parseArgs(argv: string[]): Opts {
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
  if (out["--self-check"] && Object.keys(out).length > 1) return { error: "--self-check goes alone" };
  if (out["--dry-run"] && out.verb !== "clean") return { error: "--dry-run goes with clean" };
  const probes = out.verb === "after-up" || out.verb === "probe";
  if (out["--project"] && out.verb !== "check" && !probes) return { error: "--project goes with check, after-up and probe: clean looks at every network, since a file is stale only where no network at all holds its bridge" };
  if (out.verb === "after-up" && !out["--project"]) return { error: "after-up needs --project NAME: it judges the stack just brought up" };
  if (out.verb === "probe" && !out["--project"]) return { error: "probe needs --project NAME: it runs a container on each outward network of one stack" };
  for (const name of ["--image", "--reach", "--port"]) if (out[name] && !probes) return { error: `${name} goes with after-up and probe` };
  if (out.verb === "probe" && !out["--image"] && !out["--reach"] && !out["--port"]) return { error: "probe needs something to probe: --image IMAGE --reach HOST:PORT, --port N, or both" };
  const unprobed = (out["--image"] === undefined) !== (out["--reach"] === undefined) ? "--image and --reach go together: the image a container is run from on each network, and what it is to reach"
    : typeof out["--image"] === "string" && !IS_IMAGE.test(out["--image"]) ? `--image takes an image's name as a command line takes it plainly (${quoted(out["--image"])})`
    : typeof out["--reach"] === "string" && !reachOf(out["--reach"]) ? `--reach takes HOST:PORT, a host's name or an IPv4 address and a port (${quoted(out["--reach"])})`
    : typeof out["--reach"] === "string" && IS_OWN.test(reachOf(out["--reach"])!.host) ? `--reach takes a host outside the container (${quoted(out["--reach"])} is the container's own, and a connection to it crosses no network)`
    : typeof out["--port"] === "string" && !isPort(out["--port"]) ? `--port takes a port number, 1 to 65535 (${quoted(out["--port"])})` : "";
  // probe refuses such a word. after-up keeps it for later: its check is made all the same, and the probe is
  // then said not to have been, where a refusal here would cost a launcher the check as well. (A value that is
  // empty or begins with two dashes was refused above, for after-up as for every verb: no launcher hands one.)
  if (unprobed && out.verb !== "after-up") return { error: unprobed };
  if (unprobed) out.unprobed = unprobed;
  return out;
}

/** Text for a line of output, every character outside plain ASCII as its escape: none reaches a terminal raw. */
const plain = (text: string) => text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
/** A value quoted for a line of output. */
const quoted = (v: unknown) => plain(String(JSON.stringify(v)));
/** A name or a label as printed: itself where it is one word of plain ASCII, quoted where it is anything else. */
const shown = (text: string) => (/^[\x21-\x7e]+$/.test(text) ? text : quoted(text));
const NOT_A_BRIDGE = new Set(["all", "default", "lo", ".", ".."]);
/**
 * A bridge's name as this takes one into a path and a command inside the machine: letters, digits, `_`, `.` and
 * `-`, fifteen at most, and none of the names /proc/sys/net/ipv4/conf keeps for itself or a path does.
 */
const isBridge = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_.-]{1,15}$/.test(s) && !NOT_A_BRIDGE.has(s);
type Net = { name: string; bridge: string; internal: boolean; project: string | null };

/**
 * `podman network ls --format json`, its bridge networks. Anything this cannot place throws, with why: a file is
 * stale only where no network holds its bridge, so a network left out would have its file removed.
 */
function parseNetworks(json: string): { nets: Net[]; projects: string[] } {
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
    if (!isBridge(n.network_interface)) throw new Error(`network ${shown(n.name)} has a bridge whose name this cannot take (${quoted(n.network_interface)})`);
    nets.push({ name: n.name, bridge: n.network_interface, internal: n.internal, project: typeof project === "string" ? project : null });
  }
  return { nets, projects: [...projects].sort() };
}

/**
 * What is read inside the machine, in one go: who reads, the networks, every netavark file by its bridge with
 * whether it turns IPv4 forwarding off as netavark writes that, and every interface's forwarding.
 */
const READ_SCRIPT = `printf 'uid\\t%s\\n' "$(id -u)"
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
type Machine = { uid: string; networks: string | null; files: Map<string, "0" | "other">; odd: string[]; forwarding: Map<string, string> };

/**
 * READ_SCRIPT's output, or null where it is not that, line for line: the uid first, one block of networks, then
 * file and forwarding lines alone, one interface's at the least, and its last line. A read cut short, or one with
 * anything else in it, is no read. `odd` are netavark files whose names are no bridge's.
 */
function parseMachine(out: string): Machine | null {
  const lines = out.replace(/\r/g, "").split("\n");
  while (lines.length && lines.at(-1) === "") lines.pop();
  const uid = /^uid\t(\d+)$/.exec(lines[0] ?? "")?.[1];
  if (uid === undefined || lines[1] !== "networks-begin" || lines.at(-1) !== "read-whole") return null;
  // Every line after the networks' end but the last is a file's or an interface's, or this is no read: so a
  // second end or a second last line is none. With no end at all that is every line from the uid's, which is neither.
  const to = lines.indexOf("networks-end");
  const block = lines.slice(2, to);
  const m: Machine = { uid, networks: block.includes("networks-failed") ? null : block.join("\n"), files: new Map(), odd: [], forwarding: new Map() };
  let interfaces = 0;
  for (const line of lines.slice(to + 1, -1)) {
    // A name may hold a tab, which only root could have put there: the value is the last field, the name the rest.
    const parts = line.split("\t"), kind = parts[0], name = parts.slice(1, -1).join("\t"), value = parts.at(-1) ?? "";
    if (parts.length < 3 || (kind !== "file" && kind !== "forwarding")) return null;
    if (kind === "file") { if (isBridge(name)) m.files.set(name, value === "0" ? "0" : "other"); else m.odd.push(name); }
    // An interface that went away as it was read gives no value: it counts as read, and is not up.
    else { interfaces++; if (isBridge(name) && value !== "") m.forwarding.set(name, value); }
  }
  // Every machine has its loopback: a read with no interface in it read no forwarding at all, and every bridge
  // would pass for one that is not up.
  return interfaces ? m : null;
}

type Verdict = { net: Net; state: "forwards" | "does not forward" | "not up, and would not forward" | "not up"; note: string };
/** Each outward network's state, and the no-forwarding files on names no network holds. */
function assess(nets: Net[], m: Machine, project?: string): { verdicts: Verdict[]; staleNoForwarding: string[] } {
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

type Plan = { stale: string[]; unfile: string[]; forward: string[] };
/**
 * What clean does: `stale`, the files of bridges no network holds; `unfile`, the no-forwarding files on bridges
 * outward networks alone name; `forward`, those of such bridges that are up and whose forwarding is set back to 1.
 * A bridge an internal network names is in none of them.
 */
function plan(nets: Net[], m: Machine): Plan {
  const held = new Set(nets.map((n) => n.bridge));
  // A bridge is one network's as a rule; one that an internal network names too is left alone.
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
function writeScript(p: Plan): string {
  const lines: string[] = [];
  for (const b of [...p.stale, ...p.unfile]) lines.push(`rm -f /run/sysctl.d/10-netavark-${b}.conf`);
  for (const b of p.forward) lines.push(`echo 1 > /proc/sys/net/ipv4/conf/${b}/forwarding`);
  lines.push("exit 0");
  return `${lines.join("\n")}\n`;
}

/** How long a call to podman may take, by its arguments. The self-check shortens it for the calls its rows wait out. */
let limitOf = (_args: string[]): number => 120_000;
/**
 * `ended` is how a call ended other than by its own exit: killed at the limit, or by a signal. `code` is then 1
 * whatever status it left, never the 0 of a call that passed.
 */
type Ran = { code: number; ended: string; out: string; err: string; missing: boolean };
function run(podman: string, args: string[], stdin?: string, atMost?: number): Ran {
  try {
    const limit = atMost ?? limitOf(args);
    // The environment as it is now: Bun hands a child the one this process started with unless told.
    const p = Bun.spawnSync([podman, ...args], { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe", env: process.env, timeout: limit, killSignal: "SIGKILL" });
    const ended = p.exitedDueToTimeout ? `no answer in ${limit / 1000} s` : p.exitCode === null ? `killed by ${p.signalCode ?? "a signal"}` : "";
    return { code: ended ? 1 : (p.exitCode as number), ended, out: p.stdout.toString(), err: p.stderr.toString(), missing: false };
  } catch (e) {
    return { code: 127, ended: "", out: "", err: (e as Error).message, missing: (e as { code?: string }).code === "ENOENT" };
  }
}
/** The last line of a call's stderr, where the cause stands after any warning. */
const lastLine = (r: Ran) => plain(r.err.trim().split("\n").at(-1) ?? "");
/** What a failed call said, in one line. */
const why = (r: Ran) => r.ended || `exit ${r.code}${lastLine(r) ? `: ${lastLine(r)}` : ""}`;

class Stop extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

const DEFAULT_MACHINE = "podman-machine-default";
const LIST_FORMAT = "{{.Name}}\t{{.Running}}\t{{.Starting}}";
const ELSEWHERE = "a rootful Linux host can have this fault in its own /run/sysctl.d, which this does not read";
type Read = { nets: Net[]; projects: string[]; machine: Machine };
/**
 * The networks and the machine's files, or a Stop: 0 where there is nothing for this to read, 2 where podman or the
 * machine fails or says what this cannot place. `explicit` is a --podman PATH; `name` a --machine NAME.
 */
function read(podman: string, explicit: boolean, name: string | undefined): Read {
  const list = run(podman, ["machine", "list", "--format", LIST_FORMAT]);
  if (list.missing && explicit) throw new Stop(2, `--podman ${podman}: there is no such program`);
  if (list.missing) throw new Stop(0, `${podman} is not installed here: no podman machine, nothing to read`);
  if (list.code !== 0 && /cannot run command "[^"]*" as root/.test(list.err)) throw new Stop(0, `podman is run as root here, which has no machine: nothing to read (${ELSEWHERE})`);
  if (list.code !== 0) throw new Stop(2, `${podman} machine list failed (${why(list)})`);
  // Each line is a name and two words of true or false, or the list is not one this can place. A name podman
  // marks as its connection's default ends in a star. A machine whose start was cut short stays "starting" in its
  // own record and reads as not running, though it may be up and `machine ssh` would enter it: one that is
  // starting is read too, and where it is not up yet that read fails, exit 2.
  const machines = list.out.replace(/\r/g, "").split("\n").filter(Boolean).map((l) => {
    const m = /^([^\t]+?)\*?\t(true|false)\t(true|false)$/.exec(l);
    if (!m) throw new Stop(2, `${podman} machine list gave a line this cannot place (${quoted(l)})`);
    return { name: m[1], live: m[2] === "true" || m[3] === "true" };
  });
  const target = name ?? DEFAULT_MACHINE, live = machines.filter((m) => m.live).map((m) => m.name);
  // `machine ssh` takes a word that is no machine's name for the command to run, in the default machine: a name
  // is held to the list before it is handed over.
  if (name !== undefined && !machines.some((m) => m.name === name)) throw new Stop(2, `--machine ${shown(name)}: no podman machine has that name (${machines.map((m) => shown(m.name)).join(", ") || "there is none"})`);
  if (!live.includes(target)) {
    if (name === undefined && live.length) throw new Stop(2, `the default machine, ${DEFAULT_MACHINE}, is not running; running here: ${live.map(shown).join(", ")}. Name the one to read with --machine`);
    throw new Stop(0, `${name === undefined ? "no podman machine is running here" : `podman machine ${shown(name)} is not running`}: nothing to read (${ELSEWHERE})`);
  }
  const ssh = run(podman, ["machine", "ssh", ...(name ? [name] : []), "--", "sh", "-s"], READ_SCRIPT);
  // A read is one whose call passed and whose lines are whole: a call that failed is no read whatever it printed,
  // and one cut short lacks its last line whatever its status.
  const machine = ssh.code === 0 ? parseMachine(ssh.out) : null;
  if (!machine) throw new Stop(2, `the machine could not be read (${podman} machine ssh ${ssh.code === 0 ? "gave what is no whole read" : why(ssh)})`);
  if (machine.uid !== "0") {
    // netavark writes these files for root's engine alone. A login that is not root reads its own engine's
    // networks, so files that are there all the same are another engine's, which this cannot place.
    if (machine.files.size + machine.odd.length === 0) throw new Stop(0, "the machine's login is not root (a rootless machine) and it holds no netavark file: nothing to read");
    throw new Stop(2, "the machine's login is not root (a rootless machine), and it holds netavark files all the same: root's engine has been used on it, whose networks this login does not list. `podman machine set --rootful` makes root the login" + (name === undefined ? "" : "; and podman before 5.5 logs in to a named machine as its ordinary user whatever the machine: there the default machine is read rightly with --machine left out, and no other is"));
  }
  // The status here would be ssh's, which is 0: the reason is the last line the call's stderr holds, the inner podman's.
  if (machine.networks === null) throw new Stop(2, `podman inside the machine could not list its networks (${lastLine(ssh) || "it gave no reason"})`);
  try { return { ...parseNetworks(machine.networks), machine }; } catch (e) { throw new Stop(2, `${(e as Error).message}: this reads nothing it cannot place`); }
}

// The verb alone: a whole command line would be wrong from another directory, or without this run's options.
const CLEAN = "clean";
const line = (v: Verdict) => `${shown(v.net.name)}: bridge ${v.net.bridge}, ${v.state}${v.note}`;
const inside = (lines: string[]) => `${lines.join("\n")}\nexit 0\n`;
const ZERO = (b: string) => `echo 0 > /proc/sys/net/ipv4/conf/${b}/forwarding`;
/** check and clean, printing through `say`; the exit status. */
function main(opts: Opts, say: (line: string) => void): number {
  const explicit = typeof opts["--podman"] === "string";
  const podman = explicit ? (opts["--podman"] as string) : "podman";
  const name = typeof opts["--machine"] === "string" ? opts["--machine"] : undefined;
  const project = opts.verb === "check" && typeof opts["--project"] === "string" ? opts["--project"] : undefined;
  const dry = opts["--dry-run"] === true;
  const asRoot = (script: string) => run(podman, ["machine", "ssh", ...(name ? [name] : []), "--", "sudo", "-n", "sh", "-s"], script);
  let wrote = false, setTo1: string[] = [];
  try {
    let { nets, projects, machine } = read(podman, explicit, name);
    for (const f of machine.odd) say(`a netavark file whose name is no bridge's is left where it is (${quoted(f)})`);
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
        setTo1 = p.forward;
        const w = asRoot(writeScript(p));
        let failed = w.code !== 0, open: string[] = [];
        // A call that ended with no status of its own may have handed its script over all the same.
        if (failed) say(`the write's call failed (${podman} machine ssh ${why(w)})${w.ended ? "; what it was sent may be carried out inside the machine yet" : ""}`);
        else if (w.err.trim()) say(`inside the machine: ${w.err.trim().split("\n").slice(0, 3).map(plain).join(" | ")}`);
        ({ nets, projects, machine } = read(podman, explicit, name));
        // A network made between the read and the write was judged by the read. Where an internal one now names
        // a bridge whose forwarding was set to 1, it is set back: 0 is what keeps that network in.
        const tookIt = new Map(nets.filter((n) => n.internal).map((n) => [n.bridge, shown(n.name)]));
        const flipped = p.forward.filter((b) => tookIt.has(b) && machine.forwarding.get(b) === "1");
        // A file removed from a name an internal network has taken meanwhile is not told or put back. What turns
        // forwarding off on its bridge is netavark's own write, and the file is applied only as a bridge of that
        // name is made, when netavark writes it again. The read cannot tell such a file from a leaked one either.
        if (flipped.length) {
          amiss = true;
          for (const b of flipped) say(`internal network ${tookIt.get(b)} took ${b} between the read and the write, and forwarding was set to 1 on it: setting it back to 0`);
          const back = asRoot(inside(flipped.map(ZERO)));
          if (back.code !== 0) { failed = true; say(`the set-back's call failed (${podman} machine ssh ${why(back)})`); }
          ({ nets, projects, machine } = read(podman, explicit, name));
          // Still open: an internal network names it yet and it reads 1.
          open = flipped.filter((b) => nets.some((n) => n.internal && n.bridge === b) && machine.forwarding.get(b) === "1");
          if (open.length) say(`NOT set back: ${open.join(", ")}, which an internal network names and which reads 1 still. As root inside the machine: ${open.map(ZERO).join("; ")}`);
        }
        // What was meant and is still to do: the same plan, read again.
        // A file is still to go under either head: a name no network held may be an outward network's by now.
        const left = plan(nets, machine), leftFiles = new Set([...left.stale, ...left.unfile]);
        const still = [
          ...p.stale.filter((b) => leftFiles.has(b)).map((b) => `the file of ${b}`),
          ...p.unfile.filter((b) => leftFiles.has(b)).map((b) => `the no-forwarding file of ${b}`),
          ...p.forward.filter((b) => left.forward.includes(b)).map((b) => `forwarding on ${b}`),
        ];
        if (still.length) { amiss = true; say(`not done: ${still.join(", ")}`); }
        if (failed) { if (!still.length && !open.length) say("nothing it meant to do is left undone, all the same"); return 2; }
      }
    }
    if (project !== undefined && !projects.includes(project)) {
      say(`no network carries compose project ${shown(project)}: is the name right? (${projects.map(shown).join(", ") || "none has a project"})`);
      // A launcher names the stack it has just brought up. Where the machine holds none of it the stack is on
      // another engine; or, at the check after the clean, its networks have gone since the check before.
      if (opts.launcher) { say(opts.mended ? "the stack's networks have gone since the check before the clean, so this check was not made" : "the stack just brought up is not on this machine, so the check was not made"); return 2; }
      return 1;
    }
    const { verdicts, staleNoForwarding } = assess(nets, machine, project);
    const bad = verdicts.filter(failing);
    // check lists every outward network; clean those still failing, but for a dry run, whose plan has named each
    // it would mend already: there only the ones in no plan (a bridge an internal network names too).
    if (opts.verb === "check") for (const v of verdicts) say(line(v));
    else for (const v of bad) if (!dry || v.note) say(line(v));
    const scope = project === undefined ? "" : ` of project ${shown(project)}`;
    if (opts.verb === "check" && verdicts.length === 0) say(`no outward network${scope} to check`);
    // After a write such a file is one that would not go, or one another stack's `down` has left since the read.
    // Either way an `up` now would take the name: exit 1, which a launcher answers by running this again.
    if (staleNoForwarding.length && wrote) amiss = true;
    if (staleNoForwarding.length) say(`${staleNoForwarding.length} bridge name(s) no network holds carry a no-forwarding file (${staleNoForwarding.slice(0, 8).join(", ")}${staleNoForwarding.length > 8 ? ", …" : ""}): the next outward network to take one comes up without forwarding.${opts.verb === "check" ? ` \`${CLEAN}\` removes them.` : wrote ? " Run clean again." : ""}`);
    if (bad.length) {
      const down = bad.filter((v) => v.state === "does not forward").length, doomed = bad.length - down;
      const still = opts.verb === "clean" && !dry ? "still " : "";
      if (down) say(`${down} outward network(s)${scope} ${still}without forwarding: their containers reach nothing on the host and their published ports answer nothing (netavark#1497).`);
      if (doomed) say(`${doomed} outward network(s)${scope} not up yet ${still}on a bridge name with a no-forwarding file: each would come up without forwarding.`);
      if (opts.verb === "check" && !opts.mended && bad.some((v) => !v.note)) say(`\`${CLEAN}\` removes the files and sets forwarding back on, with nothing taken down.`);
      if (wrote && bad.some((v) => !v.note)) say("Run clean again: a network that came up so since this run's read is mended by the next.");
      return opts.verb === "clean" && dry ? 0 : 1;
    }
    if (verdicts.length) say(`${verdicts.length} outward network(s)${scope}: every bridge that is up forwards`);
    return amiss ? 1 : 0;
  } catch (e) {
    // A fault of this script's own is no pass, and not the exit 1 that means "run it again".
    if (!(e instanceof Stop)) { say(`${wrote ? "after the write, " : ""}this script failed where it should not (${plain(String((e as Error)?.message ?? e))})`); return 2; }
    // Before a write a refusal has changed nothing. After one, a machine that cannot be read back is a failure
    // whatever the reason: what the write did is unknown, and no later run sets an internal network's bridge back.
    if (wrote) {
      say(`after the write the machine could not be read back: ${e.message}`);
      if (setTo1.length) say(`forwarding was to be set to 1 on ${setTo1.join(", ")}: should an internal network have taken one of them meanwhile, set it back there, as root inside the machine (${ZERO("<bridge>")}). There, \`podman network ls --format json\` gives each network's bridge and whether it is internal`);
      return 2;
    }
    if (e.code === 0) opts.unread = true;
    say(e.code === 2 && opts.verb === "clean" && !dry ? `${e.message}; nothing was written` : e.message);
    // Nothing to read is no pass for the check after a clean: the check before it read a network that failed.
    return e.code === 0 && opts.mended ? 2 : e.code;
  }
}

/** The mark on the container's one word: no other line of its run, the engine's own among them, is taken for it. */
const MARK = "ob1-probe:";
/** How long the probe's container gives its lookup, and then its connection: each this long. */
const REACH_WAIT_MS = 5000;
/**
 * The route check of what the container runs, apart so that the self-check can run it on tables of its own. `le`
 * reads a field of /proc/net/route, which the kernel prints in the machine's own byte order: little-endian on
 * every machine bun runs on. `routed` says whether the table has a route to an IPv4 address: true, false, or null
 * where the table could not be read. Of the lines that hold the address the longest decides, as it does for the
 * kernel, and one the kernel refuses by (unreachable, prohibit: flag 0200) is no route. The loopback addresses are
 * the container's own and stand in no table. It is the main table alone: rules and other tables are not read.
 */
const ROUTE_JS = [
  'const le = (h) => { const v = parseInt(h, 16); return (v & 255) * 16777216 + ((v >>> 8) & 255) * 65536 + ((v >>> 16) & 255) * 256 + (v >>> 24); };',
  'const routed = (ip, table) => { try { const n = ip.split(".").reduce((a, b) => a * 256 + Number(b), 0); if (n >>> 24 === 127) return true; let best = null; for (const l of fs.readFileSync(table, "utf8").split("\\n").slice(1)) { const f = l.split("\\t"); if (f.length > 7 && ((n & le(f[7])) >>> 0) === le(f[1]) && (best === null || le(f[7]) > le(best[7]))) best = f; } return best !== null && !(parseInt(best[3], 16) & 512); } catch (e) { return null; } };',
].join(" ");
/**
 * What the probe's container runs: it looks HOST up, opens one TCP connection to it at PORT, and prints one word
 * for how that went. `connected` is a connection made; `timeout` is REACH_WAIT_MS with nothing, which is what a
 * network that forwards nothing gives. A connection that failed another way is `error:CODE`, the kernel's
 * own from bun 1.5 (SMD-5689: ENETUNREACH in a container with no network, EHOSTUNREACH for a host that is off).
 * bun 1.4.3 gave nearly every such failure the code of a refusal, one with no route among them, so at a refusal
 * it reads its own route table: `noroute` where the table was read and holds no route to the address, `refused`
 * otherwise. Whether that reading can go is SMD-4834's. A name that could not be looked up, or took REACH_WAIT_MS, is
 * `lookup:CODE`: no word on the network, and kept apart from the connection's own wait. A third word, where
 * given, is a file to read in place of /proc/net/route: the self-check's. The program holds no quote of the
 * single kind and no dollar sign: it travels as one single-quoted word of the script the machine runs.
 */
const REACH_JS = [
  'const net = require("node:net"), dns = require("node:dns"), fs = require("node:fs"); const [host, port, table] = process.argv.slice(1); let s = null;',
  `const end = (w) => { console.log("${MARK}" + w); if (s) s.destroy(); process.exit(0); };`,
  ROUTE_JS,
  `const slow = setTimeout(() => end("lookup:timeout"), ${REACH_WAIT_MS});`,
  `dns.lookup(host, { family: 4 }, (e, ip) => { clearTimeout(slow); if (e) return end("lookup:" + e.code); s = net.connect({ host: ip, port: Number(port) }); s.setTimeout(${REACH_WAIT_MS});`,
  's.on("connect", () => end("connected")); s.on("timeout", () => end("timeout")); s.on("error", (x) => end(x.code === "ECONNREFUSED" ? (routed(ip, table || "/proc/net/route") === false ? "noroute" : "refused") : "error:" + x.code)); });',
].join(" ");
/**
 * The engine ends a probe's container that has not ended by itself in this many seconds, and removes it: well past
 * the container's own two waits, so that one that is only slow still says its word.
 */
const RUN_LIMIT_S = 20;
/** The limit of the probe's own call: each network its container's limit and ten seconds to start and be removed in, and fifteen for the call itself. */
const callLimitMs = (nets: number) => (nets * (RUN_LIMIT_S + 10) + 15) * 1000;
/**
 * The probe as an engine's host runs it: for each network a throwaway container on that network alone, from an
 * image already there (never pulled, and without the image's own healthcheck, which is for a server and not for
 * a run of a few seconds), which opens the one connection. One that hung would otherwise stay on the stack's network,
 * which then could not be removed: so the engine's limit. `cli` is the engine's own program where the script runs:
 * `podman`, inside its machine. A line per network: its name, the run's status, the marked word where the run
 * printed one, and the last line it printed, which is the engine's reason where it did not run. Every word that
 * goes in unquoted has been held to its form.
 */
function probeScript(cli: string, nets: string[], image: string, host: string, port: string): string {
  return `${[
    "i=0",
    `for net in ${nets.join(" ")}; do`,
    "  i=$((i + 1))",
    `  out="$(${cli} run --rm --pull=never --no-healthcheck --timeout=${RUN_LIMIT_S} --name "ob1-forwarding-probe-$$-$i" --network "$net" --entrypoint bun ${image} -e '${REACH_JS}' ${host} ${port} 2>&1 </dev/null)"; rc=$?`,
    `  printf 'probe\\t%s\\t%s\\t%s\\t%s\\n' "$net" "$rc" "$(printf '%s\\n' "$out" | grep '^${MARK}' | tail -n 1)" "$(printf '%s\\n' "$out" | tail -n 1)"`,
    "done",
    "echo probe-whole",
    "exit 0",
  ].join("\n")}\n`;
}
/**
 * What the port's probe runs, on this host: a connection to 127.0.0.1 PORT, a request line, and the first byte
 * back. `answers` for any byte; `silent` for a connection taken and nothing sent back in WAIT ms, which is what a
 * published port gives where its network forwards nothing back; `refused` or `closed` where nothing listens yet.
 * Three tries, GAP ms apart: the first that answers ends it, and otherwise the last try's word stands.
 */
const PORT_JS = [
  'const net = require("node:net"); const [port, wait, gap] = process.argv.slice(1).map(Number);',
  'const once = () => new Promise((done) => { const s = net.connect({ host: "127.0.0.1", port }); s.setTimeout(wait); let got = false;',
  'const end = (w) => { s.destroy(); done(w); };',
  's.on("connect", () => s.write("GET / HTTP/1.0\\r\\n\\r\\n")); s.on("data", () => { got = true; end("answers"); });',
  's.on("timeout", () => end("silent")); s.on("error", (e) => end(e.code === "ECONNREFUSED" ? "refused" : e.code === "ECONNRESET" || e.code === "EPIPE" ? "closed" : "error:" + e.code)); s.on("close", () => { if (!got) end("closed"); }); });',
  'let w = ""; for (let i = 0; i < 3; i++) { w = await once(); if (w === "answers") break; if (i < 2) await new Promise((r) => setTimeout(r, gap)); }',
  "console.log(w);",
].join(" ");
/**
 * How long the port's probe waits for a byte, each try. Past the five seconds of each of deploy/forwarder.ts's
 * two deadlines, its lookup of the proxy and its connection to it, so that a port whose forwarder gives one of
 * them up reads as closed and not as silent; not past both in a row. And short of the ten seconds at which a
 * podman machine's own port forwarder gives a connection up, where a port whose network forwards nothing would
 * read as closed too. The self-check shortens it for the rows that wait it out.
 */
let portWaitMs = 7000;
/** The pause between two tries of the port. The self-check shortens it: no row turns on it. */
let portGapMs = 1000;
/**
 * probe: beside the read of each bridge's forwarding, what the stack itself would see. With --image and --reach, a
 * container on each outward network of the project opens a connection to HOST:PORT; with --port, this host asks
 * the published port for a byte. Each is made whatever became of the other: the port needs no machine. Exit 1
 * where a network does not reach or the port is silent, 2 where a probe could not be made and none failed, 0
 * otherwise.
 */
function probe(opts: Opts, say: (line: string) => void): number {
  const explicit = typeof opts["--podman"] === "string";
  const podman = explicit ? (opts["--podman"] as string) : "podman";
  const name = typeof opts["--machine"] === "string" ? opts["--machine"] : undefined;
  const project = opts["--project"] as string, image = opts["--image"], reach = typeof opts["--reach"] === "string" ? reachOf(opts["--reach"]) : null, port = opts["--port"];
  let fails = 0, unmade = 0;
  const not = (why: string) => { unmade++; say(`the probe could not be made: ${why}`); };
  /** One half of the probe. Where there is nothing to read that is said and is no failure; anything else that stops it is a half not made. */
  const half = (make: () => void) => {
    try { make(); } catch (e) {
      if (e instanceof Stop) { say(e.message); if (e.code !== 0) unmade++; return; }
      unmade++;
      say(`this script failed where it should not (${plain(String((e as Error)?.message ?? e))})`);
    }
  };
  if (typeof image === "string" && reach) half(() => {
    const to = `${reach.host}:${reach.port}`;
    const { nets, projects } = read(podman, explicit, name);
    const outward = nets.filter((n) => !n.internal && n.project === project);
    const odd = outward.filter((n) => !IS_NETWORK.test(n.name));
    if (!projects.includes(project)) return not(`no network on the machine carries compose project ${shown(project)}`);
    if (!outward.length) return say(`no outward network of project ${shown(project)} to probe`);
    if (odd.length) return not(`a network's name is not one a command line takes plainly (${odd.map((n) => quoted(n.name)).join(", ")})`);
    const r = run(podman, ["machine", "ssh", ...(name ? [name] : []), "--", "sh", "-s"], probeScript("podman", outward.map((n) => n.name), image, reach.host, reach.port), callLimitMs(outward.length));
    const lines = r.out.replace(/\r/g, "").split("\n").filter(Boolean);
    const rows = new Map(lines.filter((l) => l.startsWith("probe\t")).map((l) => { const [, net = "", rc = "", marked = "", last = ""] = l.split("\t"); return [net, { rc, word: marked.startsWith(MARK) ? marked.slice(MARK.length) : "", last }] as const; }));
    if (r.code !== 0 || lines.at(-1) !== "probe-whole") return not(`${podman} machine ssh ${r.code === 0 ? "gave what is no whole answer" : why(r)}`);
    for (const n of outward) {
      const row = rows.get(n.name), word = row?.rc === "0" ? row.word : "", on = shown(n.name);
      if (word === "connected") say(`${on}: a container on it reaches ${to} (connected)`);
      // No silence, which is what a network that forwards nothing gives: a refusal, or another failure that came at once.
      else if (word === "refused") say(`${on}: a container on it is refused at ${to} at once, where a network that forwards nothing gives no answer at all`);
      // A host that is off, or a reject on the way: something said so, about 3 s on for a neighbour that answers no ARP, which is no silence either. bun 1.4.3 called it a refusal (SMD-5689, review pass 1).
      else if (word === "error:EHOSTUNREACH") say(`${on}: a container on it is told ${to} can't be reached (EHOSTUNREACH), where a network that forwards nothing gives no answer at all`);
      // Of no answer, and of an interface that is down. bun 1.4.3 printed neither.
      else if (word === "timeout" || /^error:(ETIMEDOUT|ENETDOWN)$/.test(word)) { fails++; say(`${on}: a container on it does not reach ${to} (${word === "timeout" ? `no answer in ${REACH_WAIT_MS / 1000} s` : word.slice(6)})`); }
      // No route in the container is no fault of forwarding, and a sound network may have none: one made with no default route, or with IPv6 alone.
      else if (word === "noroute" || word === "error:ENETUNREACH") not(`${on}: the container has no route to ${to}, so this network was not probed (one with no default route of its own reaches the host by another)`);
      else if (word.startsWith("lookup:")) not(`${on}: the container could not look ${reach.host} up (${plain(word.slice(7))})${word === "lookup:timeout" ? "; where the lookup itself must cross this network, a network that forwards nothing gives that too" : ""}`);
      else if (!row) not(`${on}: the machine gave no line for it`);
      else if (row.rc === "0") not(`${on}: the container said ${quoted(word || row.last)}`);
      else if (/^12[5-7]$/.test(row.rc)) not(`${on}: the container did not run (exit ${row.rc}: ${plain(row.last)})`);
      else not(`${on}: the container's run failed (exit ${plain(row.rc)}${row.last ? `: ${plain(row.last)}` : ""})${row.rc === "255" ? `; 255 is also what the engine leaves one it ended at ${RUN_LIMIT_S} s` : ""}`);
    }
  });
  if (typeof port === "string") half(() => {
    // From the root directory, where no project's bunfig.toml is: a line a preload printed would stand before its word.
    const p = Bun.spawnSync([process.execPath, "--no-env-file", "-e", PORT_JS, port, String(portWaitMs), String(portGapMs)], { cwd: "/", stdin: "ignore", stdout: "pipe", stderr: "pipe", env: {}, timeout: portWaitMs * 4 + 10_000, killSignal: "SIGKILL" });
    const word = p.stdout.toString().trim();
    if (word === "answers") say(`port ${port} on this host answers`);
    else if (word === "silent") { fails++; say(`port ${port} on this host takes a connection and sends nothing back: what a published port gives where its network forwards nothing, and what a server that stalls gives too`); }
    else if (word === "refused" || word === "closed") not(`port ${port} on this host ${word === "refused" ? "refuses a connection" : "closes a connection unanswered"}: nothing behind it listens yet`);
    else not(`port ${port} on this host could not be asked (${plain(word || p.stderr.toString().trim().split("\n").at(-1) || `exit ${p.exitCode}`)})`);
  });
  return fails ? 1 : unmade ? 2 : 0;
}

const TRIES = 3;
/** after-up's status where its second check does not pass. Not 1: bun exits 1 for a script it could not run. */
const STILL = 3;
/**
 * before-up and after-up: clean and check as a launcher runs them around its `up`. A file another stack leaks
 * while clean runs is exit 1, and the next run removes it: so before-up runs clean up to three times. A network of
 * the stack just brought up that forwards nothing is mended by a clean with nothing taken down: so after-up makes
 * one, and checks again. That check does not send the operator, for a network that fails, to the clean just run.
 */
function around(opts: Opts, say: (line: string) => void): number {
  const one = (verb: string, more: Opts = {}) => main({ verb, "--podman": opts["--podman"], "--machine": opts["--machine"], ...more }, say);
  if (opts.verb === "before-up") {
    for (let run = 1; ; run++) {
      const code = one("clean");
      if (code !== 1) return code;
      if (run === TRIES) break;
      say(`clean again: run ${run + 1} of ${TRIES}`);
    }
    say(`not settled after ${TRIES} runs of clean: stacks are coming and going, or a line above names what no run mends. after-up is what holds a network to forwarding.`);
    return 1;
  }
  const check = { "--project": opts["--project"], launcher: true as const };
  const kept = typeof opts.unprobed === "string", wanted = kept || opts["--image"] !== undefined || opts["--port"] !== undefined;
  // Once a check has read the stack's networks forwarding, the probe where one was asked for: a network or a port
  // that fails it is the stop too, and a probe that could not be made is said and is none, the check having passed.
  const probed = (): number => {
    if (!wanted) return 0;
    if (kept) say(`the probe could not be made: ${opts.unprobed}`);
    const code = kept ? 2 : probe(opts, say);
    if (code === 2) say("the probe beside the check was not made, or not all of it: no stop");
    return code === 1 ? STILL : 0;
  };
  const asked: Opts = { verb: "check", "--podman": opts["--podman"], "--machine": opts["--machine"], ...check };
  const first = main(asked, say);
  // Where the check had nothing to read there is no stack on a machine to probe, and the port's silence means
  // what it does only behind a machine's forwarding: no probe, and nothing to read stays exit 0.
  if (first === 0 && asked.unread) { if (wanted) say("nothing to read, so no probe was made"); return 0; }
  if (first === 0) return probed();
  if (first !== 1) return first;
  say("mending: clean, then the check again");
  // Once a check has failed, only a check that reads the stack's networks forwarding clears it. The clean's own
  // status decides nothing: one whose write landed before its call failed has mended, and one that exited 0 was
  // no check of this stack. A check after it that could not be made leaves the network not known to forward.
  one("clean");
  const second = one("check", { ...check, mended: true });
  if (second === 2) say("the check after the clean could not be made, and the check before it stands");
  return second === 0 ? probed() : STILL;
}
/** A verb, run: the exit status. */
const act = (opts: Opts, say: (line: string) => void) => (opts.verb === "before-up" || opts.verb === "after-up" ? around(opts, say) : opts.verb === "probe" ? probe(opts, say) : main(opts, say));

/**
 * A stub podman whose machine is a directory. `machine ssh` runs the script it is handed with /run/sysctl.d and
 * /proc/sys under that directory, and with `id` and `podman` answering as the machine's would: the networks are
 * read inside the machine, as the tool reads them, and whatever a script makes by a bare name lands in that
 * directory, not the caller's. A file named on-write-1 is run once, before the first write of a run: what another
 * session does between the tool's read and its write; on-write-2 before the second. sudo-fails and write-then-255
 * fail every write, and with -N after the name the Nth alone. after-write-1 is run when the first write's script
 * has run: what the machine does to a value just set. reads-left holds how many reads pass before the rest fail as
 * ssh-fails does. after-read-1 is run once, when a read has been made: what happens to the machine after a check.
 * A script that runs a container is the probe's: each run is logged as `probe-run NET IMAGE HOST PORT` and answers
 * the marked word `connected`, or the lines the file reach-NET holds; reach-fails-NET has the run itself fail with
 * that file's words, and reach-ended-NET has it end with no word and the status that file holds, or podman's for
 * a container the engine ended at its limit. Each run reads its standard input to the end, as an engine may.
 * probe-fails fails the probe's call as ssh-fails does, probe-cut ends it after one line (a network's, with the
 * marked word), probe-then-255 has it fail once its whole answer is out, probe-through is a script
 * of sh the call's answer is passed through, and probe-slow holds the seconds the call takes before it runs anything.
 */
const STUB = `#!/bin/sh
S="$STUB_DIR"
echo "$*" >> "$S/calls"
unexpected() { echo "stub podman: unexpected call: $*" >&2; exit 97; }
case "$1 $2" in
  "machine list")
    [ "$*" = "machine list --format {{.Name}}	{{.Running}}	{{.Starting}}" ] || unexpected "$@"
    [ ! -e "$S/list-hangs" ] || exec sleep 5
    [ ! -e "$S/list-deaf" ] || { trap '' TERM; sleep 1; touch "$S/outlived"; exit 0; }
    [ ! -e "$S/list-lingers" ] || { cat "$S/machine"; sleep 1 & exit 0; }
    [ ! -e "$S/list-killed" ] || kill -9 $$
    [ ! -e "$S/list-fails" ] || { cat "$S/machine"; cat "$S/list-fails" >&2; exit 125; }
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
    after=0; n=""; probing=""
    case "$script" in *"rm -f"*|*"> /proc"*)
      # A write needs root in the machine: one sent without sudo fails as it would for an ordinary user there.
      [ "$root" = yes ] || { echo "sh: permission denied" >&2; exit 1; }
      n=$(cat "$S/writes"); n=$((n + 1)); echo "$n" > "$S/writes"
      if [ -e "$S/on-write-$n" ]; then mv "$S/on-write-$n" "$S/on-write.ran"; sh "$S/on-write.ran"; fi
      [ ! -e "$S/write-killed" ] || kill -9 $$
      [ ! -e "$S/write-hangs" ] || exec sleep 5
      [ ! -e "$S/sudo-fails" ] && [ ! -e "$S/sudo-fails-$n" ] || { echo "sudo: a password is required" >&2; exit 1; }
      [ ! -e "$S/write-then-255" ] && [ ! -e "$S/write-then-255-$n" ] || after=255 ;;
      *" run --rm "*)
        probing=yes
        [ ! -e "$S/probe-fails" ] || { echo "ssh: connect to host localhost port 49152: Connection refused" >&2; exit 255; }
        [ ! -e "$S/probe-cut" ] || { echo "probe	p_edge	0	ob1-probe:connected	ob1-probe:connected"; exit 0; }
        [ ! -e "$S/probe-slow" ] || sleep "$(cat "$S/probe-slow")"
        [ ! -e "$S/probe-then-255" ] || after=255 ;;
      *)
        if [ -e "$S/reads-left" ]; then
          left=$(cat "$S/reads-left")
          [ "$left" != 0 ] || { echo "ssh: connect to host localhost port 49152: Connection refused" >&2; exit 255; }
          echo $((left - 1)) > "$S/reads-left"
        fi
        [ ! -e "$S/read-then-255" ] || after=255 ;;
    esac
    {
      printf 'id() { cat "%s/uid"; }\\n' "$S"
      cat <<'INNER'
stub_run() {
  cat > /dev/null
  [ "$1 $2 $3 $4 $5 $6 $8 \${10} \${11} \${13}" = "run --rm --pull=never --no-healthcheck --timeout=20 --name --network --entrypoint bun -e" ] && [ $# -eq 16 ] || { echo "stub: unexpected podman $* inside the machine" >&2; return 97; }
  echo "probe-run $9 \${12} \${15} \${16}" >> "$STUB_DIR/calls"
  [ ! -e "$STUB_DIR/reach-fails-$9" ] || { cat "$STUB_DIR/reach-fails-$9" >&2; return 125; }
  [ ! -e "$STUB_DIR/reach-ended-$9" ] || { rc="$(cat "$STUB_DIR/reach-ended-$9")"; return "\${rc:-255}"; }
  if [ -e "$STUB_DIR/reach-$9" ]; then cat "$STUB_DIR/reach-$9"; else echo ob1-probe:connected; fi
}
INNER
      printf 'podman() { if [ "$1" = run ]; then stub_run "$@"; return $?; fi; [ "$*" = "network ls --format json" ] || { echo "stub: unexpected podman $* inside the machine" >&2; return 97; }; [ ! -e "%s/networks-fail" ] || { echo "Error: cannot open the network store" >&2; return 125; }; cat "%s/networks.json"; }\\n' "$S" "$S"
      printf '%s\\n' "$script" | sed "s#/run/sysctl.d#$S/root/run/sysctl.d#g; s#/proc/sys#$S/root/proc/sys#g"
    } | (cd "$S/root" && sh) | { if [ -n "$probing" ] && [ -e "$S/probe-through" ]; then sh "$S/probe-through"; else cat; fi; }
    [ -z "$n" ] || [ ! -e "$S/after-write-$n" ] || sh "$S/after-write-$n"
    if [ -z "$n" ] && [ -z "$probing" ] && [ -e "$S/after-read-1" ]; then mv "$S/after-read-1" "$S/after-read.ran"; sh "$S/after-read.ran"; fi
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
  const pathWas = process.env.PATH, limitWas = limitOf;
  let dir = "";
  try {
    // The stub puts this path where the machine's own paths stand in a script, and those hold only plain
    // characters and neither of the two paths it rewrites: where the temporary directory's name is not so, /tmp.
    // An absolute path, whatever TMPDIR is: the stub runs the machine's scripts from inside this directory.
    const base = resolve(tmpdir());
    dir = mkdtempSync(join(/^[A-Za-z0-9_.\/-]+$/.test(base) && !/\/(proc\/sys|run\/sysctl\.d)/.test(base) ? base : "/tmp", "podman-forwarding-"));
    const podman = join(dir, "podman");
    writeFileSync(podman, STUB, { mode: 0o755 });
    chmodSync(podman, 0o755);
    process.env.STUB_DIR = dir;
    // A trap first on PATH for the whole self-check. Its runs name the stub, or a path that is no program's, or
    // leave PATH with nothing on it; one that named none would reach whatever podman this host has, and its
    // machine. The trap fails that call, and the last row looks for it.
    mkdirSync(join(dir, "path"));
    writeFileSync(join(dir, "path", "podman"), `#!/bin/sh\necho "$*" >> "${join(dir, "trapped")}"\necho "the self-check's trap: a call that named no podman" >&2\nexit 97\n`, { mode: 0o755 });
    chmodSync(join(dir, "path", "podman"), 0o755);
    const pathHere = `${join(dir, "path")}:${pathWas}`;
    process.env.PATH = pathHere;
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
      writeFileSync(join(dir, "machine"), "podman-machine-default\ttrue\tfalse\n");
      writeFileSync(join(dir, "machine-name"), "\n");
      writeFileSync(join(dir, "uid"), "0\n");
      for (const f of readdirSync(dir)) if (f.startsWith("reach-")) rmSync(join(dir, f));
      for (const f of ["probe-fails", "probe-cut", "probe-then-255", "probe-through", "probe-slow", "ssh-fails", "sudo-fails", "sudo-fails-2", "sudo-fails-3", "reads-left", "after-read-1", "after-read.ran", "list-fails", "list-killed", "list-hangs", "list-lingers", "list-deaf", "outlived", "networks-fail", "on-write-1", "on-write-2", "on-write-3", "on-write.ran", "after-write-1", "write-then-255", "write-then-255-1", "write-then-255-2", "write-killed", "write-hangs", "read-then-255"]) rmSync(join(dir, f), { force: true });
    };
    /**
     * What another session does between a run's read and its first write: the networks become `nets`, podman's own
     * before them, and the shell lines of `also` are run.
     */
    const meanwhile = (nets: unknown[], also = "") => {
      writeFileSync(join(dir, "on-write-1"), `cp "${join(dir, "then.json")}" "${join(dir, "networks.json")}"\n${also}`);
      writeFileSync(join(dir, "then.json"), JSON.stringify([own, ...nets]));
    };
    const go = (...argv: string[]) => {
      const lines: string[] = [];
      writeFileSync(join(dir, "calls"), "");
      writeFileSync(join(dir, "writes"), "0\n");
      const opts = parseArgs(argv.includes("--podman") ? argv : [...argv, "--podman", podman]);
      const code = opts.error ? (lines.push(opts.error), 2) : act(opts, (l) => lines.push(l));
      // The script turns a fault of its own into exit 2 and a line. Here that is a row that threw, or a row that
      // asks only for exit 2 would pass on one.
      if (lines.some((l) => l.includes("this script failed where it should not"))) throw new Error(lines.join(" | "));
      return { code, out: lines.join("\n"), calls: readFileSync(join(dir, "calls"), "utf8").split("\n").filter(Boolean) };
    };
    const filesNow = () => readdirSync(sysctl).filter((f) => f.startsWith("10-netavark-")).map((f) => f.slice(12, -5)).sort(byNumber).join(" ");
    const fwd = (b: string) => readFileSync(join(conf, b, "forwarding"), "utf8").trim();
    const READ = "machine ssh -- sh -s", WRITE = "machine ssh -- sudo -n sh -s", LIST = "machine list --format {{.Name}}\t{{.Running}}\t{{.Starting}}";
    // a: a sound stack. b: the fault (an outward network on a name with a leaked file). c: an outward network not
    // up yet on such a name. d: an outward bridge that reads 0 with no file. hand-made: a sound outward network of
    // no project. podman7 and podman8: files of names no network holds, one of each kind. j_mac and j_ipv: networks
    // that are no bridge, their interface one of the bridges.
    const NETS = [net("a_egress", "podman3", false), net("a_data", "podman4", true), net("b_egress", "podman5", false), net("c_edge", "podman6", false), net("d_egress", "podman9", false), net("hand-made", "podman10", false, null), { name: "j_mac", driver: "macvlan", network_interface: "podman9", internal: false, labels: { "com.docker.compose.project": "j" } }, { name: "j_ipv", driver: "ipvlan", network_interface: "podman9", internal: false }];
    const FILES = { podman3: OUTWARD_FILE("podman3"), podman4: NO_FORWARDING("podman4"), podman5: NO_FORWARDING("podman5"), podman6: NO_FORWARDING("podman6"), podman7: NO_FORWARDING("podman7"), podman8: OUTWARD_FILE("podman8") };
    const UP = { podman3: "1", podman4: "0", podman5: "0", podman9: "0", podman10: "1" };
    const ALL = "podman3 podman4 podman5 podman6 podman7 podman8";
    const STALE = "1 bridge name(s) no network holds carry a no-forwarding file (podman7)";

    console.log("[check]");
    machine(NETS, FILES, UP);
    let r = go("check");
    ok(r.code === 1 && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("c_edge: bridge podman6, not up, and would not forward") && r.out.includes("d_egress: bridge podman9, does not forward"), "an outward network whose bridge reads 0, with a leaked file or without, and one not up on a name with a leaked file, are named and exit 1");
    ok(r.out.includes("a_egress: bridge podman3, forwards\n") && r.out.includes("hand-made: bridge podman10, forwards\n") && r.out.includes("podman: bridge podman0, forwards\n") && !r.out.includes("a_data") && !r.out.includes("j_mac") && !r.out.includes("j_ipv"), "a sound outward network is said to forward, a network of no project too; an internal one is not listed, since 0 is right for it, nor one that is no bridge");
    ok(r.out.includes("2 outward network(s) without forwarding: their containers reach nothing on the host") && r.out.includes("1 outward network(s) not up yet on a bridge name with a no-forwarding file: each would come up without forwarding.") && r.out.includes("`clean` removes the files and sets forwarding back on"), "it counts those that do not forward apart from those that would not, and names the cleanup");
    ok(r.out.includes(`${STALE}: the next outward network to take one comes up without forwarding. \`clean\` removes them.`), "the no-forwarding files on names no network holds are counted where networks fail, with the cleanup, and a stale file of the outward kind is not among them");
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
    ok(go("check").code === 0, "…and so does one that is not up on a name with a file of the outward kind");
    machine([net("c_edge", "podman6", false)], { podman6: NO_FORWARDING("podman6") }, {});
    r = go("check");
    ok(r.code === 1 && !r.out.includes("without forwarding:") && r.out.includes("1 outward network(s) not up yet on a bridge name with a no-forwarding file"), "a network not up on a name with a leaked file fails by itself, with no network down");
    machine([net("m_edge", "podman5", false)], { podman5: NO_FORWARDING("podman5") }, { podman5: "1" });
    r = go("check");
    ok(r.code === 0 && r.out.includes("m_edge: bridge podman5, forwards (a no-forwarding file still sits on its name, which clean removes)"), "a bridge mended by hand, its file still there, passes and is told of the file");
    r = go("clean");
    ok(r.code === 0 && filesNow() === "" && fwd("podman5") === "1" && r.out.includes("removing the no-forwarding file of podman5, the bridge of outward network m_edge"), "…which clean then removes, the forwarding left at 1");
    machine([net("n_edge", "podman5", false)], { podman5: "# net/ipv4/conf/podman5/forwarding = 0\nnet/ipv6/conf/podman5/forwarding = 0\nnet/ipv4/conf/podman5/mc_forwarding = 0\nnet/ipv4/conf/podman5/forwarding = 01\n" }, {});
    ok(go("check").code === 0, "a file is a no-forwarding file by netavark's own line alone: not by a comment, an IPv6 key, another key that ends the same, or another value");
    machine([{ ...net("u_edge", "podman5", false), options: { mode: "unmanaged" } }, net("v\tedge", "podman6", false)], { podman5: NO_FORWARDING("podman5") }, { podman5: "0", podman6: "1" });
    r = go("check");
    ok(r.code === 0 && !r.out.includes("u_edge") && r.out.includes("1 bridge name(s) no network holds carry a no-forwarding file (podman5)") && r.out.includes('"v\\tedge": bridge podman6, forwards'), "a bridge netavark does not manage is passed over and holds no name, a netavark file on it counted as leaked; a network's name that is not plain text is shown quoted");
    r = go("clean");
    ok(r.code === 0 && filesNow() === "" && fwd("podman5") === "0" && r.out.includes("removing the file of podman5, which no network holds"), "…and clean removes that file, the bridge's forwarding left as its operator has it");
    ok(shown("a" + String.fromCharCode(0x202e, 0x9b) + "b") === '"a' + "\\" + "u202e" + "\\" + 'u009bb"' && shown("plain") === "plain", "a name shown quoted has every character outside plain ASCII as its escape, a control or a mark that turns the line round among them");
    machine([net("c1_edge", "podman6", false), net("c2_edge", "podman11", false)], { podman6: NO_FORWARDING("podman6"), podman11: NO_FORWARDING("podman11"), podman7: NO_FORWARDING("podman7"), podman12: NO_FORWARDING("podman12") }, {});
    r = go("check");
    ok(r.code === 1 && r.out.includes("2 outward network(s) not up yet on a bridge name with a no-forwarding file") && r.out.includes("2 bridge name(s) no network holds carry a no-forwarding file (podman7, podman12)"), "two of each are counted as two, and both names given");
    machine([net("open-brain_egress", "podman3", false), net("open-brain-canary_egress", "podman5", false)], {}, { podman3: "1", podman5: "0" });
    r = go("check", "--project", "open-brain");
    ok(r.code === 0 && !r.out.includes("canary") && go("check", "--project", "open-brain-canary").code === 1, "a project whose name begins another's is told from it: stable passes while its canary fails for its own");
    r = go("check", "--project", "open-br");
    ok(r.code === 1 && r.out.includes("no network carries compose project open-br: is the name right? (open-brain, open-brain-canary)"), "…and a name cut short is no project's");

    console.log("[clean]");
    machine(NETS, FILES, UP);
    r = go("clean", "--dry-run");
    ok(r.code === 0 && filesNow() === ALL && fwd("podman5") === "0" && fwd("podman9") === "0" && r.calls.join("|") === `${LIST}|${READ}`, "a dry run writes nothing and asks nothing as root, and is exit 0 though networks fail");
    ok(r.out.includes("would remove the file of podman7, which no network holds") && r.out.includes("would remove the file of podman8, which no network holds") && r.out.includes("would remove the no-forwarding file of podman5, the bridge of outward network b_egress") && r.out.includes("would remove the no-forwarding file of podman6, the bridge of outward network c_edge") && r.out.includes("would set forwarding back to 1 on podman5") && r.out.includes("would set forwarding back to 1 on podman9, the bridge of outward network d_egress") && r.out.includes("a dry run: nothing was written"), "it says each thing it would do");
    ok(!r.out.includes("podman4") && !r.out.includes("podman3") && !r.out.includes("forwarding back to 1 on podman6") && !r.out.includes("b_egress: bridge"), "…and nothing for a live internal network, a sound outward one, or the forwarding of a bridge that is not up; nor does it list again what its plan has named");
    r = go("clean");
    ok(r.code === 0 && filesNow() === "podman3 podman4" && fwd("podman5") === "1" && fwd("podman9") === "1", "clean removes the files of names no network holds and the no-forwarding files on outward bridges, and sets to 1 the forwarding of each outward bridge that is up and read 0, with a file or without");
    ok(fwd("podman4") === "0" && readFileSync(join(sysctl, "10-netavark-podman4.conf"), "utf8") === NO_FORWARDING("podman4") && readFileSync(join(sysctl, "10-netavark-podman3.conf"), "utf8") === OUTWARD_FILE("podman3") && existsSync(join(sysctl, "01-coreos-printk.conf")) && fwd("podman3") === "1" && fwd("all") === "1" && fwd("lo") === "1", "a live internal network's file and its forwarding of 0 are as they were, and so are a sound outward network's file and every file that is not netavark's");
    ok(r.calls.join("|") === `${LIST}|${READ}|${WRITE}|${LIST}|${READ}` && r.out.includes("6 outward network(s): every bridge that is up forwards") && !r.out.includes("not done") && r.out.includes("removing the no-forwarding file of podman5, the bridge of outward network b_egress") && r.out.includes("setting forwarding back to 1 on podman9, the bridge of outward network d_egress") && !r.out.includes("would "), "it writes once, as root, reads again after, says each thing as it does it and that every outward bridge that is up forwards");
    r = go("clean");
    ok(r.code === 0 && r.out.includes("nothing to clean") && r.calls.join("|") === `${LIST}|${READ}`, "run again it has nothing to clean and asks nothing as root");
    ok(go("check").code === 0, "check passes after it");
    machine([], { podman7: NO_FORWARDING("podman7") }, {});
    r = go("clean", "--dry-run");
    ok(r.code === 0 && r.out.includes("would remove the file of podman7") && filesNow() === "podman7", "a dry run that names leaked files alone is exit 0 too");
    machine([net("s_data", "podman4", true)], { podman4: NO_FORWARDING("podman4"), podman7: NO_FORWARDING("podman7") }, { podman4: "1" });
    r = go("clean");
    ok(r.code === 0 && filesNow() === "podman4" && fwd("podman4") === "1" && r.calls.filter((c) => c === WRITE).length === 1 && !r.out.includes("s_data"), "an internal network's bridge that reads 1 through a run that never set it is no business of clean's: one write, and the bridge as it was");
    machine([net("w\tedge", "podman5", false)], {}, { podman5: "0" });
    r = go("clean");
    ok(r.code === 0 && r.out.includes('setting forwarding back to 1 on podman5, the bridge of outward network "w' + "\\" + 'tedge"'), "a network's name that is not plain text is quoted in what clean says it does, too");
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
    writeFileSync(join(dir, "after-write-1"), `echo 0 > "${join(conf, "podman5", "forwarding")}"\nprintf '\\033[31mx\\n' >&2\n`);
    r = go("clean");
    ok(r.code === 1 && r.out.includes("inside the machine: " + "\\" + "u001b[31mx") && r.out.includes("not done: forwarding on podman5") && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("1 outward network(s) still without forwarding") && r.out.includes("Run clean again") && fwd("podman9") === "1" && filesNow() === "podman3 podman4", "a bridge whose forwarding will not be set is exit 1: what was not done, the network by name, that it still does not forward, and the word to run it again");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write's call failed (") && r.out.includes("a password is required") && r.out.includes("not done: the file of podman7, the file of podman8, the no-forwarding file of podman5, the no-forwarding file of podman6, forwarding on podman5, forwarding on podman9") && !r.out.includes("nothing it meant to do") && filesNow() === ALL, "a write the machine refuses is exit 2, with its reason and all that was not done, files and forwarding, and is not said to have left nothing");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "write-then-255"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write's call failed (") && r.out.includes("nothing it meant to do is left undone, all the same") && filesNow() === "podman3 podman4", "a write whose call fails after doing everything is exit 2 still, and says nothing is left");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "write-killed"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write's call failed (") && r.out.includes("machine ssh killed by SIGKILL); what it was sent may be carried out inside the machine yet") && r.out.includes("not done: the file of podman7") && !r.out.includes("nothing it meant to do") && filesNow() === ALL, "a write whose call is killed is exit 2, and is said to be one that may land yet");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "write-hangs"), "");
    limitOf = (args) => (args.includes("sudo") ? 500 : limitWas(args));
    r = go("clean");
    limitOf = limitWas;
    ok(r.code === 2 && r.out.includes("machine ssh no answer in 0.5 s); what it was sent may be carried out inside the machine yet") && r.out.includes("not done: the file of podman7") && filesNow() === ALL, "a write that gets no answer in its time is killed: exit 2, and said to be one that may land yet");
    machine([], { podman7: NO_FORWARDING("podman7") }, {});
    meanwhile([net("x_edge", "podman7", false)]);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && filesNow() === "podman7" && r.out.includes("not done: the file of podman7") && !r.out.includes("nothing it meant to do"), "a file the write left is not done still where an outward network has taken its name meanwhile");
    machine([net("c_edge", "podman6", false)], { podman6: NO_FORWARDING("podman6") }, {});
    meanwhile([]);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && filesNow() === "podman6" && r.out.includes("not done: the no-forwarding file of podman6"), "…nor where the outward network whose it was has gone meanwhile");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write-1"), `echo 'net/ipv4/conf/podman20/forwarding = 0' > "${join(sysctl, "10-netavark-podman20.conf")}"\n`);
    r = go("clean");
    ok(r.code === 1 && r.out.includes("1 bridge name(s) no network holds carry a no-forwarding file (podman20): the next outward network to take one comes up without forwarding. Run clean again.") && !r.out.includes("not done") && filesNow() === "podman3 podman4 podman20", "a leaked file that another stack's down leaves after the read is exit 1, with the word to run it again: an up now would take its name");
    r = go("clean");
    ok(r.code === 0 && filesNow() === "podman3 podman4", "…and run again it removes it");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write-1"), `printf 'net/ipv4/ip_forward = 1\\n' > "${join(sysctl, "10-netavark-podman20.conf")}"\n`);
    r = go("clean");
    ok(r.code === 0 && filesNow() === "podman3 podman4 podman20" && !r.out.includes("carry a no-forwarding file"), "a file of the outward kind left since the read is no error: it turns nothing off, and the next run removes it");
    machine(NETS, FILES, UP);
    meanwhile([...NETS, net("y_edge", "podman20", false)], `echo 'net/ipv4/conf/podman20/forwarding = 0' > "${join(sysctl, "10-netavark-podman20.conf")}"\n`);
    r = go("clean");
    ok(r.code === 1 && r.out.includes("y_edge: bridge podman20, not up, and would not forward") && r.out.includes("1 outward network(s) not up yet still on a bridge name with a no-forwarding file") && r.out.includes("Run clean again: a network that came up so since this run's read is mended by the next."), "an outward network that has taken a name with a file leaked since the read is named after the write: exit 1, with the word to run it again");
    r = go("clean");
    ok(r.code === 0 && filesNow() === "podman3 podman4", "…and the next run mends it");

    console.log("[between the read and the write]");
    machine([net("p_edge", "podman5", false), net("d_edge", "podman9", false)], {}, { podman5: "0", podman9: "0" });
    meanwhile([net("q_data", "podman5", true), net("d_edge", "podman9", false)]);
    r = go("clean");
    ok(r.code === 1 && fwd("podman5") === "0" && fwd("podman9") === "1" && r.out.includes("internal network q_data took podman5 between the read and the write, and forwarding was set to 1 on it: setting it back to 0") && !r.out.includes("NOT set back") && !r.out.includes("call failed") && r.calls.join("|") === `${LIST}|${READ}|${WRITE}|${LIST}|${READ}|${WRITE}|${LIST}|${READ}`, "an internal network that takes a bridge between the read and the write has its forwarding set back to 0 by a second write, read after, and no other bridge's: said, exit 1");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("q_data", "podman5", true)]);
    writeFileSync(join(dir, "after-write-1"), `echo 0 > "${join(conf, "podman5", "forwarding")}"\n`);
    r = go("clean");
    ok(r.code === 0 && r.calls.filter((c) => c === WRITE).length === 1 && !r.out.includes("setting it back"), "…one that took the bridge where forwarding reads 0 after the write, its bridge made anew, is left as it is: no second write");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("q_data", "podman5", true)]);
    writeFileSync(join(dir, "sudo-fails-2"), "");
    r = go("clean");
    ok(r.code === 2 && fwd("podman5") === "1" && r.out.includes("the set-back's call failed (") && r.out.includes("a password is required") && r.out.includes("NOT set back: podman5, which an internal network names and which reads 1 still. As root inside the machine: echo 0 > /proc/sys/net/ipv4/conf/podman5/forwarding") && !r.out.includes("nothing it meant to do"), "a set-back the machine refuses is exit 2: the bridge is named as not set back, with the command that sets it");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("q_data", "podman5", true)]);
    writeFileSync(join(dir, "on-write-2"), `cp "${join(dir, "was.json")}" "${join(dir, "networks.json")}"\n`);
    writeFileSync(join(dir, "was.json"), JSON.stringify([own, net("p_edge", "podman5", false)]));
    writeFileSync(join(dir, "sudo-fails-2"), "");
    r = go("clean");
    ok(r.code === 2 && fwd("podman5") === "1" && r.out.includes("the set-back's call failed (") && !r.out.includes("NOT set back") && !r.out.includes("not done"), "a set-back refused where the internal network has gone again by then: the bridge that reads 1 is an outward one's and is not said to be open");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("q_data", "podman5", true)]);
    writeFileSync(join(dir, "write-then-255-2"), "");
    r = go("clean");
    ok(r.code === 2 && fwd("podman5") === "0" && r.out.includes("the set-back's call failed (") && !r.out.includes("NOT set back") && r.out.includes("nothing it meant to do is left undone, all the same"), "a set-back whose call fails after doing its work is exit 2, and the bridge is not said to be open: it was read");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("q_data", "podman5", true)]);
    writeFileSync(join(dir, "write-then-255-1"), "");
    r = go("clean");
    ok(r.code === 2 && fwd("podman5") === "0" && r.out.includes("the write's call failed (") && r.out.includes("setting it back to 0") && !r.out.includes("the set-back's call failed"), "a write whose call failed is read back and set back all the same");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("q_data", "podman5", true)]);
    writeFileSync(join(dir, "sudo-fails-2"), "");
    writeFileSync(join(dir, "on-write-2"), `printf 'podman-machine-default\\tfalse\\tfalse\\n' > "${join(dir, "machine")}"\n`);
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the set-back's call failed (") && r.out.includes("after the write the machine could not be read back") && r.out.includes("forwarding was to be set to 1 on podman5: should an internal network have taken one of them meanwhile, set it back there"), "a set-back that fails on a machine that then cannot be read is exit 2, with the failed call said and the bridge to look at");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("p_edge", "podman5", false), net("q_data", "podman5", true)]);
    r = go("clean");
    ok(r.code === 1 && fwd("podman5") === "0" && r.out.includes("setting it back to 0") && r.out.includes("p_edge: bridge podman5, does not forward (internal network q_data names this bridge too") && !r.out.includes("Run clean again"), "an internal network that comes to name the bridge beside the outward network has it set back too: 0 is right while an internal network names it, and no further run would change that");
    machine([net("p_edge", "podman5", false)], {}, { podman5: "0" });
    meanwhile([net("q_data", "podman5", true)]);
    writeFileSync(join(dir, "on-write-2"), `cp "${join(dir, "was.json")}" "${join(dir, "networks.json")}"\n`);
    writeFileSync(join(dir, "was.json"), JSON.stringify([own, net("p_edge", "podman5", false)]));
    r = go("clean");
    ok(r.code === 1 && fwd("podman5") === "0" && r.out.includes("setting it back to 0") && r.out.includes("not done: forwarding on podman5") && r.out.includes("1 outward network(s) still without forwarding"), "where the internal network has gone again by the set-back, the outward bridge is left at 0 and named as not done: exit 1");
    r = go("clean");
    ok(r.code === 0 && fwd("podman5") === "1", "…and a second run mends it");
    machine([net("c_edge", "podman6", false)], { podman6: NO_FORWARDING("podman6") }, {});
    meanwhile([net("q_data", "podman6", true)], `mkdir -p "${join(conf, "podman6")}"\necho 0 > "${join(conf, "podman6", "forwarding")}"\n`);
    r = go("clean");
    ok(r.code === 0 && filesNow() === "" && fwd("podman6") === "0" && !r.out.includes("q_data"), "an internal network that takes an outward network's bridge name between the read and the write, its bridge up by then, is told nothing of the file removed: once a bridge is made its file is a record, which netavark writes again when it next makes the bridge");
    machine([], { podman7: NO_FORWARDING("podman7") }, {});
    meanwhile([net("q_data", "podman7", true)], `mkdir -p "${join(conf, "podman7")}"\necho 0 > "${join(conf, "podman7", "forwarding")}"\n`);
    r = go("clean");
    ok(r.code === 0 && filesNow() === "" && !r.out.includes("q_data"), "…nor is one that takes a name no network held");
    machine([], { podman7: NO_FORWARDING("podman7") }, {});
    meanwhile([net("q_data", "podman7", true)], `mkdir -p "${join(conf, "podman7")}"\necho 0 > "${join(conf, "podman7", "forwarding")}"\n`);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && filesNow() === "podman7" && !r.out.includes("not done") && r.out.includes("nothing it meant to do is left undone"), "a file the write left on a name an internal network has taken is that network's now: it is not named as still to do");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write-1"), `printf 'podman-machine-default\\tfalse\\tfalse\\n' > "${join(dir, "machine")}"\n`);
    r = go("clean");
    ok(r.code === 2 && r.out.includes("after the write the machine could not be read back: no podman machine is running here") && r.out.includes("forwarding was to be set to 1 on podman5, podman9: should an internal network have taken one of them meanwhile, set it back there, as root inside the machine (echo 0 > /proc/sys/net/ipv4/conf/<bridge>/forwarding). There, `podman network ls --format json` gives each network's bridge and whether it is internal"), "a machine that stops after the write is exit 2, not the pass a stopped machine is before one, with the bridges whose forwarding was to be set: no later run sets one back");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write-1"), `printf 'podman-machine-default\\tfalse\\tfalse\\n' > "${join(dir, "machine")}"\n`);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the write's call failed") && r.out.includes("after the write the machine could not be read back") && filesNow() === ALL, "…and so is one that stops as the write fails");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "on-write-1"), `echo '[1]' > "${join(dir, "networks.json")}"\n`);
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
      ["a network that is null", [null], "a network in the list has no name or no driver"],
    ] as const) {
      machine([...nets], { podman4: NO_FORWARDING("podman4"), podman7: NO_FORWARDING("podman7") }, { podman4: "0", all: "0" });
      r = go("clean");
      ok(r.code === 2 && r.out.includes(says) && r.out.includes("this reads nothing it cannot place; nothing was written") && filesNow() === "podman4 podman7" && fwd("all") === "0" && !r.calls.includes(WRITE), `${what}: exit 2, said, and nothing written or removed`);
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
    ok(r.code === 2 && r.out.includes("podman inside the machine could not list its networks (Error: cannot open the network store); nothing was written") && filesNow() === ALL, "podman failing inside the machine is exit 2 with its reason, and nothing is written");
    machine(NETS, FILES, UP);
    writeFileSync(join(sysctl, "10-netavark-a;touch PWNED;.conf"), NO_FORWARDING("x"));
    writeFileSync(join(sysctl, "10-netavark-podman5\t0.conf"), NO_FORWARDING("podman5"));
    r = go("clean");
    ok(r.code === 0 && r.out.includes(`a netavark file whose name is no bridge's is left where it is ("a;touch PWNED;")`) && r.out.includes(`is left where it is ("podman5\\t0")`) && existsSync(join(sysctl, "10-netavark-a;touch PWNED;.conf")) && existsSync(join(sysctl, "10-netavark-podman5\t0.conf")) && !existsSync(join(dir, "root", "PWNED")) && !existsSync(join(dir, "PWNED")) && r.out.split("\n").filter((l) => l.includes("PWNED")).length === 1, "a file inside the machine whose name is a command, or holds a tab, reaches no command: it is named once and left");
    ok(!isBridge("a;id") && !isBridge("$(id)") && !isBridge("a b") && !isBridge("a/b") && !isBridge("a\tb") && !isBridge("") && !isBridge("sixteen-letters-") && !isBridge("all") && !isBridge("default") && !isBridge("lo") && !isBridge(".") && !isBridge("..") && !isBridge(7) && isBridge("podman12") && isBridge("br-1a2b3c4d5e6f") && isBridge("my_net.1"), "a bridge's name: letters, digits, _ . and -, fifteen at most, and not the names the kernel or a path keeps");
    const WHOLE = (lines: string) => `uid\t0\nnetworks-begin\n[]\nnetworks-end\n${lines}forwarding\tlo\t1\nread-whole\n`;
    ok(parseMachine(WHOLE("file\ta;id\t0\nforwarding\t$(id)\t0\nfile\tpodman5\t0\n"))?.files.size === 1 && parseMachine(WHOLE("forwarding\ta;id\t0\n"))?.forwarding.size === 0, "a line of the read naming a file or an interface that is no bridge's is dropped before any plan");
    ok(writeScript({ stale: ["podman7"], unfile: ["podman5"], forward: ["podman5"] }) === "rm -f /run/sysctl.d/10-netavark-podman7.conf\nrm -f /run/sysctl.d/10-netavark-podman5.conf\necho 1 > /proc/sys/net/ipv4/conf/podman5/forwarding\nexit 0\n", "the write is one rm for each file and one echo for each bridge, and ends 0: what it did is read afterwards");

    console.log("[the read, line for line]");
    for (const [what, text] of [
      ["without its last line", "uid\t0\nnetworks-begin\n[]\nnetworks-end\nfile\tpodman5\t0\nforwarding\tlo\t1\nforwarding\tpodman5\t1\n"],
      ["without the networks", "uid\t0\nfile\tpodman5\t0\nforwarding\tlo\t1\nread-whole\n"],
      ["without the line that begins its networks", WHOLE("").replace("networks-begin\n", "")],
      ["without the line that ends them", WHOLE("").replace("networks-end\n", "")],
      ["without the uid", "networks-begin\n[]\nnetworks-end\nforwarding\tlo\t1\nread-whole\n"],
      ["whose uid's line is not its first but one further down", "Last login: today\nnetworks-begin\nuid\t0\nnetworks-end\nforwarding\tlo\t1\nread-whole\n"],
      ["with no interface's forwarding in it, not the loopback's,", "uid\t0\nnetworks-begin\n[]\nnetworks-end\nfile\tpodman5\t0\nread-whole\n"],
      ["whose uid is empty", WHOLE("").replace("uid\t0", "uid\t")],
      ["whose uid is no number", WHOLE("").replace("uid\t0", "uid\troot")],
      ["with a line before the uid", `Last login: today\n${WHOLE("")}`],
      ["with a second block of networks before the first", `uid\t0\nnetworks-begin\n[]\nnetworks-end\n${WHOLE("").replace("uid\t0\n", "")}`],
      ["with the networks' end twice", WHOLE("networks-end\n")],
      ["with a line of no kind it knows", WHOLE("uid\t1000\n")],
      ["with a line of three fields and no kind it knows", WHOLE("bogus\tpodman5\t0\n")],
      ["with a file's line cut to two fields", WHOLE("file\tpodman5\n")],
      ["with a line after its last", `${WHOLE("")}more\n`],
      ["given twice over", WHOLE("") + WHOLE("")],
    ] as const) ok(parseMachine(text) === null, `a read ${what} is no read`);
    ok(parseMachine(WHOLE("file\tpodman5\t0\n").replace(/\n/g, "\r\n"))?.files.get("podman5") === "0" && parseMachine(WHOLE(""))?.uid === "0", "carriage returns are dropped, and a whole read is read");
    ok(parseMachine(WHOLE("forwarding\tpodman5\t\n"))?.forwarding.has("podman5") === false && parseMachine(WHOLE("forwarding\tpodman5\t0\n"))?.forwarding.get("podman5") === "0" && parseMachine("uid\t0\nnetworks-begin\n[]\nnetworks-end\nforwarding\tpodman5\t\nread-whole\n") !== null, "an interface that went away as it was read, its value empty, is not up: it is not one that does not forward, and its line still counts as an interface read");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "uid"), "\n");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the machine could not be read (") && r.out.includes("machine ssh gave what is no whole read)") && !r.out.includes("rootless") && filesNow() === ALL, "a machine that does not say who reads is exit 2, not taken for a rootless one");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "read-then-255"), "");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("the machine could not be read (") && r.out.includes("machine ssh exit 255); nothing was written") && filesNow() === ALL && !r.calls.includes(WRITE), "a read whose call fails is no read, though every line of it came: exit 2, nothing written");

    console.log("[where there is nothing to read, and where reading fails]");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\n");
    r = go("check");
    ok(r.code === 0 && r.out.includes("no podman machine is running here: nothing to read") && r.calls.join("|") === LIST, "no running podman machine: said, exit 0, and nothing else asked");
    r = go("clean");
    ok(r.code === 0 && r.calls.join("|") === LIST && filesNow() === ALL, "…for clean too, which writes nothing");
    writeFileSync(join(dir, "machine"), "");
    ok(go("check").code === 0, "…and where there is no machine at all");
    writeFileSync(join(dir, "machine"), "podman-machine-default*\ttrue\tfalse\n");
    ok(go("check").code === 1, "the star podman puts on its connection's default machine is no part of its name: the machine is read");
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\ttrue\n");
    ok(go("check").code === 1, "a machine podman calls starting is read: one whose start was cut short stays so, though it is up");
    writeFileSync(join(dir, "ssh-fails"), "");
    ok(go("check").code === 2, "…and where it is not up yet, that is exit 2, not the pass of a machine that is not running");
    rmSync(join(dir, "ssh-fails"));
    for (const [what, text] of [["a word that is neither true nor false", "podman-machine-default\tTrue\tfalse\n"], ["two fields", "podman-machine-default\ttrue\n"], ["no fields", "Currently running\n"]] as const) {
      writeFileSync(join(dir, "machine"), text);
      r = go("check");
      ok(r.code === 2 && r.out.includes("machine list gave a line this cannot place (") && r.calls.join("|") === LIST, `a machine list with a line of ${what} is exit 2: not a machine taken for a stopped one`);
    }
    writeFileSync(join(dir, "machine"), "other\tfalse\tfalse\npodman-machine-default\ttrue\tfalse\n");
    ok(go("check").code === 1, "the default machine is read where it runs, on whichever line it stands: after a stopped one…");
    writeFileSync(join(dir, "machine"), "podman-machine-default\ttrue\tfalse\nother\tfalse\tfalse\n");
    ok(go("check").code === 1, "…or before it");
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\nother\ttrue\tfalse\n");
    r = go("check");
    ok(r.code === 2 && r.out.includes("the default machine, podman-machine-default, is not running; running here: other. Name the one to read with --machine") && r.calls.join("|") === LIST, "the default machine stopped beside a running one is exit 2, with the word to name it: it is the stopped one that podman would be asked for");
    writeFileSync(join(dir, "machine-name"), "other\n");
    ok(go("check", "--machine", "other").code === 1 && go("clean", "--machine=other").code === 0 && filesNow() === "podman3 podman4", "--machine names the machine to read and to write in");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "podman-machine-default\ttrue\tfalse\nother\tfalse\tfalse\n");
    r = go("clean", "--machine", "other");
    ok(r.code === 0 && r.out.includes("podman machine other is not running: nothing to read") && r.calls.join("|") === LIST, "a named machine that is not running: said, exit 0, though another runs");
    r = go("clean", "--machine", "env");
    ok(r.code === 2 && r.out.includes("--machine env: no podman machine has that name (podman-machine-default, other)") && r.calls.join("|") === LIST && filesNow() === ALL, "a name that is no machine's is exit 2 before anything is handed to podman, which would take it for a command to run in the default machine");
    process.env.PATH = join(dir, "nowhere");
    const lines: string[] = [];
    const bare = main(parseArgs(["check"]), (l) => lines.push(l));
    process.env.PATH = pathHere;
    ok(bare === 0 && lines.join("").includes("podman is not installed here"), "no podman on PATH: said, exit 0");
    r = go("check", "--podman", join(dir, "no-such-podman"));
    ok(r.code === 2 && r.out.includes("there is no such program"), "a --podman PATH that is not there is exit 2: a mistyped path is no pass");
    writeFileSync(join(dir, "not-a-program"), "");
    r = go("check", "--podman", join(dir, "not-a-program"));
    ok(r.code === 2 && r.out.includes("machine list failed (") && !r.out.includes("not installed") && !r.out.includes("no such program"), "a podman that is there and cannot be run is exit 2, not taken for none");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "list-killed"), "");
    r = go("check");
    ok(r.code === 2 && r.out.includes("machine list failed (killed by SIGKILL)"), "a podman killed before it answers is exit 2, said so: not a list of no machines");
    rmSync(join(dir, "list-killed"));
    writeFileSync(join(dir, "list-hangs"), "");
    limitOf = () => 500;
    r = go("check");
    ok(r.code === 2 && r.out.includes("machine list failed (no answer in 0.5 s)"), "a podman that gives no answer in the time allowed is killed, and that is exit 2");
    rmSync(join(dir, "list-hangs"));
    writeFileSync(join(dir, "list-deaf"), "");
    r = go("check");
    ok(r.code === 2 && r.out.includes("machine list failed (no answer in 0.5 s)") && !existsSync(join(dir, "outlived")), "…one that ignores SIGTERM too: at the limit it is killed outright, and does nothing after");
    rmSync(join(dir, "list-deaf"));
    writeFileSync(join(dir, "list-lingers"), "");
    r = go("check");
    limitOf = limitWas;
    ok(r.code === 2 && r.out.includes("machine list failed (no answer in 0.5 s)"), "…and so is one that has exited 0 by then with its answer still held open: a call given up on is never one that passed");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "list-fails"), 'Error: cannot run command "podman machine list" as root\n');
    r = go("check");
    ok(r.code === 0 && r.out.includes("podman is run as root here, which has no machine"), "podman run as root, which has no machine: said, exit 0");
    writeFileSync(join(dir, "list-fails"), "Error: unable to connect: was podman started as rootless?\n");
    r = go("check");
    ok(r.code === 2 && r.out.includes("machine list failed (exit 125: Error: unable to connect"), "podman failing for any other reason is exit 2 with its reason, not a pass, whatever word of root it holds");
    writeFileSync(join(dir, "list-fails"), "Error: " + String.fromCharCode(27) + "[31mno\n");
    r = go("check");
    ok(r.code === 2 && r.out.includes("exit 125: Error: " + "\\" + "u001b[31mno"), "…and what it said is shown with every character outside plain ASCII as its escape");
    machine([net("a_egress", "podman3", false)], {}, { podman3: "1" });
    writeFileSync(join(dir, "uid"), "1000\n");
    r = go("clean");
    ok(r.code === 0 && r.out.includes("the machine's login is not root (a rootless machine) and it holds no netavark file: nothing to read") && !r.calls.includes(WRITE), "a rootless machine with no netavark file: said, exit 0, nothing written");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "uid"), "1000\n");
    r = go("clean");
    ok(r.code === 2 && r.out.includes("it holds netavark files all the same: root's engine has been used on it") && filesNow() === ALL && !r.calls.includes(WRITE) && !r.out.includes("--machine") && go("check").code === 2, "a rootless login on a machine that holds netavark files is exit 2: they are root's engine's, whose networks that login does not list");
    writeFileSync(join(dir, "machine-name"), "podman-machine-default\n");
    ok(go("check", "--machine", "podman-machine-default").out.includes("podman before 5.5 logs in to a named machine as its ordinary user whatever the machine: there the default machine is read rightly with --machine left out, and no other is"), "…and where the machine was named, the line says what an older podman does with a name");
    machine([net("a_egress", "podman3", false)], {}, { podman3: "1" });
    writeFileSync(join(sysctl, "10-netavark-a b.conf"), NO_FORWARDING("x"));
    writeFileSync(join(dir, "uid"), "1000\n");
    ok(go("check").code === 2, "a rootless login on a machine whose only netavark file has a name that is no bridge's is exit 2 too");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "ssh-fails"), "");
    r = go("check");
    ok(r.code === 2 && r.out.includes("the machine could not be read (") && r.out.includes("exit 255: ssh: connect to host localhost port 49152: Connection refused") && !r.out.includes("nothing was written") && !go("clean", "--dry-run").out.includes("nothing was written") && go("clean").out.includes("; nothing was written"), "a machine that cannot be reached is exit 2 with ssh's own reason, the last line it gave, not a pass; only a clean that would have written says nothing was");

    console.log("[around an up]");
    const leak = (n: number, b: string) => writeFileSync(join(dir, `on-write-${n}`), `echo 'net/ipv4/conf/${b}/forwarding = 0' > "${join(sysctl, `10-netavark-${b}.conf`)}"\n`);
    const writes = () => r.calls.filter((c) => c === WRITE).length;
    machine(NETS, FILES, UP);
    r = go("before-up");
    ok(r.code === 0 && writes() === 1 && filesNow() === "podman3 podman4" && fwd("podman5") === "1" && !r.out.includes("clean again"), "before-up is clean: where one run settles the machine, one run, exit 0");
    r = go("before-up");
    ok(r.code === 0 && writes() === 0 && r.out.includes("nothing to clean") && r.calls.join("|") === `${LIST}|${READ}`, "…and on a clean machine it reads once and writes nothing");
    machine(NETS, FILES, UP);
    leak(1, "podman20");
    r = go("before-up");
    ok(r.code === 0 && writes() === 2 && filesNow() === "podman3 podman4" && r.out.includes("clean again: run 2 of 3") && !r.out.includes("run 3 of 3"), "a file another stack leaks during its first run is removed by a second: exit 0");
    machine(NETS, FILES, UP);
    leak(1, "podman20");
    leak(2, "podman21");
    r = go("before-up");
    ok(r.code === 0 && writes() === 3 && filesNow() === "podman3 podman4" && r.out.includes("clean again: run 3 of 3") && !r.out.includes("not settled"), "its status is its last run's: a third run that settles the machine is exit 0");
    machine(NETS, FILES, UP);
    leak(1, "podman20");
    leak(2, "podman21");
    writeFileSync(join(dir, "sudo-fails-3"), "");
    r = go("before-up");
    ok(r.code === 2 && r.out.includes("clean again: run 3 of 3") && !r.out.includes("not settled"), "…and a third run that fails is exit 2");
    machine(NETS, FILES, UP);
    leak(1, "podman20");
    leak(2, "podman21");
    leak(3, "podman22");
    r = go("before-up");
    ok(r.code === 1 && writes() === 3 && filesNow() === "podman3 podman4 podman22" && r.out.includes("clean again: run 3 of 3") && !r.out.includes("run 4") && r.out.includes("not settled after 3 runs of clean") && r.out.includes("after-up is what holds a network to forwarding."), "where a file leaks during every run it stops at three, exit 1, and says the check after the up is what holds");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "ssh-fails"), "");
    r = go("before-up");
    ok(r.code === 2 && r.calls.join("|") === `${LIST}|${READ}` && !r.out.includes("clean again"), "a run that fails is not run again: exit 2 once");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\n");
    r = go("before-up");
    ok(r.code === 0 && r.calls.join("|") === LIST && r.out.includes("nothing to read"), "…and where there is nothing to read it says so once, exit 0");
    r = go("after-up", "--project", "b");
    ok(r.code === 0 && r.calls.join("|") === LIST && r.out.includes("nothing to read") && !r.out.includes("could not be made"), "…and so does after-up at its first check: no machine is no stop, and nothing follows");
    machine(NETS, FILES, UP);
    r = go("after-up", "--project", "a");
    ok(r.code === 0 && r.calls.join("|") === `${LIST}|${READ}` && filesNow() === ALL && !r.out.includes("mending"), "after-up is check for the stack just brought up: where its networks forward, one read, nothing written, exit 0");
    r = go("after-up", "--project", "b");
    ok(r.code === 0 && fwd("podman5") === "1" && r.out.includes("b_egress: bridge podman5, does not forward") && r.out.includes("mending: clean, then the check again") && r.out.includes("1 outward network(s) of project b: every bridge that is up forwards") && r.calls.join("|") === `${LIST}|${READ}|${LIST}|${READ}|${WRITE}|${LIST}|${READ}|${LIST}|${READ}`, "where one does not forward it makes one clean and checks again: mended with nothing taken down, exit 0");
    machine([net("f_edge", "podman5", false), net("f_also", "podman5", true)], { podman5: NO_FORWARDING("podman5") }, { podman5: "0" });
    r = go("after-up", "--project", "f");
    ok(r.code === 3 && writes() === 0 && fwd("podman5") === "0" && r.out.includes("mending") && !r.out.includes("the check before it stands") && r.out.split("\n").filter((l) => l.includes("one of the two has to go")).length === 3, "a network no clean mends is exit 3 after the one clean, with why: the status a launcher stops on");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "after-write-1"), `echo 0 > "${join(conf, "podman5", "forwarding")}"\n`);
    r = go("after-up", "--project", "b");
    ok(r.code === 3 && writes() === 1 && r.out.includes("not done: forwarding on podman5") && r.out.split("\n").filter((l) => l.includes("removes the files and sets forwarding back on")).length === 1, "…and so is one the clean could not set: the second check does not send the operator to the clean that has just run");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "sudo-fails"), "");
    r = go("after-up", "--project", "b");
    ok(r.code === 3 && fwd("podman5") === "0" && r.calls.filter((c) => c === READ).length === 4 && r.out.includes("the write's call failed") && r.out.includes("1 outward network(s) of project b without forwarding") && !r.out.includes("the check before it stands"), "a clean that fails decides nothing: the check after it is made all the same, and where the network still forwards nothing it is exit 3");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "write-then-255"), "");
    r = go("after-up", "--project", "b");
    ok(r.code === 0 && writes() === 1 && fwd("podman5") === "1" && r.out.includes("the write's call failed") && r.out.includes("1 outward network(s) of project b: every bridge that is up forwards"), "…and where the clean's write landed before its call failed, the check after it passes: exit 0, with no stop over a network that forwards");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "reads-left"), "3\n");
    r = go("after-up", "--project", "b");
    ok(r.code === 3 && writes() === 1 && fwd("podman5") === "1" && r.calls.filter((c) => c === READ).length === 4 && r.out.includes("the machine could not be read (") && r.out.includes("the check after the clean could not be made, and the check before it stands"), "a check after the clean that could not be made is exit 3: once a check has failed, only one that passes clears it");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "after-read-1"), `printf 'podman-machine-default\\tfalse\\tfalse\\n' > "${join(dir, "machine")}"\n`);
    r = go("after-up", "--project", "b");
    ok(r.code === 3 && writes() === 0 && fwd("podman5") === "0" && r.calls.join("|") === `${LIST}|${READ}|${LIST}|${LIST}` && r.out.split("\n").filter((l) => l.includes("nothing to read")).length === 2 && r.out.includes("the check after the clean could not be made, and the check before it stands"), "…and so is one that finds nothing to read any more, the machine having stopped: nothing to read is no pass after a check that failed");
    machine(NETS, FILES, UP);
    meanwhile([]);
    r = go("after-up", "--project", "b");
    ok(r.code === 3 && r.out.includes("no network carries compose project b") && r.out.includes("the stack's networks have gone since the check before the clean, so this check was not made") && !r.out.includes("is not on this machine") && r.out.includes("the check before it stands"), "…and one that finds the stack's networks gone, said as that and not as a stack on another engine");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "ssh-fails"), "");
    r = go("after-up", "--project", "b");
    ok(r.code === 2 && r.calls.join("|") === `${LIST}|${READ}` && !r.out.includes("mending"), "a first check that could not be made is exit 2, and nothing follows it: no clean on a machine it could not read");
    machine(NETS, FILES, UP);
    r = go("after-up", "--project", "open-brian");
    ok(r.code === 2 && writes() === 0 && r.calls.join("|") === `${LIST}|${READ}` && r.out.includes("no network carries compose project open-brian") && r.out.includes("the stack just brought up is not on this machine, so the check was not made") && !r.out.includes("mending"), "a project no network on the machine carries is a stack on another engine: said, exit 2 as a check not made, and no clean of a machine that holds none of it");
    ok(go("check", "--project", "open-brian").code === 1, "…while check, for a person who may have misspelt it, is exit 1 still");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\nother\ttrue\tfalse\n");
    writeFileSync(join(dir, "machine-name"), "other\n");
    leak(1, "podman20");
    r = go("before-up", "--machine", "other");
    const named = (script: string) => r.calls.filter((c) => c === `machine ssh other -- ${script}`).length;
    const onlyOther = () => r.calls.every((c) => c === LIST || c.startsWith("machine ssh other -- "));
    ok(r.code === 0 && named("sudo -n sh -s") === 2 && named("sh -s") === 4 && onlyOther() && filesNow() === "podman3 podman4", "before-up hands on the machine it was given, to its second run as to its first");
    machine(NETS, FILES, UP);
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\nother\ttrue\tfalse\n");
    writeFileSync(join(dir, "machine-name"), "other\n");
    r = go("after-up", "--project", "b", "--machine=other");
    ok(r.code === 0 && named("sudo -n sh -s") === 1 && named("sh -s") === 4 && onlyOther() && fwd("podman5") === "1", "…and after-up to its check, its clean and its check again");


    /** The script run as a program, as a launcher runs it. */
    const self = (...argv: string[]) => Bun.spawnSync([process.execPath, import.meta.path, ...argv], { stdout: "pipe", stderr: "pipe", env: process.env });

    console.log("[the probe]");
    // p: a stack of two outward networks and an internal one. q: a stack with no outward network.
    const P = [net("p_egress", "podman3", false), net("p_edge", "podman5", false), net("p_data", "podman4", true), net("q_data", "podman6", true), net("other_egress", "podman9", false)];
    const UP_P = { podman3: "1", podman5: "1", podman4: "0", podman6: "0", podman9: "1" };
    const HOST = "host.containers.internal", TO = `${HOST}:11434`;
    const runs = () => r.calls.filter((c) => c.startsWith("probe-run ")).sort().join("|");
    /** What the container on network `n` prints: its marked word, with any lines before and after it. */
    const reach = (n: string, word: string, before = "", after = "") => writeFileSync(join(dir, `reach-${n}`), `${before}${MARK}${word}\n${after}`);
    const probing = ["probe", "--project", "p", "--image", "localhost/p-server:latest", "--reach", TO];
    machine(P, {}, UP_P);
    r = go(...probing);
    ok(r.code === 0 && runs() === `probe-run p_edge localhost/p-server:latest ${HOST} 11434|probe-run p_egress localhost/p-server:latest ${HOST} 11434` && r.calls.filter((c) => c === READ).length === 2 && !r.calls.includes(WRITE), "probe runs a container on each outward network of the project, from the image named, to reach what was named: no internal network, no other stack's, and nothing written");
    ok(r.out.includes(`p_egress: a container on it reaches ${TO} (connected)`) && r.out.includes(`p_edge: a container on it reaches ${TO} (connected)`), "…and says for each that it reaches");
    reach("p_edge", "refused");
    r = go(...probing);
    ok(r.code === 0 && r.out.includes(`p_edge: a container on it is refused at ${TO} at once, where a network that forwards nothing gives no answer at all`), "a connection refused at once is no silence, which is what the fault gives: it passes, said as what it was");
    machine(P, {}, UP_P);
    reach("p_edge", "error:EHOSTUNREACH");
    r = go(...probing);
    ok(r.code === 0 && r.out.includes(`p_edge: a container on it is told ${TO} can't be reached (EHOSTUNREACH), where a network that forwards nothing gives no answer at all`) && !r.out.includes("does not reach"), "…and so is a host that is off, which the kernel says and bun 1.4.3 called a refusal: a provider that is down fails no probe (SMD-5689)");
    for (const [word, says] of [["timeout", "no answer in 5 s"], ["error:ETIMEDOUT", "ETIMEDOUT"], ["error:ENETDOWN", "ENETDOWN"]]) {
      machine(P, {}, UP_P);
      reach("p_edge", word);
      r = go(...probing);
      ok(r.code === 1 && r.out.includes(`p_edge: a container on it does not reach ${TO} (${says})`) && r.out.includes(`p_egress: a container on it reaches ${TO}`), `a container that gets ${word} does not reach: exit 1, naming the network, the other still said to reach`);
    }
    for (const word of ["noroute", "error:ENETUNREACH"]) {
      machine(P, {}, UP_P);
      reach("p_edge", word);
      r = go(...probing);
      ok(r.code === 2 && r.out.includes(`the probe could not be made: p_edge: the container has no route to ${TO}, so this network was not probed`) && !r.out.includes("does not reach") && r.out.includes(`p_egress: a container on it reaches ${TO}`), `a container with no route there (${word}) was not probed, which is no failure of forwarding: exit 2, the other still read`);
    }
    machine(P, {}, UP_P);
    for (const code of ["ENOTFOUND", "timeout"]) {
      reach("p_edge", `lookup:${code}`);
      r = go(...probing);
      ok(r.code === 2 && r.out.includes(`the probe could not be made: p_edge: the container could not look ${HOST} up (${code})`) && !r.out.includes("does not reach") && (code === "timeout") === r.out.includes("where the lookup itself must cross this network"), `a name the container could not look up (${code}) is no word on the network: the probe was not made, exit 2`);
    }
    reach("p_edge", "error:EACCES");
    r = go(...probing);
    ok(r.code === 2 && r.out.includes('the probe could not be made: p_edge: the container said "error:EACCES"'), "…and so is a word this does not know, shown as the container said it");
    writeFileSync(join(dir, "reach-p_edge"), "timeout\n");
    r = go(...probing);
    ok(r.code === 2 && r.out.includes('the probe could not be made: p_edge: the container said "timeout"') && !r.out.includes("does not reach"), "a line without the mark is not the container's word, whatever it says");
    machine(P, {}, UP_P);
    reach("p_edge", "timeout", "WARNING: something the engine said first\n", `time=later level=warning msg="${MARK}connected is a word the engine quoted"\n`);
    r = go(...probing);
    ok(r.code === 1 && r.out.includes(`p_edge: a container on it does not reach ${TO} (no answer in 5 s)`), "the word is the marked line, with a line of the engine's before it and one after: a failure is not lost to them");
    writeFileSync(join(dir, "reach-p_edge"), `${MARK}connected\n${MARK}timeout\n`);
    r = go(...probing);
    ok(r.code === 1 && r.out.includes(`p_edge: a container on it does not reach ${TO}`), "of two marked lines the last is the word: the program ends at its word, and nothing of its own follows it");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "reach-fails-p_edge"), "Error: localhost/p-server:latest: image not known\n");
    r = go(...probing);
    ok(r.code === 2 && r.out.includes("the probe could not be made: p_edge: the container did not run (exit 125: Error: localhost/p-server:latest: image not known)") && r.out.includes("p_egress: a container on it reaches"), "a container that did not run is no word on the network either: not made, exit 2, with the engine's own reason, and the other network still read");
    reach("p_egress", "timeout");
    r = go(...probing);
    ok(r.code === 1 && r.out.includes("p_egress: a container on it does not reach") && r.out.includes("the probe could not be made: p_edge"), "a network that fails beside one not probed is exit 1: a failure is never lost to what could not be made");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "probe-fails"), "");
    r = go(...probing);
    ok(r.code === 2 && runs() === "" && r.out.includes("the probe could not be made: ") && r.out.includes("machine ssh exit 255: ssh: connect to host localhost port 49152: Connection refused"), "a probe whose call fails was not made: exit 2, with ssh's own reason");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "probe-cut"), "");
    r = go(...probing);
    ok(r.code === 2 && r.out.includes("machine ssh gave what is no whole answer") && !r.out.includes("reaches"), "…and so is one whose answer is cut short, whatever lines it has: a network's line in it, marked and connected, is not read");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "probe-then-255"), "");
    r = go(...probing);
    ok(r.code === 2 && runs().split("|").length === 2 && r.out.includes("machine ssh exit 255") && !r.out.includes("reaches"), "…and one whose call fails with its answer whole: a call that failed is no answer, whatever it printed");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "probe-through"), 'grep -v "^probe\tp_edge\t"\n');
    r = go(...probing);
    ok(r.code === 2 && runs().split("|").length === 2 && r.out.includes("the probe could not be made: p_edge: the machine gave no line for it") && r.out.includes("p_egress: a container on it reaches"), "a network with no line in a whole answer was not probed: said, exit 2, the other still read");
    machine(P, {}, UP_P);
    reach("p_edge", "timeout");
    writeFileSync(join(dir, "probe-through"), `awk '{ printf "%s\\r\\n", $0 }'\n`);
    r = go(...probing);
    ok(r.code === 1 && r.out.includes(`p_edge: a container on it does not reach ${TO}`) && r.out.includes(`p_egress: a container on it reaches ${TO}`), `an answer whose lines end in a carriage return is read all the same: a failure in it is not lost (${JSON.stringify(r.out)})`);
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "probe-through"), 'cat; echo "a line after the last"\n');
    r = go(...probing);
    ok(r.code === 2 && r.out.includes("machine ssh gave what is no whole answer") && !r.out.includes("reaches"), "…and one with a line after its last is no whole answer");
    // The call's limit is its own, by its networks: a limit of every other call that is shorter does not end it.
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "probe-slow"), "1.5\n");
    limitOf = () => 1000;
    try { r = go(...probing); } finally { limitOf = limitWas; }
    ok(r.code === 0 && runs().split("|").length === 2 && r.out.includes("p_edge: a container on it reaches"), `the probe's call is not held to the limit of the other calls (${JSON.stringify(r.out)})`);
    ok(callLimitMs(1) === 45_000 && callLimitMs(4) === 135_000, "…its own is thirty seconds a network and fifteen more: past two minutes from four networks up");
    ok(2 * REACH_WAIT_MS + 10_000 <= RUN_LIMIT_S * 1000 && REACH_JS.includes(`setTimeout(() => end("lookup:timeout"), ${REACH_WAIT_MS});`) && REACH_JS.includes(`s.setTimeout(${REACH_WAIT_MS});`) && REACH_JS.split("etTimeout(").length === 3, "the container's two waits, its lookup's and its connection's, are the one number, and the engine's limit leaves ten seconds past both");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "reach-fails-p_edge"), `${MARK}connected\n`);
    r = go(...probing);
    ok(r.code === 2 && r.out.includes(`the probe could not be made: p_edge: the container did not run (exit 125: ${MARK}connected)`) && !r.out.includes("p_edge: a container on it reaches"), "a container that did not run reaches nothing, whatever its last line says");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "reach-ended-p_edge"), "");
    r = go(...probing);
    ok(r.code === 2 && r.out.includes("the probe could not be made: p_edge: the container's run failed (exit 255); 255 is also what the engine leaves one it ended at 20 s") && r.out.includes("p_egress: a container on it reaches"), "a container whose run failed says nothing of the network: not made, exit 2, with what the engine does to one that hangs");
    writeFileSync(join(dir, "reach-ended-p_edge"), "137\n");
    r = go(...probing);
    ok(r.code === 2 && r.out.includes("the probe could not be made: p_edge: the container's run failed (exit 137)") && !r.out.includes("255 is also"), "…and any other status is given as it is, with no word of the engine's limit");
    machine(P, {}, UP_P);
    r = go("probe", "--project", "open-brian", "--image", "i", "--reach", TO);
    ok(r.code === 2 && runs() === "" && r.calls.join("|") === `${LIST}|${READ}` && r.out.includes("no network on the machine carries compose project open-brian"), "a project no network carries has nothing to probe: said, exit 2, no container run");
    r = go("probe", "--project", "q", "--image", "i", "--reach", TO);
    ok(r.code === 0 && runs() === "" && r.out.includes("no outward network of project q to probe"), "a stack with no outward network has none to probe: said, exit 0");
    machine([...P, net("p_x;y", "podman10", false, "p")], {}, { ...UP_P, podman10: "1" });
    r = go(...probing);
    ok(r.code === 2 && runs() === "" && r.calls.filter((c) => c === READ).length === 1 && r.out.includes("a network's name is not one a command line takes plainly (\"p_x;y\")"), "a network whose name a shell would read as more than a name is put in no script: the probe was not made, and no call");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\n");
    r = go(...probing);
    ok(r.code === 0 && r.calls.join("|") === LIST && r.out.includes("nothing to read"), "where there is no machine there is nothing to probe: said, exit 0");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "ssh-fails"), "");
    r = go(...probing);
    ok(r.code === 2 && runs() === "" && r.out.includes("the machine could not be read ("), "a machine that cannot be read is exit 2, and nothing is run in it");
    machine(P, {}, UP_P);
    writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\nother\ttrue\tfalse\n");
    writeFileSync(join(dir, "machine-name"), "other\n");
    r = go(...probing, "--machine", "other");
    ok(r.code === 0 && r.calls.filter((c) => c === "machine ssh other -- sh -s").length === 2 && runs().split("|").length === 2, "the machine named is the one read and the one the containers are run in");
    r = go("after-up", "--project", "p", "--image", "localhost/p-server:latest", "--reach", TO, "--machine", "other");
    ok(r.code === 0 && r.calls.filter((c) => c === "machine ssh other -- sh -s").length === 3 && !r.calls.includes(READ) && runs().split("|").length === 2, `…by after-up's probe as by its check (${JSON.stringify(r.calls)})`);
    ok(!REACH_JS.includes("'") && !REACH_JS.includes("$") && !REACH_JS.includes("\n") && probeScript("podman", ["a_b", "c.d"], "i", "h", "1").includes(`for net in a_b c.d; do`) && probeScript("podman", ["a"], "img:2", "h.x", "80").includes(` --entrypoint bun img:2 -e '${REACH_JS}' h.x 80 2>&1`), "what the container runs is one single-quoted word of the script, with no quote or dollar of its own");

    // The route check, run here on tables as the kernel prints them: 10.89.0.0/24 and 192.168.127.0/24 on a bridge,
    // a default route, and one the kernel refuses by.
    const { le, routed } = new Function("fs", `${ROUTE_JS} return { le, routed };`)({ readFileSync }) as { le(h: string): number; routed(ip: string, table: string): boolean | null };
    const HEAD = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n";
    const route = (dest: string, mask: string, flags = "0001", gw = "00000000") => `eth0\t${dest}\t${gw}\t${flags}\t0\t0\t100\t${mask}\t0\t0\t0\n`;
    const table = (name: string, ...routes: string[]) => { const f = join(dir, `routes-${name}`); writeFileSync(f, HEAD + routes.join("")); return f; };
    const LAN = table("lan", route("0000590A", "00FFFFFF"), route("007FA8C0", "00FFFFFF"));
    const DEFAULT = table("default", route("0000590A", "00FFFFFF"), route("00000000", "00000000", "0003", "0100590A"));
    const REJECT = table("reject", route("0000590A", "00FFFFFF"), route("00000000", "00000000", "0201"));
    const BLOCKED = table("blocked", route("00000000", "00000000", "0003", "0100590A"), route("0000590A", "00FFFFFF", "0201"));
    ok(le("0000590A") === 10 * 16777216 + 89 * 65536 && le("00FFFFFF") === 0xffffff00 && le("FE7FA8C0") === 3232268286, "a field of the route table is read in the machine's byte order: 0000590A is 10.89.0.0");
    ok(routed("10.89.0.7", LAN) === true && routed("10.89.1.7", LAN) === false && routed("192.168.127.254", LAN) === true && routed("192.168.128.1", LAN) === false && routed("8.8.8.8", LAN) === false, "an address has a route where a line's network holds it, one above 128.0.0.0 among them, and none where no line does");
    ok(routed("8.8.8.8", DEFAULT) === true && routed("192.168.127.254", DEFAULT) === true && routed("8.8.8.8", table("empty")) === false, "a default route is a route to every address, and a table of no line a route to none");
    ok(routed("8.8.8.8", REJECT) === false && routed("10.89.0.7", REJECT) === true, "a route the kernel refuses by is none: the refusal it gives is no answer from anywhere");
    ok(routed("10.89.0.7", BLOCKED) === false && routed("8.8.8.8", BLOCKED) === true, "of the lines that hold an address the longest decides, as for the kernel: a /24 refused under a default route is no route, and the default stands for the rest");
    ok(routed("8.8.8.8", join(dir, "routes-none")) === null && routed("127.0.0.1", join(dir, "routes-none")) === true && routed("127.9.9.9", LAN) === true, "a table that cannot be read says neither, and the loopback addresses are the container's own, in no table");

    // The port, asked for real: servers of this run's own on 127.0.0.1, each a process, which this waits for. Each
    // ends when this run is gone, however it went, and in three minutes at most. A server's script is a letter a
    // connection, the last for every one after: a answers, s sends nothing, c closes at once, e ends at the request.
    const SERVER_JS = 'const net = require("node:net"); const [script, ready, parent] = process.argv.slice(1); let seen = 0; setTimeout(() => process.exit(0), 180000); setInterval(() => { try { process.kill(Number(parent), 0); } catch (e) { process.exit(0); } }, 500); const s = net.createServer((c) => { c.on("error", () => {}); const m = script[Math.min(seen++, script.length - 1)]; if (m === "c") c.destroy(); else if (m === "e") c.on("data", () => c.end()); else if (m === "a") c.on("data", () => c.end("HTTP/1.0 404 Not Found\\r\\n\\r\\n")); }); s.listen(0, "127.0.0.1", () => require("node:fs").writeFileSync(ready, String(s.address().port) + "\\n"));';
    const servers: { kill(): void }[] = [];
    const serve = (script: string) => {
      const ready = join(dir, `port-${script}`);
      rmSync(ready, { force: true });
      servers.push(Bun.spawn([process.execPath, "--no-env-file", "-e", SERVER_JS, script, ready, String(process.pid)], { cwd: "/", stdin: "ignore", stdout: "ignore", stderr: "ignore", env: {} }));
      for (let i = 0; i < 1000 && !(existsSync(ready) && readFileSync(ready, "utf8").endsWith("\n")); i++) Bun.sleepSync(10);
      return readFileSync(ready, "utf8").trim();
    };
    const wasWait = portWaitMs;
    // A port that must stay silent is waited out three times: there the wait is short. Everywhere else it is the
    // program's own, which a port that answers, closes or refuses never uses up: a child that starts slowly on a
    // loaded or cold machine is then no silence.
    const quiet = <T>(row: () => T): T => { portWaitMs = 300; try { return row(); } finally { portWaitMs = wasWait; } };
    const wasGap = portGapMs;
    try {
      portGapMs = 20;
      ok(wasWait > 5000 && wasWait < 10_000, "the port's wait is past either of the forwarder's five-second deadlines and short of the ten seconds at which a podman machine gives a connection up");
      const answers = serve("a"), silent = serve("s"), closes = serve("c"), late = serve("cca"), later = serve("ccca"), ends = serve("e"), wakes = serve("sa"), goes = serve("ssc"), stalls = serve("ccs"), once = serve("ac");
      // Every child of these rows starts in the root directory, as the port's own does: no bunfig.toml where this is run reaches one.
      const free = Bun.spawnSync([process.execPath, "--no-env-file", "-e", 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'], { cwd: "/", env: {} }).stdout.toString().trim();
      machine(P, {}, UP_P);
      r = go("probe", "--project", "p", "--port", answers);
      ok(r.code === 0 && r.calls.length === 0 && r.out === `port ${answers} on this host answers`, `with --port alone the published port is asked from this host, and podman nothing: a port that sends a byte back answers (${JSON.stringify(r)})`);
      r = quiet(() => go("probe", "--project", "p", "--port", silent));
      ok(r.code === 1 && r.out.includes(`port ${silent} on this host takes a connection and sends nothing back`), `a port that takes a connection and sends nothing back is the fault's own mark: exit 1 (${JSON.stringify(r)})`);
      r = go("probe", "--project", "p", "--port", free);
      ok(r.code === 2 && r.out.includes(`the probe could not be made: port ${free} on this host refuses a connection: nothing behind it listens yet`), `a port that refuses is one nothing listens on yet: not made, exit 2 (${JSON.stringify(r)})`);
      r = go("probe", "--project", "p", "--port", closes);
      ok(r.code === 2 && r.out.includes(`the probe could not be made: port ${closes} on this host closes a connection unanswered`), `…and so is one that closes unanswered (${JSON.stringify(r)})`);
      r = go("probe", "--project", "p", "--port", late);
      ok(r.code === 0 && r.out === `port ${late} on this host answers`, `a port that closes two connections and answers the third answers: it is asked three times before it is given up (${JSON.stringify(r)})`);
      r = go("probe", "--project", "p", "--port", later);
      ok(r.code === 2 && r.out.includes(`port ${later} on this host closes a connection unanswered`), `…and three times at most: one that would answer the fourth is not asked again (${JSON.stringify(r)})`);
      r = quiet(() => go("probe", "--project", "p", "--port", wakes));
      ok(r.code === 0 && r.out === `port ${wakes} on this host answers`, `a port silent at the first try that answers a later one answers: a silence is asked again too (${JSON.stringify(r)})`);
      r = quiet(() => go("probe", "--project", "p", "--port", goes));
      ok(r.code === 2 && r.out.includes(`port ${goes} on this host closes a connection unanswered`), `where no try answers the last try's word stands: silent twice, then closed, is closed, and no failure (${JSON.stringify(r)})`);
      r = quiet(() => go("probe", "--project", "p", "--port", stalls));
      ok(r.code === 1 && r.out.includes(`port ${stalls} on this host takes a connection and sends nothing back`), `…and closed twice, then silent, is silent: exit 1 (${JSON.stringify(r)})`);
      r = go("probe", "--project", "p", "--port", once);
      ok(r.code === 0 && r.out === `port ${once} on this host answers`, `a port that answers is not asked again: one that would close its second connection answers (${JSON.stringify(r)})`);
      // From a directory whose bunfig.toml has every bun that starts there print a line first.
      const noisy = join(dir, "noisy");
      mkdirSync(noisy, { recursive: true });
      writeFileSync(join(noisy, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
      writeFileSync(join(noisy, "pre.ts"), 'console.log("PRELOADED");\n');
      const stood = process.cwd();
      try { process.chdir(noisy); r = go("probe", "--project", "p", "--port", answers); } finally { process.chdir(stood); }
      ok(r.code === 0 && r.out === `port ${answers} on this host answers`, `the port is asked from the root directory: a bunfig.toml where the launcher stands puts no line before its word (${JSON.stringify(r)})`);
      r = go("probe", "--project", "p", "--port", ends);
      ok(r.code === 2 && r.out.includes(`port ${ends} on this host closes a connection unanswered`), `a port that takes the request and ends with no byte is closed unanswered too, at once (${JSON.stringify(r)})`);
      // Each half is made whatever became of the other: the port needs no machine.
      writeFileSync(join(dir, "ssh-fails"), "");
      r = quiet(() => go(...probing, "--port", silent));
      ok(r.code === 1 && runs() === "" && r.out.includes("the machine could not be read (") && r.out.includes("sends nothing back"), "where the machine cannot be read the port is asked all the same, and a port that is silent is exit 1: a failure is not lost to what could not be made");
      machine(P, {}, UP_P);
      writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\n");
      r = go(...probing, "--port", answers);
      ok(r.code === 0 && r.out.includes("nothing to read") && r.out.includes(`port ${answers} on this host answers`), "…and where there is no machine to read");
      machine(P, {}, UP_P);
      r = quiet(() => go(...probing, "--port", silent));
      ok(r.code === 1 && runs().split("|").length === 2 && r.out.includes("p_edge: a container on it reaches") && r.out.includes("sends nothing back"), "with both asked for both are made, and one that fails is exit 1");
      const js = (...argv: string[]) => Bun.spawnSync([process.execPath, "--no-env-file", "-e", REACH_JS, ...argv], { cwd: "/", env: {} }).stdout.toString().trim();
      // "a..b" is no name at all: its lookup fails here, with no resolver asked.
      ok(js("127.0.0.1", answers) === `${MARK}connected` && js("127.0.0.1", free) === `${MARK}refused` && js("localhost", answers) === `${MARK}connected` && /^ob1-probe:lookup:[A-Z_]+$/.test(js("a..b", "80")), `what the container runs, run here: one marked word, \`connected\` for a port that listens, by address or by name, \`refused\` for one that does not, and a name that is no host's not looked up (${js("a..b", "80")})`);
      // 0.0.0.0 is this host, by an address that is not a loopback's: so the table named decides.
      const words = [js("0.0.0.0", free, DEFAULT), js("0.0.0.0", free, LAN), js("0.0.0.0", free, join(dir, "routes-none")), js("0.0.0.0", answers, LAN)];
      ok(words.join(" ") === `${MARK}refused ${MARK}noroute ${MARK}refused ${MARK}connected`, `a refusal is \`refused\` where the table has a route to the address, \`noroute\` where it was read and has none, and \`refused\` where it could not be read; a connection made asks no table (${words.join(" ")})`);

      // after-up, with a probe asked for.
      const after = ["after-up", "--project", "p", "--image", "localhost/p-server:latest", "--reach", TO];
      machine(P, {}, UP_P);
      r = go(...after, "--port", answers);
      ok(r.code === 0 && r.calls.filter((c) => !c.startsWith("probe-run ")).join("|") === `${LIST}|${READ}|${LIST}|${READ}|${READ}` && runs().split("|").length === 2 && r.out.includes(`port ${answers} on this host answers`) && !r.out.includes("mending"), "after-up probes once its check has passed: the check, then the containers and the port, exit 0");
      reach("p_edge", "timeout");
      r = go(...after);
      ok(r.code === 3 && !r.calls.includes(WRITE) && r.out.includes("p_edge: bridge podman5, forwards") && r.out.includes(`p_edge: a container on it does not reach ${TO}`), "a network that reads as forwarding and fails its probe is the stop too: exit 3, with no clean, which mends no such network");
      reach("p_edge", "noroute");
      r = go(...after);
      ok(r.code === 0 && r.out.includes("so this network was not probed") && r.out.includes("the probe beside the check was not made, or not all of it: no stop"), "a network whose container has no route there is no stop: said, exit 0");
      machine(P, {}, UP_P);
      r = quiet(() => go("after-up", "--project", "p", "--port", silent));
      ok(r.code === 3 && runs() === "" && r.out.includes("sends nothing back"), "…and so is a published port that sends nothing back");
      // Where the check had nothing to read there is no stack on a machine to probe: the port is not asked.
      writeFileSync(join(dir, "machine"), "podman-machine-default\tfalse\tfalse\n");
      r = quiet(() => go("after-up", "--project", "p", "--image", "localhost/p-server:latest", "--reach", TO, "--port", silent));
      ok(r.code === 0 && r.calls.join("|") === LIST && r.out.includes("nothing to read, so no probe was made") && !r.out.includes("sends nothing back"), `after-up with nothing to read makes no probe: a port that is silent is not asked, exit 0 (${JSON.stringify(r)})`);
      r = go("after-up", "--project", "p");
      ok(r.code === 0 && r.out.includes("nothing to read") && !r.out.includes("no probe was made"), "…and says nothing of a probe where none was asked for");
      // A word of the probe's that the script would refuse costs after-up its probe and not its check. (A value
      // that is empty or begins with two dashes is a usage error for every verb, after-up among them.)
      for (const [bad, says] of [[["--image", "-x", "--reach", TO], "--image takes an image's name"], [["--image", "i", "--reach", "[::1]:80"], "--reach takes HOST:PORT"], [["--image", "i"], "--image and --reach go together"], [["--reach", TO], "--image and --reach go together"], [["--image", "i", "--reach", "127.0.0.1:1"], "--reach takes a host outside the container"], [["--port", "08011"], "--port takes a port number"]] as const) {
        machine(P, {}, UP_P);
        r = go("after-up", "--project", "p", ...bad);
        ok(r.code === 0 && r.calls.join("|") === `${LIST}|${READ}` && r.out.includes("p_edge: bridge podman5, forwards") && r.out.includes(`the probe could not be made: ${says}`) && r.out.includes("the probe beside the check was not made, or not all of it: no stop"), `after-up ${bad.join(" ")}: the check is made, and the probe is said not to have been (${says})`);
      }
      machine(P, {}, UP_P);
      writeFileSync(join(dir, "reach-fails-p_egress"), "Error: localhost/p-server:latest: image not known\n");
      r = go(...after);
      ok(r.code === 0 && r.out.includes("the probe could not be made: p_egress: the container did not run") && r.out.includes("the probe beside the check was not made, or not all of it: no stop"), "a probe that could not be made is no stop where the check passed: said twice over, exit 0");
      machine(P, { podman5: NO_FORWARDING("podman5") }, { ...UP_P, podman5: "0" });
      r = go(...after);
      ok(r.code === 0 && fwd("podman5") === "1" && r.out.includes("mending") && runs().split("|").length === 2 && r.calls.indexOf(WRITE) < r.calls.findIndex((c) => c.startsWith("probe-run ")), "where the check fails and the clean mends, the probe follows the check that passed");
      machine([...P, net("p_also", "podman5", true)], { podman5: NO_FORWARDING("podman5") }, { ...UP_P, podman5: "0" });
      r = go(...after);
      ok(r.code === 3 && runs() === "", "…and where no check passes there is no probe: exit 3 by the check alone");
      machine(P, {}, UP_P);
      writeFileSync(join(dir, "ssh-fails"), "");
      r = go(...after);
      ok(r.code === 2 && runs() === "", "a first check that could not be made is exit 2 still, and nothing is probed");
      // The port's wait is the program's own seven seconds there, so no silent port: a network that does not reach.
      machine(P, {}, UP_P);
      const allAnswer = self("probe", "--project", "p", "--image", "i", "--reach", TO, "--port", answers, "--podman", podman).exitCode === 0;
      reach("p_edge", "timeout");
      ok(allAnswer && self("probe", "--project", "p", "--image", "i", "--reach", TO, "--podman", podman).exitCode === 1 && self("after-up", "--project", "p", "--image", "i", "--reach", TO, "--port", answers, "--podman", podman).exitCode === 3, "run as a program: probe is exit 0 where all answer and 1 where a network does not reach, and after-up 3");
    } finally {
      portWaitMs = wasWait;
      portGapMs = wasGap;
      for (const child of servers) child.kill();
    }

    console.log("[arguments]");
    for (const [argv, says] of [[["purge"], "unknown verb purge"], [["check", "clean"], "one verb"], [["check", "--dry-run"], "--dry-run goes with clean"], [["clean", "--project", "a"], "--project goes with check"], [["check", "--project"], "--project needs a value"], [["check", "--project", "--dry-run"], "--project needs a value"], [["check", "--all"], "unknown option --all"], [["clean", "--dry-run=yes"], "--dry-run takes no value"], [["check", "--project", "a", "--project", "b"], "--project is given twice"], [["check", "--machine="], "--machine needs a value"], [["clean", "--self-check"], "--self-check goes alone"], [["after-up"], "after-up needs --project NAME"], [["before-up", "--project", "a"], "--project goes with check, after-up and probe"], [["probe"], "probe needs --project NAME"], [["probe", "--project", "a"], "probe needs something to probe"], [["check", "--port", "80"], "--port goes with after-up and probe"], [["clean", "--image", "i", "--reach", "h:1"], "--image goes with after-up and probe"], [["probe", "--project", "a", "--image", "i"], "--image and --reach go together"], [["probe", "--project", "a", "--image", "i;x", "--reach", "h:1"], "--image takes an image's name"], [["probe", "--project", "a", "--image", "-i", "--reach", "h:1"], "--image takes an image's name"], [["probe", "--project", "a", "--image", "i", "--reach", "-h:1"], "--reach takes HOST:PORT"], [["probe", "--project", "a", "--image", "i", "--reach", "h-:1"], "--reach takes HOST:PORT"], [["probe", "--project", "a", "--image", "i", "--reach", ".h:1"], "--reach takes HOST:PORT"], [["probe", "--project", "a", "--image", "i", "--reach", "h"], "--reach takes HOST:PORT"], [["probe", "--project", "a", "--image", "i", "--reach", "h x:1"], "--reach takes HOST:PORT"], [["probe", "--project", "a", "--image", "i", "--reach", "[::1]:80"], "--reach takes HOST:PORT"], [["probe", "--project", "a", "--image", "i", "--reach", "h:0"], "--reach takes HOST:PORT"], [["probe", "--project", "a", "--reach", "h:1"], "--image and --reach go together"], [["probe", "--project", "a", "--image", "i", "--reach", "localhost:80"], "--reach takes a host outside the container"], [["probe", "--project", "a", "--image", "i", "--reach", "LocalHost:80"], "--reach takes a host outside the container"], [["probe", "--project", "a", "--image", "i", "--reach", "127.0.0.1:80"], "--reach takes a host outside the container"], [["probe", "--project", "a", "--image", "i", "--reach", "127.1:80"], "--reach takes a host outside the container"], [["probe", "--project", "a", "--port", "65536"], "--port takes a port number"], [["probe", "--project", "a", "--port", "8o"], "--port takes a port number"], [["before-up", "--dry-run"], "--dry-run goes with clean"], [["after-up", "--project", "a", "--dry-run"], "--dry-run goes with clean"], [["--self-check", "--podman", "x"], "--self-check goes alone"]] as const)
      ok(parseArgs([...argv]).error?.includes(says) === true, `${argv.join(" ")}: refused (${says})`);
    ok(parseArgs(["--project=a", "check"]).verb === "check" && parseArgs(["--project=a", "check"])["--project"] === "a" && parseArgs(["clean", "--dry-run"])["--dry-run"] === true && parseArgs([]).verb === undefined, "an option may come before the verb; no verb is none");
    let prog = self("purge");
    ok(prog.exitCode === 2 && prog.stderr.toString().includes("unknown verb purge") && prog.stderr.toString().includes("usage: bun scripts/podman-forwarding.ts"), "run as a program, a usage error is exit 2 with the usage on stderr");
    ok(self().exitCode === 2, "…and so is no verb at all");
    machine(NETS, FILES, UP);
    prog = self("check", "--podman", podman);
    ok(prog.exitCode === 1 && prog.stdout.toString().includes("b_egress: bridge podman5, does not forward"), "…a check that fails is exit 1, its lines on stdout");
    ok(self("clean", "--podman", podman).exitCode === 0 && filesNow() === "podman3 podman4" && self("check", "--podman", podman).exitCode === 0, "…and clean, and the check after it, are exit 0");
    machine(NETS, FILES, UP);
    const mends = self("after-up", "--project", "b", "--podman", podman).exitCode === 0 && fwd("podman5") === "1";
    machine(NETS, FILES, UP);
    ok(mends && filesNow() === ALL && self("before-up", "--podman", podman).exitCode === 0 && filesNow() === "podman3 podman4", "…and so are the two verbs a launcher runs, each doing its work on a machine of its own: after-up mends, before-up cleans");
    machine([net("f_edge", "podman5", false), net("f_also", "podman5", true)], { podman5: NO_FORWARDING("podman5") }, { podman5: "0" });
    ok(self("after-up", "--project", "f", "--podman", podman).exitCode === 3, "…and an after-up that leaves a network not forwarding is exit 3");
    machine(NETS, FILES, UP);
    const said: string[] = [];
    const broke = main(parseArgs(["check", "--podman", podman]), (l) => { if (l.includes("bridge podman0")) throw new Error("the sink broke"); said.push(l); });
    ok(broke === 2 && said.join("\n").includes("this script failed where it should not (the sink broke)"), "a fault of the script's own is exit 2, said in a line: not a stack trace beside an exit status that means run it again");
    ok(!existsSync(join(dir, "trapped")), "no run of this self-check reached the podman on PATH");
  } catch (e) {
    // A row that reads a file the tool should have left, and finds none, is a failed row: the tally still comes.
    ok(false, `a row threw: ${String((e as Error).message ?? e).split("\n")[0]}`);
  } finally {
    process.env.PATH = pathWas;
    limitOf = limitWas;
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
  process.exit(act(opts, (line) => console.log(line)));
}

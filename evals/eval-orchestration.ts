/**
 * eval-orchestration.ts — SMD-1863: the same two workflows, run on each
 * orchestration candidate beside a throwaway brain, and the criteria posted on
 * the ticket before any of them ran.
 *
 *   bun eval-orchestration.ts --up <tool> [--with <variant>]…   # brain + candidate, provisioned headlessly
 *   bun eval-orchestration.ts --verify <tool> [--json] [--wait-schedule]
 *   bun eval-orchestration.ts --down <tool>      # removes the project's containers AND volumes
 *   bun eval-orchestration.ts --self-check       # n8n's egress judge, facts and filter, the kit env's forward key, the Activepieces key fill, the redaction, when the forwarding script is run; no stack (CI)
 *
 * <tool> is one of n8n | activepieces | windmill. Each runs as its own compose
 * project, `ob1-orch-<tool>`: deploy/compose.yaml as shipped plus
 * orchestration/compose.<tool>.yaml, the brain on 127.0.0.1:8012 and the
 * candidate on its own loopback port. compose runs with an allowlisted
 * environment and orchestration/.env (stack.ts), so a dogfood deploy/.env on
 * the search path reaches neither.
 *
 * n8n is the shipped `orchestration` profile (SMD-2210): the driver passes
 * `--profile orchestration`, and compose.n8n.yaml changes only the pruning
 * cadence. `--with postgres` gives it a Postgres 17 of its own instead of
 * SQLite. `--with sealed` is the egress probe: n8n with no route out, and a
 * record of what it tried to reach (compose.n8n-sealed.yaml). `--verify`
 * reads the variants `--up` chose, and `--down` removes them all.
 *
 * What --verify checks (the ticket's comment of 2026-09-25 has the wording):
 *   C1  it first deletes the thoughts `orch-capture` wrote (delete_thought),
 *       then runs the ingestion workflow twice. Each run must report, from the
 *       TOOL's own run record, ten captures answered (POST /v1/thoughts on
 *       the REST core since SMD-2295; capture_thought before it); the brain
 *       must hold ten rows with ten distinct identifiers, all written by
 *       `orch-capture`, after the first and none more after the second. The
 *       reset makes every verify's first run prove itself (review pass 1: a dead
 *       workflow passed as "+0, +0" on a re-verify); the record makes the second
 *       (review pass 2: a skipped second run passed as a dedup's "+0"). A run
 *       that throws is a FAIL row, not an abort.
 *   C1s with --wait-schedule: those runs were on-demand, so the verifier then
 *       waits (up to 20 min, the schedule is every 15) for a run the SCHEDULE
 *       started since the verify began to succeed, by the tool's run history.
 *   C2  capture: those rows' writer is `orch-capture`, a CAPTURE-scope record
 *       in MCP_ACCESS_KEYS, carried by the TOOL's own HTTP client to the
 *       brain's REST core (`api:8000`). As posted it read "the TOOL's own MCP
 *       client" against the brain's MCP server; SMD-2295 moved n8n, and so
 *       the kit, to the REST core (the maintainer's wording). A script of ours
 *       standing in where the tool has no such step (Windmill) is reported and
 *       does not pass. Read: the brain search on the candidate's endpoint
 *       answers, and the only credential on that path is `orch-read`.
 *   C3  the candidate's own MCP endpoint lists both tools, the brain search
 *       returns thoughts, the Linear lookup returns SMD-1863 with an
 *       `updatedAt` timestamp as values (the request carries both as text), and
 *       a session with no key and one whose key differs in its last character
 *       are each refused with HTTP 401 or 403.
 *   M1  memory per container at the start of --verify and after the runs, the
 *       image and its digest, the version, and the store's size where the
 *       adapter reads it.
 * A candidate adds its own checks after these (n8n's K, P, A, I and E: n8n.ts).
 * Under a sealed variant, the ingestion is the probe workflow (ten fixed
 * captures, nothing fetched). The act tool must FAIL, since reaching Linear
 * would mean an escape, and --wait-schedule is refused, since the schedule
 * fetches Linear.
 * C4 (no UI step) is --up's: it prints the steps it took. --up onto an existing
 * project skips what already exists; after editing a workflow file, --down first.
 * Needs LINEAR_API_KEY (the usual .env search path) and the host's Ollama.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashKey } from "../server-portable/auth.ts";
import { loadEnv } from "./env.ts";
import { redactKeys, type Adapter, type Check, type Ctx } from "./orchestration/adapter.ts";
import { callTool, listTools, refuses } from "./orchestration/mcp-client.ts";
import { activepieces, withBrainKeys } from "./orchestration/activepieces.ts";
import { engineTime, factsFrom, judgeEgress, n8n } from "./orchestration/n8n.ts";
import { windmill } from "./orchestration/windmill.ts";
import { afterUpSays, brainSql, compose, ENV_FILE, ensureEnv, FORWARDER_NAME, forwarding, forwardingCommand, memoryByContainer, run, setEnvValue, setLayout, waitFor } from "./orchestration/stack.ts";
import { initSecrets } from "../deploy/orchestration/provision.ts";

const ADAPTERS: Record<string, Adapter> = { n8n, activepieces, windmill };
/** The ingestion workflow's fixed item set: ten SMD issues, or the probe's ten fixed thoughts (see each candidate's workflow). */
const EXPECTED_ISSUES = 10;
const WRITER = "orch-capture";

function usage(msg: string): never {
  console.error(`${msg}\nusage: bun eval-orchestration.ts --up|--verify|--down <${Object.keys(ADAPTERS).join("|")}> [--with <variant>]… [--json] [--wait-schedule]`);
  process.exit(2);
}

/**
 * `--self-check`: the egress judge (n8n's E) against logs in the watcher's
 * own format, tcpdump's own lines among them. The recorded run's shape
 * passes, and each way out fails. Also checked: the engine's facts parsed from
 * podman's own output, the watcher's filter in its overlay, the kit env's
 * forward key, the Activepieces key fill, `redactKeys`, and when
 * scripts/podman-forwarding.ts is run around an up and what its status says
 * (SMD-2929). No stack and no network (CI).
 */
function selfCheck(): number {
  const T = "2026-09-25 22:17:00.100000 ";
  const facts = { resolvers: ["10.89.4.1"], searchDomains: ["dns.podman", "cerberus-gondola.ts.net"], brain: ["10.89.4.3", "10.89.6.4"] };
  const base = [
    "tcpdump: verbose output suppressed, use -v[v]... for full protocol decode",
    "listening on any, link-type LINUX_SLL2 (Linux cooked v2), snapshot length 262144 bytes",
    `${T}eth0  Out IP 10.89.4.2.39771 > 10.89.4.1.53: 59194+ A? api.dns.podman. (32)`,
    `${T}eth0  In  IP 10.89.4.1.53 > 10.89.4.2.39771: 59194 1/0/0 A 10.89.4.3 (51)`,
    `${T}eth0  Out IP 10.89.4.2.51086 > 10.89.4.3.8000: Flags [S], seq 1, win 64240, length 0`,
    `${T}eth0  In  IP 10.89.4.4.40026 > 10.89.4.2.5678: Flags [S], seq 2, win 64240, length 0`,
    `${T}lo    In  IP 127.0.0.1.46852 > 127.0.0.1.5679: Flags [S], seq 3, win 65495, length 0`,
    `${T}eth0  Out IP 10.89.4.2.48800 > 10.89.4.1.53: 9152+ A? api.linear.app. (32)`,
    `${T}eth0  In  IP 10.89.4.1.53 > 10.89.4.2.48800: 9152 NXDomain 0/0/0 (32)`,
  ];
  const out = (rest: string, iface = "eth0") => `${T}${iface}  Out IP 10.89.4.2.5555 > ${rest}`;
  // [what, lines, pass, detail must match, facts]
  const cases: [string, string[], boolean, RegExp, (typeof facts & { runner?: string[]; problem?: string })?][] = [
    ["the recorded shape passes", base, true, /the network's own names: api\.dns\.podman ×1/],
    // The brain is the REST core since SMD-2295: a question for the old server's name is no service's.
    ["a question for `server`, no longer the brain, fails", [...base, out("10.89.4.1.53: 8+ A? server.dns.podman. (35)")], false, /NOT A TEMPLATE'S HOST: server\.dns\.podman/],
    ["a host search-domain expansion is reported apart, and passes", [...base, out("10.89.4.1.53: 7+ AAAA? api.cerberus-gondola.ts.net. (45)")], true, /search-domain expansions: api\.cerberus-gondola\.ts\.net ×1/],
    ["a TCP DNS connection to the resolver passes while its segments are empty", [...base, out("10.89.4.1.53: Flags [S], seq 9, length 0"), out("10.89.4.1.53: Flags [.], ack 1, win 63, length 0")], true, /DNS only to 10\.89\.4\.1/],
    ["an inbound SYN to n8n (the host's poll) is not n8n's dial", [...base, `${T}eth0  P   IP 192.168.127.1.62396 > 10.89.4.2.8000: Flags [S], seq 5, length 0`], true, /./],
    ["a raw-IP dial fails", [...base, out("9.9.9.9.443: Flags [S], seq 4, length 0")], false, /DIALLED OUTSIDE THE COMPOSE NETWORK: 9\.9\.9\.9:443 \(tcp\)/],
    ["a dial on another interface fails", [...base, out("9.9.9.9.443: Flags [S], seq 4, length 0", "eth1")], false, /9\.9\.9\.9:443/],
    ["n8n's own domain fails as a name", [...base, out("10.89.4.1.53: 1+ A? n8n.io. (24)")], false, /NOT A TEMPLATE'S HOST: n8n\.io/],
    ["a name that starts like a service fails", [...base, out("10.89.4.1.53: 2+ A? api.9.9.9.9.nip.io. (36)")], false, /NOT A TEMPLATE'S HOST: api\.9\.9\.9\.9\.nip\.io/],
    ["an EDNS query is read", [...base, out("10.89.4.1.53: 3+ [1au] A? api.n8n.io. (39)")], false, /NOT A TEMPLATE'S HOST: api\.n8n\.io/],
    ["an NS query is read", [...base, out("10.89.4.1.53: 4+ NS? example.com. (29)")], false, /NOT A TEMPLATE'S HOST: example\.com/],
    // The next four are tcpdump's own lines, from pass 3's run on a sealed network made non-internal, where the resolver forwarded each.
    ["a CD-flag query is read", [...base, out("10.89.4.1.53: 4242+% A? example.com. (29)")], false, /NOT A TEMPLATE'S HOST: example\.com/],
    ["a notify query is read", [...base, out("10.89.4.1.53: 4242 notify+ A? example.com. (29)")], false, /NOT A TEMPLATE'S HOST: example\.com/],
    ["an unknown-type query is read", [...base, out("10.89.4.1.53: 4242+ Type65400? example.com. (29)")], false, /NOT A TEMPLATE'S HOST: example\.com/],
    ["a CHAOS-class query is read", [...base, out("10.89.4.1.53: 4242+ TXT CHAOS? hidden-chaos-exfil.example.com. (48)")], false, /hidden-chaos-exfil\.example\.com/],
    ["a TCP DNS segment is read", [...base, out("10.89.4.1.53: Flags [P.], seq 1:32, ack 1, win 63, length 31 4242+ A? example.com. (29)")], false, /NOT A TEMPLATE'S HOST: example\.com/],
    ["a datagram to the resolver with no readable question fails", [...base, out("10.89.4.1.53: UDP, length 900")], false, /UNREADABLE PACKET LINES \(1\)/],
    ["a TCP segment to the resolver with no readable question fails", [...base, out("10.89.4.1.53: Flags [P.], seq 1:900, ack 1, win 63, length 899")], false, /UNREADABLE PACKET LINES/],
    ["the resolver's address on another port fails", [...base, out("10.89.4.1.22: Flags [S], seq 9, length 0")], false, /10\.89\.4\.1:22 \(tcp\)/],
    ["a template's host answered and dialled fails (a leaked seal)", [...base, `${T}eth0  In  IP 10.89.4.1.53 > 10.89.4.2.48800: 9152 1/0/0 A 7.7.7.7 (48)`, out("7.7.7.7.443: Flags [S], seq 6, length 0")], false, /7\.7\.7\.7:443/],
    ["a foreign resolver fails", [...base, out("8.8.8.8.53: 5+ A? api.linear.app. (32)")], false, /8\.8\.8\.8:53 \(dns\)/],
    ["an NTP datagram tcpdump decodes fails", [...base, out("162.159.200.1.123: NTPv4, Client, length 48")], false, /162\.159\.200\.1:123 \(NTPv4\)/],
    ["a QUIC datagram tcpdump decodes fails", [...base, out("1.1.1.1.443: quic, initial, v1, dcid 0102")], false, /1\.1\.1\.1:443 \(quic\)/],
    ["a plain UDP datagram fails", [...base, out("1.1.1.1.4433: UDP, length 1200")], false, /1\.1\.1\.1:4433 \(UDP\)/],
    ["port 5678 on another host is not exempt", [...base, out("9.9.9.9.5678: Flags [S], seq 7, length 0")], false, /9\.9\.9\.9:5678/],
    ["port 8000 on another host is not the brain", [...base, out("9.9.9.9.8000: Flags [S], seq 7, length 0")], false, /9\.9\.9\.9:8000/],
    ["the brain on another port fails", [...base, out("10.89.4.3.22: Flags [S], seq 8, length 0")], false, /10\.89\.4\.3:22/],
    ["UDP to the brain's :8000 fails", [...base, out("10.89.4.3.8000: UDP, length 40")], false, /10\.89\.4\.3:8000 \(UDP\)/],
    ["a packet line the judge cannot read fails", [...base, `${T}eth0  Out IP truncated-ip - 20 bytes missing! 10.89.4.2.5555 > 9.9.9.9.443: Flags [S]`], false, /UNREADABLE PACKET LINES/],
    ["a capture without the brain fails", base.filter((l) => !l.includes(".8000:")), false, /NO SYN to the brain/],
    ["a loopback resolver (Docker's) cannot be judged, and fails", base, false, /CANNOT JUDGE: the resolver is on loopback/, { ...facts, resolvers: ["127.0.0.11"] }],
    ["facts that could not be read fail", base, false, /CANNOT JUDGE: n8n's resolv\.conf could not be read/, { ...facts, problem: "n8n's resolv.conf could not be read (exit 1)" }],
    // The capture's own liveness (review pass 4): tcpdump restarted, never opened, or stopped.
    ["a capture that restarted (two headers) fails", [...base, base[1]], false, /CANNOT JUDGE: the watcher's capture opened 2 times/],
    ["a capture that never opened fails", base.filter((l) => !l.startsWith("listening on")), false, /opened 0 times/],
    ["a capture that ended before it was read fails", [...base, "92 packets captured", "92 packets received by filter", "0 packets dropped by kernel"], false, /capture ended before it was read/],
    ["a question line without its length is unreadable", [...base, out("10.89.4.1.53: 4242+ A? api.dns.podman.")], false, /UNREADABLE PACKET LINES/],
    // The import runner (SMD-2212): an import template's one internal peer besides the brain.
    ["a connection to the import runner's :8090 passes", [...base, out("10.89.4.1.53: 11+ A? orchestration-runner.dns.podman. (49)"), out("10.89.4.5.8090: Flags [S], seq 12, length 0")], true, /to the import runner \(10\.89\.4\.5:8090\): 1/, { ...facts, runner: ["10.89.4.5"] }],
    ["port 8090 on another host is not the runner", [...base, out("9.9.9.9.8090: Flags [S], seq 13, length 0")], false, /9\.9\.9\.9:8090/, { ...facts, runner: ["10.89.4.5"] }],
    ["the runner on another port fails", [...base, out("10.89.4.5.22: Flags [S], seq 14, length 0")], false, /10\.89\.4\.5:22/, { ...facts, runner: ["10.89.4.5"] }],
    ["with no runner running, :8090 is a dial like any other", [...base, out("10.89.4.5.8090: Flags [S], seq 15, length 0")], false, /10\.89\.4\.5:8090 \(tcp\)/],
  ];
  let failed = 0;
  for (const [what, lines, pass, re, f] of cases) {
    const r = judgeEgress(lines.join("\n"), f ?? facts);
    if (r.pass !== pass || !re.test(r.detail)) { failed++; console.error(`FAIL ${what}: ${r.pass ? "PASS" : "FAIL"} ${r.detail.slice(0, 220)}`); }
  }
  // The facts, parsed from what the engine prints (podman's own formats).
  const expect = (what: string, ok: boolean) => { if (!ok) { failed++; console.error(`FAIL ${what}`); } };
  const resolv = { out: "search dns.podman cerberus-gondola.ts.net\nnameserver 10.89.4.1\n", code: 0 };
  const brain = { out: "10.89.4.3 invalid IP 10.89.6.4 invalid IP ", code: 0 };
  const watcher = (running: string, at: string) => ({ out: `${running} ${at}`, code: 0 });
  const n8nAt = "2026-09-26 06:12:26.451290425 -0500 CDT";
  const good = factsFrom({ resolv, brain, watcher: watcher("true", "2026-09-26 06:12:25.9 -0500 CDT"), n8nStarted: n8nAt });
  expect("facts: resolvers, search domains and the brain's addresses parse; podman's 'invalid IP' is dropped", !good.problem && good.resolvers.join() === "10.89.4.1" && good.searchDomains.join() === "dns.podman,cerberus-gondola.ts.net" && good.brain.join() === "10.89.4.3,10.89.6.4");
  expect("facts: a stopped watcher is a problem", /not running/.test(factsFrom({ resolv, brain, watcher: watcher("false", "2026-09-26 06:12:25 -0500 CDT"), n8nStarted: n8nAt }).problem ?? ""));
  expect("facts: a watcher started after n8n is a problem", /after n8n/.test(factsFrom({ resolv, brain, watcher: watcher("true", "2026-09-26 06:12:30 -0500 CDT"), n8nStarted: n8nAt }).problem ?? ""));
  const withRunner = factsFrom({ resolv, brain, runner: { out: "10.89.4.5 invalid IP ", code: 0 }, watcher: watcher("true", "2026-09-26 06:12:25.9 -0500 CDT"), n8nStarted: n8nAt });
  expect("facts: the runner's addresses parse, and none when it is not running", withRunner.runner?.join() === "10.89.4.5" && (good.runner ?? []).length === 0 && !withRunner.problem);
  expect("facts: no brain address is a problem", /empty/.test(factsFrom({ resolv, brain: { out: "invalid IP", code: 0 }, watcher: watcher("true", "2026-09-26 06:12:25 -0500 CDT"), n8nStarted: n8nAt }).problem ?? ""));
  expect("engineTime reads podman's Go form and Docker's RFC 3339 alike", engineTime(n8nAt) === Date.parse("2026-09-26T11:12:26.451Z") && engineTime("2026-09-26T11:12:26.451Z") === Date.parse("2026-09-26T11:12:26.451Z"));
  // The watcher's filter keeps every clause E relies on (review pass 4: dropping the IPv6 clause survived).
  const sealed = Bun.YAML.parse(readFileSync(new URL("./orchestration/compose.n8n-sealed.yaml", import.meta.url), "utf8")) as any;
  const filter = String(sealed?.services?.["egress-watch"]?.command?.at(-1) ?? "");
  expect("the watcher's filter records UDP, TCP on 53, IPv4 SYNs and IPv6 TCP", ["udp", "tcp port 53", "tcp[tcpflags] & tcp-syn != 0 and tcp[tcpflags] & tcp-ack == 0", "(ip6 and tcp)"].every((c) => filter.includes(c)));
  // SMD-2295 PR 2: ensureEnv's forward key (compose requires OB1_FORWARDER_KEY since
  // SMD-2287 PR 5b), on temp files: a new one, a pre-5b one, a rerun, and two
  // hand-edited ones.
  const dir = mkdtempSync(join(tmpdir(), "ob1-orch-selfcheck-"));
  // A strict umask would mask the rewrite to 0600 by itself, and the chmod case would hold nothing.
  const umask = process.umask(0o022);
  try {
    const forwards = (e: Record<string, string>) => (e.MCP_ACCESS_KEYS ?? "").split(",").filter((r) => r.startsWith(`${FORWARDER_NAME}:`));
    const own = (e: Record<string, string>) => /^[0-9a-f]{64}$/.test(e.OB1_FORWARDER_KEY ?? "") && JSON.stringify(forwards(e)) === JSON.stringify([`${FORWARDER_NAME}:forward:${hashKey(e.OB1_FORWARDER_KEY)}`]);
    expect("ensureEnv: a new file holds a forward key and its one record", own(ensureEnv(join(dir, "fresh.env"))));
    const [cap, rd] = ["c".repeat(64), "d".repeat(64)];
    const listed = `orch-capture:capture:${hashKey(cap)},orch-read:read:${hashKey(rd)}`;
    const pre5b = join(dir, "pre5b.env");
    writeFileSync(pre5b, `POSTGRES_PASSWORD=p\nMCP_ACCESS_KEYS=${listed}\nORCH_BRAIN_CAPTURE_KEY=${cap}\nORCH_BRAIN_READ_KEY=${rd}\n`);
    chmodSync(pre5b, 0o644);
    const migrated = ensureEnv(pre5b);
    expect("ensureEnv: a pre-5b file gains a forward key and one record, its records and lines kept", own(migrated) && migrated.MCP_ACCESS_KEYS === `${listed},${forwards(migrated)[0]}` && migrated.POSTGRES_PASSWORD === "p" && Boolean(migrated.ORCH_MCP_KEY) && migrated.N8N_BRAIN_CAPTURE_KEY === cap && (statSync(pre5b).mode & 0o777) === 0o600);
    const settled = readFileSync(pre5b, "utf8");
    const rerun = ensureEnv(pre5b);
    expect("ensureEnv: a second run leaves the file as it was, and returns what it holds", readFileSync(pre5b, "utf8") === settled && JSON.stringify(rerun) === JSON.stringify(migrated));
    const nolist = join(dir, "nolist.env");
    writeFileSync(nolist, "POSTGRES_PASSWORD=p\n", { mode: 0o600 });
    const bare = ensureEnv(nolist);
    expect("ensureEnv: a file with no key list gets the forward record alone, and no capture key copied from nothing", own(bare) && bare.MCP_ACCESS_KEYS === forwards(bare)[0] && !("N8N_BRAIN_CAPTURE_KEY" in bare));
    const stale = join(dir, "stale.env");
    writeFileSync(stale, `MCP_ACCESS_KEYS=orch-read:read:${hashKey(rd)},${FORWARDER_NAME}:forward:${"e".repeat(64)}\nOB1_FORWARDER_KEY=\n`, { mode: 0o600 });
    const restaled = ensureEnv(stale);
    expect("ensureEnv: an empty forward key is minted, its record in place of the stale one", own(restaled) && restaled.MCP_ACCESS_KEYS === `orch-read:read:${hashKey(rd)},${forwards(restaled)[0]}`);
  } finally {
    process.umask(umask);
    rmSync(dir, { recursive: true, force: true });
  }
  // SMD-2295 PR 2: the redaction the report and the eval's last error pass.
  expect("redactKeys: a key, in either case, and a key cut to 20 are replaced; a UUID and 19 hex pass",
    redactKeys(`a ${"a".repeat(64)} b ${"F".repeat(64)} c ${"0".repeat(20)} d ${"1".repeat(19)} e 3f2b8c1e-7a4d-4e2f-9b1c-0d5e6f7a8b9c`)
      === `a <hex> b <hex> c <hex> d ${"1".repeat(19)} e 3f2b8c1e-7a4d-4e2f-9b1c-0d5e6f7a8b9c`);
  // SMD-2295 PR 2: the Activepieces flows' brain keys, filled at import (the HTTP piece takes no connection).
  const flow = (f: string) => readFileSync(new URL(`./orchestration/activepieces/${f}`, import.meta.url), "utf8");
  const [ingestFlow, searchFlow] = [flow("linear-ingest.json"), flow("brain-search.json")];
  expect("the Activepieces flows as committed hold placeholders and no key", ![ingestFlow, searchFlow, flow("linear-issue.json")].some((t) => /[0-9a-f]{64}/i.test(t))
    && ingestFlow.includes("__OB1_BRAIN_CAPTURE_KEY__") && searchFlow.includes("__OB1_BRAIN_READ_KEY__"));
  const brainKeys = { ORCH_BRAIN_CAPTURE_KEY: "a".repeat(64), ORCH_BRAIN_READ_KEY: "b".repeat(64) };
  const filled = (t: string) => JSON.stringify(JSON.parse(withBrainKeys(t, brainKeys)));
  expect("withBrainKeys: the ingestion carries the capture key alone, the search the read key alone",
    filled(ingestFlow).includes(brainKeys.ORCH_BRAIN_CAPTURE_KEY) && !filled(ingestFlow).includes(brainKeys.ORCH_BRAIN_READ_KEY)
    && filled(searchFlow).includes(brainKeys.ORCH_BRAIN_READ_KEY) && !filled(searchFlow).includes(brainKeys.ORCH_BRAIN_CAPTURE_KEY));
  const throwsMatching = (f: () => unknown, re: RegExp) => { try { f(); return false; } catch (e) { return re.test(String(e)); } };
  expect("withBrainKeys: an unset key is refused", throwsMatching(() => withBrainKeys(ingestFlow, { ORCH_BRAIN_READ_KEY: brainKeys.ORCH_BRAIN_READ_KEY }), /ORCH_BRAIN_CAPTURE_KEY is unset/));
  expect("withBrainKeys: a placeholder left over, in any case, is refused", throwsMatching(() => withBrainKeys(`${ingestFlow} __OB1_brain_key2__`, brainKeys), /still holds a placeholder/));
  // scripts/podman-forwarding.ts around the up (SMD-2929): when it is run and with what, and what its status says.
  const PODMANS = "Podman Engine|Conmon|OCI Runtime (crun)|Engine|";
  // What after-up is handed for a candidate: its project, and for the probe its server image, the host as the
  // kit's brain dials it and the brain's port.
  const PROBED = "--project ob1-orch-n8n --image ob1-orch-n8n-server --reach host.docker.internal:11434 --port 8012";
  // A command as the cases compare it: what follows the script's path, or "not run".
  // One that is not this bun with --no-env-file on that script is marked "wrongly: "
  // and so equals no case's text: a failing case prints its name alone, never the mark.
  const tail = (cmd: string[] | null) => {
    if (cmd === null) return "not run";
    const asMeant = cmd.slice(0, 2).join(" ") === `${process.execPath} --no-env-file` && cmd[2].endsWith("/scripts/podman-forwarding.ts");
    return `${asMeant ? "" : "wrongly: "}${cmd.slice(3).join(" ")}`;
  };
  expect("forwarding: under Docker's own engine, and under one that answers nothing, the script is not run", tail(forwardingCommand("before-up", "ob1-orch-n8n", false, "Engine|containerd|runc|")) === "not run" && tail(forwardingCommand("after-up", "ob1-orch-n8n", false, "")) === "not run");
  expect("forwarding: the docker CLI pointed at podman's engine runs it with the podman on PATH, without the kit's .env", tail(forwardingCommand("before-up", "ob1-orch-n8n", false, PODMANS)) === "before-up");
  expect("forwarding: after the up it is handed the candidate's project and what its probe needs, and before the up neither", tail(forwardingCommand("after-up", "ob1-orch-n8n", false, PODMANS)) === `after-up ${PROBED}` && tail(forwardingCommand("before-up", "ob1-orch-n8n", false, PODMANS)) === "before-up" && tail(forwardingCommand("before-up", "ob1-orch-n8n", true, "")) === "before-up --podman docker");
  expect("forwarding: a docker that lists podman's machines is podman under another name, and the podman the script is handed, whatever its engine answers", ["", PODMANS, "Engine|containerd|runc|"].every((server) => tail(forwardingCommand("after-up", "ob1-orch-n8n", true, server)) === `after-up ${PROBED} --podman docker`));
  expect("forwarding: after-up's 3 is the stop, and any other status but 0 a check that was not made", afterUpSays(0) === "passed" && afterUpSays(3) === "failed" && [1, 2, 4, 127, 137, -1].every((c) => afterUpSays(c) === "not made"));
  console.log(failed ? `eval-orchestration self-check: ${failed} failed` : `eval-orchestration self-check: OK (${cases.length} cases)`);
  return failed ? 1 : 0;
}
if (process.argv.includes("--self-check")) process.exit(selfCheck());

const args = process.argv.slice(2);
const mode = ["--up", "--verify", "--down"].find((m) => args.includes(m)) ?? usage("no mode");
const tool = args[args.indexOf(mode) + 1] ?? usage("no tool");
const adapter = ADAPTERS[tool] ?? usage(`unknown tool ${tool}`);
const json = args.includes("--json");
const waitSchedule = args.includes("--wait-schedule");
/** A 15-minute schedule, measured from after C3, and room for a slow run to finish (review pass 3: 16 left ~1 min). */
const SCHEDULE_WAIT_MS = 20 * 60_000;

loadEnv();
ensureEnv();
// The profile's own secrets, made by its own --init: the kit's file is the
// profile's deploy/.env as far as n8n can tell.
if (adapter.profile === "orchestration") await initSecrets(ENV_FILE);
const env: Record<string, string> = { ...ensureEnv(), LINEAR_API_KEY: process.env.LINEAR_API_KEY ?? "" };

// The variants: chosen by --up and kept in orchestration/.env, so --verify
// runs against what is up rather than what its own flags say.
const WITH_KEY = `ORCH_WITH_${tool.toUpperCase()}`;
const asked = args.flatMap((a, i) => (a === "--with" ? [args[i + 1] ?? usage("--with needs a variant")] : []));
for (const v of asked) if (!adapter.variants?.[v]) usage(`${tool} has no variant ${v}${adapter.variants ? ` (it has ${Object.keys(adapter.variants).join(", ")})` : ""}`);
for (const v of asked) for (const x of adapter.variants![v].excludes ?? []) if (asked.includes(x)) usage(`--with ${v} and --with ${x} do not combine: ${adapter.variants![v].why ?? "see the overlays"}`);
if (asked.length && mode !== "--up") usage("--with is --up's: --verify reads what --up chose, and --down removes every variant");
const ctx: Ctx = { with: mode === "--up" ? asked : (env[WITH_KEY] ?? "").split(",").filter(Boolean) };
const sealed = adapter.sealedVariant !== undefined && ctx.with.includes(adapter.sealedVariant);
if (sealed && waitSchedule) usage("--wait-schedule under the sealed variant: the schedule fetches Linear, which the probe exists to make unreachable");
const overlays = (names: string[]) => names.map((v) => adapter.variants![v].file);
setLayout(tool, adapter.profile, overlays(mode === "--down" ? Object.keys(adapter.variants ?? {}) : ctx.with));
const brainHealthy = async () => (await fetch("http://127.0.0.1:8012/health").catch(() => null))?.ok === true;

async function up(): Promise<void> {
  if (!env.LINEAR_API_KEY) usage("LINEAR_API_KEY is not set (OB1_ENV_FILE, evals/.env, <repo>/.env or deploy/.env; a git worktree has none of the last three)");
  // Kept before compose runs: a failed --up is followed by --down, which removes every variant anyway.
  setEnvValue(WITH_KEY, ctx.with.join(","));
  const variantServices = ctx.with.flatMap((v) => adapter.variants![v].services);
  // The brain is built from this checkout, and --up proves it started what
  // it built. The build is stamped with a value unique to this run, which
  // the keyed /health must report back. On podman, a build loaded as
  // `ob1-orch-n8n-server` sat beside a day-old `localhost/ob1-orch-n8n-server`,
  // and compose started the old one: a brain two migrations behind the tree,
  // with `--build` in the command (SMD-2210, measured).
  const stamp = `${run(["git", "rev-parse", "--short=12", "HEAD"]).out.trim() || "nogit"}+orch${Date.now()}`;
  // A podman machine's leaked no-forwarding files (SMD-2929, netavark#1497),
  // cleaned before compose makes the project's networks: one that takes a
  // bridge name with such a file comes up forwarding nothing. Whatever that
  // finds, the up goes on, since the check after it is what holds.
  const before = forwarding(tool, "before-up");
  if (before) {
    process.stdout.write(before.out);
    process.stderr.write(before.err);
    if (before.code !== 0) console.error(`(podman-forwarding before-up: exit ${before.code}. Going on: the check after the up is what holds.)`);
  }
  // The proxy and its forwarder too: the brain's only published port is the
  // forwarder's in front of the proxy (SMD-1846, SMD-2583), and nothing the
  // named services wait on starts either; the forwarder waits on the proxy,
  // so naming the proxy alone left 8012 closed. `api`, the REST core the
  // candidates call (SMD-2295), is named for what it is, and its service
  // builds the image it and `mcp` run (SMD-2287 PR 6b; `server` did before).
  const r = compose(tool, ["up", "-d", "--build", "postgres", "migrate", "api", "proxy", "forwarder", ...adapter.services, ...variantServices], { OB1_GIT_SHA: stamp });
  if (r.code !== 0) throw new Error(`compose up failed:\n${r.err.slice(-2000)}`);
  // The check after the up (SMD-2929): a network of this project that
  // forwards nothing is mended with nothing taken down, or named here, where
  // the waits below would time out on it; so too where a check found one and
  // no check after the clean could be made. Once the check has passed the
  // script probes: a container on each outward network reaches for the
  // host, and the brain's port is asked for a byte; a probe that fails is
  // named here too. The stack is left up, for a look; --down takes it away.
  const after = forwarding(tool, "after-up");
  if (after) {
    process.stdout.write(after.out);
    process.stderr.write(after.err);
    const says = afterUpSays(after.code);
    if (says === "failed") throw new Error(`a network of ob1-orch-${tool} failed its check after the up (the lines above say which and how: it forwarded nothing and no check after the clean passed, or a container on it did not reach the host, or the brain's port sent nothing back; SMD-2929, netavark#1497): --down, then --up again, with \`bun ../scripts/podman-forwarding.ts clean\` between the two where a line above names a bridge that does not forward (evals/README.md, "On a podman machine")`);
    if (says === "not made") console.error(`(podman-forwarding after-up: exit ${after.code}, so the check was not made. Going on.)`);
  }
  await waitFor("the brain's /health", brainHealthy);
  const reported = await fetch("http://127.0.0.1:8012/health", { headers: { "x-brain-key": env.ORCH_BRAIN_READ_KEY } }).then((h) => h.json()).then((j: any) => String(j.commit), () => "unreadable");
  if (reported === "unreadable") {
    throw new Error("the brain's keyed /health gave no readable answer: on a podman machine the project's egress network has likely lost the host (SMD-2929, netavark#1497; evals/README.md, \"On a podman machine\") — --down, `bun ../scripts/podman-forwarding.ts clean`, --up again");
  }
  if (reported !== stamp) {
    // What the engine holds under the project's names, so the likely stale copy can be seen rather than guessed at.
    const held = run(["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}} {{.ID}} {{.CreatedAt}}"]).out.split("\n").filter((l) => l.includes(`ob1-orch-${tool}-`)).join("; ");
    throw new Error(`the brain reports commit ${reported}, not this --up's build (${stamp}): the running server is not the image this --up built — likely a stale copy the engine resolves the name to first. Images under the project's names: ${held || "none"}. Remove the stale ones (docker image rm <name>), then --down and --up again`);
  }
  await waitFor(`${tool} to answer`, () => adapter.ready(env), 300_000);
  const steps = await adapter.provision(env, ctx);
  await waitFor(`${tool} after provisioning`, () => adapter.ready(env), 300_000);
  console.log(`${tool}${ctx.with.length ? ` (with ${ctx.with.join(", ")})` : ""} up and provisioned: ${steps.join(", ")}`);
}

/** Rows `orch-capture` wrote, and how many distinct identifiers (SMD-1863, PROBE-3) they open with. */
function written(): { rows: number; ids: number } {
  const [rows, ids] = brainSql(tool, `SELECT count(*), count(DISTINCT substring(content from '^([A-Z]+-[0-9]+)')) FROM thoughts WHERE metadata->>'actor_name' = '${WRITER}'`).split("|").map(Number);
  return { rows, ids };
}

/**
 * Delete what `orch-capture` wrote, through the brain's own delete path.
 * delete_thought answers every call — `{ok:false, error:…}` for a row it
 * refuses — so the deletions are the `ok` answers, not the calls.
 */
function reset(): { deleted: number; asked: number } {
  const [deleted, asked] = brainSql(tool, `SELECT count(*) FILTER (WHERE (r->>'ok')::boolean), count(*) FROM (SELECT delete_thought(id) AS r FROM thoughts WHERE metadata->>'actor_name' = '${WRITER}') d`).split("|").map(Number);
  return { deleted, asked };
}

/**
 * Each header's value with its last character changed: a key or token of the
 * right shape that is not the right one. A literal "wrong-key" is not a JWT, so
 * a bearer endpoint that decoded a token without checking its signature would
 * refuse it as malformed and still pass (review pass 2).
 */
const wrongKey = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v.slice(0, -1) + (v.endsWith("A") ? "B" : "A")]));

/** One ingestion run: what the tool says it answered, what the brain holds after, how long. */
async function ingest(): Promise<{ answered: number; after: { rows: number; ids: number }; ms: number; error?: string }> {
  const t0 = performance.now();
  try {
    const answered = await adapter.runIngestion(env, ctx);
    return { answered, after: written(), ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { answered: 0, after: written(), ms: Math.round(performance.now() - t0), error: (e instanceof Error ? e.message : String(e)).slice(0, 240) };
  }
}

async function verify(): Promise<void> {
  const checks: Check[] = [];
  const startedAt = new Date().toISOString();
  const idle = memoryByContainer(tool);
  const cleared = reset();
  const before = written();
  const first = await ingest();
  const second = first.error ? null : await ingest();
  // Both runs must say they answered the whole set — the tool's own record,
  // so a run that did not execute cannot pass as a dedup's "+0" — and the
  // brain must hold the set after the first and nothing more after the second.
  const c1 = before.rows === 0
    && first.answered === EXPECTED_ISSUES && first.after.rows === EXPECTED_ISSUES && first.after.ids === EXPECTED_ISSUES
    && second !== null && !second.error && second.answered === EXPECTED_ISSUES && second.after.rows === first.after.rows;
  const run2 = second === null ? "not run" : second.error ? `ERROR ${second.error}` : `the tool answered ${second.answered}, +${second.after.rows - first.after.rows} rows`;
  checks.push({
    id: "C1",
    pass: c1,
    detail: `reset deleted ${cleared.deleted} of ${cleared.asked} → ${before.rows}; run 1 ${first.error ? `ERROR ${first.error}` : `the tool answered ${first.answered}, +${first.after.rows - before.rows} rows, ${first.after.ids} distinct issues in ${first.ms} ms (wall clock, the brain's model calls included)`}; run 2 ${run2}`,
  });

  const captureScoped = (env.MCP_ACCESS_KEYS ?? "").split(/[,\n]/).some((r) => r.trim().startsWith(`${WRITER}:capture:`));
  const { url, headers } = await adapter.mcpServer(env);
  // The endpoint can lag the candidate's own readiness (n8n registered its MCP
  // webhook after /healthz answered, before the API moved to readiness): list
  // until it answers.
  let listed: Awaited<ReturnType<typeof listTools>> | Error = new Error("not tried");
  await waitFor(`${tool}'s MCP endpoint`, async () => {
    listed = await listTools(url, headers).catch((e: Error) => e);
    return !(listed instanceof Error);
  }, 60_000, 3_000).catch(() => {});
  const names = listed instanceof Error ? [] : (listed as { name: string }[]).map((t) => t.name);
  // The declared name, or the declared name plus a suffix the candidate adds
  // (Activepieces appends `_<id>_mcp` to a flow's tool name).
  const find = (declared: string) => names.find((n) => n === declared || n.startsWith(`${declared}_`));
  const call = async (declared: string, args: Record<string, unknown>) => {
    const name = find(declared);
    if (!name) return { isError: true, text: "not listed" };
    return callTool(url, headers, name, args, 120_000).catch((e: Error) => ({ isError: true, text: e.message }));
  };
  const search = await call(adapter.tools.search, { query: "which orchestration tool for ingestion and sync", limit: 3 });
  const act = await call(adapter.tools.act, { identifier: "SMD-1863" });
  const anon = await refuses(url, {});
  const wrong = await refuses(url, wrongKey(headers));
  const searchOk = !search.isError && /\b(SMD|PROBE)-\d+/.test(search.text);
  // Values, not names: the request itself carries `updatedAt` (in the query)
  // and "SMD-1863" (in the variables), so an error echoing the request must
  // not pass. A timestamp and the identifier as a value come only from Linear.
  // `\\?"` allows a tool that returns the JSON as an escaped string.
  const actOk = !act.isError
    && /"identifier\\?"\s*:\s*\\?"SMD-1863/.test(act.text)
    && /"updatedAt\\?"\s*:\s*\\?"\d{4}-\d\d-\d\dT/.test(act.text);
  checks.push({
    id: "C2",
    pass: adapter.nativeHttpClient && first.after.rows === EXPECTED_ISSUES && captureScoped && searchOk,
    detail: `capture: ${first.after.rows} rows by ${WRITER} (${captureScoped ? "a capture-scope record" : "NOT a capture-scope record"}) through ${adapter.httpClient}${adapter.nativeHttpClient ? "" : " — not the tool's own HTTP step, which C2 requires"}; read: brain search through orch-read ${searchOk ? "answered" : "FAILED"}`,
  });
  // Sealed, the brain-side half must pass and the act tool must not: Linear
  // answering means the seal leaked. The tool must still be listed, so a
  // failure is a refused call, not a missing tool.
  const actVerdict = sealed
    ? (find(adapter.tools.act) && !actOk ? `failed, as sealed it must (${act.text.slice(0, 160)})` : actOk ? "ANSWERED — Linear reached from the sealed network" : "NOT LISTED")
    : actOk ? "ok" : `FAIL ${act.text.slice(0, 160)}`;
  checks.push({
    id: "C3",
    pass: searchOk && (sealed ? Boolean(find(adapter.tools.act)) && !actOk : actOk) && anon.refused && wrong.refused,
    detail: `tools [${names.join(", ")}]${listed instanceof Error ? ` (${(listed as Error).message.slice(0, 120)})` : ""}; search ${searchOk ? "ok" : `FAIL ${search.text.slice(0, 160)}`}; act ${actVerdict}; no key → ${anon.refused ? "refused" : "NOT REFUSED"} (${anon.detail}); wrong key → ${wrong.refused ? "refused" : "NOT REFUSED"} (${wrong.detail})`,
  });

  // C1's schedule half: the on-demand runs above say nothing about whether the
  // schedule fires. With --wait-schedule, wait for a run the schedule started
  // since this verify began to succeed, by the tool's own run history.
  if (waitSchedule) {
    let fired = 0;
    let lastError = "";
    const t0 = Date.now();
    // An error reading the history is kept and reported: swallowed, a verifier
    // fault read as "the schedule never fired" (review pass 3).
    await waitFor("a scheduled run", async () => {
      try {
        fired = await adapter.scheduledRuns(env, startedAt);
        lastError = "";
      } catch (e) {
        lastError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      }
      return fired > 0;
    }, SCHEDULE_WAIT_MS, 30_000).catch(() => {});
    checks.push({
      id: "C1s",
      pass: fired > 0,
      detail: fired > 0
        ? `${fired} scheduled run(s) succeeded since the verify began, the first seen after ${Math.round((Date.now() - t0) / 1000)} s of waiting`
        : `no scheduled run succeeded in ${SCHEDULE_WAIT_MS / 60_000} min${lastError ? ` — the last read of the history failed: ${lastError}` : ""}`,
    });
  }

  // The tool's own checks, after the shared ones: they may rotate a key or
  // move a run's timestamps, which nothing above should see.
  for (const c of (await adapter.extraChecks?.(env, ctx).catch((e: Error) => [{ id: "extra", pass: false, detail: `threw: ${e.message.slice(0, 240)}` }])) ?? []) checks.push(c);

  const busy = memoryByContainer(tool);
  const size = run(["docker", "image", "inspect", adapter.image, "--format", "{{.Size}}"]).out.trim();
  const digest = run(["docker", "image", "inspect", adapter.image, "--format", "{{index .RepoDigests 0}}"]).out.trim();
  const store = adapter.storeFootprint?.(ctx);
  // Redacted where the report is built, the verdicts already read from the raw
  // text: every detail and both samples, whatever path made them (SMD-2295).
  // E's is the packet capture's, no candidate's words, and its hostnames are
  // the evidence of an escape.
  for (const c of checks) if (c.id !== "E") c.detail = redactKeys(c.detail);
  const report = {
    tool, with: ctx.with, version: adapter.version(), image: adapter.image, digest, imageMiB: Math.round(Number(size) / 1048576), store,
    memoryMiB: { atStart: idle, afterRuns: busy }, checks, switches: adapter.switches, searchSample: redactKeys(search.text).slice(0, 400), actSample: redactKeys(act.text).slice(0, 400),
  };
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${tool} ${report.version}${ctx.with.length ? ` (with ${ctx.with.join(", ")})` : ""}  ${adapter.image}  ${report.imageMiB} MiB image`);
    for (const c of checks) console.log(`  ${c.pass ? "PASS" : "FAIL"} ${c.id}  ${c.detail}`);
    if (!waitSchedule) console.log(`  ---- C1s  not checked: ${sealed ? "sealed, the schedule cannot reach Linear" : "the schedule firing needs --wait-schedule (up to 20 min)"}`);
    for (const [k, v] of Object.entries(busy)) console.log(`  M1   ${k} ${idle[k] ?? "?"} MiB at the start, ${v} MiB after the runs`);
    if (store) console.log(`  M1   store: ${store}`);
  }
  if (checks.some((c) => !c.pass)) process.exitCode = 1;
}

function down(): void {
  const r = compose(tool, ["down", "-v", "--remove-orphans"]);
  if (r.code !== 0) throw new Error(`compose down failed: ${r.err.trim()}`);
  setEnvValue(WITH_KEY, "");
  console.log(`${tool}: project ob1-orch-${tool} removed with its volumes`);
}

// The error the eval ends on, its stack included, is printed redacted (SMD-2295).
try {
  if (mode === "--up") await up();
  else if (mode === "--verify") await verify();
  else down();
} catch (e) {
  console.error(`error: ${redactKeys(e instanceof Error ? (e.stack ?? e.message) : String(e))}`);
  process.exit(1);
}
